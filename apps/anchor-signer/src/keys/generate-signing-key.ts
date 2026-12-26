import { generateKeyPairSync } from 'node:crypto';
import {
  AlgorithmRegistry,
  assertSignerMatchesPinnedKey,
  ML_DSA_65,
  MlDsa65Signer,
  PinnedKeyRing,
} from '@ledger/anchoring';

export interface IGeneratedSigningKey {
  readonly privateKeyPem: string;
  /** A complete pinned key file with this one public key. */
  readonly pinnedKeyFile: string;
}

/**
 * A new ML-DSA-65 key pair, checked the same way the signer checks it at
 * start-up, so a bad key id or time fails here and not at deployment.
 */
export async function generateSigningKey(
  keyId: string,
  validFrom: string,
): Promise<IGeneratedSigningKey> {
  const { publicKey, privateKey } = generateKeyPairSync(ML_DSA_65, {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const entry = {
    keyId,
    algorithm: ML_DSA_65,
    publicKey,
    validFrom,
    validUntil: null,
    revokedAt: null,
  };
  const pinnedKeyFile = `${JSON.stringify({ version: 1, keys: [entry] }, null, 2)}\n`;

  const algorithms = AlgorithmRegistry.standard();
  await assertSignerMatchesPinnedKey(
    MlDsa65Signer.fromPem(keyId, privateKey),
    PinnedKeyRing.parse(pinnedKeyFile, algorithms),
    algorithms,
  );
  return { privateKeyPem: privateKey, pinnedKeyFile };
}
