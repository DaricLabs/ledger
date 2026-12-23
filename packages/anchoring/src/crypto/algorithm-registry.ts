import { UnsupportedAlgorithmError } from '../errors/unsupported-algorithm.error.js';
import { MlDsa65SignatureVerifier } from './adapters/ml-dsa-65-signature-verifier.adapter.js';
import { Sha256Hasher } from './adapters/sha256-hasher.adapter.js';
import type { IHasher } from './ports/hasher.port.js';
import type { ISignatureVerifier } from './ports/signature-verifier.port.js';

/**
 * Finds the implementation of an algorithm by the name an anchor carries. A
 * chain may mix algorithms: each anchor is checked with the ones it names.
 */
export class AlgorithmRegistry {
  private constructor(
    private readonly hashers: ReadonlyMap<string, IHasher>,
    private readonly signatureVerifiers: ReadonlyMap<string, ISignatureVerifier>,
  ) {}

  static create(algorithms: {
    hashers: readonly IHasher[];
    signatureVerifiers: readonly ISignatureVerifier[];
  }): AlgorithmRegistry {
    return new AlgorithmRegistry(
      new Map(algorithms.hashers.map((hasher) => [hasher.algorithm, hasher])),
      new Map(algorithms.signatureVerifiers.map((verifier) => [verifier.algorithm, verifier])),
    );
  }

  /** Every algorithm that real anchors use. Only ever add to it. */
  static standard(): AlgorithmRegistry {
    return AlgorithmRegistry.create({
      hashers: [new Sha256Hasher()],
      signatureVerifiers: [new MlDsa65SignatureVerifier()],
    });
  }

  /** @throws {UnsupportedAlgorithmError} */
  hasher(algorithm: string): IHasher {
    const hasher = this.hashers.get(algorithm);
    if (!hasher) {
      throw new UnsupportedAlgorithmError(`Unsupported hash algorithm "${algorithm}"`);
    }
    return hasher;
  }

  /** @throws {UnsupportedAlgorithmError} */
  signatureVerifier(algorithm: string): ISignatureVerifier {
    const verifier = this.signatureVerifiers.get(algorithm);
    if (!verifier) {
      throw new UnsupportedAlgorithmError(`Unsupported signature algorithm "${algorithm}"`);
    }
    return verifier;
  }
}
