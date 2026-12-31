import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { BeforeApplicationShutdown, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../../core/config/env.config.js';
import {
  LEADER_ELECTION,
  type ILeaderElection,
  type ILeadership,
} from '../../application/ports/leader-election.port.js';
import {
  WORKER_METRICS,
  type IWorkerMetrics,
} from '../../application/ports/worker-metrics.port.js';
import {
  SweepLedgersUseCase,
  type ISweepPage,
} from '../../application/use-cases/sweep-ledgers.use-case.js';
import { UnstoredSignatureError } from '../../domain/errors/unstored-signature.error.js';

/**
 * Drives the worker: for the life of the process it sweeps over the ledgers
 * again and again. It is the entry point of this app, like a controller is for
 * an HTTP API.
 *
 * Only the leader sweeps (see {@link ILeaderElection}). Every instance loops:
 * while it is not the leader it tries to take the lock every
 * `ANCHOR_LEADER_RETRY_MS`.
 *
 * After a sweep that left a full batch behind, the next one starts at once,
 * otherwise after `ANCHOR_POLL_INTERVAL_MS`. A sweep that cannot read the
 * ledgers is logged and tried again, so the loop never dies from an error.
 *
 * A blocked ledger is logged at error level. That line is the alert, together
 * with the `anchor_worker_blocked_ledgers` metric. A signature that was not
 * stored is logged at error level too, so that a quieter `LOG_LEVEL` keeps the
 * line that explains the signer's audit log.
 *
 * On shutdown no further ledger is started and the ones in progress may finish.
 * After `ANCHOR_SHUTDOWN_GRACE_MS` their calls to the signer are aborted: their
 * entries stay unanchored and are anchored after the next start. All of this
 * happens before the database pool closes.
 */
@Injectable()
export class AnchorWorkerPoller implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(AnchorWorkerPoller.name);
  /** Tells the loop to stop: no new ledger starts and the wait ends. */
  private readonly stopController = new AbortController();
  /** Aborts the ledgers in progress. Only used when they are too slow to finish on shutdown. */
  private readonly abortController = new AbortController();
  private readonly intervalMs: number;
  private readonly shutdownGraceMs: number;
  private readonly leaderRetryMs: number;
  /**
   * Set when a sweep stops signing, until one signs again. A sweep that only
   * skips the failed ledgers proves no recovery.
   */
  private signingFailing = false;
  private loop: Promise<void> | undefined;

  constructor(
    private readonly sweepLedgers: SweepLedgersUseCase,
    @Inject(LEADER_ELECTION) private readonly election: ILeaderElection,
    @Inject(WORKER_METRICS) private readonly metrics: IWorkerMetrics,
    config: ConfigService<Env, true>,
  ) {
    this.intervalMs = config.get('ANCHOR_POLL_INTERVAL_MS', { infer: true });
    this.shutdownGraceMs = config.get('ANCHOR_SHUTDOWN_GRACE_MS', { infer: true });
    this.leaderRetryMs = config.get('ANCHOR_LEADER_RETRY_MS', { infer: true });
  }

  /** Starts the loop. It is not awaited: the loop lives as long as the app. */
  onApplicationBootstrap(): void {
    this.loop = this.run();
    this.logger.log(
      { pollIntervalMs: this.intervalMs, leaderRetryMs: this.leaderRetryMs },
      'Anchor worker started',
    );
  }

  /** Stops the loop and waits for the ledgers in progress, up to the grace time. */
  async beforeApplicationShutdown(): Promise<void> {
    this.stopController.abort();
    if (this.loop === undefined) {
      return;
    }

    const cancelGrace = new AbortController();
    const graceOver = sleep(this.shutdownGraceMs, true, { signal: cancelGrace.signal }).catch(
      () => false, // cancelled: the loop ended in time
    );
    const loopEnded = this.loop.then(() => false);
    if (await Promise.race([graceOver, loopEnded])) {
      this.logger.warn(
        { shutdownGraceMs: this.shutdownGraceMs },
        'Anchoring did not finish in time, aborting the calls to the signer',
      );
      this.abortController.abort(new Error('The anchor worker is shutting down'));
    }
    cancelGrace.abort();

    await this.loop;
    this.logger.log('Anchor worker stopped');
  }

  /** The election loop: wait for the leadership, lead until it ends, and start over. */
  private async run(): Promise<void> {
    const { signal: stop } = this.stopController;
    // Only the stop signal can end a wait early, and then the loop ends.
    const wait = () =>
      sleep(this.leaderRetryMs, undefined, { signal: stop }).catch(() => undefined);
    let waitingLogged = false;
    while (!stop.aborted) {
      this.metrics.heartbeat();
      let leadership: ILeadership | undefined;
      try {
        leadership = await this.election.tryAcquire();
      } catch (error) {
        this.logger.error({ err: error }, 'Could not try to become the leader, will retry');
        await wait();
        continue;
      }

      if (leadership === undefined) {
        // Say it once per wait, not on every try: a standby may wait for days.
        this.logger[waitingLogged ? 'debug' : 'log'](
          'Another anchor worker is the leader, waiting',
        );
        waitingLogged = true;
        await wait();
        continue;
      }

      waitingLogged = false;
      await this.lead(leadership);
      // After a lost lock, this keeps a flapping connection from becoming a hot loop.
      await wait();
    }
  }

  /** One term as the leader: runs until the app stops or the leadership is lost. */
  private async lead(leadership: ILeadership): Promise<void> {
    this.logger.log('This anchor worker is now the leader');
    this.metrics.leadershipAcquired();
    const term = AbortSignal.any([this.stopController.signal, leadership.lost]);
    const abort = AbortSignal.any([this.abortController.signal, leadership.lost]);
    try {
      while (!term.aborted) {
        this.metrics.heartbeat();
        if (await this.sweepOnce(term, abort)) {
          continue;
        }
        // Only the end of the term can end the wait early, and then the loop ends.
        await sleep(this.intervalMs, undefined, { signal: term }).catch(() => undefined);
      }
    } finally {
      // Read before `release`, which aborts the signal too.
      const lost = leadership.lost.aborted;
      await leadership.release();
      this.sweepLedgers.reset();
      this.signingFailing = false;
      this.metrics.leadershipEnded(lost ? 'lost' : 'stopped');
      if (lost) {
        this.logger.warn(
          { err: leadership.lost.reason },
          'The leadership was lost, this worker stopped and will try to lead again',
        );
      } else {
        this.logger.log('This anchor worker gave the leadership up');
      }
    }
  }

  /**
   * One sweep over all ledgers. It never throws.
   *
   * @returns True when the next sweep should start at once.
   */
  private async sweepOnce(term: AbortSignal, abort: AbortSignal): Promise<boolean> {
    const startedAt = performance.now();
    let longestWaitMs = 0;
    let backlog = false;
    let signed = false;
    let suspended = false;
    try {
      for await (const page of this.sweepLedgers.execute(term, abort)) {
        this.metrics.heartbeat();
        this.report(page);
        longestWaitMs = Math.max(longestWaitMs, page.longestWaitMs);
        backlog ||= page.backlog;
        signed ||= page.signed.length > 0;
        suspended ||= page.suspended;
      }
    } catch (error) {
      this.metrics.sweepFailed();
      this.logger.error({ err: error }, 'Could not read the ledgers, will retry');
      return false;
    }
    if (term.aborted) {
      return false; // not every ledger was looked at
    }

    this.metrics.sweepCompleted({
      durationMs: performance.now() - startedAt,
      longestWaitMs,
      blockedLedgers: this.sweepLedgers.blockedLedgers,
    });
    if (suspended && !this.signingFailing) {
      this.signingFailing = true;
      this.logger.error('Signing is failing again and again, check the signer and the database');
    } else if (!suspended && signed && this.signingFailing) {
      this.signingFailing = false;
      this.logger.log('Signing is no longer failing');
    }
    return backlog && !suspended;
  }

  private report({ signed, failures }: ISweepPage): void {
    for (const { status, fromSeq, toSeq, ...ledger } of signed) {
      const fields = { ...ledger, fromSeq: fromSeq.toString(), toSeq: toSeq.toString() };
      if (status === 'anchored') {
        this.metrics.anchorStored(Number(toSeq - fromSeq + 1n));
        this.logger.debug(fields, 'Anchor stored');
      } else {
        this.metrics.signatureNotStored();
        this.logger.error(fields, 'Signed, but another writer had already anchored these entries');
      }
    }

    for (const { error, ...failure } of failures) {
      this.metrics.ledgerFailed(failure.reason);
      const unstored = error instanceof UnstoredSignatureError;
      if (unstored) {
        this.metrics.signatureNotStored();
      }
      const fields = { err: error, ...failure };
      if (failure.reason === 'blocked') {
        this.logger.error(fields, 'Ledger is blocked: it is not anchored until this is fixed');
      } else {
        this.logger[unstored ? 'error' : 'warn'](fields, 'Anchoring failed, will retry');
      }
    }
  }
}
