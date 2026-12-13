import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../core/config/env.config.js';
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
}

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
  let poller: OutboxRelayPoller | undefined;
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  function createPoller(settings: IPollerSettings = {}): OutboxRelayPoller {
    const values: Partial<Env> = {
      RELAY_POLL_INTERVAL_MS: settings.intervalMs ?? 10,
      RELAY_BATCH_SIZE: settings.batchSize ?? 100,
      RELAY_PUBLISH_TIMEOUT_MS: settings.publishTimeoutMs ?? 60_000,
      RELAY_SHUTDOWN_GRACE_MS: settings.shutdownGraceMs ?? 1_000,
    };
    const config = { get: (key: keyof Env) => values[key] } as unknown as ConfigService<Env, true>;
    poller = new OutboxRelayPoller(publishBatch, config);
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

    finishRun(100); // a full batch: without the stop it would run again at once
    await stopping;

    expect(stopped).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false); // it finished inside the grace time, no abort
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
});
