// setTimeout can't wait longer than 2^31-1 ms (about 24.8 days): Node fires a
// longer one after 1 ms instead. A drop scheduled a month out would send at once.
// This waits in steps no longer than that, then calls fn. Cancel a drop through
// the database (executed = 1), not by clearing the returned timer.
export const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export function setLongTimeout(fn, ms, { timer = setTimeout } = {}) {
  const wait = Math.max(0, Number(ms) || 0);
  if (wait > MAX_TIMEOUT_MS) {
    return timer(() => setLongTimeout(fn, wait - MAX_TIMEOUT_MS, { timer }), MAX_TIMEOUT_MS);
  }
  return timer(fn, wait);
}
