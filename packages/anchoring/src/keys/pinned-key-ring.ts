import { readFile } from 'node:fs/promises';
import type { AlgorithmRegistry } from '../crypto/algorithm-registry.js';
import { InvalidPinnedKeysError } from '../errors/invalid-pinned-keys.error.js';
import { hasExactMembers } from '../canonical/json-members.js';
import { PinnedKey } from './pinned-key.vo.js';

const FILE_VERSION = 1;

/**
 * The public keys from the pinned key file. The file ships with the program and
 * never comes from the database, so whoever can write the database cannot also
 * choose which signatures are trusted.
 */
export class PinnedKeyRing {
  private constructor(private readonly keys: ReadonlyMap<string, PinnedKey>) {}

  /**
   * Reads the file text and checks all of it, so a bad key stops the start-up
   * instead of failing later.
   *
   * @throws {InvalidPinnedKeysError}
   * @throws {UnsupportedAlgorithmError}
   */
  static parse(text: string, algorithms: AlgorithmRegistry): PinnedKeyRing {
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch (error) {
      throw new InvalidPinnedKeysError('The key file is not valid JSON', { cause: error });
    }
    if (!hasExactMembers(document, ['version', 'keys'])) {
      throw new InvalidPinnedKeysError('The key file must have exactly: version, keys');
    }
    const { version, keys } = document;
    if (version !== FILE_VERSION || !Array.isArray(keys) || keys.length === 0) {
      throw new InvalidPinnedKeysError(`The key file must be version ${FILE_VERSION} with keys`);
    }

    const byId = new Map<string, PinnedKey>();
    for (const entry of keys) {
      const key = PinnedKey.reconstitute(entry);
      if (byId.has(key.keyId)) {
        throw new InvalidPinnedKeysError(`Key "${key.keyId}" is listed twice`);
      }
      algorithms.signatureVerifier(key.algorithm).assertPublicKey(key.publicKey);
      byId.set(key.keyId, key);
    }
    return new PinnedKeyRing(byId);
  }

  static async load(path: string, algorithms: AlgorithmRegistry): Promise<PinnedKeyRing> {
    return PinnedKeyRing.parse(await readFile(path, 'utf8'), algorithms);
  }

  find(keyId: string): PinnedKey | undefined {
    return this.keys.get(keyId);
  }
}
