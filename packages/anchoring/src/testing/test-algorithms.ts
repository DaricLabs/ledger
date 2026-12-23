/**
 * A second hash and signature algorithm, only for tests. They stand in for "the
 * next algorithm", to show that a chain can move to it.
 */
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { MlDsa65SignatureVerifier } from '../crypto/adapters/ml-dsa-65-signature-verifier.adapter.js';
import { MlDsa65Signer } from '../crypto/adapters/ml-dsa-65-signer.adapter.js';
import { Sha256Hasher } from '../crypto/adapters/sha256-hasher.adapter.js';
import { AlgorithmRegistry } from '../crypto/algorithm-registry.js';
import type { IHasher } from '../crypto/ports/hasher.port.js';
import type { ISignatureVerifier } from '../crypto/ports/signature-verifier.port.js';
import type { ISigner } from '../crypto/ports/signer.port.js';
import { PinnedKeyRing } from '../keys/pinned-key-ring.js';

class Sha384Hasher implements IHasher {
  readonly algorithm = 'test-sha-384';

  hash(...chunks: Uint8Array[]): Uint8Array {
    return createHash('sha384').update(Buffer.concat(chunks)).digest();
  }
}

class Ed25519SignatureVerifier implements ISignatureVerifier {
  readonly algorithm = 'test-ed25519';

  assertPublicKey(publicKeyPem: string): void {
    createPublicKey(publicKeyPem);
  }

  verify(message: Uint8Array, signature: Uint8Array, publicKeyPem: string): boolean {
    return verify(null, message, publicKeyPem, signature);
  }
}

export interface ITestKey {
  signer: ISigner;
  publicKey: string;
  privateKey: string;
}

export function generateMlDsaKey(keyId: string): ITestKey {
  const { publicKey, privateKey } = generateKeyPairSync('ml-dsa-65', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { signer: MlDsa65Signer.fromPem(keyId, privateKey), publicKey, privateKey };
}

export function generateEd25519Key(keyId: string): ITestKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const signer: ISigner = {
    keyId,
    algorithm: 'test-ed25519',
    sign: (message) => Promise.resolve(sign(null, message, privateKey)),
  };
  return { signer, publicKey, privateKey };
}

export function testAlgorithms(): AlgorithmRegistry {
  return AlgorithmRegistry.create({
    hashers: [new Sha256Hasher(), new Sha384Hasher()],
    signatureVerifiers: [new MlDsa65SignatureVerifier(), new Ed25519SignatureVerifier()],
  });
}

/** An entry of the key file for a test key, valid from 2026 with no end. */
export function keyEntry(key: ITestKey, overrides: object = {}): object {
  return {
    keyId: key.signer.keyId,
    algorithm: key.signer.algorithm,
    publicKey: key.publicKey,
    validFrom: '2026-01-01T00:00:00.000000Z',
    validUntil: null,
    revokedAt: null,
    ...overrides,
  };
}

export function keyFile(...keys: object[]): string {
  return JSON.stringify({ version: 1, keys });
}

export function keyRing(...keys: object[]): PinnedKeyRing {
  return PinnedKeyRing.parse(keyFile(...keys), testAlgorithms());
}
