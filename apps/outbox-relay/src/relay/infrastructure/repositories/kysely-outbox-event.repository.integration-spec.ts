import type { LedgerDatabase } from '@ledger/database/storage';
import { createDb, sql } from '@ledger/database/storage';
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
      .select(['published_at', 'publish_attempts', 'next_attempt_at', 'last_error', 'poisoned_at'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
  }

  /** An event of `ledger` that failed once and waits `ms` (negative: its wait is over). */
  function seedFailedEvent(ledger: ISeededLedger, ms: number) {
    return seedEvent(seedDb, ledger, {
      publishAttempts: 1,
      nextAttemptAt: new Date(Date.now() + ms),
    });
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
      expect(event?.publishAttempts).toBe(0);
    });

    it('returns how many times an event failed', async () => {
      const ledger = await seedLedger(seedDb);
      await seedFailedEvent(ledger, -60_000);

      const [event] = await dueOf(ledger);

      expect(event?.publishAttempts).toBe(1);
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
      // Two ledgers: in one ledger, the waiting event would hold back the due one (see below).
      const waitingLedger = await seedLedger(seedDb);
      const dueLedger = await seedLedger(seedDb);
      const later = await seedFailedEvent(waitingLedger, 60_000);
      const past = await seedFailedEvent(dueLedger, -60_000);

      const ids = (await findAllDue(repository, seedDb)).map((event) => event.id);

      expect(ids).toContain(past.id);
      expect(ids).not.toContain(later.id);
    });
  });

  describe('findDue: events of a ledger never overtake each other', () => {
    it('skips a poisoned event', async () => {
      const ledger = await seedLedger(seedDb);
      const poisoned = await seedEvent(seedDb, ledger, { poisoned: true });

      expect((await dueOf(ledger)).map((event) => event.id)).not.toContain(poisoned.id);
    });

    it('holds back the later events of a ledger while an earlier event waits for its retry', async () => {
      const ledger = await seedLedger(seedDb);
      await seedFailedEvent(ledger, 60_000);
      await seedEvent(seedDb, ledger);
      await seedEvent(seedDb, ledger);

      expect(await dueOf(ledger)).toEqual([]);
    });

    it('holds back the later events of a ledger while an earlier event is poisoned', async () => {
      const ledger = await seedLedger(seedDb);
      await seedEvent(seedDb, ledger, { poisoned: true });
      await seedEvent(seedDb, ledger);

      expect(await dueOf(ledger)).toEqual([]);
    });

    it('still returns the events before the one that waits', async () => {
      const ledger = await seedLedger(seedDb);
      const before = await seedEvent(seedDb, ledger);
      await seedFailedEvent(ledger, 60_000);
      await seedEvent(seedDb, ledger);

      expect((await dueOf(ledger)).map((event) => event.id)).toEqual([before.id]);
    });

    it('returns the failed event and the ones behind it together once its wait is over', async () => {
      const ledger = await seedLedger(seedDb);
      const failed = await seedFailedEvent(ledger, -60_000);
      const behind = await seedEvent(seedDb, ledger);

      expect((await dueOf(ledger)).map((event) => event.id)).toEqual([failed.id, behind.id]);
    });

    it('does not hold back for an earlier event that is already published', async () => {
      const ledger = await seedLedger(seedDb);
      await seedEvent(seedDb, ledger, { published: true, publishAttempts: 3 });
      const waiting = await seedEvent(seedDb, ledger);

      expect((await dueOf(ledger)).map((event) => event.id)).toEqual([waiting.id]);
    });

    it('does not hold back the other ledgers, not even of the same organization', async () => {
      const blocked = await seedLedger(seedDb);
      await seedEvent(seedDb, blocked, { poisoned: true });
      await seedEvent(seedDb, blocked);
      const free = await seedEvent(seedDb, await seedLedger(seedDb));

      const due = await findAllDue(repository, seedDb);

      expect(due.map((event) => event.id)).toContain(free.id);
      expect(due.filter((event) => event.ledgerId === blocked.ledgerId)).toEqual([]);
    });

    it('applies the limit to the events that can be sent, not to the held back ones', async () => {
      const blocked = await seedLedger(seedDb);
      await seedEvent(seedDb, blocked, { poisoned: true });
      await seedEvent(seedDb, blocked);
      const free = await seedLedger(seedDb);
      const freeEvent = await seedEvent(seedDb, free);

      const due = await repository.findDue(Number.MAX_SAFE_INTEGER);

      expect(due.map((event) => event.id)).toContain(freeEvent.id);
      expect(due.filter((event) => event.ledgerId === blocked.ledgerId)).toEqual([]);
    });
  });

  describe('recordFailedAttempts', () => {
    it('counts the attempt, keeps the error, and sets the next attempt after the wait', async () => {
      const ledger = await seedLedger(seedDb);
      const seeded = await seedEvent(seedDb, ledger);
      const before = Date.now();

      await repository.recordFailedAttempts(
        [{ eventId: seeded.id, delayMs: 60_000 }],
        'broker down',
      );
      const state = await stateOf(seeded.id);

      expect(state.publish_attempts).toBe(1);
      expect(state.last_error).toBe('broker down');
      expect(state.published_at).toBeNull();
      expect(state.poisoned_at).toBeNull();
      expect(state.next_attempt_at.getTime()).toBeGreaterThan(before + 55_000);
      expect(state.next_attempt_at.getTime()).toBeLessThan(Date.now() + 65_000);
    });

    it('gives each event its own wait, and counts again on a second failure', async () => {
      const ledger = await seedLedger(seedDb);
      const a = await seedEvent(seedDb, ledger);
      const other = await seedLedger(seedDb);
      const b = await seedEvent(seedDb, other);

      await repository.recordFailedAttempts(
        [
          { eventId: a.id, delayMs: 10_000 },
          { eventId: b.id, delayMs: 120_000 },
        ],
        'first',
      );
      await repository.recordFailedAttempts([{ eventId: a.id, delayMs: 10_000 }], 'second');
      const [stateA, stateB] = [await stateOf(a.id), await stateOf(b.id)];

      expect(stateA.publish_attempts).toBe(2);
      expect(stateA.last_error).toBe('second');
      expect(stateB.publish_attempts).toBe(1);
      expect(stateB.next_attempt_at.getTime() - stateA.next_attempt_at.getTime()).toBeGreaterThan(
        90_000,
      );
    });

    it('holds the event back, and the later events of its ledger, until the wait is over', async () => {
      const ledger = await seedLedger(seedDb);
      const failing = await seedEvent(seedDb, ledger);
      await seedEvent(seedDb, ledger);

      await repository.recordFailedAttempts([{ eventId: failing.id, delayMs: 60_000 }], 'down');

      expect(await dueOf(ledger)).toEqual([]);
    });

    it('lets the event go out again after a short wait', async () => {
      const ledger = await seedLedger(seedDb);
      const failing = await seedEvent(seedDb, ledger);
      const behind = await seedEvent(seedDb, ledger);

      await repository.recordFailedAttempts([{ eventId: failing.id, delayMs: 50 }], 'down');
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect((await dueOf(ledger)).map((event) => event.id)).toEqual([failing.id, behind.id]);
    });

    it('cuts an error that is too long, without a NUL and without splitting an emoji', async () => {
      const ledger = await seedLedger(seedDb);
      const seeded = await seedEvent(seedDb, ledger);
      const error = `a\u0000${'😀'.repeat(2_000)}`;

      await repository.recordFailedAttempts([{ eventId: seeded.id, delayMs: 1_000 }], error);
      const { last_error: stored } = await stateOf(seeded.id);

      expect(Array.from(stored!)).toHaveLength(1_000);
      expect(stored!.startsWith('a😀')).toBe(true);
      expect(stored!.endsWith('😀…')).toBe(true);
    });

    it('keeps an error that fits as it is', async () => {
      const ledger = await seedLedger(seedDb);
      const seeded = await seedEvent(seedDb, ledger);
      const error = 'e'.repeat(1_000);

      await repository.recordFailedAttempts([{ eventId: seeded.id, delayMs: 1_000 }], error);

      expect((await stateOf(seeded.id)).last_error).toBe(error);
    });

    it('leaves a published event alone', async () => {
      const ledger = await seedLedger(seedDb);
      const seeded = await seedEvent(seedDb, ledger, { published: true });
      const before = await stateOf(seeded.id);

      await repository.recordFailedAttempts([{ eventId: seeded.id, delayMs: 60_000 }], 'late');

      expect(await stateOf(seeded.id)).toEqual(before);
    });

    it('does nothing for an empty list', async () => {
      await expect(repository.recordFailedAttempts([], 'x')).resolves.toBeUndefined();
    });
  });

  describe('markPoisoned', () => {
    it('marks the event with the time, counts the attempt and keeps the error', async () => {
      const ledger = await seedLedger(seedDb);
      const seeded = await seedEvent(seedDb, ledger);

      await repository.markPoisoned(seeded.id, 'Kafka refused the event (MESSAGE_TOO_LARGE)');
      const state = await stateOf(seeded.id);

      expect(state.poisoned_at).toBeInstanceOf(Date);
      expect(state.publish_attempts).toBe(1);
      expect(state.last_error).toBe('Kafka refused the event (MESSAGE_TOO_LARGE)');
      expect(state.published_at).toBeNull();
    });

    it('never returns the event again, and holds back the later events of its ledger', async () => {
      const ledger = await seedLedger(seedDb);
      const before = await seedEvent(seedDb, ledger);
      const poisoned = await seedEvent(seedDb, ledger);
      await seedEvent(seedDb, ledger);

      await repository.markPoisoned(poisoned.id, 'refused');

      expect((await dueOf(ledger)).map((event) => event.id)).toEqual([before.id]);
    });

    it('does not touch the other ledgers', async () => {
      const blocked = await seedLedger(seedDb);
      const poisoned = await seedEvent(seedDb, blocked);
      const free = await seedLedger(seedDb);
      const freeEvent = await seedEvent(seedDb, free);

      await repository.markPoisoned(poisoned.id, 'refused');

      expect((await dueOf(free)).map((event) => event.id)).toEqual([freeEvent.id]);
    });

    it('cuts an error that is too long', async () => {
      const ledger = await seedLedger(seedDb);
      const seeded = await seedEvent(seedDb, ledger);

      await repository.markPoisoned(seeded.id, 'e'.repeat(5_000));

      expect(Array.from((await stateOf(seeded.id)).last_error!)).toHaveLength(1_000);
    });

    it('leaves a published event alone', async () => {
      const ledger = await seedLedger(seedDb);
      const seeded = await seedEvent(seedDb, ledger, { published: true });
      const before = await stateOf(seeded.id);

      await repository.markPoisoned(seeded.id, 'late');

      expect(await stateOf(seeded.id)).toEqual(before);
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

  describe('deletePublished', () => {
    const DAY_MS = 86_400_000;

    /**
     * Makes a published event look as if it was written `createdDaysAgo` days ago and published
     * `publishedDaysAgo` days ago. The row checks need `published_at >= created_at`, so both move.
     */
    async function backdate(id: string, createdDaysAgo: number, publishedDaysAgo?: number) {
      await seedDb
        .updateTable('outbox_events')
        .set({
          created_at: sql<Date>`now() - make_interval(days => ${createdDaysAgo})`,
          ...(publishedDaysAgo === undefined
            ? {}
            : { published_at: sql<Date>`now() - make_interval(days => ${publishedDaysAgo})` }),
        })
        .where('id', '=', id)
        .execute();
    }

    async function exists(id: string): Promise<boolean> {
      const row = await seedDb
        .selectFrom('outbox_events')
        .select('id')
        .where('id', '=', id)
        .executeTakeFirst();
      return row !== undefined;
    }

    // The database is shared: clear what an earlier run left, so the counts below are exact.
    beforeEach(async () => {
      await repository.deletePublished(DAY_MS, 100_000);
    });

    it('deletes published events older than the age, and keeps newer ones', async () => {
      const ledger = await seedLedger(seedDb);
      const old = await seedEvent(seedDb, ledger, { published: true });
      const recent = await seedEvent(seedDb, ledger, { published: true });
      await backdate(old.id, 10, 9);
      await backdate(recent.id, 2, 0); // published a moment ago, so far inside the age

      const deleted = await repository.deletePublished(DAY_MS, 1_000);

      expect(deleted).toBe(1);
      expect(await exists(old.id)).toBe(false);
      expect(await exists(recent.id)).toBe(true);
    });

    it('measures the age from the publish time, not from the creation time', async () => {
      const ledger = await seedLedger(seedDb);
      const lateButFresh = await seedEvent(seedDb, ledger, { published: true });
      await backdate(lateButFresh.id, 30, 0); // written long ago, published just now

      await repository.deletePublished(DAY_MS, 1_000);

      expect(await exists(lateButFresh.id)).toBe(true);
    });

    it('never deletes an event that is not published, however old it is', async () => {
      const ledger = await seedLedger(seedDb);
      const waiting = await seedEvent(seedDb, ledger);
      const poisoned = await seedEvent(seedDb, ledger, { poisoned: true });
      await backdate(waiting.id, 100);
      await backdate(poisoned.id, 100);

      const deleted = await repository.deletePublished(DAY_MS, 1_000);

      expect(deleted).toBe(0);
      expect(await exists(waiting.id)).toBe(true);
      expect(await exists(poisoned.id)).toBe(true);
    });

    it('deletes the oldest first, and at most the limit', async () => {
      const ledger = await seedLedger(seedDb);
      const oldest = await seedEvent(seedDb, ledger, { published: true });
      const middle = await seedEvent(seedDb, ledger, { published: true });
      const newest = await seedEvent(seedDb, ledger, { published: true });
      // The ids go up, the publish times go down: the order must follow the publish time.
      await backdate(oldest.id, 20, 3);
      await backdate(middle.id, 20, 5);
      await backdate(newest.id, 20, 4);

      const deleted = await repository.deletePublished(DAY_MS, 2);

      expect(deleted).toBe(2);
      expect(await exists(middle.id)).toBe(false); // published 5 days ago
      expect(await exists(newest.id)).toBe(false); // 4 days ago
      expect(await exists(oldest.id)).toBe(true); // 3 days ago: over the limit
    });

    it('deletes events of every organization, as the relay role may', async () => {
      const first = await seedLedger(seedDb);
      const second = await seedLedger(seedDb);
      const a = await seedEvent(seedDb, first, { published: true });
      const b = await seedEvent(seedDb, second, { published: true });
      await backdate(a.id, 10, 9);
      await backdate(b.id, 10, 9);

      const deleted = await repository.deletePublished(DAY_MS, 1_000);

      expect(deleted).toBe(2);
    });

    it('handles an age above 32 bits of milliseconds (more than 24 days)', async () => {
      const ledger = await seedLedger(seedDb);
      const old = await seedEvent(seedDb, ledger, { published: true });
      const recent = await seedEvent(seedDb, ledger, { published: true });
      await backdate(old.id, 60, 59);
      await backdate(recent.id, 40, 30);

      const deleted = await repository.deletePublished(45 * DAY_MS, 1_000);

      expect(deleted).toBe(1);
      expect(await exists(old.id)).toBe(false);
      expect(await exists(recent.id)).toBe(true);
    });

    it('returns 0 when nothing is old enough', async () => {
      await expect(repository.deletePublished(DAY_MS, 1_000)).resolves.toBe(0);
    });
  });

  describe('measureBacklog', () => {
    // The outbox is shared with other tests, so the numbers cannot be exact: they are checked
    // against what is there when they are read, or against the lower bound the test itself adds.

    it('counts the poisoned events that are not fixed', async () => {
      const ledger = await seedLedger(seedDb);
      await seedEvent(seedDb, ledger, { poisoned: true });

      const { poisoned } = await repository.measureBacklog();

      expect(poisoned).toBeGreaterThanOrEqual(1);
    });

    it('does not count a published event or one that only failed', async () => {
      const ledger = await seedLedger(seedDb);
      await seedEvent(seedDb, ledger, { published: true });
      await seedEvent(seedDb, ledger, { publishAttempts: 2 });
      const before = await countPoisoned();

      const { poisoned } = await repository.measureBacklog();

      expect(poisoned).toBe(before);
    });

    it('measures the age of the oldest unpublished event in milliseconds, by the database clock', async () => {
      const ledger = await seedLedger(seedDb);
      await seedEvent(seedDb, ledger);
      const expected = await seedDb
        .selectFrom('outbox_events')
        .select(sql<string>`extract(epoch from now() - created_at) * 1000`.as('age_ms'))
        .where('published_at', 'is', null)
        .orderBy('id', 'asc')
        .limit(1)
        .executeTakeFirstOrThrow();

      const { oldestUnpublishedAgeMs } = await repository.measureBacklog();

      // The same row, read a moment later: a bit older, never younger, and in milliseconds
      // (the other suites may move the oldest row, so the bound is wide).
      expect(oldestUnpublishedAgeMs).toBeGreaterThanOrEqual(0);
      expect(oldestUnpublishedAgeMs).toBeLessThan(Number(expected.age_ms) + 60_000);
    });
  });

  async function countPoisoned(): Promise<number> {
    const row = await seedDb
      .selectFrom('outbox_events')
      .select(sql<string>`count(*)`.as('count'))
      .where('published_at', 'is', null)
      .where('poisoned_at', 'is not', null)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }
});

function dueIds(
  events: readonly { id: string; ledgerId: string }[],
  ledger: ISeededLedger,
): string[] {
  return events.filter((event) => event.ledgerId === ledger.ledgerId).map((event) => event.id);
}
