import type { IHasher } from '../crypto/ports/hasher.port.js';
import { EmptyMerkleTreeError } from '../errors/empty-merkle-tree.error.js';

/** Different prefixes, so that an inner node can never be passed off as a record. */
const LEAF_PREFIX = Uint8Array.of(0x00);
const NODE_PREFIX = Uint8Array.of(0x01);

/** The hash of one record in the tree. */
export function merkleLeaf(record: Uint8Array, hasher: IHasher): Uint8Array {
  return hasher.hash(LEAF_PREFIX, record);
}

/**
 * The Merkle tree hash of RFC 6962, section 2.1: one digest that changes if any
 * record changes, is added, is removed or moves.
 *
 * @throws {EmptyMerkleTreeError} If there are no records.
 */
export function merkleRoot(records: readonly Uint8Array[], hasher: IHasher): Uint8Array {
  return merkleRootOfLeaves(
    records.map((record) => merkleLeaf(record, hasher)),
    hasher,
  );
}

/**
 * The same root, from the `merkleLeaf` hashes of the records in order. A caller
 * that reads records in parts keeps only these, not the records.
 *
 * @throws {EmptyMerkleTreeError} If there are no leaves.
 */
export function merkleRootOfLeaves(leaves: readonly Uint8Array[], hasher: IHasher): Uint8Array {
  if (leaves.length === 0) {
    throw new EmptyMerkleTreeError('A Merkle tree needs at least one record');
  }
  let level = leaves;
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
