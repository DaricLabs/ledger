import type { ISignedAnchor } from '@ledger/anchoring';

/** An anchor as it was read from storage. Nothing in it is trusted before it is checked. */
export interface IStoredAnchor extends ISignedAnchor {
  /** The `anchor_digest` column, which the database compares the next anchor against. */
  readonly digest: Uint8Array;
}
