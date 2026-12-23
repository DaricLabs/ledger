import type { ISigner } from '../crypto/ports/signer.port.js';
import { Sha256Hasher } from '../crypto/adapters/sha256-hasher.adapter.js';
import { merkleRoot } from '../merkle/merkle-tree.js';
import {
  generateEd25519Key,
  generateMlDsaKey,
  keyEntry,
  keyRing,
  testAlgorithms,
} from '../testing/test-algorithms.js';
import { AnchorHeader } from './anchor-header.vo.js';
import { checkAnchorSignature, type ISignedAnchor } from './check-anchor-signature.js';

const algorithms = testAlgorithms();
const current = generateMlDsaKey('anchor-test-1');
const future = generateEd25519Key('anchor-test-2');
const keys = keyRing(keyEntry(current), keyEntry(future));

async function anchor(
  previous: ISignedAnchor | null,
  toSeq: bigint,
  hashAlgorithm: string,
  signer: ISigner,
): Promise<ISignedAnchor> {
  const header = AnchorHeader.create(
    {
      previous: previous?.header ?? null,
      organizationId: '01930000-0000-7000-8000-000000000001',
      ledgerId: '01930000-0000-7000-8000-000000000002',
      toSeq,
      root: merkleRoot([Uint8Array.of(Number(toSeq))], new Sha256Hasher()),
      hashAlgorithm,
      signatureAlgorithm: signer.algorithm,
      keyId: signer.keyId,
      signedAt: '2026-02-01T00:00:00.000000Z',
    },
    algorithms,
  );
  return { header, signature: await signer.sign(header.encode()) };
}

describe('a chain that changes algorithms', () => {
  it('stays verifiable from the first anchor to the last', async () => {
    const first = await anchor(null, 2n, 'sha-256', current.signer);
    const second = await anchor(first, 5n, 'test-sha-384', future.signer);
    const third = await anchor(second, 6n, 'sha-256', current.signer);

    let previous: AnchorHeader | null = null;
    for (const link of [first, second, third]) {
      expect(checkAnchorSignature(link, keys, algorithms)).toBe('VALID');
      link.header.assertContinues(previous, algorithms);
      previous = link.header;
    }
    // The link to the second anchor uses the second anchor's longer hash.
    expect(third.header.previousDigest).toHaveLength(48);
  });
});
