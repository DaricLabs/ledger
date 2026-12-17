import type { LedgerDatabase } from '@ledger/database/storage';
import type {
  IOutboxBacklog,
  IOutboxEventRepository,
  IScheduledRetry,
} from '../../src/relay/application/ports/outbox-event-repository.port.js';
import type { IRelayEvent } from '../../src/relay/domain/types/relay-event.type.js';
import { findAllDue } from './outbox-fixtures.js';

/**
 * Wraps the real repository so a test only touches the events of its own
 * ledgers. The test database is shared, and the relay would otherwise also
 * publish (and mark) the events that other tests are checking.
 */
export class OwnLedgersRepository implements IOutboxEventRepository {
  constructor(
    private readonly inner: IOutboxEventRepository,
    private readonly db: LedgerDatabase,
    private readonly ledgerIds: readonly string[],
  ) {}

  async findDue(limit: number): Promise<IRelayEvent[]> {
    const due = await findAllDue(this.inner, this.db);
    return due.filter((event) => this.ledgerIds.includes(event.ledgerId)).slice(0, limit);
  }

  markPublished(ids: readonly string[]): Promise<void> {
    return this.inner.markPublished(ids);
  }

  recordFailedAttempts(retries: readonly IScheduledRetry[], error: string): Promise<void> {
    return this.inner.recordFailedAttempts(retries, error);
  }

  markPoisoned(id: string, error: string): Promise<void> {
    return this.inner.markPoisoned(id, error);
  }

  deletePublished(olderThanMs: number, limit: number): Promise<number> {
    return this.inner.deletePublished(olderThanMs, limit);
  }

  measureBacklog(): Promise<IOutboxBacklog> {
    return this.inner.measureBacklog();
  }
}
