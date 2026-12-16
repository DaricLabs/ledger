import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../core/config/env.config.js';
import type { ILeaderElection, ILeadership } from '../../application/ports/leader-election.port.js';
import type { IRelayMetrics } from '../../application/ports/relay-metrics.port.js';
import type {
  IPruneResult,
  PruneOutboxUseCase,
} from '../../application/use-cases/prune-outbox.use-case.js';
import type {
  IPublishBatchResult,
  PublishOutboxBatchUseCase,
} from '../../application/use-cases/publish-outbox-batch.use-case.js';
import { EventRejectedError } from '../../domain/errors/event-rejected.error.js';
import { PublishFailedError } from '../../domain/errors/publish-failed.error.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';
import { OutboxRelayPoller } from './outbox-relay.poller.js';

interface IPollerSettings {
  intervalMs?: number;
  batchSize?: number;
  publishTimeoutMs?: number;
  shutdownGraceMs?: number;
  leaderRetryMs?: number;
  pruneIntervalMs?: number;
}

/** A leadership that a test can end, as the lock connection failing would. */
interface IFakeLeadership extends ILeadership {
  lose(reason?: Error): void;
  readonly release: ReturnType<typeof vi.fn<() => Promise<void>>>;
}

function fakeLeadership(): IFakeLeadership {
  const lost = new AbortController();
  const release = vi.fn<() => Promise<void>>(async () => {
    lost.abort(new Error('The lock was released')); // like the real one
  });
  return {
    lost: lost.signal,
    release,
    lose: (reason = new Error('The connection of the lock ended')) => lost.abort(reason),
  };
}

/** Nothing left to delete. */
const pruned = (deleted = 0): IPruneResult => ({ deleted, caughtUp: true });

/** A run that read and published `n` events and failed nowhere. */
function ran(n: number): IPublishBatchResult {
  return { read: n, published: n };
}

const poisonedEvent: IRelayEvent = {
  id: '42',
  organizationId: 'org-1',
  ledgerId: 'ledger-1',
  logSeq: '7',
  aggregateType: 'transaction',
  aggregateId: 'tx-7',
  eventType: 'ledger.transaction.created',
  eventVersion: 1,
  payload: {},
  createdAt: new Date('2026-12-12T10:00:00Z'),
  publishAttempts: 0,
};

describe('OutboxRelayPoller', () => {
  const execute = vi.fn<(batchSize: number, signal: AbortSignal) => Promise<IPublishBatchResult>>();
  const publishBatch = { execute } as unknown as PublishOutboxBatchUseCase;
  const prune = vi.fn<() => Promise<IPruneResult>>();
  const pruneOutbox = { execute: prune } as unknown as PruneOutboxUseCase;
  const tryAcquire = vi.fn<ILeaderElection['tryAcquire']>();
  const election: ILeaderElection = { tryAcquire };
  const metrics = {
    heartbeat: vi.fn<IRelayMetrics['heartbeat']>(),
    leadershipAcquired: vi.fn<IRelayMetrics['leadershipAcquired']>(),
    leadershipEnded: vi.fn<IRelayMetrics['leadershipEnded']>(),
    eventsPublished: vi.fn<IRelayMetrics['eventsPublished']>(),
    publishFailed: vi.fn<IRelayMetrics['publishFailed']>(),
    eventsPruned: vi.fn<IRelayMetrics['eventsPruned']>(),
  };
  let leadership: IFakeLeadership;
  let poller: OutboxRelayPoller | undefined;
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  function createPoller(settings: IPollerSettings = {}): OutboxRelayPoller {
    const values: Partial<Env> = {
      RELAY_POLL_INTERVAL_MS: settings.intervalMs ?? 10,
      RELAY_BATCH_SIZE: settings.batchSize ?? 100,
      RELAY_PUBLISH_TIMEOUT_MS: settings.publishTimeoutMs ?? 60_000,
      RELAY_SHUTDOWN_GRACE_MS: settings.shutdownGraceMs ?? 1_000,
      RELAY_LEADER_RETRY_MS: settings.leaderRetryMs ?? 10,
      // A minute: unless a test asks for a prune, the one at the start of a term is the only one.
      RELAY_PRUNE_INTERVAL_MS: settings.pruneIntervalMs ?? 60_000,
    };
    const config = { get: (key: keyof Env) => values[key] } as unknown as ConfigService<Env, true>;
    poller = new OutboxRelayPoller(publishBatch, pruneOutbox, election, metrics, config);
    return poller;
  }

  /** A publish that never ends by itself: it only rejects when its signal aborts. */
  function hang(
    signals: AbortSignal[] = [],
  ): (n: number, signal: AbortSignal) => Promise<IPublishBatchResult> {
    return (_batchSize, signal) =>
      new Promise<IPublishBatchResult>((_resolve, reject) => {
        signals.push(signal);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
  }

  beforeEach(() => {
    vi.resetAllMocks();
    execute.mockResolvedValue(ran(0));
    prune.mockResolvedValue(pruned());
    leadership = fakeLeadership();
    tryAcquire.mockResolvedValue(leadership);
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => {});
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    await poller?.beforeApplicationShutdown(); // never leave a loop running between tests
    poller = undefined;
    vi.restoreAllMocks();
  });

  it('runs again at once while batches are full, and then waits', async () => {
    execute.mockResolvedValueOnce(ran(3)).mockResolvedValueOnce(ran(3)).mockResolvedValue(ran(1));
    // The wait is a minute: if the poller waited after a full batch, the test would time out.
    const relay = createPoller({ intervalMs: 60_000, batchSize: 3 });

    relay.onApplicationBootstrap();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(3));
    await relay.beforeApplicationShutdown(); // also proves that a stop cuts the wait short

    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute).toHaveBeenCalledWith(3, expect.any(AbortSignal));
  });

  it('runs again after the interval when no event is waiting', async () => {
    const relay = createPoller({ intervalMs: 10 });

    relay.onApplicationBootstrap();

    await vi.waitFor(() => expect(execute.mock.calls.length).toBeGreaterThanOrEqual(3));
  });

  it('logs a failed run with the error as a field, and tries again', async () => {
    execute.mockRejectedValueOnce(new Error('broker down')).mockResolvedValue(ran(0));
    const relay = createPoller({ batchSize: 100 });

    relay.onApplicationBootstrap();

    await vi.waitFor(() => expect(execute.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toMatchObject({
      err: new Error('broker down'),
      batchSize: 100,
    });
  });

  it('does not run again after a failure until the interval has passed', async () => {
    execute.mockRejectedValue(new Error('broker down'));
    const relay = createPoller({ intervalMs: 60_000 });

    relay.onApplicationBootstrap();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('logs a failed publish that was recorded for a retry, and waits the interval', async () => {
    const failure = new PublishFailedError('broker down');
    execute.mockResolvedValue({ read: 100, published: 0, failure }); // a full batch, but it failed
    const relay = createPoller({ intervalMs: 60_000, batchSize: 100 });

    relay.onApplicationBootstrap();
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(error.mock.calls[0]?.[0]).toMatchObject({ err: failure, batchSize: 100 });
    expect(execute).toHaveBeenCalledTimes(1); // no hot loop against a broker that is down
  });

  it('raises an alert for a poisoned event, with what an operator needs, and goes on at once', async () => {
    const failure = new EventRejectedError('42', 'Kafka refused the event (MESSAGE_TOO_LARGE)');
    execute
      .mockResolvedValueOnce({ read: 3, published: 1, poisoned: poisonedEvent, failure })
      .mockResolvedValue(ran(0));
    // The wait is a minute: a second run proves that the poller did not wait after the poison.
    const relay = createPoller({ intervalMs: 60_000, batchSize: 3 });

    relay.onApplicationBootstrap();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));

    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toEqual({
      err: failure,
      eventId: '42',
      organizationId: 'org-1',
      ledgerId: 'ledger-1',
      logSeq: '7',
      eventType: 'ledger.transaction.created',
    });
    expect(String(error.mock.calls[0]?.[1])).toContain('poisoned');
  });

  it('logs a failure that was cut short by a shutdown abort as a warning', async () => {
    const signals: AbortSignal[] = [];
    execute.mockImplementation(async (_batchSize, signal) => {
      signals.push(signal);
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      return { read: 1, published: 0, failure: new PublishFailedError('aborted') };
    });
    const relay = createPoller({ shutdownGraceMs: 30 });
    relay.onApplicationBootstrap();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

    await relay.beforeApplicationShutdown();

    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it('aborts a publish that takes too long, logs it, and tries again', async () => {
    execute.mockImplementation(hang());
    const relay = createPoller({ publishTimeoutMs: 1_000 });
    // Real timers: the timeout is the minimum the env schema allows, so the test waits about a second.
    relay.onApplicationBootstrap();

    await vi.waitFor(() => expect(execute.mock.calls.length).toBeGreaterThanOrEqual(2), {
      timeout: 4_000,
    });
    expect(error.mock.calls[0]?.[0]).toMatchObject({ err: { name: 'TimeoutError' } });
  });

  it('lets the run in progress finish when it stops, and starts no other', async () => {
    const signals: AbortSignal[] = [];
    let finishRun!: (published: number) => void;
    execute.mockImplementationOnce(
      (_batchSize, signal) =>
        new Promise<IPublishBatchResult>((resolve) => {
          signals.push(signal);
          finishRun = (published) => resolve(ran(published));
        }),
    );
    const relay = createPoller({ shutdownGraceMs: 1_000 });
    relay.onApplicationBootstrap();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

    let stopped = false;
    const stopping = relay.beforeApplicationShutdown().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(stopped).toBe(false); // still waiting for the run

    expect(signals[0]?.aborted).toBe(false); // inside the grace time, so nothing aborts the run
    finishRun(100); // a full batch: without the stop it would run again at once
    await stopping;

    expect(stopped).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('aborts the publish when the run does not finish inside the grace time', async () => {
    const signals: AbortSignal[] = [];
    execute.mockImplementation(hang(signals));
    const relay = createPoller({ shutdownGraceMs: 30 });
    relay.onApplicationBootstrap();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

    await relay.beforeApplicationShutdown();

    expect(signals[0]?.aborted).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled(); // an abort by shutdown is a warning, not an error
    expect(warn).toHaveBeenCalled();
  });

  it('can be stopped without having been started', async () => {
    const relay = createPoller();

    await expect(relay.beforeApplicationShutdown()).resolves.toBeUndefined();
  });

  describe('leadership', () => {
    it('publishes nothing while another relay is the leader, and keeps trying for the lock', async () => {
      tryAcquire.mockResolvedValue(undefined);
      const relay = createPoller({ leaderRetryMs: 10 });

      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(tryAcquire.mock.calls.length).toBeGreaterThanOrEqual(3));

      expect(execute).not.toHaveBeenCalled();
      expect(prune).not.toHaveBeenCalled();
      expect(metrics.leadershipAcquired).not.toHaveBeenCalled();
    });

    it('says once that it waits, not on every try', async () => {
      const log = vi.spyOn(Logger.prototype, 'log');
      tryAcquire.mockResolvedValue(undefined);
      const relay = createPoller({ leaderRetryMs: 10 });

      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(tryAcquire.mock.calls.length).toBeGreaterThanOrEqual(4));

      const waiting = log.mock.calls.filter(([message]) => String(message).includes('waiting'));
      expect(waiting).toHaveLength(1);
    });

    it('starts publishing when the lock becomes free', async () => {
      tryAcquire.mockResolvedValueOnce(undefined).mockResolvedValue(leadership);
      const relay = createPoller({ leaderRetryMs: 10 });

      relay.onApplicationBootstrap();

      await vi.waitFor(() => expect(execute).toHaveBeenCalled());
      expect(metrics.leadershipAcquired).toHaveBeenCalledTimes(1);
    });

    it('logs a failed try for the lock as an error and tries again, without publishing', async () => {
      tryAcquire.mockRejectedValueOnce(new Error('database down')).mockResolvedValue(undefined);
      const relay = createPoller({ leaderRetryMs: 10 });

      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(tryAcquire.mock.calls.length).toBeGreaterThanOrEqual(2));

      expect(error.mock.calls[0]?.[0]).toMatchObject({ err: new Error('database down') });
      expect(execute).not.toHaveBeenCalled();
    });

    it('gives the leadership up when it stops, so another relay can take over', async () => {
      const relay = createPoller();
      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(execute).toHaveBeenCalled());

      await relay.beforeApplicationShutdown();

      expect(leadership.release).toHaveBeenCalledTimes(1);
      expect(metrics.leadershipEnded).toHaveBeenCalledWith('stopped');
      expect(warn).not.toHaveBeenCalled();
    });

    it('gives the run a signal that aborts when the leadership is lost, and warns, not errors', async () => {
      const signals: AbortSignal[] = [];
      execute.mockImplementation(hang(signals));
      tryAcquire.mockResolvedValueOnce(leadership).mockResolvedValue(undefined);
      const relay = createPoller();
      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

      leadership.lose(new Error('The connection of the lock ended'));
      await vi.waitFor(() => expect(leadership.release).toHaveBeenCalled());

      expect(signals[0]?.aborted).toBe(true);
      expect(error).not.toHaveBeenCalled();
      expect(metrics.leadershipEnded).toHaveBeenCalledWith('lost');
      expect(metrics.publishFailed).not.toHaveBeenCalled(); // an abort of ours says nothing about the broker
      const warned = warn.mock.calls.map((call: unknown[]) => call[0]);
      expect(warned).toContainEqual({ err: new Error('The connection of the lock ended') });
    });

    it('goes back to waiting for the lock after losing it, and takes it again when it can', async () => {
      const second = fakeLeadership();
      tryAcquire.mockResolvedValueOnce(leadership).mockResolvedValueOnce(second);
      execute.mockImplementation(hang());
      const relay = createPoller({ leaderRetryMs: 10, shutdownGraceMs: 30 });
      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

      leadership.lose();
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));

      expect(metrics.leadershipAcquired).toHaveBeenCalledTimes(2);
    });

    it('does not start a run when the leadership was lost before the first one', async () => {
      leadership.lose();
      tryAcquire.mockResolvedValueOnce(leadership).mockResolvedValue(undefined);
      const relay = createPoller();

      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(leadership.release).toHaveBeenCalled());

      expect(execute).not.toHaveBeenCalled();
      expect(metrics.leadershipEnded).toHaveBeenCalledWith('lost');
    });

    it('beats the heartbeat on every pass, leader or not', async () => {
      tryAcquire.mockResolvedValueOnce(undefined).mockResolvedValue(leadership);
      const relay = createPoller({ leaderRetryMs: 10, intervalMs: 10 });

      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(execute.mock.calls.length).toBeGreaterThanOrEqual(2));

      // One pass as a standby, one to take the lock, and a pass for each run.
      expect(metrics.heartbeat.mock.calls.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('pruning', () => {
    it('prunes after a run when it is the leader, and counts what it deleted', async () => {
      prune.mockResolvedValue(pruned(12));
      const relay = createPoller({ intervalMs: 60_000 });

      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(prune).toHaveBeenCalledTimes(1));

      expect(execute).toHaveBeenCalledTimes(1); // publish first, prune after
      expect(metrics.eventsPruned).toHaveBeenCalledWith(12);
    });

    it('waits for the prune interval when nothing is left to delete', async () => {
      const relay = createPoller({ intervalMs: 10, pruneIntervalMs: 60_000 });

      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(execute.mock.calls.length).toBeGreaterThanOrEqual(4));

      expect(prune).toHaveBeenCalledTimes(1);
    });

    it('prunes again at once while the last batch was full', async () => {
      prune
        .mockResolvedValueOnce({ deleted: 1_000, caughtUp: false })
        .mockResolvedValueOnce({ deleted: 1_000, caughtUp: false })
        .mockResolvedValue(pruned(5));
      // Waits a minute between runs: only a full prune batch can make it go on sooner.
      const relay = createPoller({ intervalMs: 60_000, pruneIntervalMs: 60_000 });

      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(prune).toHaveBeenCalledTimes(3));

      expect(metrics.eventsPruned.mock.calls.map(([count]) => count)).toEqual([1_000, 1_000, 5]);
    });

    it('logs a failed prune, goes on publishing, and tries again after the prune interval', async () => {
      prune.mockRejectedValue(new Error('delete failed'));
      const relay = createPoller({ intervalMs: 10, pruneIntervalMs: 60_000 });

      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(execute.mock.calls.length).toBeGreaterThanOrEqual(4));

      expect(prune).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0]?.[0]).toMatchObject({ err: new Error('delete failed') });
      expect(String(error.mock.calls[0]?.[1])).toContain('Pruning failed');
      expect(metrics.eventsPruned).not.toHaveBeenCalled();
    });

    it('does not prune after the leadership ended', async () => {
      execute.mockImplementation(hang());
      tryAcquire.mockResolvedValueOnce(leadership).mockResolvedValue(undefined);
      const relay = createPoller();
      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

      leadership.lose();
      await vi.waitFor(() => expect(leadership.release).toHaveBeenCalled());

      expect(prune).not.toHaveBeenCalled();
    });
  });

  describe('metrics', () => {
    it('counts the published events', async () => {
      execute.mockResolvedValueOnce(ran(3)).mockResolvedValue(ran(0));
      const relay = createPoller({ batchSize: 3 });

      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(metrics.eventsPublished).toHaveBeenCalledWith(3));

      expect(metrics.eventsPublished).toHaveBeenCalledTimes(1); // a run with none counts nothing
    });

    it('counts a failure that will be retried as transient', async () => {
      execute.mockResolvedValue({ read: 2, published: 0, failure: new PublishFailedError('down') });
      const relay = createPoller({ intervalMs: 60_000 });

      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(metrics.publishFailed).toHaveBeenCalledWith('transient'));

      expect(metrics.publishFailed).toHaveBeenCalledTimes(1);
    });

    it('counts a poison as rejected, and the events stored before it as published', async () => {
      const failure = new EventRejectedError('42', 'refused');
      execute
        .mockResolvedValueOnce({ read: 3, published: 1, poisoned: poisonedEvent, failure })
        .mockResolvedValue(ran(0));
      const relay = createPoller({ batchSize: 3 });

      relay.onApplicationBootstrap();
      await vi.waitFor(() => expect(metrics.publishFailed).toHaveBeenCalledWith('rejected'));

      expect(metrics.publishFailed).toHaveBeenCalledTimes(1);
      expect(metrics.eventsPublished).toHaveBeenCalledWith(1);
    });
  });
});
