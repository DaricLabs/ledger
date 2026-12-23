import {
  generateEd25519Key,
  generateMlDsaKey,
  keyEntry,
  keyRing,
  testAlgorithms,
  type ITestKey,
} from '../testing/test-algorithms.js';
import { readVector, toHeaderFields, type IHeaderVector } from '../testing/vectors.js';
import { AnchorHeader } from './anchor-header.vo.js';
import { checkAnchorSignature, type ISignedAnchor } from './check-anchor-signature.js';

const algorithms = testAlgorithms();
const key = generateMlDsaKey('anchor-test-1');
const { anchors } = readVector<{ anchors: { header: IHeaderVector }[] }>('anchor-chain.json');
const header = AnchorHeader.reconstitute(toHeaderFields(anchors[0].header));

async function signed(target: AnchorHeader, by: ITestKey): Promise<ISignedAnchor> {
  return { header: target, signature: await by.signer.sign(target.encode()) };
}

describe('checkAnchorSignature', () => {
  it('accepts the stored signature of the shared vector', () => {
    const vector = readVector<{ keyFile: object; header: IHeaderVector; signatureBase64: string }>(
      'signed-anchor.json',
    );
    const anchor = {
      header: AnchorHeader.reconstitute(toHeaderFields(vector.header)),
      signature: Buffer.from(vector.signatureBase64, 'base64'),
    };
    const keys = keyRing(...(vector.keyFile as { keys: object[] }).keys);

    expect(checkAnchorSignature(anchor, keys, algorithms)).toBe('VALID');
  });

  it('reports a header changed after signing', async () => {
    const { signature } = await signed(header, key);
    const changed = AnchorHeader.reconstitute({
      ...toHeaderFields(anchors[0].header),
      toSeq: 9n,
    });

    const status = checkAnchorSignature(
      { header: changed, signature },
      keyRing(keyEntry(key)),
      algorithms,
    );

    expect(status).toBe('SIGNATURE_INVALID');
  });

  it('reports a truncated signature', async () => {
    const { signature } = await signed(header, key);
    const anchor = { header, signature: signature.subarray(1) };

    expect(checkAnchorSignature(anchor, keyRing(keyEntry(key)), algorithms)).toBe(
      'SIGNATURE_INVALID',
    );
  });

  it('reports a key that is not pinned', async () => {
    const other = generateMlDsaKey('anchor-test-2');

    expect(
      checkAnchorSignature(await signed(header, key), keyRing(keyEntry(other)), algorithms),
    ).toBe('KEY_UNKNOWN');
  });

  it('never lets the header choose the algorithm of a key', async () => {
    const ed25519 = generateEd25519Key('anchor-test-1');

    expect(
      checkAnchorSignature(await signed(header, key), keyRing(keyEntry(ed25519)), algorithms),
    ).toBe('ALGORITHM_MISMATCH');
  });

  it.each<[string, object]>([
    ['KEY_REVOKED', { revokedAt: '2027-01-01T00:00:00.000000Z' }],
    ['KEY_NOT_YET_VALID', { validFrom: '2026-02-01T00:00:00.000001Z' }],
    ['KEY_EXPIRED', { validUntil: '2026-02-01T00:00:00.000000Z' }],
  ])('reports %s', async (expected, window) => {
    const keys = keyRing(keyEntry(key, window));

    expect(checkAnchorSignature(await signed(header, key), keys, algorithms)).toBe(expected);
  });
});
