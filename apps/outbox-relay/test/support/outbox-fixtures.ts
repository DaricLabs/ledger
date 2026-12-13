import { randomBytes, randomUUIDv7 } from 'node:crypto';
import { createDb, sql, type LedgerDatabase } from '@ledger/database/storage';
import type { IOutboxEventRepository } from '../../src/relay/application/ports/outbox-event-repository.port.js';
import type { IRelayEvent } from '../../src/relay/domain/types/relay-event.type.js';

/**
 * The relay role cannot insert, so tests seed the outbox as the superuser of
 * the test database (compose.test.yaml, port 5433). A superuser skips
 * row-level security, so no tenant is needed to write.
 */
const superuserUrl =
  process.env.TEST_LEDGER_SUPERUSER_DATABASE_URL ??
  'postgres://postgres:postgres@127.0.0.1:5433/ledger';

export function createSeedDb(): LedgerDatabase {
  return createDb(superuserUrl, { onPoolError: () => {} });
}

/**
 * Every due event of the shared test database, whoever wrote it. The repository
 * limit applies before any test filter, so the limit must cover all waiting
 * rows: otherwise old rows of other suites could push the rows under test out
 * of the window. The margin covers rows added between the count and the read.
 */
export async function findAllDue(
  repository: IOutboxEventRepository,
  db: LedgerDatabase,
): Promise<IRelayEvent[]> {
  const { count } = await db
    .selectFrom('outbox_events')
    .select(sql<string>`count(*)`.as('count'))
    .where('published_at', 'is', null)
    .executeTakeFirstOrThrow();
  return repository.findDue(Number(count) + 1_000);
}

export interface ISeededLedger {
  organizationId: string;
  ledgerId: string;
}

/** A fresh ledger of a fresh organization, so a test only sees its own rows. */
export async function seedLedger(db: LedgerDatabase): Promise<ISeededLedger> {
  const organizationId = randomUUIDv7();
  const ledgerId = randomUUIDv7();
  await db
    .insertInto('ledgers')
    .values({
      id: ledgerId,
      organization_id: organizationId,
      name: `relay-${randomBytes(6).toString('hex')}`,
    })
    .execute();
  return { organizationId, ledgerId };
}

export interface ISeedEventValues {
  eventType?: string;
  payload?: Record<string, string>;
  /** Seeds an already published event. */
  published?: boolean;
  /** Seeds an event the broker refused for good (with an attempt and an error, as the table requires). */
  poisoned?: boolean;
  publishAttempts?: number;
  nextAttemptAt?: Date;
}

/**
 * Adds one event to the outbox with the log entry it needs, and returns its
 * outbox id and `log_seq`. Call it again for the same ledger to get a newer event.
 */
export async function seedEvent(
  db: LedgerDatabase,
  ledger: ISeededLedger,
  values: ISeedEventValues = {},
): Promise<{ id: string; logSeq: string }> {
  // The database gives the log its `seq`: the value sent here is ignored by a trigger.
  const log = await db
    .insertInto('ledger_logs')
    .values({
      organization_id: ledger.organizationId,
      ledger_id: ledger.ledgerId,
      seq: 0,
      type: 'TRANSACTION_CREATED',
      transaction_id: null,
      payload: {},
    })
    .returning('seq')
    .executeTakeFirstOrThrow();

  const published = values.published ?? false;
  const poisoned = values.poisoned ?? false;
  const row = await db
    .insertInto('outbox_events')
    .values({
      organization_id: ledger.organizationId,
      ledger_id: ledger.ledgerId,
      log_seq: log.seq,
      aggregate_type: 'transaction',
      aggregate_id: randomUUIDv7(),
      event_type: values.eventType ?? 'ledger.transaction.created',
      payload: values.payload ?? {},
      // The database clock, not `new Date()`: a published row may not be older than `created_at`.
      published_at: published ? sql<Date>`now()` : null,
      poisoned_at: poisoned ? sql<Date>`now()` : null,
      last_error: poisoned ? 'refused' : null, // a poisoned row needs an error (a table check)
      // A published or poisoned row needs at least one attempt (a table check).
      publish_attempts: values.publishAttempts ?? (published || poisoned ? 1 : 0),
      ...(values.nextAttemptAt === undefined ? {} : { next_attempt_at: values.nextAttemptAt }),
    })
    .returning(['id', 'log_seq'])
    .executeTakeFirstOrThrow();

  return { id: row.id, logSeq: row.log_seq };
}
