import { generateKeyPairSync } from 'node:crypto';
import {
  AlgorithmRegistry,
  BrokenAnchorChainError,
  checkAnchorSignature,
  InvalidAnchorHeaderError,
  MlDsa65Signer,
  PinnedKeyRing,
  SignerSelfTestError,
  UnsupportedAlgorithmError,
  type ISignAnchorRequest,
  type ISignedAnchor,
  type ISigner,
} from '@ledger/anchoring';
import { PreviousAnchorRefusedError } from '../../domain/errors/previous-anchor-refused.error.js';
import { SigningKeyNotActiveError } from '../../domain/errors/signing-key-not-active.error.js';
import { SignAnchorUseCase } from './sign-anchor.use-case.js';

const algorithms = AlgorithmRegistry.standard();

function generateKey(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ml-dsa-65', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { signer: MlDsa65Signer.fromPem(keyId, privateKey), publicKey };
}

type Key = ReturnType<typeof generateKey>;

function ring(...keys: [Key, object?][]): PinnedKeyRing {
  return PinnedKeyRing.parse(
    JSON.stringify({
      version: 1,
      keys: keys.map(([key, window]) => ({
        keyId: key.signer.keyId,
        algorithm: key.signer.algorithm,
        publicKey: key.publicKey,
        validFrom: '2026-01-01T00:00:00.000000Z',
        validUntil: null,
        revokedAt: null,
        ...window,
      })),
    }),
    algorithms,
  );
}

const oldKey = generateKey('anchor-test-1');
const newKey = generateKey('anchor-test-2');
const NOW = new Date('2026-03-01T12:00:00.123Z');

const genesis: ISignAnchorRequest = {
  organizationId: '01930000-0000-7000-8000-000000000001',
  ledgerId: '01930000-0000-7000-8000-000000000002',
  toSeq: 2n,
  root: new Uint8Array(32).fill(1),
  hashAlgorithm: 'sha-256',
  previous: null,
};

function useCase(
  keys = ring([oldKey]),
  signer: ISigner = oldKey.signer,
  now: Date = NOW,
): SignAnchorUseCase {
  return new SignAnchorUseCase(signer, keys, algorithms, () => now);
}

function after(previous: ISignedAnchor): ISignAnchorRequest {
  return { ...genesis, toSeq: previous.header.toSeq + 3n, previous };
}

describe('SignAnchorUseCase', () => {
  it('signs the first anchor with its own key and clock', async () => {
    const anchor = await useCase().execute(genesis);

    expect(anchor.header).toMatchObject({
      fromSeq: 1n,
      toSeq: 2n,
      keyId: 'anchor-test-1',
      signatureAlgorithm: 'ml-dsa-65',
      signedAt: '2026-03-01T12:00:00.123000Z',
      previousDigest: null,
    });
    expect(checkAnchorSignature(anchor, ring([oldKey]), algorithms)).toBe('VALID');
  });

  it('links the next anchor to the previous one', async () => {
    const first = await useCase().execute(genesis);
    const second = await useCase().execute(after(first));

    expect(second.header.fromSeq).toBe(3n);
    // The hasher returns a `Buffer`; the header keeps a plain array.
    expect(second.header.previousDigest).toEqual(Uint8Array.from(first.header.digest(algorithms)));
  });

  it('continues a chain across a key rotation', async () => {
    const first = await useCase().execute(genesis);
    const rotated = ring([oldKey, { validUntil: '2026-03-02T00:00:00.000000Z' }], [newKey]);
    const later = new Date('2026-04-01T00:00:00.000Z');

    const second = await useCase(rotated, newKey.signer, later).execute(after(first));

    expect(second.header.keyId).toBe('anchor-test-2');
  });

  it('refuses a previous anchor that was changed after signing', async () => {
    const first = await useCase().execute(genesis);
    const forged = { ...first, signature: Uint8Array.from(first.signature).fill(0, 0, 32) };

    await expect(useCase().execute(after(forged))).rejects.toThrow(PreviousAnchorRefusedError);
  });

  it.each<[string, PinnedKeyRing]>([
    ['KEY_UNKNOWN', ring([newKey])],
    ['KEY_REVOKED', ring([oldKey, { revokedAt: '2026-04-01T00:00:00.000000Z' }], [newKey])],
    ['KEY_EXPIRED', ring([oldKey, { validUntil: '2026-02-01T00:00:00.000000Z' }], [newKey])],
  ])('refuses a previous anchor whose key is %s', async (status, keys) => {
    const first = await useCase().execute(genesis);

    await expect(useCase(keys, newKey.signer).execute(after(first))).rejects.toMatchObject({
      status,
    });
  });

  it.each<[string, object]>([
    ['not valid yet', { validFrom: '2026-03-02T00:00:00.000000Z' }],
    ['expired', { validUntil: '2026-03-01T00:00:00.000000Z' }],
    ['revoked', { revokedAt: '2026-02-01T00:00:00.000000Z' }],
  ])('does not sign when its own key is %s', async (_name, window) => {
    await expect(useCase(ring([oldKey, window])).execute(genesis)).rejects.toThrow(
      SigningKeyNotActiveError,
    );
  });

  it('refuses the previous anchor of another ledger', async () => {
    const first = await useCase().execute(genesis);
    const ledgerId = '01930000-0000-7000-8000-0000000000ff';

    await expect(useCase().execute({ ...after(first), ledgerId })).rejects.toThrow(
      BrokenAnchorChainError,
    );
  });

  it('refuses a range with no new entries', async () => {
    const first = await useCase().execute(genesis);

    await expect(useCase().execute({ ...after(first), toSeq: 2n })).rejects.toThrow(
      InvalidAnchorHeaderError,
    );
  });

  it('refuses a hash algorithm it does not know', async () => {
    await expect(useCase().execute({ ...genesis, hashAlgorithm: 'md5' })).rejects.toThrow(
      UnsupportedAlgorithmError,
    );
  });

  it('never returns a signature that does not verify', async () => {
    const faulty: ISigner = {
      keyId: oldKey.signer.keyId,
      algorithm: oldKey.signer.algorithm,
      sign: () => Promise.resolve(new Uint8Array(3309)),
    };

    await expect(useCase(ring([oldKey]), faulty).execute(genesis)).rejects.toThrow(
      SignerSelfTestError,
    );
  });
});
