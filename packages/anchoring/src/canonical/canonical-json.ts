import { CanonicalizationError } from '../errors/canonicalization.error.js';

/**
 * Writes a JSON value in its canonical form (RFC 8785, JCS): the one text that
 * every implementation produces for the same data.
 *
 * Only real JSON values are accepted. Nothing is dropped or converted the way
 * `JSON.stringify` would (`undefined` members, `toJSON`, `NaN` as `null`),
 * because a hash must cover exactly what the caller passed in.
 *
 * @throws {CanonicalizationError} If the value is not a JSON value.
 */
export function canonicalizeJson(value: unknown): string {
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new CanonicalizationError('A number must be finite');
      }
      // RFC 8785 writes numbers the way ECMAScript does.
      return JSON.stringify(value);
    case 'string':
      return canonicalizeString(value);
    case 'object':
      if (value === null) {
        return 'null';
      }
      if (Array.isArray(value)) {
        // `Array.from` also visits holes, which `map` would skip.
        return `[${Array.from(value, (item: unknown) => canonicalizeJson(item)).join(',')}]`;
      }
      return canonicalizeObject(value);
    default:
      throw new CanonicalizationError(`A value of type ${typeof value} is not JSON`);
  }
}

function canonicalizeString(value: string): string {
  if (!value.isWellFormed()) {
    throw new CanonicalizationError('A string must not contain an unpaired surrogate');
  }
  return JSON.stringify(value);
}

function canonicalizeObject(value: object): string {
  if (!isPlainObject(value)) {
    throw new CanonicalizationError('Only plain objects are JSON objects');
  }
  // The default sort compares UTF-16 code units, the order RFC 8785 asks for.
  const members = Object.keys(value)
    .sort()
    .map((key) => `${canonicalizeString(key)}:${canonicalizeJson(value[key])}`);
  return `{${members.join(',')}}`;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
