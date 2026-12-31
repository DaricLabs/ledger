/** Names one ledger. The organization is its tenant. */
export interface ILedgerRef {
  readonly organizationId: string;
  readonly ledgerId: string;
}

/** A ledger with journal entries that no anchor covers yet. */
export interface IUnanchoredLedger extends ILedgerRef {
  /** Last `seq` that an anchor covers, 0 when the ledger has no anchor. */
  readonly anchoredSeq: bigint;
  /** Last `seq` of the journal. */
  readonly lastSeq: bigint;
  /**
   * How long the oldest unanchored entry has waited, by the database clock.
   * `null` when that entry is missing, which means it was removed.
   */
  readonly waitingMs: number | null;
}
