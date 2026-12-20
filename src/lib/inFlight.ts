// =================================================================
// lib/inFlight.ts: counts background work that must finish before the
// process exits (queue messages, sweeps). Used by graceful shutdown (step 6.2).
// =================================================================

let count = 0;
const waiters = new Set<() => void>();

/** Counts `work` as in flight until it settles. Returns the same promise. */
export function track<T>(work: Promise<T>): Promise<T> {
  count++;
  return work.finally(() => {
    count--;
    if (count === 0) for (const w of [...waiters]) w();
  });
}

export const inFlightCount = () => count;

/** Resolves true once nothing is in flight, or false after `timeoutMs`. */
export function waitForIdle(timeoutMs: number): Promise<boolean> {
  if (count === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (idle: boolean) => {
      clearTimeout(timer);
      waiters.delete(onIdle);
      resolve(idle);
    };
    const onIdle = () => done(true);
    const timer = setTimeout(() => done(false), Math.max(0, timeoutMs));
    waiters.add(onIdle);
  });
}
