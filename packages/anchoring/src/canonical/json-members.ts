import { isPlainObject } from './canonical-json.js';

/**
 * Is this an object with exactly these members? Both a missing and an unknown
 * one fail, so a misspelt member can never be silently ignored.
 */
export function hasExactMembers<Name extends string>(
  value: unknown,
  names: readonly Name[],
): value is Record<Name, unknown> {
  return (
    isPlainObject(value) &&
    Object.keys(value).length === names.length &&
    names.every((name) => Object.hasOwn(value, name))
  );
}
