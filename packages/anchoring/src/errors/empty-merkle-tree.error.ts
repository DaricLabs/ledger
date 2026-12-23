import { AnchoringError } from './anchoring.error.js';

/** A Merkle tree needs at least one record. */
export class EmptyMerkleTreeError extends AnchoringError {
  readonly code = 'EMPTY_MERKLE_TREE';
}
