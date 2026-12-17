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
import { RELAY_METRICS, type IRelayMetrics } from '../../application/ports/relay-metrics.port.js';
import { PruneOutboxUseCase } from '../../application/use-cases/prune-outbox.use-case.js';
import {
  PublishOutboxBatchUseCase,
  type IPublishBatchResult,
} from '../../application/use-cases/publish-outbox-batch.use-case.js';

/**
 * Drives the relay: for the life of the process it runs the publish use case again and again,
 * and now and then the prune use case. It is the entry point of this app, like a controller is
 * for an HTTP API.
 *
 * Only the leader works. Events of one ledger must leave in order, so only one relay may
 * publish at a time (see {@link ILeaderElection}). Every instance loops: while it is not the
 * leader it only tries to take the lock every `RELAY_LEADER_RETRY_MS`; when it holds the lock
 * it publishes until it stops or loses the lock. The leader's runs are given a signal that
 * aborts when the lock is lost, so a leader that can no longer prove that it leads stops
 * sending at once instead of racing the new leader.
 *
 * One run at a time, never in parallel, so events leave in order. After a run
 * it goes on at once when the batch was full and nothing failed (a backlog; a poison
 * is handled, so it does not count as a failure), and
 * otherwise waits `RELAY_POLL_INTERVAL_MS`. A failed run is logged and tried again
 * after the same wait, so the loop never dies from an error. What the failed events
 * wait on top of that (their backoff) is recorded in the outbox, not here: the loop
 * only paces itself, and the events that are not backed off go on in the next run.
 *
 * After each publish run, the leader also deletes one batch of old published events, when
 * it is time (every `RELAY_PRUNE_INTERVAL_MS`, or at once while the last batch was full). It
 * is part of the same loop on purpose: a batch is short, nothing publishes in parallel with it,
 * and a stop or a lost lock has one place to end it. A failed prune is logged and never holds
 * publishing back.
 *
 * An event that the broker refused for good (poison) is logged at error level, with the
 * ids an operator needs, and counted in the metrics. That log line is the alert: the ledger of
 * that event is blocked until someone fixes the event and clears its mark, and nothing else
 * will tell them.
 *
 * Every run gets a signal that aborts after `RELAY_PUBLISH_TIMEOUT_MS`, so a
 * stuck broker fails the run instead of freezing the loop.
 *
 * On shutdown it stops starting runs and lets the run in progress finish. If
 * that takes longer than `RELAY_SHUTDOWN_GRACE_MS`, it aborts the publish: the
 * events stay unpublished and go out again on the next start (a duplicate at
 * worst). Then it gives the leadership up, so another instance takes over at once. All of this
 * happens before the database pool closes (`beforeApplicationShutdown` runs before any
 * `onApplicationShutdown`), so a run is never cut off by a closed pool.
 */
@Injectable()
export class OutboxRelayPoller implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(OutboxRelayPoller.name);
  /** Tells the loop to stop: no new run starts and the wait ends. */
  private readonly stopController = new AbortController();
  /** Aborts the publish of the run in progress. Only used when a run is too slow to finish on shutdown. */
  private readonly abortController = new AbortController();
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private readonly publishTimeoutMs: number;
  private readonly shutdownGraceMs: number;
  private readonly leaderRetryMs: number;
  private readonly pruneIntervalMs: number;
  /** When the next prune is due, on the `performance.now()` clock. 0 means now. */
  private nextPruneAt = 0;
  private loop: Promise<void> | undefined;

  constructor(
    private readonly publishBatch: PublishOutboxBatchUseCase,
    private readonly pruneOutbox: PruneOutboxUseCase,
    @Inject(LEADER_ELECTION) private readonly election: ILeaderElection,
    @Inject(RELAY_METRICS) private readonly metrics: IRelayMetrics,
    config: ConfigService<Env, true>,
  ) {
    this.intervalMs = config.get('RELAY_POLL_INTERVAL_MS', { infer: true });
    this.batchSize = config.get('RELAY_BATCH_SIZE', { infer: true });
    this.publishTimeoutMs = config.get('RELAY_PUBLISH_TIMEOUT_MS', { infer: true });
    this.shutdownGraceMs = config.get('RELAY_SHUTDOWN_GRACE_MS', { infer: true });
    this.leaderRetryMs = config.get('RELAY_LEADER_RETRY_MS', { infer: true });
    this.pruneIntervalMs = config.get('RELAY_PRUNE_INTERVAL_MS', { infer: true });
  }

  /** Starts the loop. It is not awaited: the loop lives as long as the app. */
  onApplicationBootstrap(): void {
    this.loop = this.run();
    this.logger.log(
      {
        batchSize: this.batchSize,
        pollIntervalMs: this.intervalMs,
        publishTimeoutMs: this.publishTimeoutMs,
        leaderRetryMs: this.leaderRetryMs,
        pruneIntervalMs: this.pruneIntervalMs,
      },
      'Relay started',
    );
  }

  /** Stops the loop and waits for the run in progress, up to the grace time. */
  async beforeApplicationShutdown(): Promise<void> {
    this.stopController.abort();
    if (this.loop === undefined) {
      return;
    }

    const cancelGrace = new AbortController();
    const graceOver = sleep(this.shutdownGraceMs, true, { signal: cancelGrace.signal }).catch(
      () => false, // cancelled: the run finished in time
    );
    const loopEnded = this.loop.then(() => false);
    if (await Promise.race([graceOver, loopEnded])) {
      this.logger.warn(
        { shutdownGraceMs: this.shutdownGraceMs },
        'Run did not finish in time, aborting its publish',
      );
      this.abortController.abort(new Error('The relay is shutting down'));
    }
    cancelGrace.abort();

    await this.loop; // the publisher must stop soon after the abort (see IEventPublisher)
    this.logger.log('Relay stopped');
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
        this.logger[waitingLogged ? 'debug' : 'log']('Another relay is the leader, waiting');
        waitingLogged = true;
        await wait();
        continue;
      }

      waitingLogged = false;
      await this.lead(leadership);
      // The term ended by a stop (and then this wait ends at once) or by a loss. After a loss,
      // wait before trying again: it keeps a flapping connection from becoming a hot loop, and
      // gives another instance a fair chance to take over.
      await wait();
    }
  }

  /** One term as the leader: runs until the app stops or the leadership is lost, then gives it up. */
  private async lead(leadership: ILeadership): Promise<void> {
    this.logger.log('This relay is now the leader');
    this.metrics.leadershipAcquired();
    this.nextPruneAt = 0; // a new leader looks at once, in case the last one stopped in the middle
    // The term ends when the app stops, or when the leadership is lost.
    const term = AbortSignal.any([this.stopController.signal, leadership.lost]);
    try {
      while (!term.aborted) {
        this.metrics.heartbeat();
        const moreToPublish = await this.runOnce(leadership);
        const moreToPrune = !term.aborted && (await this.pruneOnce());
        if (moreToPublish || moreToPrune) {
          continue;
        }
        // Only the end of the term can end the wait early, and then the loop ends.
        await sleep(this.intervalMs, undefined, { signal: term }).catch(() => undefined);
      }
    } finally {
      // Read before `release`, which aborts the signal too.
      const lost = leadership.lost.aborted;
      await leadership.release();
      this.metrics.leadershipEnded(lost ? 'lost' : 'stopped');
      if (lost) {
        this.logger.warn(
          { err: leadership.lost.reason },
          'The leadership was lost, this relay stopped publishing and will try to lead again',
        );
      } else {
        this.logger.log('This relay gave the leadership up');
      }
    }
  }

  /**
   * One run of the use case. It never throws: a failure is logged. It also waits for the
   * poll interval after a failure of the database, which says nothing about the events.
   *
   * @returns True when the next run should start at once: the batch was full, and it did not fail
   *   (a poison does not count as a failure here).
   */
  private async runOnce(leadership: ILeadership): Promise<boolean> {
    const signal = AbortSignal.any([
      this.abortController.signal,
      leadership.lost,
      AbortSignal.timeout(this.publishTimeoutMs),
    ]);
    try {
      const result = await this.publishBatch.execute(this.batchSize, signal);
      this.reportResult(result, leadership);
      // A poison is handled (that event and its ledger are now held back), so it does not slow
      // the loop down. Any other failure may be a broker outage: wait before the next try.
      const handled = result.failure === undefined || result.poisoned !== undefined;
      return handled && result.read === this.batchSize;
    } catch (error) {
      this.logFailure(error, leadership);
      return false;
    }
  }

  /**
   * Deletes one batch of old published events, if it is time. It never throws.
   *
   * @returns True when the batch was full: more may be left, and the next pass should come at once.
   */
  private async pruneOnce(): Promise<boolean> {
    if (performance.now() < this.nextPruneAt) {
      return false;
    }
    try {
      const { deleted, caughtUp } = await this.pruneOutbox.execute();
      this.metrics.eventsPruned(deleted);
      if (deleted > 0) {
        this.logger.debug({ deleted }, 'Pruned published events');
      }
      this.nextPruneAt = caughtUp ? performance.now() + this.pruneIntervalMs : 0;
      return !caughtUp;
    } catch (error) {
      this.logger.error({ err: error }, 'Pruning failed, will retry');
      this.nextPruneAt = performance.now() + this.pruneIntervalMs;
      return false;
    }
  }

  private reportResult(result: IPublishBatchResult, leadership: ILeadership): void {
    if (result.poisoned !== undefined) {
      const { id, organizationId, ledgerId, logSeq, eventType } = result.poisoned;
      this.metrics.publishFailed('rejected');
      this.logger.error(
        { err: result.failure, eventId: id, organizationId, ledgerId, logSeq, eventType },
        'Event refused by the broker and poisoned: its ledger is blocked until it is fixed',
      );
    } else if (result.failure !== undefined) {
      // An abort that the relay itself asked for (shutdown, lost leadership) says nothing about the broker.
      if (!this.abortedByRelay(leadership)) {
        this.metrics.publishFailed('transient');
      }
      this.logFailure(result.failure, leadership);
    }
    if (result.published > 0) {
      this.metrics.eventsPublished(result.published);
      this.logger.debug({ published: result.published }, 'Published events');
    }
  }

  private abortedByRelay(leadership: ILeadership): boolean {
    return this.abortController.signal.aborted || leadership.lost.aborted;
  }

  private logFailure(error: unknown, leadership: ILeadership): void {
    if (this.abortController.signal.aborted) {
      // Expected on a slow shutdown, not an error: the events are sent again on the next start.
      this.logger.warn('Publish aborted by shutdown, its events stay unpublished');
      return;
    }
    if (leadership.lost.aborted) {
      // The lost leadership is reported when the term ends. The new leader sends the events again.
      this.logger.warn(
        'Publish aborted because the leadership was lost, its events stay unpublished',
      );
      return;
    }
    this.logger.error({ err: error, batchSize: this.batchSize }, 'Publishing failed, will retry');
  }
}
