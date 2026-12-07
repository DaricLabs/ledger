import type { LedgerDatabase } from '@ledger/database/storage';
import { createDb } from '@ledger/database/storage';
import {
  createSeedDb,
  findAllDue,
  seedEvent,
  seedLedger,
  type ISeededLedger,
} from '../../../../test/support/outbox-fixtures.js';
import { KyselyOutboxEventRepository } from './kysely-outbox-event.repository.js';

// The test database is shared with other test files and packages, so every test
// seeds its own ledger and looks only at the events of that ledger.
describe('KyselyOutboxEventRepository', () => {
  let relayDb: LedgerDatabase;
  let seedDb: LedgerDatabase;
  let repository: KyselyOutboxEventRepository;

  beforeAll(() => {
    relayDb = createDb(process.env.LEDGER_RELAY_DATABASE_URL!, { onPoolError: () => {} });
    seedDb = createSeedDb();
    repository = new KyselyOutboxEventRepository(relayDb);
  });

  afterAll(async () => {
    await Promise.all([relayDb.destroy(), seedDb.destroy()]);
  });

  /** The due events of one ledger, as the relay sees them. */
  async function dueOf(ledger: ISeededLedger) {
    const due = await findAllDue(repository, seedDb);
    return due.filter((event) => event.ledgerId === ledger.ledgerId);
  }

  async function stateOf(id: string) {
    return seedDb
      .selectFrom('outbox_events')
      .select(['published_at', 'publish_attempts'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
  }

  describe('findDue', () => {
    it('returns the stored values of an event', async () => {
      const ledger = await seedLedger(seedDb);
      const seeded = await seedEvent(seedDb, ledger, {
        eventType: 'ledger.metadata.saved',
        payload: { key: 'value' },
      });

      const [event, ...others] = await dueOf(ledger);

      expect(others).toEqual([]);
      expect(event?.id).toBe(seeded.id);
      expect(event?.organizationId).toBe(ledger.organizationId);
      expect(event?.ledgerId).toBe(ledger.ledgerId);
      expect(event?.logSeq).toBe(seeded.logSeq);
      expect(event?.aggregateType).toBe('transaction');
      expect(event?.eventType).toBe('ledger.metadata.saved');
      expect(event?.eventVersion).toBe(1);
      expect(event?.payload).toEqual({ key: 'value' });
      expect(event?.createdAt).toBeInstanceOf(Date);
    });

    it('returns the oldest events first', async () => {
      const ledger = await seedLedger(seedDb);
      const first = await seedEvent(seedDb, ledger);
      const second = await seedEvent(seedDb, ledger);
      const third = await seedEvent(seedDb, ledger);

      const due = await findAllDue(repository, seedDb);

      expect(dueIds(due, ledger)).toEqual([first.id, second.id, third.id]);
      const ids = due.map((event) => BigInt(event.id));
      expect(ids).toEqual([...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    });

    it('returns at most the limit', async () => {
      const ledger = await seedLedger(seedDb);
      await seedEvent(seedDb, ledger);
      await seedEvent(seedDb, ledger);

      expect(await repository.findDue(1)).toHaveLength(1);
    });

    it('skips published events', async () => {
      const ledger = await seedLedger(seedDb);
      await seedEvent(seedDb, ledger, { published: true });
      const waiting = await seedEvent(seedDb, ledger);

      expect((await dueOf(ledger)).map((event) => event.id)).toEqual([waiting.id]);
    });

    it('skips an event until its next attempt time, and returns it after', async () => {
      const ledger = await seedLedger(seedDb);
      const later = await seedEvent(seedDb, ledger, {
        nextAttemptAt: new Date(Date.now() + 60_000),
        publishAttempts: 1,
      });
      const past = await seedEvent(seedDb, ledger, {
        nextAttemptAt: new Date(Date.now() - 60_000),
        publishAttempts: 1,
      });

      const ids = (await dueOf(ledger)).map((event) => event.id);

      expect(ids).toEqual([past.id]);
      expect(ids).not.toContain(later.id);
    });
  });

  describe('markPublished', () => {
    it('marks the given events as published and counts the attempt', async () => {
      const ledger = await seedLedger(seedDb);
      const a = await seedEvent(seedDb, ledger);
      const b = await seedEvent(seedDb, ledger);

      await repository.markPublished([a.id, b.id]);

      for (const { id } of [a, b]) {
        const state = await stateOf(id);
        expect(state.published_at).toBeInstanceOf(Date);
        expect(state.publish_attempts).toBe(1);
      }
      expect(await dueOf(ledger)).toEqual([]);
    });

    it('leaves the other events alone', async () => {
      const ledger = await seedLedger(seedDb);
      const marked = await seedEvent(seedDb, ledger);
      const other = await seedEvent(seedDb, ledger);

      await repository.markPublished([marked.id]);

      expect((await stateOf(other.id)).published_at).toBeNull();
      expect((await dueOf(ledger)).map((event) => event.id)).toEqual([other.id]);
    });

    it('keeps the first publish time and attempt count when it runs twice', async () => {
      const ledger = await seedLedger(seedDb);
      const seeded = await seedEvent(seedDb, ledger);

      await repository.markPublished([seeded.id]);
      const afterFirst = await stateOf(seeded.id);
      await repository.markPublished([seeded.id]);

      expect(await stateOf(seeded.id)).toEqual(afterFirst);
    });

    it('does nothing for an empty list', async () => {
      await expect(repository.markPublished([])).resolves.toBeUndefined();
    });
  });
});

function dueIds(
  events: readonly { id: string; ledgerId: string }[],
  ledger: ISeededLedger,
): string[] {
  return events.filter((event) => event.ledgerId === ledger.ledgerId).map((event) => event.id);
}
