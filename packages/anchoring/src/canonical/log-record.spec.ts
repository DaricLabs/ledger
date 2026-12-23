import { Sha256Hasher } from '../crypto/adapters/sha256-hasher.adapter.js';
import { CanonicalizationError } from '../errors/canonicalization.error.js';
import { merkleRoot } from '../merkle/merkle-tree.js';
import { readVector, toHex } from '../testing/vectors.js';
import { encodeLogRecord, type ILogRecord } from './log-record.js';

const vectors = readVector<{
  cases: { name: string; record: ILogRecord; canonical: string; leafHashSha256: string }[];
  rejected: { name: string; record: ILogRecord }[];
}>('log-record.json');

describe('encodeLogRecord', () => {
  it.each(vectors.cases)('encodes: $name', ({ record, canonical, leafHashSha256 }) => {
    const bytes = encodeLogRecord(record);

    expect(new TextDecoder().decode(bytes)).toBe(canonical);
    expect(toHex(merkleRoot([bytes], new Sha256Hasher()))).toBe(leafHashSha256);
  });

  it.each(vectors.rejected)('refuses: $name', ({ record }) => {
    expect(() => encodeLogRecord(record)).toThrow(CanonicalizationError);
  });

  it('does not depend on how the database spaced or ordered the payload', () => {
    const [{ record }] = vectors.cases;

    expect(encodeLogRecord({ ...record, payloadJson: '{"b":1,"a":2}' })).toEqual(
      encodeLogRecord({ ...record, payloadJson: '{ "a": 2, "b": 1 }' }),
    );
  });

  it('does not put client data into the error', () => {
    const [{ record }] = vectors.cases;

    expect(() => encodeLogRecord({ ...record, payloadJson: '{"secret-value"' })).toThrow(
      /^payload is not valid JSON$/,
    );
  });
});
