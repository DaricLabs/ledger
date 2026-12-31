import type { IUnanchoredLedger } from '../types/unanchored-ledger.type.js';

export interface IBatchSettings {
  /** The most entries of one anchor. A ledger with this many waiting is anchored at once. */
  readonly batchSize: number;
  /** The longest that fewer entries than that wait before they are anchored. */
  readonly maxDelayMs: number;
}

/**
 * Should this ledger be anchored now? A full batch or an old enough entry,
 * whichever comes first: a busy ledger gets full batches, and a quiet one is
 * still protected within `maxDelayMs`.
 */
export function isAnchorDue(ledger: IUnanchoredLedger, settings: IBatchSettings): boolean {
  return (
    // The next entry is missing: anchoring it now is how that gets reported.
    ledger.waitingMs === null ||
    ledger.waitingMs >= settings.maxDelayMs ||
    ledger.lastSeq - ledger.anchoredSeq >= BigInt(settings.batchSize)
  );
}
