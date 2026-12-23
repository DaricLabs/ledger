import { isPlainObject } from '../canonical/canonical-json.js';
import { InvalidPinnedKeysError } from '../errors/invalid-pinned-keys.error.js';

/**
 * An object with exactly these members. An unknown one is an error: a misspelt
 * `revokedAt` that is silently ignored would keep a stolen key trusted.
 */
export function readMembers<Name extends string>(
  value: unknown,
  names: readonly Name[],
  what: string,
): Record<Name, unknown> {
  if (
    !isPlainObject(value) ||
    Object.keys(value).length !== names.length ||
    !names.every((name) => Object.hasOwn(value, name))
  ) {
    throw new InvalidPinnedKeysError(`${what} must have exactly: ${names.join(', ')}`);
  }
  return value;
}
