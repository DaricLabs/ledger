import { createDb, type LedgerDatabase } from '@ledger/database/storage';
import {
  createSeedDb,
  findAllDue,
  seedEvent,
  seedLedger,
  type ISeededLedger,
} from '../../../../test/support/outbox-fixtures.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';
import { KyselyOutboxEventRepository } from '../../infrastructure/repositories/kysely-outbox-event.repository.js';
import type { IEventPublisher } from '../ports/event-publisher.port.js';
import type { IOutboxEventRepository } from '../ports/outbox-event-repository.port.js';
import { PublishOutboxBatchUseCase } from './publish-outbox-batch.use-case.js';

/**
 * Wraps the real repository so a test only touches the events of its own
 * ledger. The test database is shared, and the relay would otherwise also
 * publish (and mark) the events that other tests are checking.
 */
class OneLedgerRepository implements IOutboxEventRepository {
  constructor(
    private readonly inner: IOutboxEventRepository,
    private readonly db: LedgerDatabase,
    private readonly ledgerId: string,
  ) {}

  async findDue(limit: number): Promise<IRelayEvent[]> {
    const due = await findAllDue(this.inner, this.db);
    return due.filter((event) => event.ledgerId === this.ledgerId).slice(0, limit);
  }

  markPublished(ids: readonly string[]): Promise<void> {
    return this.inner.markPublished(ids);
  }
}

describe('PublishOutboxBatchUseCase (with the database)', () => {
  let relayDb: LedgerDatabase;
  let seedDb: LedgerDatabase;
  let ledger: ISeededLedger;
  let useCase: PublishOutboxBatchUseCase;
  let failing: boolean;
  const signal = new AbortController().signal;
  const sent: string[] = [];

  const publisher: IEventPublisher = {
    async publish(events) {
      await Promise.resolve();
      if (failing) {
        throw new Error('broker down');
      }
      sent.push(...events.map((event) => event.id));
    },
  };

  beforeAll(() => {
    relayDb = createDb(process.env.LEDGER_RELAY_DATABASE_URL!, { onPoolError: () => {} });
    seedDb = createSeedDb();
  });

  afterAll(async () => {
    await Promise.all([relayDb.destroy(), seedDb.destroy()]);
  });

  beforeEach(async () => {
    sent.length = 0;
    failing = false;
    ledger = await seedLedger(seedDb);
    const repository = new OneLedgerRepository(
      new KyselyOutboxEventRepository(relayDb),
      seedDb,
      ledger.ledgerId,
    );
    useCase = new PublishOutboxBatchUseCase(repository, publisher);
  });

  async function publishedFlags(ids: string[]): Promise<boolean[]> {
    const rows = await seedDb
      .selectFrom('outbox_events')
      .select(['id', 'published_at'])
      .where('id', 'in', ids)
      .orderBy('id', 'asc')
      .execute();
    return rows.map((row) => row.published_at !== null);
  }

  it('publishes the oldest events in batches, in order, and marks them', async () => {
    const ids = [
      (await seedEvent(seedDb, ledger)).id,
      (await seedEvent(seedDb, ledger)).id,
      (await seedEvent(seedDb, ledger)).id,
    ];

    expect(await useCase.execute(2, signal)).toBe(2);
    expect(sent).toEqual([ids[0], ids[1]]);
    expect(await publishedFlags(ids)).toEqual([true, true, false]);

    expect(await useCase.execute(2, signal)).toBe(1);
    expect(sent).toEqual(ids);
    expect(await publishedFlags(ids)).toEqual([true, true, true]);

    expect(await useCase.execute(2, signal)).toBe(0);
    expect(sent).toEqual(ids); // nothing is sent twice
  });

  it('leaves the events unpublished when the publisher fails, and sends them on the next run', async () => {
    const ids = [(await seedEvent(seedDb, ledger)).id, (await seedEvent(seedDb, ledger)).id];
    failing = true;

    await expect(useCase.execute(10, signal)).rejects.toThrow('broker down');
    expect(await publishedFlags(ids)).toEqual([false, false]);

    failing = false;
    expect(await useCase.execute(10, signal)).toBe(2);
    expect(sent).toEqual(ids);
    expect(await publishedFlags(ids)).toEqual([true, true]);
  });
});
