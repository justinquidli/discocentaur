/**
 * Self-update: move this checkout to the newest release tag, safely.
 *
 * Releases are git tags named vMAJOR.MINOR.PATCH. Untagged commits on main never
 * reach a host. An update:
 *   1. refuses if the checkout has local edits to tracked files or commits that
 *      aren't in the release, so it never overwrites someone's own changes;
 *   2. moves to the tag (fast-forward on a branch, detached otherwise);
 *   3. reinstalls packages only if package.json / package-lock.json changed;
 *   4. checks the code (node --check, npm test) and puts everything back if
 *      that fails;
 *   5. records what it did in .update-state.json, so the restarted bot can tell
 *      the owner and `npm run update -- --rollback` can undo it.
 *
 * The bot runs it once a day (createAutoUpdater) unless AUTO_UPDATE=false;
 * hosts can also run `npm run update` by hand. Side-effect free until called.
 * Shared byte-for-byte between TeleCentaur and DiscoCentaur.
 */
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const UPDATE_STATE_FILE = '.update-state.json';
export const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const FIRST_CHECK_MS = 10 * 60 * 1000;

// Exit codes of scripts/update.mjs.
export const EXIT = { CURRENT: 0, FAILED: 1, REFUSED: 2, UPDATED: 10, AVAILABLE: 11 };

const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;

/** [major, minor, patch] for a release tag, or null. Pure. */
export function parseVersionTag(tag) {
  const m = TAG_RE.exec(String(tag ?? '').trim());
  return m ? m.slice(1).map(Number) : null;
}

/** The highest release tag in a list, or null. Pure. */
export function newestTag(tags) {
  const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  let best = null;
  let bestV = null;
  for (const t of tags ?? []) {
    const v = parseVersionTag(t);
    if (v && (!bestV || cmp(v, bestV) > 0)) { best = String(t).trim(); bestV = v; }
  }
  return best;
}

/** { tag → commit } from `git ls-remote --tags`, using the peeled commit of annotated tags. Pure. */
export function parseLsRemoteTags(out) {
  const tags = new Map();
  for (const line of String(out ?? '').split('\n')) {
    const m = line.trim().match(/^([0-9a-f]{40})\s+refs\/tags\/(\S+?)(\^\{\})?$/);
    if (!m) continue;
    if (m[3] || !tags.has(m[2])) tags.set(m[2], m[1]);
  }
  return tags;
}

/** Runs a command; never throws. */
export function runCommand(cmd, args, { cwd, env, timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, env: env ?? process.env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? err?.message ?? '') });
    });
  });
}

export function readUpdateState(dir) {
  try { return JSON.parse(readFileSync(join(dir, UPDATE_STATE_FILE), 'utf8')); } catch { return null; }
}

export function writeUpdateState(dir, state) {
  writeFileSync(join(dir, UPDATE_STATE_FILE), JSON.stringify(state, null, 2) + '\n');
}

const short = (s, n = 400) => String(s ?? '').trim().slice(-n);

/**
 * Moves `dir` to the newest release. `run(cmd, args, opts)` is injectable for
 * tests. With checkOnly, only reports whether a newer release exists.
 * Returns { code: EXIT.*, message, from?, to?, notes? }.
 */
export async function runUpdate({ dir, run = runCommand, checkOnly = false, now = () => new Date() } = {}) {
  const git = (...args) => run('git', args, { cwd: dir });

  if ((await git('rev-parse', '--is-inside-work-tree')).stdout.trim() !== 'true') {
    return { code: EXIT.REFUSED, message: 'This folder is not a git checkout, so it cannot update itself. Download the latest release by hand.' };
  }
  const dirty = (await git('status', '--porcelain', '--untracked-files=no')).stdout.trim();
  if (dirty) {
    return { code: EXIT.REFUSED, message: `Not updating: these files have local changes, and updating would overwrite them:\n${short(dirty, 600)}\nCommit or undo them, then run npm run update.` };
  }
  // Releases come from the remote this branch tracks, and only its tags count: a
  // checkout can have other remotes (Labr's box keeps DiscoCentaur as `origin`),
  // and their tags must never be installed here.
  const branchName = (await git('symbolic-ref', '-q', '--short', 'HEAD')).stdout.trim();
  const remote = (branchName && (await git('config', `branch.${branchName}.remote`)).stdout.trim()) || 'origin';
  const listed = await git('ls-remote', '--tags', remote, 'refs/tags/v*');
  if (listed.code !== 0) return { code: EXIT.FAILED, message: `Could not check for updates (git ls-remote ${remote} failed): ${short(listed.stderr, 200)}` };
  const remoteTags = parseLsRemoteTags(listed.stdout);
  const to = newestTag([...remoteTags.keys()]);
  if (!to) return { code: EXIT.CURRENT, message: 'No releases published yet.' };
  const fetched = await git('fetch', '--quiet', '--force', '--no-tags', remote, `+refs/tags/${to}:refs/tags/${to}`);
  if (fetched.code !== 0) return { code: EXIT.FAILED, message: `Could not download ${to} (git fetch failed): ${short(fetched.stderr, 200)}` };

  const head = (await git('rev-parse', 'HEAD')).stdout.trim();
  const target = (await git('rev-parse', `${to}^{commit}`)).stdout.trim();
  if (target !== remoteTags.get(to)) {
    return { code: EXIT.FAILED, message: `Not updating: ${to} here (${target.slice(0, 7)}) doesn't match ${remote}'s ${to} (${String(remoteTags.get(to)).slice(0, 7)}).` };
  }
  const from = (await git('describe', '--tags', '--always', head)).stdout.trim() || head.slice(0, 7);
  const notes = (await git('for-each-ref', `refs/tags/${to}`, '--format=%(contents:subject)')).stdout.trim();

  if (readUpdateState(dir)?.skip === to) {
    return { code: EXIT.CURRENT, message: `Skipping ${to}: it was rolled back here. Waiting for a newer release.`, from, to };
  }
  if (head === target || (await git('merge-base', '--is-ancestor', target, head)).code === 0) {
    return { code: EXIT.CURRENT, message: `Up to date (${from}).`, from, to };
  }
  if ((await git('merge-base', '--is-ancestor', head, target)).code !== 0) {
    return { code: EXIT.REFUSED, message: `Not updating to ${to}: this checkout has commits that aren't in the release. Update by hand (git pull), then restart.`, from, to };
  }
  if (checkOnly) return { code: EXIT.AVAILABLE, message: `${to} is available (running ${from}).`, from, to, notes };

  const branch = (await git('symbolic-ref', '-q', '--short', 'HEAD')).stdout.trim();
  const depsChanged = (await git('diff', '--name-only', head, target, '--', 'package.json', 'package-lock.json')).stdout.trim() !== '';
  const npmCi = () => run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: dir });

  const moved = branch ? await git('merge', '--quiet', '--ff-only', target) : await git('checkout', '--quiet', '--detach', target);
  if (moved.code !== 0) return { code: EXIT.FAILED, message: `Could not move to ${to}: ${short(moved.stderr, 300)}`, from, to };

  const rollback = async (why) => {
    if (branch) await git('reset', '--quiet', '--hard', head);
    else await git('checkout', '--quiet', '--detach', head);
    if (depsChanged) await npmCi();
    return { code: EXIT.FAILED, message: `Update to ${to} failed and was undone; still running ${from}. ${why}`, from, to };
  };

  if (depsChanged) {
    const ci = await npmCi();
    if (ci.code !== 0) return rollback(`Installing packages failed: ${short(ci.stderr, 300)}`);
  }
  const syntax = await run(process.execPath, ['--check', 'bot.js'], { cwd: dir });
  if (syntax.code !== 0) return rollback(`bot.js does not parse: ${short(syntax.stderr, 300)}`);
  // SHARED_SIBLING points nowhere so a sibling bot on an older release can't fail
  // the shared-files test: the two bots update independently.
  const tests = await run('npm', ['test'], { cwd: dir, env: { ...process.env, SHARED_SIBLING: join(dir, '.no-sibling') } });
  if (tests.code !== 0) return rollback(`Tests failed:\n${short(tests.stdout + tests.stderr, 600)}`);

  writeUpdateState(dir, { ...readUpdateState(dir), from, fromCommit: head, to, toCommit: target, branch: branch || null, depsChanged, notes, at: now().toISOString(), status: 'pending-restart' });
  return { code: EXIT.UPDATED, message: `Updated ${from} → ${to}. Restart the bot to run it.`, from, to, notes };
}

/** Undoes the last update recorded in .update-state.json. */
export async function rollbackUpdate({ dir, run = runCommand } = {}) {
  const s = readUpdateState(dir);
  if (!s?.fromCommit) return { code: EXIT.REFUSED, message: 'No update recorded, nothing to roll back.' };
  const git = (...args) => run('git', args, { cwd: dir });
  const r = s.branch ? await git('reset', '--quiet', '--hard', s.fromCommit) : await git('checkout', '--quiet', '--detach', s.fromCommit);
  if (r.code !== 0) return { code: EXIT.FAILED, message: `Rollback failed: ${short(r.stderr, 300)}` };
  if (s.depsChanged) await run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: dir });
  writeUpdateState(dir, { ...s, status: 'rolled-back', skip: s.to });
  return { code: EXIT.UPDATED, message: `Rolled back to ${s.from}. ${s.to} will be skipped until a newer release. Restart the bot.` };
}

/**
 * Runs the updater from inside the bot.
 *
 * mode: 'true' (install releases, the default), 'notify' (only tell the owner),
 * 'false' (do nothing). canRestart: whether exiting brings the bot back (pm2
 * does; plain `node bot.js` does not) — without it the owner is asked to
 * restart. The update runs in a child process (scripts/update.mjs) so a broken
 * release can't take the running bot down with it.
 */
export function createAutoUpdater({
  dir, mode = 'true', notifyOwner = async () => {}, restart = () => {}, canRestart = false,
  logger = console, run = runCommand, intervalMs = UPDATE_INTERVAL_MS, firstCheckMs = FIRST_CHECK_MS,
} = {}) {
  const m = String(mode).toLowerCase();
  const enabled = m !== 'false' && m !== 'off' && m !== '0';
  const install = enabled && m !== 'notify';
  let timer = null;

  async function check() {
    const state = readUpdateState(dir) ?? {};
    const res = await run(process.execPath, [join(dir, 'scripts', 'update.mjs'), '--json', ...(install ? [] : ['--check'])], { cwd: dir, timeoutMs: 20 * 60 * 1000 });
    let out;
    try { out = JSON.parse(res.stdout.trim().split('\n').pop()); } catch { out = { code: EXIT.FAILED, message: short(res.stderr || res.stdout, 300) || 'updater produced no output' }; }
    logger.log(`[update] ${out.message}`);

    if (out.code === EXIT.AVAILABLE && state.notified !== out.to) {
      writeUpdateState(dir, { ...readUpdateState(dir), notified: out.to });
      await notifyOwner(`⬆️ ${out.to} is available (you're on ${out.from}).${out.notes ? ` ${out.notes}.` : ''} Run npm run update in the bot's folder, then restart it.`);
    } else if (out.code === EXIT.UPDATED) {
      if (canRestart) {
        logger.log('[update] restarting into the new release');
        restart();
      } else {
        await notifyOwner(`⬆️ Downloaded ${out.to} (from ${out.from}). Restart the bot to run it.`);
      }
    } else if ((out.code === EXIT.FAILED || out.code === EXIT.REFUSED) && state.lastProblem !== out.message) {
      writeUpdateState(dir, { ...readUpdateState(dir), lastProblem: out.message });
      await notifyOwner(`⚠️ Automatic update didn't run: ${out.message}`);
    } else if (out.code === EXIT.CURRENT && state.lastProblem) {
      writeUpdateState(dir, { ...readUpdateState(dir), lastProblem: null });
    }
    return out;
  }

  return {
    enabled,
    check,
    /** Tells the owner, once, that the bot came back up on a new release. */
    async reportStartup() {
      const s = readUpdateState(dir);
      if (s?.status !== 'pending-restart') return null;
      writeUpdateState(dir, { ...s, status: 'running', startedAt: new Date().toISOString(), lastProblem: null });
      const msg = `✅ Updated to ${s.to} (from ${s.from}).${s.notes ? ` ${s.notes}.` : ''} If anything is wrong, run npm run update -- --rollback and restart.`;
      await notifyOwner(msg);
      return msg;
    },
    start() {
      if (!enabled || timer) return;
      const tick = () => { check().catch((err) => logger.error('[update] check failed:', err?.message ?? err)); };
      timer = setTimeout(function loop() { tick(); timer = setTimeout(loop, intervalMs); timer.unref?.(); }, firstCheckMs);
      timer.unref?.();
    },
    stop() { if (timer) clearTimeout(timer); timer = null; },
  };
}

/** Whether exiting the process brings the bot back. */
export function supervised(env = process.env) {
  if (String(env.AUTO_UPDATE_RESTART ?? '').toLowerCase() === 'exit') return true;
  if (String(env.AUTO_UPDATE_RESTART ?? '').toLowerCase() === 'never') return false;
  return env.pm_id !== undefined;
}
