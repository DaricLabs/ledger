import { AlgorithmRegistry } from '../crypto/algorithm-registry.js';
import { BrokenAnchorChainError } from '../errors/broken-anchor-chain.error.js';
import { InvalidAnchorHeaderError } from '../errors/invalid-anchor-header.error.js';
import { UnsupportedAlgorithmError } from '../errors/unsupported-algorithm.error.js';
import { readVector, toHeaderFields, toHex, type IHeaderVector } from '../testing/vectors.js';
import { AnchorHeader, type INewAnchorHeader } from './anchor-header.vo.js';

const { anchors } = readVector<{
  anchors: { header: IHeaderVector; canonical: string; digestSha256: string }[];
}>('anchor-chain.json');

const algorithms = AlgorithmRegistry.standard();
const [first, second] = anchors.map(({ header }) =>
  AnchorHeader.reconstitute(toHeaderFields(header)),
);

const next: INewAnchorHeader = {
  previous: first,
  organizationId: first.organizationId,
  ledgerId: first.ledgerId,
  toSeq: 3n,
  root: second.root,
  hashAlgorithm: 'sha-256',
  signatureAlgorithm: 'ml-dsa-65',
  keyId: 'anchor-test-1',
  signedAt: second.signedAt,
};

describe('AnchorHeader', () => {
  it.each(anchors)(
    'encodes and hashes the anchor ending at $header.toSeq',
    ({ header, canonical, digestSha256 }) => {
      const anchor = AnchorHeader.reconstitute(toHeaderFields(header));

      expect(new TextDecoder().decode(anchor.encode())).toBe(canonical);
      expect(toHex(anchor.digest(algorithms))).toBe(digestSha256);
    },
  );

  it('derives the range and the link from the previous anchor', () => {
    expect(AnchorHeader.create(next, algorithms).encode()).toEqual(second.encode());
  });

  it('starts a chain at seq 1 with no previous digest', () => {
    const genesis = AnchorHeader.create({ ...next, previous: null }, algorithms);

    expect(genesis.fromSeq).toBe(1n);
    expect(genesis.previousDigest).toBeNull();
  });

  it('refuses to continue the chain of another ledger', () => {
    const ledgerId = '01930000-0000-7000-8000-0000000000ff';

    expect(() => AnchorHeader.create({ ...next, ledgerId }, algorithms)).toThrow(
      BrokenAnchorChainError,
    );
  });

  it('refuses a root that its hash algorithm cannot have made', () => {
    const root = new Uint8Array(48);

    expect(() => AnchorHeader.create({ ...next, root }, algorithms)).toThrow(
      InvalidAnchorHeaderError,
    );
  });

  it('refuses an empty range', () => {
    expect(() => AnchorHeader.create({ ...next, toSeq: first.toSeq }, algorithms)).toThrow(
      InvalidAnchorHeaderError,
    );
  });

  it('refuses an algorithm it cannot verify', () => {
    expect(() => AnchorHeader.create({ ...next, hashAlgorithm: 'md5' }, algorithms)).toThrow(
      UnsupportedAlgorithmError,
    );
  });

  it.each<[string, Partial<IHeaderVector>]>([
    ['another scheme version', { schemeVersion: 2 }],
    ['a key id with a space', { keyId: 'a b' }],
    ['an uppercase ledger id', { ledgerId: 'A1930000-0000-7000-8000-000000000002' }],
    ['a range that ends before it starts', { toSeq: '2' }],
    ['no previous digest after seq 1', { previousDigest: null }],
    ['a short root', { root: 'ab' }],
    ['a time with milliseconds', { signedAt: '2026-02-01T00:00:00.000Z' }],
  ])('refuses %s', (_name, change) => {
    const fields = toHeaderFields({ ...anchors[1].header, ...change });

    expect(() => AnchorHeader.reconstitute(fields)).toThrow(InvalidAnchorHeaderError);
  });

  it('detects a gap, a wrong link and a missing start', () => {
    const gap = AnchorHeader.reconstitute({
      ...toHeaderFields(anchors[1].header),
      fromSeq: 4n,
      toSeq: 4n,
    });
    const wrongLink = AnchorHeader.reconstitute({
      ...toHeaderFields(anchors[1].header),
      previousDigest: new Uint8Array(32),
    });

    expect(() => gap.assertContinues(first, algorithms)).toThrow(BrokenAnchorChainError);
    expect(() => wrongLink.assertContinues(first, algorithms)).toThrow(BrokenAnchorChainError);
    expect(() => second.assertContinues(null, algorithms)).toThrow(BrokenAnchorChainError);
  });

  it('cannot be changed through the bytes it hands out', () => {
    const before = second.encode();

    second.root.fill(0);
    second.previousDigest?.fill(0);

    expect(second.encode()).toEqual(before);
  });
});
