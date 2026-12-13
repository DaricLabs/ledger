import { createDb, sql, type LedgerDatabase } from '@ledger/database/storage';
import {
  createSeedDb,
  findAllDue,
  seedEvent,
  seedLedger,
  type ISeededLedger,
} from '../../../../test/support/outbox-fixtures.js';
import { EventRejectedError } from '../../domain/errors/event-rejected.error.js';
import { PublishFailedError } from '../../domain/errors/publish-failed.error.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';
import { KyselyOutboxEventRepository } from '../../infrastructure/repositories/kysely-outbox-event.repository.js';
import type { IEventPublisher } from '../ports/event-publisher.port.js';
import type {
  IOutboxEventRepository,
  IScheduledRetry,
} from '../ports/outbox-event-repository.port.js';
import { PublishOutboxBatchUseCase } from './publish-outbox-batch.use-case.js';

/**
 * Wraps the real repository so a test only touches the events of its own
 * ledgers. The test database is shared, and the relay would otherwise also
 * publish (and mark) the events that other tests are checking.
 */
class OwnLedgersRepository implements IOutboxEventRepository {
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
}

describe('PublishOutboxBatchUseCase (with the database)', () => {
  let relayDb: LedgerDatabase;
  let seedDb: LedgerDatabase;
  let ledger: ISeededLedger;
  let otherLedger: ISeededLedger;
  let useCase: PublishOutboxBatchUseCase;
  let failWith: (events: readonly IRelayEvent[]) => Error | undefined;
  const signal = new AbortController().signal;
  const sent: string[] = [];

  const publisher: IEventPublisher = {
    async publish(events) {
      await Promise.resolve();
      const error = failWith(events);
      if (error) {
        throw error;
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
    failWith = () => undefined;
    ledger = await seedLedger(seedDb);
    otherLedger = await seedLedger(seedDb);
    const repository = new OwnLedgersRepository(new KyselyOutboxEventRepository(relayDb), seedDb, [
      ledger.ledgerId,
      otherLedger.ledgerId,
    ]);
    // A wait of 30 to 60 s: far longer than a test runs, so a test never sees it end by itself.
    // A test that needs the wait over calls `makeDue`.
    useCase = new PublishOutboxBatchUseCase(repository, publisher, {
      baseDelayMs: 60_000,
      maxDelayMs: 60_000,
    });
  });

  async function stateOf(ids: string[]) {
    return seedDb
      .selectFrom('outbox_events')
      .select(['id', 'published_at', 'publish_attempts', 'last_error', 'poisoned_at'])
      .where('id', 'in', ids)
      .orderBy('id', 'asc')
      .execute();
  }

  async function publishedFlags(ids: string[]): Promise<boolean[]> {
    return (await stateOf(ids)).map((row) => row.published_at !== null);
  }

  /** Ends the wait of these events now, as if their time had come (no sleeping, no timing luck). */
  async function makeDue(ids: string[]): Promise<void> {
    await seedDb
      .updateTable('outbox_events')
      .set({ next_attempt_at: sql<Date>`now() - interval '1 second'` })
      .where('id', 'in', ids)
      .execute();
  }

  it('publishes the oldest events in batches, in order, and marks them', async () => {
    const ids = [
      (await seedEvent(seedDb, ledger)).id,
      (await seedEvent(seedDb, ledger)).id,
      (await seedEvent(seedDb, ledger)).id,
    ];

    expect(await useCase.execute(2, signal)).toEqual({ read: 2, published: 2 });
    expect(sent).toEqual([ids[0], ids[1]]);
    expect(await publishedFlags(ids)).toEqual([true, true, false]);

    expect(await useCase.execute(2, signal)).toEqual({ read: 1, published: 1 });
    expect(sent).toEqual(ids);
    expect(await publishedFlags(ids)).toEqual([true, true, true]);

    expect(await useCase.execute(2, signal)).toEqual({ read: 0, published: 0 });
    expect(sent).toEqual(ids); // nothing is sent twice
  });

  it('backs a failed event off: it records the attempt, holds the ledger, and sends after the wait', async () => {
    const ids = [(await seedEvent(seedDb, ledger)).id, (await seedEvent(seedDb, ledger)).id];
    failWith = () => new PublishFailedError('broker down');

    const failed = await useCase.execute(10, signal);

    expect(failed.failure?.message).toBe('broker down');
    expect(await publishedFlags(ids)).toEqual([false, false]);
    const [first, second] = await stateOf(ids);
    expect(first).toMatchObject({ publish_attempts: 1, last_error: 'broker down' });
    expect(second).toMatchObject({ publish_attempts: 0, last_error: null }); // only the oldest is recorded

    // Right after, the ledger is held back: the next run finds nothing to send.
    failWith = () => undefined;
    expect(await useCase.execute(10, signal)).toEqual({ read: 0, published: 0 });

    await makeDue(ids);
    expect(await useCase.execute(10, signal)).toEqual({ read: 2, published: 2 });
    expect(sent).toEqual(ids); // in order, nothing overtook
    expect(await publishedFlags(ids)).toEqual([true, true]);
  });

  it('does not stop the other ledgers while one waits for its retry', async () => {
    const failingEvent = await seedEvent(seedDb, ledger);
    await seedEvent(seedDb, ledger);
    failWith = (events) =>
      events.some((event) => event.id === failingEvent.id)
        ? new PublishFailedError('broker down')
        : undefined;
    await useCase.execute(10, signal); // the ledger is now backed off

    const fine = await seedEvent(seedDb, otherLedger);
    const result = await useCase.execute(10, signal);

    expect(result).toEqual({ read: 1, published: 1 });
    expect(sent).toEqual([fine.id]);
  });

  it('marks the events the publisher stored, and backs off only the rest', async () => {
    const ids = [
      (await seedEvent(seedDb, ledger)).id,
      (await seedEvent(seedDb, ledger)).id,
      (await seedEvent(seedDb, ledger)).id,
    ];
    failWith = () => new PublishFailedError('second send failed', { storedEventIds: [ids[0]!] });

    const result = await useCase.execute(10, signal);

    expect(result.published).toBe(1);
    const rows = await stateOf(ids);
    expect(rows.map((row) => row.published_at !== null)).toEqual([true, false, false]);
    expect(rows.map((row) => row.publish_attempts)).toEqual([1, 1, 0]);
  });

  it('poisons the refused event, publishes those before it, and holds back the rest of its ledger', async () => {
    const ids = [
      (await seedEvent(seedDb, ledger)).id,
      (await seedEvent(seedDb, ledger)).id,
      (await seedEvent(seedDb, ledger)).id,
    ];
    failWith = () =>
      new EventRejectedError(ids[1]!, 'Kafka refused the event (MESSAGE_TOO_LARGE)', {
        storedEventIds: [ids[0]!],
      });

    const result = await useCase.execute(10, signal);

    expect(result.poisoned?.id).toBe(ids[1]);
    const rows = await stateOf(ids);
    expect(rows.map((row) => row.published_at !== null)).toEqual([true, false, false]);
    expect(rows[1]).toMatchObject({
      publish_attempts: 1,
      last_error: 'Kafka refused the event (MESSAGE_TOO_LARGE)',
    });
    expect(rows[1]?.poisoned_at).toBeInstanceOf(Date);
    expect(rows[2]?.poisoned_at).toBeNull();

    // Even with every wait over, the poisoned event and the ones behind it never come back.
    failWith = () => undefined;
    await makeDue(ids);
    expect(await useCase.execute(10, signal)).toEqual({ read: 0, published: 0 });
  });

  it('keeps publishing the other ledgers after a poison', async () => {
    const bad = await seedEvent(seedDb, ledger);
    failWith = (events) =>
      events.some((event) => event.id === bad.id)
        ? new EventRejectedError(bad.id, 'refused')
        : undefined;
    await useCase.execute(10, signal);

    const fine = await seedEvent(seedDb, otherLedger);
    const result = await useCase.execute(10, signal);

    expect(result).toEqual({ read: 1, published: 1 });
    expect(sent).toEqual([fine.id]);
  });
});
