import type { IHasher } from '../crypto/ports/hasher.port.js';
import { EmptyMerkleTreeError } from '../errors/empty-merkle-tree.error.js';

/** Different prefixes, so that an inner node can never be passed off as a record. */
const LEAF_PREFIX = Uint8Array.of(0x00);
const NODE_PREFIX = Uint8Array.of(0x01);

/**
 * The Merkle tree hash of RFC 6962, section 2.1: one digest that changes if any
 * record changes, is added, is removed or moves.
 *
 * @throws {EmptyMerkleTreeError} If there are no records.
 */
export function merkleRoot(records: readonly Uint8Array[], hasher: IHasher): Uint8Array {
  if (records.length === 0) {
    throw new EmptyMerkleTreeError('A Merkle tree needs at least one record');
  }
  let level = records.map((record) => hasher.hash(LEAF_PREFIX, record));
  // Pairing neighbors level by level, and lifting a lone last hash unchanged,
  // builds the same tree as the recursive definition of the RFC.
  while (level.length > 1) {
    const parents: Uint8Array[] = [];
    for (let left = 0; left < level.length; left += 2) {
      const right = left + 1;
      parents.push(
        right < level.length ? hasher.hash(NODE_PREFIX, level[left], level[right]) : level[left],
      );
    }
    level = parents;
  }
  return level[0];
}
