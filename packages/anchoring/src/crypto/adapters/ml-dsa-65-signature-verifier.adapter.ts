import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { InvalidPinnedKeysError } from '../../errors/invalid-pinned-keys.error.js';
import { ML_DSA_65 } from '../algorithm.constant.js';
import type { ISignatureVerifier } from '../ports/signature-verifier.port.js';

export class MlDsa65SignatureVerifier implements ISignatureVerifier {
  readonly algorithm = ML_DSA_65;

  assertPublicKey(publicKeyPem: string): void {
    parsePublicKey(publicKeyPem);
  }

  verify(message: Uint8Array, signature: Uint8Array, publicKeyPem: string): boolean {
    return verify(null, message, parsePublicKey(publicKeyPem), signature);
  }
}

function parsePublicKey(pem: string): KeyObject {
  // `createPublicKey` also takes a private key and derives the public half, so
  // the label is checked first: a private key must never end up in a key file.
  if (!pem.startsWith('-----BEGIN PUBLIC KEY-----')) {
    throw new InvalidPinnedKeysError('A public key must be an SPKI PEM text');
  }
  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey(pem);
  } catch (error) {
    throw new InvalidPinnedKeysError('A public key cannot be read', { cause: error });
  }
  if (publicKey.asymmetricKeyType !== ML_DSA_65) {
    throw new InvalidPinnedKeysError('A public key is not an ML-DSA-65 key');
  }
  return publicKey;
}
