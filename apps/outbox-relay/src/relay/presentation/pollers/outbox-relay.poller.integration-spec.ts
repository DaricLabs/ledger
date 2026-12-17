import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { createDb, sql, type LedgerDatabase } from '@ledger/database/storage';
import type { Env } from '../../../core/config/env.config.js';
import { OwnLedgersRepository } from '../../../../test/support/own-ledgers-repository.js';
import {
  createSeedDb,
  seedEvent,
  seedLedger,
  type ISeededLedger,
} from '../../../../test/support/outbox-fixtures.js';
import type { IEventPublisher } from '../../application/ports/event-publisher.port.js';
import type { IRelayMetrics } from '../../application/ports/relay-metrics.port.js';
import { PruneOutboxUseCase } from '../../application/use-cases/prune-outbox.use-case.js';
import { PublishOutboxBatchUseCase } from '../../application/use-cases/publish-outbox-batch.use-case.js';
import { PostgresLeaderElection } from '../../infrastructure/adapters/postgres-leader-election.adapter.js';
import { KyselyOutboxEventRepository } from '../../infrastructure/repositories/kysely-outbox-event.repository.js';
import { OutboxRelayPoller } from './outbox-relay.poller.js';

/**
 * Two relays on one database, with the real leader lock. Only the broker is replaced: each relay
 * gets its own publisher that records what it was asked to send.
 */
const TEN_YEARS_MS = 3_650 * 86_400_000;

describe('OutboxRelayPoller (two relays, one database)', () => {
  let relayDb: LedgerDatabase;
  let seedDb: LedgerDatabase;
  let ledger: ISeededLedger;
  const relays: OutboxRelayPoller[] = [];

  const noMetrics: IRelayMetrics = {
    heartbeat: () => {},
    leadershipAcquired: () => {},
    leadershipEnded: () => {},
    eventsPublished: () => {},
    publishFailed: () => {},
    eventsPruned: () => {},
  };

  const values: Partial<Env> = {
    LEDGER_RELAY_DATABASE_URL: process.env.LEDGER_RELAY_DATABASE_URL,
    RELAY_POLL_INTERVAL_MS: 20,
    RELAY_BATCH_SIZE: 100,
    RELAY_PUBLISH_TIMEOUT_MS: 5_000,
    RELAY_SHUTDOWN_GRACE_MS: 2_000,
    RELAY_LEADER_HEARTBEAT_MS: 200,
    RELAY_LEADER_RETRY_MS: 50,
    RELAY_PRUNE_INTERVAL_MS: 60_000,
  };
  const config = { get: (key: keyof Env) => values[key] } as unknown as ConfigService<Env, true>;

  function startRelay(): { relay: OutboxRelayPoller; sent: string[] } {
    const sent: string[] = [];
    const publisher: IEventPublisher = {
      async publish(events) {
        await Promise.resolve();
        sent.push(...events.map((event) => event.id));
      },
    };
    // The database is shared: this relay may only touch the events of this test's ledger.
    const repository = new OwnLedgersRepository(new KyselyOutboxEventRepository(relayDb), seedDb, [
      ledger.ledgerId,
    ]);
    const relay = new OutboxRelayPoller(
      new PublishOutboxBatchUseCase(repository, publisher, {
        baseDelayMs: 60_000,
        maxDelayMs: 60_000,
      }),
      // Pruning runs for real, but with a retention that no fixture reaches: the prune of a relay
      // reaches every ledger, and other test files are deleting their own old events (aged by
      // days) in the same database at the same time.
      new PruneOutboxUseCase(repository, { retentionMs: TEN_YEARS_MS }),
      new PostgresLeaderElection(config),
      noMetrics,
      config,
    );
    relays.push(relay);
    relay.onApplicationBootstrap();
    return { relay, sent };
  }

  async function isPublished(id: string): Promise<boolean> {
    const row = await seedDb
      .selectFrom('outbox_events')
      .select('published_at')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    return row.published_at !== null;
  }

  beforeAll(() => {
    relayDb = createDb(process.env.LEDGER_RELAY_DATABASE_URL!, { onPoolError: () => {} });
    seedDb = createSeedDb();
  });

  afterAll(async () => {
    await Promise.all([relayDb.destroy(), seedDb.destroy()]);
  });

  beforeEach(async () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    ledger = await seedLedger(seedDb);
  });

  afterEach(async () => {
    await Promise.all(relays.splice(0).map((relay) => relay.beforeApplicationShutdown()));
    vi.restoreAllMocks();
  });

  it('lets only one relay publish, and the other takes over when the leader stops', async () => {
    const a = startRelay();
    const b = startRelay();
    const first = await seedEvent(seedDb, ledger);
    await vi.waitFor(async () => expect(await isPublished(first.id)).toBe(true), {
      timeout: 5_000,
    });

    const leader = a.sent.length > 0 ? a : b;
    const standby = leader === a ? b : a;
    expect(leader.sent).toEqual([first.id]);
    expect(standby.sent).toEqual([]); // it never sent: not even a duplicate

    await leader.relay.beforeApplicationShutdown(); // gives the lock up
    const second = await seedEvent(seedDb, ledger);
    await vi.waitFor(async () => expect(await isPublished(second.id)).toBe(true), {
      timeout: 5_000,
    });

    expect(standby.sent).toEqual([second.id]);
    expect(leader.sent).toEqual([first.id]);
  });

  it("fails over to the other relay when the leader's lock connection is killed", async () => {
    const a = startRelay();
    const b = startRelay();
    const first = await seedEvent(seedDb, ledger);
    await vi.waitFor(async () => expect(await isPublished(first.id)).toBe(true), {
      timeout: 5_000,
    });
    const leader = a.sent.length > 0 ? a : b;
    const standby = leader === a ? b : a;

    // What a failed network or a restarted database does to the leader's lock connection.
    await sql`
      select pg_terminate_backend(pid) from pg_stat_activity
      where application_name = 'ledger-outbox-relay-leader' and pid <> pg_backend_pid()
    `.execute(seedDb);
    const second = await seedEvent(seedDb, ledger);
    await vi.waitFor(async () => expect(await isPublished(second.id)).toBe(true), {
      timeout: 8_000,
    });

    // Whoever took the lock after the kill published the second event; both relays may have
    // changed places, but no event was lost and none was sent twice by the same relay.
    const all = [...leader.sent, ...standby.sent];
    expect(all).toContain(first.id);
    expect(all).toContain(second.id);
    expect(all.filter((id) => id === first.id)).toHaveLength(1);
  });

  it('does not prune events that are not old enough, even as the leader', async () => {
    const published = await seedEvent(seedDb, ledger, { published: true });
    const { sent } = startRelay();
    const waiting = await seedEvent(seedDb, ledger);
    await vi.waitFor(async () => expect(await isPublished(waiting.id)).toBe(true), {
      timeout: 5_000,
    });

    expect(sent).toEqual([waiting.id]);
    expect(await isPublished(published.id)).toBe(true); // still there: it is far younger than the retention
  });
});
