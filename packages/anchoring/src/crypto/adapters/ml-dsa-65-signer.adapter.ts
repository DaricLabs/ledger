import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { KEY_ID_PATTERN } from '../../canonical/formats.js';
import { InvalidSigningKeyError } from '../../errors/invalid-signing-key.error.js';
import { ML_DSA_65 } from '../algorithm.constant.js';
import type { ISigner } from '../ports/signer.port.js';

/**
 * ML-DSA-65 (FIPS 204, post-quantum) with a private key held in this process.
 * Signatures are randomized, so signing the same bytes twice gives two
 * different signatures, and both verify.
 */
export class MlDsa65Signer implements ISigner {
  readonly algorithm = ML_DSA_65;

  /** A `#` field: not reachable from outside, and left out of JSON and logs. */
  readonly #privateKey: KeyObject;

  private constructor(
    readonly keyId: string,
    privateKey: KeyObject,
  ) {
    this.#privateKey = privateKey;
  }

  /** @throws {InvalidSigningKeyError} If this is not an ML-DSA-65 private key in PEM. */
  static fromPem(keyId: string, privateKeyPem: string): MlDsa65Signer {
    if (!KEY_ID_PATTERN.test(keyId)) {
      throw new InvalidSigningKeyError('The key id has a wrong format');
    }
    let privateKey: KeyObject;
    try {
      privateKey = createPrivateKey(privateKeyPem);
    } catch {
      // No `cause`: an error about a key must not carry parts of it into logs.
      throw new InvalidSigningKeyError('The private key cannot be read');
    }
    if (privateKey.asymmetricKeyType !== ML_DSA_65) {
      throw new InvalidSigningKeyError('The private key is not an ML-DSA-65 key');
    }
    return new MlDsa65Signer(keyId, privateKey);
  }

  sign(message: Uint8Array): Promise<Uint8Array> {
    // The callback form signs on the thread pool, not on the event loop.
    return new Promise((resolve, reject) => {
      sign(null, message, this.#privateKey, (error, signature) => {
        if (error) {
          reject(error);
        } else {
          resolve(signature);
        }
      });
    });
  }
}
