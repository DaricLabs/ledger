import { createHash } from 'node:crypto';
import { SHA_256 } from '../algorithm.constant.js';
import type { IHasher } from '../ports/hasher.port.js';

export class Sha256Hasher implements IHasher {
  readonly algorithm = SHA_256;

  hash(...chunks: Uint8Array[]): Uint8Array {
    const hash = createHash('sha256');
    for (const chunk of chunks) {
      hash.update(chunk);
    }
    return hash.digest();
  }
}
