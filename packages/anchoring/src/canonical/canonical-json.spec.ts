import { CanonicalizationError } from '../errors/canonicalization.error.js';
import { readVector } from '../testing/vectors.js';
import { canonicalizeJson } from './canonical-json.js';

const { cases } = readVector<{ cases: { name: string; input: string; canonical: string }[] }>(
  'canonical-json.json',
);

describe('canonicalizeJson', () => {
  it.each(cases)('$name', ({ input, canonical }) => {
    expect(canonicalizeJson(JSON.parse(input))).toBe(canonical);
  });

  it('keeps a member called __proto__', () => {
    expect(canonicalizeJson(JSON.parse('{"__proto__":"x","a":1}'))).toBe('{"__proto__":"x","a":1}');
  });

  it.each([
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
