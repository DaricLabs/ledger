import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../core/config/env.config.js';
import type { ILeaderElection, ILeadership } from '../../application/ports/leader-election.port.js';
import type { IWorkerMetrics } from '../../application/ports/worker-metrics.port.js';
import type {
  ISweepPage,
  SweepLedgersUseCase,
} from '../../application/use-cases/sweep-ledgers.use-case.js';
import { AnchorNotStoredError } from '../../domain/errors/anchor-not-stored.error.js';
import { SignedAnchorRejectedError } from '../../domain/errors/signed-anchor-rejected.error.js';
import { AnchorWorkerPoller } from './anchor-worker.poller.js';

/** A leadership that a test can end, as the lock connection failing would. */
function fakeLeadership() {
  const lost = new AbortController();
  return {
    lost: lost.signal,
    release: vi.fn<ILeadership['release']>(async () => lost.abort(new Error('released'))),
    lose: () => lost.abort(new Error('The connection of the lock ended')),
  };
}

const page = (values: Partial<ISweepPage> = {}): ISweepPage => ({
  signed: [],
  failures: [],
  longestWaitMs: 0,
  backlog: false,
  suspended: false,
  ...values,
});

type Sweep = SweepLedgersUseCase['execute'];

async function* pagesOf(...pages: ISweepPage[]): AsyncGenerator<ISweepPage, void, void> {
  yield* pages;
}

/** A sweep that lasts until `end` settles. It notes the signal that would abort it. */
function sweepUntil(signals: AbortSignal[], end: (abort: AbortSignal) => Promise<unknown>): Sweep {
  return async function* (_stop, abort) {
    signals.push(abort);
    await end(abort);
    yield page();
  };
}

const aborted = (signal: AbortSignal) =>
  new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));

describe('AnchorWorkerPoller', () => {
  const execute = vi.fn<Sweep>();
  const reset = vi.fn();
  const sweep = { execute, reset, blockedLedgers: 2 } as unknown as SweepLedgersUseCase;
  const tryAcquire = vi.fn<ILeaderElection['tryAcquire']>();
  const metrics = {
    heartbeat: vi.fn(),
    leadershipAcquired: vi.fn(),
    leadershipEnded: vi.fn<IWorkerMetrics['leadershipEnded']>(),
    anchorStored: vi.fn<IWorkerMetrics['anchorStored']>(),
    signatureNotStored: vi.fn(),
    ledgerFailed: vi.fn<IWorkerMetrics['ledgerFailed']>(),
    sweepFailed: vi.fn(),
    sweepCompleted: vi.fn<IWorkerMetrics['sweepCompleted']>(),
  };
  let leadership: ReturnType<typeof fakeLeadership>;
  let poller: AnchorWorkerPoller | undefined;
  let errorLog: ReturnType<typeof vi.spyOn>;

  function createPoller(intervalMs = 60_000, shutdownGraceMs = 1_000): AnchorWorkerPoller {
    const values: Partial<Env> = {
      ANCHOR_POLL_INTERVAL_MS: intervalMs,
      ANCHOR_SHUTDOWN_GRACE_MS: shutdownGraceMs,
      ANCHOR_LEADER_RETRY_MS: 10,
    };
    const config = { get: (name: keyof Env) => values[name] } as unknown as ConfigService<
      Env,
      true
    >;
    poller = new AnchorWorkerPoller(sweep, { tryAcquire }, metrics, config);
    return poller;
  }

  beforeEach(() => {
    vi.resetAllMocks();
    execute.mockImplementation(() => pagesOf(page()));
    leadership = fakeLeadership();
    tryAcquire.mockResolvedValue(leadership);
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    errorLog = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    await poller?.beforeApplicationShutdown(); // never leave a loop running between tests
    poller = undefined;
    vi.restoreAllMocks();
  });

  it('sweeps again at once while there is a backlog, and then waits', async () => {
    execute
      .mockImplementationOnce(() => pagesOf(page({ backlog: true })))
      .mockImplementationOnce(() => pagesOf(page(), page({ backlog: true })));
    const worker = createPoller();

    worker.onApplicationBootstrap();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(3));
    await worker.beforeApplicationShutdown(); // also proves that a stop cuts the wait short

    expect(execute).toHaveBeenCalledTimes(3);
  });

  it('does not hurry over a backlog while signing is failing', async () => {
    execute.mockImplementation(() => pagesOf(page({ backlog: true, suspended: true })));
    const worker = createPoller();

    worker.onApplicationBootstrap();
    await vi.waitFor(() => expect(metrics.sweepCompleted).toHaveBeenCalled());
    await worker.beforeApplicationShutdown();

    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('reports what was signed and what failed', async () => {
    const ledger = { organizationId: 'org', ledgerId: 'ledger' };
    const signed = { ...ledger, fromSeq: 3n, toSeq: 7n, digest: 'ab' };
    const failure = { ...ledger, attempts: 1, retryInMs: 500 };
    execute.mockImplementationOnce(() =>
      pagesOf(
        page({
          signed: [
            { ...signed, status: 'anchored' },
            { ...signed, status: 'superseded' },
          ],
          failures: [
            { ...failure, reason: 'blocked', error: new Error('bad') },
            {
              ...failure,
              reason: 'internal',
              error: new AnchorNotStoredError('cd', { cause: new Error('database') }),
            },
            {
              ...failure,
              reason: 'signer',
              error: new SignedAnchorRejectedError('The signer changed root', 'ef'),
            },
          ],
          longestWaitMs: 40,
        }),
        page({ longestWaitMs: 900 }),
      ),
    );
    const worker = createPoller();

    worker.onApplicationBootstrap();
    await vi.waitFor(() => expect(metrics.sweepCompleted).toHaveBeenCalled());

    expect(metrics.anchorStored).toHaveBeenCalledExactlyOnceWith(5);
    expect(metrics.signatureNotStored).toHaveBeenCalledTimes(3);
    expect(metrics.ledgerFailed.mock.calls).toEqual([['blocked'], ['internal'], ['signer']]);
    expect(metrics.sweepCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ longestWaitMs: 900, blockedLedgers: 2 }),
    );
    // The blocked ledger, and one line for each signature that was not stored.
    expect(errorLog).toHaveBeenCalledTimes(4);
  });

  it('says that signing works again only once something was signed', async () => {
    const signed = {
      organizationId: 'org',
      ledgerId: 'ledger',
      status: 'anchored',
      fromSeq: 1n,
      toSeq: 1n,
      digest: 'ab',
    } as const;
    const logLog = vi.spyOn(Logger.prototype, 'log');
    const recoveries = () =>
      logLog.mock.calls.filter(([message]) => message === 'Signing is no longer failing').length;
    let afterIdleSweep: number | undefined;
    execute
      .mockImplementationOnce(() => pagesOf(page({ suspended: true })))
      .mockImplementationOnce(() => pagesOf(page())) // every failed ledger is still waiting
      .mockImplementationOnce(() => {
        afterIdleSweep = recoveries();
        return pagesOf(page({ signed: [signed] }));
      });
    const worker = createPoller(10);

    worker.onApplicationBootstrap();
    await vi.waitFor(() => expect(recoveries()).toBe(1));

    expect(afterIdleSweep).toBe(0);
  });

  it('keeps going after a sweep that cannot read the ledgers', async () => {
    execute.mockImplementationOnce(() => {
      throw new Error('database gone');
    });
    const worker = createPoller(10);

    worker.onApplicationBootstrap();
    await vi.waitFor(() => expect(metrics.sweepCompleted).toHaveBeenCalled());

    expect(metrics.sweepFailed).toHaveBeenCalledTimes(1);
  });

  it('does not sweep while another instance is the leader', async () => {
    tryAcquire.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('unreachable'));
    const worker = createPoller();

    worker.onApplicationBootstrap();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

    expect(tryAcquire).toHaveBeenCalledTimes(3);
  });

  it('aborts the work when the leadership is lost, and forgets what it knew', async () => {
    const signals: AbortSignal[] = [];
    execute.mockImplementationOnce(sweepUntil(signals, aborted));
    tryAcquire.mockResolvedValueOnce(leadership).mockResolvedValue(undefined);
    const worker = createPoller();

    worker.onApplicationBootstrap();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    leadership.lose();
    await vi.waitFor(() => expect(metrics.leadershipEnded).toHaveBeenCalledWith('lost'));

    expect(signals[0].aborted).toBe(true);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(metrics.sweepCompleted).not.toHaveBeenCalled();
  });

  it('lets the work in progress finish on shutdown, then gives the leadership up', async () => {
    let finish = (): void => {};
    const signals: AbortSignal[] = [];
    execute.mockImplementationOnce(
      sweepUntil(signals, () => new Promise<void>((resolve) => (finish = resolve))),
    );
    const worker = createPoller();
    worker.onApplicationBootstrap();
    await vi.waitFor(() => expect(signals).toHaveLength(1));

    const stopped = worker.beforeApplicationShutdown();
    // Within the grace time the work goes on, and the lock is still held.
    expect(signals[0].aborted).toBe(false);
    expect(leadership.release).not.toHaveBeenCalled();
    finish();
    await stopped;

    expect(leadership.release).toHaveBeenCalledTimes(1);
    expect(metrics.leadershipEnded).toHaveBeenCalledWith('stopped');
  });

  it('aborts work that does not finish within the grace time', async () => {
    const signals: AbortSignal[] = [];
    execute.mockImplementationOnce(sweepUntil(signals, aborted));
    const worker = createPoller(60_000, 20);
    worker.onApplicationBootstrap();
    await vi.waitFor(() => expect(signals).toHaveLength(1));

    await worker.beforeApplicationShutdown();

    expect(signals[0].aborted).toBe(true);
  });
});
