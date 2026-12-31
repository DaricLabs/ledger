export interface IRetrySettings {
  /** The wait after the first failure, before jitter. */
  readonly baseDelayMs: number;
  /** The longest wait, before jitter. The wait doubles after each failure until it reaches this. */
  readonly maxDelayMs: number;
}

/**
 * How long to leave a failed ledger alone: exponential backoff with "equal
 * jitter". The wait is half of `baseDelayMs * 2^(failedAttempts - 1)`, cut at
 * `maxDelayMs`, plus a random part up to the other half, so that ledgers that
 * failed together do not all come back together.
 *
 * @param failedAttempts How many times it has failed, this failure included. At least 1.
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
