export interface IRetrySettings {
  /** The wait after the first failure, before jitter. */
  readonly baseDelayMs: number;
  /** The longest wait, before jitter. The wait doubles after each failure until it reaches this. */
  readonly maxDelayMs: number;
}

/**
 * How long to wait before trying an event again: exponential backoff with "equal jitter".
 *
 * Without the wait, a broker that is down would be hit with a request in every run. With
 * a wait that doubles, the relay backs off quickly and stops at `maxDelayMs`, so it also
 * recovers within that time after the broker is back.
 *
 * The wait is `ceiling / 2` plus a random part up to `ceiling / 2`, where `ceiling` is
 * `baseDelayMs * 2^(failedAttempts - 1)` cut at `maxDelayMs`. The random part spreads out
 * events that failed together (all the ledgers of one broker outage), so they do not all come
 * back in the same second. The fixed half guarantees a real pause, which a fully random wait
 * does not (it can be close to 0).
 *
 * @param failedAttempts How many times the event has failed, this failure included. At least 1.
 * @param random Gives a number in `[0, 1)`. Only tests change it.
 * @returns A whole number of milliseconds, at least 1 and at most `maxDelayMs`.
 */
export function retryDelayMs(
  failedAttempts: number,
  settings: IRetrySettings,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, failedAttempts - 1);
  // `2 ** exponent` becomes Infinity for a huge count, and `Math.min` still gives `maxDelayMs`.
  const ceiling = Math.min(settings.maxDelayMs, settings.baseDelayMs * 2 ** exponent);
  return Math.max(1, Math.round(ceiling / 2 + (random() * ceiling) / 2));
}
