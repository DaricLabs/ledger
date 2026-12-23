/** The text formats of the fields that are hashed. See `specs/anchoring/spec.md`. */

/** Biggest value of a PostgreSQL `bigint`, the type of `ledger_logs.seq`. */
export const MAX_SEQ = 2n ** 63n - 1n;

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const ALGORITHM_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

const UTC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/**
 * Is this a real moment written as `YYYY-MM-DDTHH:MM:SS.ffffffZ`? Texts in
 * this one fixed format also sort in time order.
 */
export function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !UTC_TIMESTAMP_PATTERN.test(value)) {
    return false;
  }
  // `Date` rolls an impossible date over (Feb 30 becomes Mar 2) or rejects it,
  // so only a real one comes back unchanged.
  const toMilliseconds = `${value.slice(0, 23)}Z`;
  const date = new Date(toMilliseconds);
  return !Number.isNaN(date.getTime()) && date.toISOString() === toMilliseconds;
}

/** A `Date` in that format. A `Date` has no microseconds, so those digits are zero. */
export function toUtcTimestamp(date: Date): string {
  return date.toISOString().replace('Z', '000Z');
}
