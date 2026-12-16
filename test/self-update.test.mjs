/**
 * Self-update against real throwaway git repos: a bare "origin", a release
 * history with tags, and a host checkout. Only npm is stubbed. Shared
 * byte-for-byte with the other bot (see scripts/shared-files.mjs).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  EXIT, newestTag, parseVersionTag, runUpdate, rollbackUpdate, runCommand, readUpdateState, createAutoUpdater, supervised,
} from '../self-update.js';

const quiet = { log: () => {}, error: () => {} };

function sh(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
}

/** origin (bare) + dev clone that publishes + host clone at v1.0.0. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'selfupd-'));
  const origin = join(root, 'origin.git');
  const dev = join(root, 'dev');
  const host = join(root, 'host');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, dev]);
  sh(dev, 'checkout', '-q', '-b', 'main');
  const commit = (file, body, msg) => { writeFileSync(join(dev, file), body); sh(dev, 'add', file); sh(dev, 'commit', '-q', '-m', msg); };
  commit('bot.js', 'console.log(1);\n', 'one');
  commit('package.json', '{"name":"x"}\n', 'pkg');
  sh(dev, 'tag', '-a', 'v1.0.0', '-m', 'First release');
  sh(dev, 'push', '-q', 'origin', 'main', '--tags');
  execFileSync('git', ['clone', '-q', '-b', 'main', origin, host]);
  const release = (tag, notes, file = 'bot.js', body = `console.log('${tag}');\n`) => {
    commit(file, body, tag);
    sh(dev, 'tag', '-a', tag, '-m', notes);
    sh(dev, 'push', '-q', 'origin', 'main', '--tags');
  };
  const unreleased = () => { commit('bot.js', 'console.log("wip");\n', 'wip'); sh(dev, 'push', '-q', 'origin', 'main'); };
  return { root, host, release, unreleased, done: () => rmSync(root, { recursive: true, force: true }) };
}

/** Real git and node; npm recorded and answered by `npm`. */
function runner(npm = () => ({ code: 0, stdout: '', stderr: '' })) {
  const npmCalls = [];
  const run = (cmd, args, opts) => {
    if (cmd === 'npm') { npmCalls.push(args.join(' ')); return Promise.resolve(npm(args)); }
    return runCommand(cmd, args, opts);
  };
  return { run, npmCalls };
}

const headOf = (dir) => sh(dir, 'rev-parse', 'HEAD');
const fileOf = (dir) => readFileSync(join(dir, 'bot.js'), 'utf8');

test('release tags: only vX.Y.Z counts, compared as numbers', () => {
  assert.deepEqual(parseVersionTag('v1.10.2'), [1, 10, 2]);
  assert.equal(parseVersionTag('v1.2'), null);
  assert.equal(parseVersionTag('nightly'), null);
  assert.equal(newestTag(['v1.9.0', 'v1.10.0', 'v1.2.3', 'junk', '']), 'v1.10.0');
  assert.equal(newestTag([]), null);
});

test('moves to the newest release, tests it, and records what it did', async () => {
  const r = setup();
  try {
    r.release('v1.1.0', 'Bluesky support');
    const { run, npmCalls } = runner();
    const out = await runUpdate({ dir: r.host, run });
    assert.equal(out.code, EXIT.UPDATED, out.message);
    assert.equal(out.to, 'v1.1.0');
    assert.match(fileOf(r.host), /v1\.1\.0/);
    assert.equal(sh(r.host, 'symbolic-ref', '--short', 'HEAD'), 'main', 'stays on its branch');
    assert.deepEqual(npmCalls, ['test'], 'packages untouched when package files did not change');
    const s = readUpdateState(r.host);
    assert.equal(s.status, 'pending-restart');
    assert.equal(s.to, 'v1.1.0');
    assert.equal(s.notes, 'Bluesky support');
  } finally { r.done(); }
});

test('never takes untagged commits from main', async () => {
  const r = setup();
  try {
    r.release('v1.1.0', 'r');
    r.unreleased();
    const { run } = runner();
    await runUpdate({ dir: r.host, run });
    assert.match(fileOf(r.host), /v1\.1\.0/);
    assert.equal((await runUpdate({ dir: r.host, run })).code, EXIT.CURRENT);
  } finally { r.done(); }
});

test('up to date: nothing changes', async () => {
  const r = setup();
  try {
    const before = headOf(r.host);
    const out = await runUpdate({ dir: r.host, run: runner().run });
    assert.equal(out.code, EXIT.CURRENT);
    assert.equal(headOf(r.host), before);
  } finally { r.done(); }
});

test('--check reports a release without installing it', async () => {
  const r = setup();
  try {
    r.release('v1.1.0', 'notes here');
    const before = headOf(r.host);
    const out = await runUpdate({ dir: r.host, run: runner().run, checkOnly: true });
    assert.equal(out.code, EXIT.AVAILABLE);
    assert.equal(out.notes, 'notes here');
    assert.equal(headOf(r.host), before);
  } finally { r.done(); }
});

test('refuses when the host edited tracked files, and leaves them alone', async () => {
  const r = setup();
  try {
    r.release('v1.1.0', 'r');
    writeFileSync(join(r.host, 'bot.js'), 'my own change\n');
    const out = await runUpdate({ dir: r.host, run: runner().run });
    assert.equal(out.code, EXIT.REFUSED);
    assert.match(out.message, /local changes/);
    assert.equal(fileOf(r.host), 'my own change\n');
  } finally { r.done(); }
});

test('untracked files (.env, users.db) do not block an update', async () => {
  const r = setup();
  try {
    r.release('v1.1.0', 'r');
    writeFileSync(join(r.host, '.env'), 'SECRET=1\n');
    const out = await runUpdate({ dir: r.host, run: runner().run });
    assert.equal(out.code, EXIT.UPDATED);
    assert.equal(readFileSync(join(r.host, '.env'), 'utf8'), 'SECRET=1\n');
  } finally { r.done(); }
});

test('refuses when the host has its own commits', async () => {
  const r = setup();
  try {
    r.release('v1.1.0', 'r');
    writeFileSync(join(r.host, 'extra.txt'), 'x');
    sh(r.host, 'add', 'extra.txt');
    sh(r.host, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'mine');
    const before = headOf(r.host);
    const out = await runUpdate({ dir: r.host, run: runner().run });
    assert.equal(out.code, EXIT.REFUSED);
    assert.equal(headOf(r.host), before);
  } finally { r.done(); }
});

test('failing tests put everything back', async () => {
  const r = setup();
  try {
    r.release('v1.1.0', 'r');
    const before = headOf(r.host);
    const out = await runUpdate({ dir: r.host, run: runner(() => ({ code: 1, stdout: 'not ok 3', stderr: '' })).run });
    assert.equal(out.code, EXIT.FAILED);
    assert.match(out.message, /undone.*Tests failed/s);
    assert.equal(headOf(r.host), before);
    assert.equal(readUpdateState(r.host), null);
  } finally { r.done(); }
});

test('a release that does not parse is never kept', async () => {
  const r = setup();
  try {
    r.release('v1.1.0', 'r', 'bot.js', 'this is not javascript (\n');
    const before = headOf(r.host);
    const out = await runUpdate({ dir: r.host, run: runner().run });
    assert.equal(out.code, EXIT.FAILED);
    assert.match(out.message, /does not parse/);
    assert.equal(headOf(r.host), before);
  } finally { r.done(); }
});

test('changed package files reinstall packages, and again on rollback', async () => {
  const r = setup();
  try {
    r.release('v1.1.0', 'r', 'package.json', '{"name":"x","dependencies":{"y":"1"}}\n');
    const ok = runner();
    assert.equal((await runUpdate({ dir: r.host, run: ok.run })).code, EXIT.UPDATED);
    assert.deepEqual(ok.npmCalls, ['ci --no-audit --no-fund', 'test']);
    const back = runner();
    const out = await rollbackUpdate({ dir: r.host, run: back.run });
    assert.equal(out.code, EXIT.UPDATED, out.message);
    assert.deepEqual(back.npmCalls, ['ci --no-audit --no-fund']);
  } finally { r.done(); }
});

test('rollback returns to the old release and skips the bad one until a newer release', async () => {
  const r = setup();
  try {
    const before = headOf(r.host);
    r.release('v1.1.0', 'r');
    const { run } = runner();
    await runUpdate({ dir: r.host, run });
    await rollbackUpdate({ dir: r.host, run });
    assert.equal(headOf(r.host), before);
    assert.equal((await runUpdate({ dir: r.host, run })).code, EXIT.CURRENT, 'v1.1.0 skipped');
    r.release('v1.1.1', 'fix');
    const out = await runUpdate({ dir: r.host, run });
    assert.equal(out.code, EXIT.UPDATED);
    assert.equal(out.to, 'v1.1.1');
  } finally { r.done(); }
});

test('not a git checkout: refuses', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'selfupd-nogit-'));
  try {
    const out = await runUpdate({ dir, run: runner().run });
    assert.equal(out.code, EXIT.REFUSED);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── Inside the bot ───────────────────────────────────────────────────────────

const fakeChild = (result) => async () => ({ code: result.code, stdout: JSON.stringify(result) + '\n', stderr: '' });

test('auto: an installed release restarts a supervised bot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'selfupd-auto-'));
  try {
    let restarted = 0; const said = [];
    const u = createAutoUpdater({ dir, canRestart: true, restart: () => restarted++, notifyOwner: async (t) => said.push(t), logger: quiet, run: fakeChild({ code: EXIT.UPDATED, from: 'v1.0.0', to: 'v1.1.0', message: 'm' }) });
    await u.check();
    assert.equal(restarted, 1);
    assert.deepEqual(said, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('auto: an unsupervised bot asks the owner to restart instead', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'selfupd-auto-'));
  try {
    let restarted = 0; const said = [];
    const u = createAutoUpdater({ dir, canRestart: false, restart: () => restarted++, notifyOwner: async (t) => said.push(t), logger: quiet, run: fakeChild({ code: EXIT.UPDATED, from: 'v1.0.0', to: 'v1.1.0', message: 'm' }) });
    await u.check();
    assert.equal(restarted, 0);
    assert.match(said[0], /Restart the bot/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('notify mode tells the owner once per release; problems once per message', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'selfupd-auto-'));
  try {
    const said = []; let argsSeen;
    const avail = { code: EXIT.AVAILABLE, from: 'v1.0.0', to: 'v1.1.0', notes: 'Bluesky', message: 'm' };
    const u = createAutoUpdater({ dir, mode: 'notify', notifyOwner: async (t) => said.push(t), logger: quiet, run: async (c, a) => { argsSeen = a; return fakeChild(avail)(); } });
    await u.check(); await u.check();
    assert.ok(argsSeen.includes('--check'), 'notify mode never installs');
    assert.equal(said.length, 1);
    assert.match(said[0], /v1\.1\.0 is available.*Bluesky/);
    const v = createAutoUpdater({ dir, notifyOwner: async (t) => said.push(t), logger: quiet, run: fakeChild({ code: EXIT.REFUSED, message: 'local changes' }) });
    await v.check(); await v.check();
    assert.equal(said.length, 2);
    assert.match(said[1], /local changes/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('AUTO_UPDATE=false: nothing is scheduled', () => {
  const u = createAutoUpdater({ dir: tmpdir(), mode: 'false', logger: quiet });
  assert.equal(u.enabled, false);
  u.start(); u.stop();
});

test('after a restart the owner hears once which release is running', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'selfupd-auto-'));
  try {
    writeFileSync(join(dir, '.update-state.json'), JSON.stringify({ status: 'pending-restart', from: 'v1.0.0', to: 'v1.1.0', notes: 'Bluesky' }));
    const said = [];
    const u = createAutoUpdater({ dir, notifyOwner: async (t) => said.push(t), logger: quiet });
    await u.reportStartup(); await u.reportStartup();
    assert.equal(said.length, 1);
    assert.match(said[0], /Updated to v1\.1\.0 \(from v1\.0\.0\)\. Bluesky\..*--rollback/);
    assert.equal(readUpdateState(dir).status, 'running');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('restart only where something brings the bot back', () => {
  assert.equal(supervised({ pm_id: '0' }), true);
  assert.equal(supervised({}), false);
  assert.equal(supervised({ AUTO_UPDATE_RESTART: 'exit' }), true);
  assert.equal(supervised({ pm_id: '0', AUTO_UPDATE_RESTART: 'never' }), false);
});

test('releases come only from the remote the branch tracks, never another remote\'s tags', async () => {
  const r = setup();
  try {
    // A second repository with a much newer tag, added as `origin` — like Labr's
    // box, which keeps DiscoCentaur as origin and labr-bot as `labr`.
    const foreign = join(r.root, 'foreign.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', foreign]);
    const fdev = join(r.root, 'fdev');
    execFileSync('git', ['clone', '-q', foreign, fdev]);
    sh(fdev, 'checkout', '-q', '-b', 'main');
    writeFileSync(join(fdev, 'bot.js'), 'console.log("foreign");\n');
    sh(fdev, 'add', 'bot.js'); sh(fdev, 'commit', '-q', '-m', 'foreign'); sh(fdev, 'tag', '-a', 'v9.0.0', '-m', 'not ours');
    sh(fdev, 'push', '-q', 'origin', 'main', '--tags');
    sh(r.host, 'remote', 'rename', 'origin', 'labr');
    sh(r.host, 'remote', 'add', 'origin', foreign);
    sh(r.host, 'fetch', '-q', '--tags', 'origin'); // foreign tags already present locally, too
    r.release('v1.1.0', 'ours');
    const out = await runUpdate({ dir: r.host, run: runner().run });
    assert.equal(out.code, EXIT.UPDATED, out.message);
    assert.equal(out.to, 'v1.1.0');
    assert.match(fileOf(r.host), /v1\.1\.0/);
  } finally { r.done(); }
});

test('ls-remote tags resolve to commits, annotated or not', async () => {
  const r = setup();
  try {
    r.release('v1.1.0', 'r');
    const { parseLsRemoteTags } = await import('../self-update.js');
    const tags = parseLsRemoteTags('aaaa'.repeat(10) + '\trefs/tags/v1.0.0\n' + 'bbbb'.repeat(10) + '\trefs/tags/v1.0.0^{}\n' + 'cccc'.repeat(10) + '\trefs/tags/v1.1.0\n');
    assert.equal(tags.get('v1.0.0'), 'bbbb'.repeat(10), 'annotated tags resolve to their commit');
    assert.equal(tags.get('v1.1.0'), 'cccc'.repeat(10));
  } finally { r.done(); }
});
