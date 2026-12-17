import { Inject, Injectable } from '@nestjs/common';
import { sql, type LedgerDatabase } from '@ledger/database/storage';
import { KYSELY_DB } from '../../../core/database/database.constant.js';
import type {
  IOutboxBacklog,
  IOutboxEventRepository,
  IScheduledRetry,
} from '../../application/ports/outbox-event-repository.port.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';

/** The `outbox_events` columns the event is built from. */
const EVENT_COLUMNS = [
  'id',
  'organization_id',
  'ledger_id',
  'log_seq',
  'aggregate_type',
  'aggregate_id',
  'event_type',
  'event_version',
  'payload',
  'created_at',
  'publish_attempts',
] as const;

/** The most characters `last_error` holds (the table check `outbox_events_last_error_length`). */
const MAX_ERROR_LENGTH = 1_000;

/**
 * Reads and updates `outbox_events` as the `ledger_relay` role.
 *
 * There is no tenant here on purpose: the relay publishes the events of every
 * organization, and the `outbox_events_relay_*` policies allow exactly that
 * (and only for this table). The role can only change the publish columns.
 */
@Injectable()
export class KyselyOutboxEventRepository implements IOutboxEventRepository {
  constructor(@Inject(KYSELY_DB) private readonly db: LedgerDatabase) {}

  async findDue(limit: number): Promise<IRelayEvent[]> {
    // `idx_outbox_events_unpublished` serves the filter and the order, so the read stays
    // cheap however many published rows exist. The `not exists` finds an earlier event of
    // the same ledger that is poisoned or waiting for its retry (only an event that failed
    // before can be one: that is the `publish_attempts > 0`, which lets the small partial
    // index `idx_outbox_events_blocking` answer it). The events of a held back ledger are
    // still walked and dropped one by one, so a ledger left poisoned for long makes every
    // read a little slower: poison must be fixed, not ignored.
    const rows = await this.db
      .selectFrom('outbox_events as event')
      .select(EVENT_COLUMNS.map((column) => `event.${column}` as const))
      .where('event.published_at', 'is', null)
      .where('event.poisoned_at', 'is', null)
      .where('event.next_attempt_at', '<=', sql<Date>`now()`)
      .where((event) =>
        event.not(
          event.exists(
            event
              .selectFrom('outbox_events as earlier')
              .select(sql.lit(1).as('held_back'))
              .whereRef('earlier.organization_id', '=', 'event.organization_id')
              .whereRef('earlier.ledger_id', '=', 'event.ledger_id')
              .whereRef('earlier.id', '<', 'event.id')
              .where('earlier.published_at', 'is', null)
              .where('earlier.publish_attempts', '>', 0)
              .where((earlier) =>
                earlier.or([
                  earlier('earlier.poisoned_at', 'is not', null),
                  earlier('earlier.next_attempt_at', '>', sql<Date>`now()`),
                ]),
              ),
          ),
        ),
      )
      .orderBy('event.id', 'asc')
      .limit(limit)
      .execute();

    return rows.map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      ledgerId: row.ledger_id,
      logSeq: row.log_seq,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      eventType: row.event_type,
      eventVersion: row.event_version,
      // The `json_obj` column type only allows a JSON object, the generated type is wider.
      payload: row.payload as Record<string, unknown>,
      createdAt: row.created_at,
      publishAttempts: row.publish_attempts,
    }));
  }

  async markPublished(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    // `published_at is null` keeps the first publish time if an id comes twice.
    // `publish_attempts` must be at least 1 on a published row (a table check).
    await this.db
      .updateTable('outbox_events')
      .set({
        published_at: sql<Date>`now()`,
        publish_attempts: sql<number>`publish_attempts + 1`,
      })
      .where('id', 'in', [...ids])
      .where('published_at', 'is', null)
      .execute();
  }

  async recordFailedAttempts(retries: readonly IScheduledRetry[], error: string): Promise<void> {
    if (retries.length === 0) {
      return;
    }
    // One statement for all events: each one has its own wait, so the ids and the waits are
    // two arrays that `unnest` turns into rows. The time is the database's, like `findDue`.
    await sql`
      update outbox_events as event
      set publish_attempts = event.publish_attempts + 1,
          next_attempt_at = now() + retry.delay_ms * interval '1 millisecond',
          last_error = ${toStoredError(error)}
      from unnest(
        ${retries.map((retry) => retry.eventId)}::bigint[],
        ${retries.map((retry) => retry.delayMs)}::integer[]
      ) as retry(id, delay_ms)
      where event.id = retry.id and event.published_at is null
    `.execute(this.db);
  }

  async markPoisoned(id: string, error: string): Promise<void> {
    await this.db
      .updateTable('outbox_events')
      .set({
        poisoned_at: sql<Date>`now()`,
        publish_attempts: sql<number>`publish_attempts + 1`,
        last_error: toStoredError(error),
      })
      .where('id', '=', id)
      .where('published_at', 'is', null)
      .execute();
  }

  async deletePublished(olderThanMs: number, limit: number): Promise<number> {
    // The oldest first, through `idx_outbox_events_published`, so a pass costs about the same
    // however many rows are left. A batch keeps each delete short: one big delete would hold its
    // locks and fill the write-ahead log in one go. The time is the database's, like `findDue`.
    const result = await this.db
      .deleteFrom('outbox_events')
      .where('id', 'in', (published) =>
        published
          .selectFrom('outbox_events')
          .select('id')
          .where('published_at', 'is not', null)
          .where('published_at', '<', sql<Date>`now() - ${olderThanMs} * interval '1 millisecond'`)
          .orderBy('published_at', 'asc')
          .limit(limit),
      )
      .executeTakeFirstOrThrow();
    return Number(result.numDeletedRows);
  }

  async measureBacklog(): Promise<IOutboxBacklog> {
    // Both reads use a small partial index, so a scrape stays cheap whatever the backlog is. The
    // oldest event is the first of `idx_outbox_events_unpublished`: the one the relay sends next.
    // Its `created_at` is the start of its transaction, so it can differ from the true oldest by
    // the length of one transaction. That is fine for a lag in seconds, and the exact minimum
    // would scan the whole backlog on every scrape, or cost an index on the write path.
    // The poisoned count repeats `publish_attempts > 0` only so that the planner can use the small
    // `idx_outbox_events_blocking`: a poisoned row always has an attempt (a table check).
    const [oldest, poisoned] = await Promise.all([
      this.db
        .selectFrom('outbox_events')
        .select(sql<string>`extract(epoch from now() - created_at) * 1000`.as('age_ms'))
        .where('published_at', 'is', null)
        .orderBy('id', 'asc')
        .limit(1)
        .executeTakeFirst(),
      this.db
        .selectFrom('outbox_events')
        .select(sql<string>`count(*)`.as('count'))
        .where('published_at', 'is', null)
        .where('publish_attempts', '>', 0)
        .where('poisoned_at', 'is not', null)
        .executeTakeFirstOrThrow(),
    ]);
    return {
      oldestUnpublishedAgeMs: oldest === undefined ? undefined : Number(oldest.age_ms),
      poisoned: Number(poisoned.count),
    };
  }
}

/**
 * Makes an error text fit `last_error`: no NUL (Postgres text cannot hold one), and at most
 * {@link MAX_ERROR_LENGTH} characters, counted like Postgres does (code points, not UTF-16
 * units), so a cut never splits an emoji. A cut text ends with an ellipsis.
 */
function toStoredError(error: string): string {
  // Bounds the work for a huge text: 4 units per code point is the most it can take.
  const characters = Array.from(error.replaceAll('\0', '').slice(0, MAX_ERROR_LENGTH * 4));
  if (characters.length <= MAX_ERROR_LENGTH) {
    return characters.join('');
  }
  return `${characters.slice(0, MAX_ERROR_LENGTH - 1).join('')}…`;
}
