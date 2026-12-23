import { CanonicalizationError } from '../errors/canonicalization.error.js';
import { readVector } from '../testing/vectors.js';
import { canonicalizeJson } from './canonical-json.js';

const { cases } = readVector<{ cases: { name: string; input: string; canonical: string }[] }>(
  'canonical-json.json',
);

function cyclicObject(): object {
  const value: Record<string, unknown> = { n: 1 };
  value.self = value;
  return value;
}

function cyclicArray(): unknown[] {
  const value: unknown[] = [1];
  value.push(value);
  return value;
}

function longerCycle(): object {
  const inner: Record<string, unknown> = {};
  const outer = { list: [inner] };
  inner.back = outer;
  return outer;
}

describe('canonicalizeJson', () => {
  it.each(cases)('$name', ({ input, canonical }) => {
    expect(canonicalizeJson(JSON.parse(input))).toBe(canonical);
  });

  it('keeps a member called __proto__', () => {
    expect(canonicalizeJson(JSON.parse('{"__proto__":"x","a":1}'))).toBe('{"__proto__":"x","a":1}');
  });

  it('accepts a container that is shared but does not contain itself', () => {
    const shared = { a: [1] };

    expect(canonicalizeJson({ x: shared, y: shared, z: [shared, shared] })).toBe(
      '{"x":{"a":[1]},"y":{"a":[1]},"z":[{"a":[1]},{"a":[1]}]}',
    );
  });

  it.each([
    ['an object that contains itself', cyclicObject()],
    ['an array that contains itself', cyclicArray()],
    ['a longer cycle', longerCycle()],
    ['undefined', undefined],
    ['an undefined member', { a: undefined }],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a bigint', 1n],
    ['a function', () => 1],
    ['a Date', new Date(0)],
    ['a Map', new Map()],
    ['an array with a hole', Object.assign([], { 1: 'x' })],
    ['an unpaired surrogate', '\ud800'],
    ['an unpaired surrogate in a key', { '\udc00': 1 }],
  ])('refuses %s', (_name, value) => {
    expect(() => canonicalizeJson(value)).toThrow(CanonicalizationError);
  });
});
