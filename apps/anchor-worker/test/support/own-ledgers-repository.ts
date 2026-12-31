import type { ILogRecord, ISignedAnchor } from '@ledger/anchoring';
import type {
  IAnchorRepository,
  IUnanchoredPage,
} from '../../src/anchoring/application/ports/anchor-repository.port.js';
import type { IStoredAnchor } from '../../src/anchoring/domain/types/stored-anchor.type.js';
import type { ILedgerRef } from '../../src/anchoring/domain/types/unanchored-ledger.type.js';

/**
 * Wraps the real repository so the worker under test only sees its own
 * ledgers. The test database is shared, and the worker would otherwise anchor
 * the ledgers that other tests are checking.
 */
export class OwnLedgersRepository implements IAnchorRepository {
  constructor(
    private readonly inner: IAnchorRepository,
    private readonly ledgerIds: ReadonlySet<string>,
  ) {}

  async findUnanchored(after: ILedgerRef | null, pageSize: number): Promise<IUnanchoredPage> {
    const page = await this.inner.findUnanchored(after, pageSize);
    return {
      ...page,
      ledgers: page.ledgers.filter(({ ledgerId }) => this.ledgerIds.has(ledgerId)),
    };
  }

  findLatestAnchor(ledger: ILedgerRef): Promise<IStoredAnchor | null> {
    return this.inner.findLatestAnchor(ledger);
  }

  findLogRecords(ledger: ILedgerRef, fromSeq: bigint, toSeq: bigint): Promise<ILogRecord[]> {
    return this.inner.findLogRecords(ledger, fromSeq, toSeq);
  }

  save(anchor: ISignedAnchor, digest: Uint8Array): Promise<'saved' | 'superseded'> {
    return this.inner.save(anchor, digest);
  }
}
