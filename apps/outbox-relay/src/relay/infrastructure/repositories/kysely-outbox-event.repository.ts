import { Inject, Injectable } from '@nestjs/common';
import { sql, type LedgerDatabase } from '@ledger/database/storage';
import { KYSELY_DB } from '../../../core/database/database.constant.js';
import type { IOutboxEventRepository } from '../../application/ports/outbox-event-repository.port.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';

/** The `outbox_events` columns the entity is built from. */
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
] as const;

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
    // The partial index `idx_outbox_events_unpublished` serves this exact
    // filter and order, so the read stays cheap however many published rows exist.
    const rows = await this.db
      .selectFrom('outbox_events')
      .select(EVENT_COLUMNS)
      .where('published_at', 'is', null)
      .where('next_attempt_at', '<=', sql<Date>`now()`)
      .orderBy('id', 'asc')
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
}
