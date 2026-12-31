import { generateKeyPairSync } from 'node:crypto';
import {
  AlgorithmRegistry,
  AnchorHeader,
  ML_DSA_65,
  MlDsa65Signer,
  PinnedKeyRing,
  toUtcTimestamp,
  type ISignAnchorRequest,
  type ISignedAnchor,
} from '@ledger/anchoring';

export const algorithms = AlgorithmRegistry.standard();

export interface ITestKey {
  readonly signer: MlDsa65Signer;
  readonly publicKey: string;
}

export function makeKey(keyId = 'anchor-test'): ITestKey {
  const { publicKey, privateKey } = generateKeyPairSync(ML_DSA_65, {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { signer: MlDsa65Signer.fromPem(keyId, privateKey), publicKey };
}

/** A pinned key ring that trusts `keys` from 2026 on. */
export function ringOf(keys: readonly ITestKey[], overrides: object = {}): PinnedKeyRing {
  const entries = keys.map(({ signer, publicKey }) => ({
    keyId: signer.keyId,
    algorithm: signer.algorithm,
    publicKey,
    validFrom: '2026-01-01T00:00:00.000000Z',
    validUntil: null,
    revokedAt: null,
    ...overrides,
  }));
  return PinnedKeyRing.parse(JSON.stringify({ version: 1, keys: entries }), algorithms);
}

/** Signs what was asked, as the anchor signer does, without its own checks. */
export async function signAsAsked(
  { signer }: ITestKey,
  request: ISignAnchorRequest,
): Promise<ISignedAnchor> {
  const header = AnchorHeader.create(
    {
      previous: request.previous?.header ?? null,
      organizationId: request.organizationId,
      ledgerId: request.ledgerId,
      toSeq: request.toSeq,
      root: request.root,
      hashAlgorithm: request.hashAlgorithm,
      signatureAlgorithm: signer.algorithm,
      keyId: signer.keyId,
      signedAt: toUtcTimestamp(new Date()),
    },
    algorithms,
  );
  return { header, signature: await signer.sign(header.encode()) };
}
