import type { ILogRecord, ISignedAnchor } from '@ledger/anchoring';
import type { IStoredAnchor } from '../../domain/types/stored-anchor.type.js';
import type { ILedgerRef, IUnanchoredLedger } from '../../domain/types/unanchored-ledger.type.js';

export interface IUnanchoredPage {
  /** The ledgers of this page that have unanchored entries. */
  readonly ledgers: readonly IUnanchoredLedger[];
  /** Where the next page starts, `null` after the last one. */
  readonly next: ILedgerRef | null;
}

/** The journal and the anchors of every tenant. */
export interface IAnchorRepository {
  /**
   * Looks at one page of all ledgers, deleted ones included.
   *
   * @param after The `next` of the page before, `null` to start.
   * @param pageSize How many ledgers to look at, not how many to return.
   */
  findUnanchored(after: ILedgerRef | null, pageSize: number): Promise<IUnanchoredPage>;

  /**
   * @returns The newest anchor of the ledger, or `null` when it has none.
   * @throws {InvalidAnchorHeaderError} If the stored anchor is malformed.
   */
  findLatestAnchor(ledger: ILedgerRef): Promise<IStoredAnchor | null>;

  /** The entries from `fromSeq` to `toSeq` that exist, in order, every value as text. */
  findLogRecords(ledger: ILedgerRef, fromSeq: bigint, toSeq: bigint): Promise<ILogRecord[]>;

  /**
   * @returns `superseded` when another writer had already stored an anchor at
   *   the same first entry.
   */
  save(anchor: ISignedAnchor, digest: Uint8Array): Promise<'saved' | 'superseded'>;
}

/** Nest DI token for {@link IAnchorRepository}. */
export const ANCHOR_REPOSITORY = Symbol('ANCHOR_REPOSITORY');
