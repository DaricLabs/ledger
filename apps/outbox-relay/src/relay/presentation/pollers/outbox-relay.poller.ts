import { setTimeout as sleep } from 'node:timers/promises';
import { Injectable, Logger } from '@nestjs/common';
import type { BeforeApplicationShutdown, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../../core/config/env.config.js';
import {
  PublishOutboxBatchUseCase,
  type IPublishBatchResult,
} from '../../application/use-cases/publish-outbox-batch.use-case.js';

/**
 * Drives the relay: it runs the publish use case again and again, for the life
 * of the process. It is the entry point of this app, like a controller is for
 * an HTTP API.
 *
 * One run at a time, never in parallel, so events leave in order. After a run
 * it goes on at once when the batch was full and nothing failed (a backlog; a poison
 * is handled, so it does not count as a failure), and
 * otherwise waits `RELAY_POLL_INTERVAL_MS`. A failed run is logged and tried again
 * after the same wait, so the loop never dies from an error. What the failed events
 * wait on top of that (their backoff) is recorded in the outbox, not here: the loop
 * only paces itself, and the events that are not backed off go on in the next run.
 *
 * An event that the broker refused for good (poison) is logged at error level, with the
 * ids an operator needs. That log line is the alert: the ledger of that event is blocked
 * until someone fixes the event and clears its mark, and nothing else will tell them.
 *
 * Every run gets a signal that aborts after `RELAY_PUBLISH_TIMEOUT_MS`, so a
 * stuck broker fails the run instead of freezing the loop.
 *
 * On shutdown it stops starting runs and lets the run in progress finish. If
 * that takes longer than `RELAY_SHUTDOWN_GRACE_MS`, it aborts the publish: the
 * events stay unpublished and go out again on the next start (a duplicate at
 * worst). All of this happens before the database pool closes
 * (`beforeApplicationShutdown` runs before any `onApplicationShutdown`), so a
 * run is never cut off by a closed pool.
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
  private loop: Promise<void> | undefined;

  constructor(
    private readonly publishBatch: PublishOutboxBatchUseCase,
    config: ConfigService<Env, true>,
  ) {
    this.intervalMs = config.get('RELAY_POLL_INTERVAL_MS', { infer: true });
    this.batchSize = config.get('RELAY_BATCH_SIZE', { infer: true });
    this.publishTimeoutMs = config.get('RELAY_PUBLISH_TIMEOUT_MS', { infer: true });
    this.shutdownGraceMs = config.get('RELAY_SHUTDOWN_GRACE_MS', { infer: true });
  }

  /** Starts the loop. It is not awaited: the loop lives as long as the app. */
  onApplicationBootstrap(): void {
    this.loop = this.run();
    this.logger.log(
      {
        batchSize: this.batchSize,
        pollIntervalMs: this.intervalMs,
        publishTimeoutMs: this.publishTimeoutMs,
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

  private async run(): Promise<void> {
    const { signal: stop } = this.stopController;
    while (!stop.aborted) {
      if (await this.runOnce()) {
        continue;
      }
      // Only the stop signal can end the wait early, and then the loop ends.
      await sleep(this.intervalMs, undefined, { signal: stop }).catch(() => undefined);
    }
  }

  /**
   * One run of the use case. It never throws: a failure is logged. It also waits for the
   * poll interval after a failure of the database, which says nothing about the events.
   *
   * @returns True when the next run should start at once: the batch was full, and it did not fail
   *   (a poison does not count as a failure here).
   */
  private async runOnce(): Promise<boolean> {
    const signal = AbortSignal.any([
      this.abortController.signal,
      AbortSignal.timeout(this.publishTimeoutMs),
    ]);
    try {
      const result = await this.publishBatch.execute(this.batchSize, signal);
      this.logResult(result);
      // A poison is handled (that event and its ledger are now held back), so it does not slow
      // the loop down. Any other failure may be a broker outage: wait before the next try.
      const handled = result.failure === undefined || result.poisoned !== undefined;
      return handled && result.read === this.batchSize;
    } catch (error) {
      this.logFailure(error);
      return false;
    }
  }

  private logResult(result: IPublishBatchResult): void {
    if (result.poisoned !== undefined) {
      const { id, organizationId, ledgerId, logSeq, eventType } = result.poisoned;
      this.logger.error(
        { err: result.failure, eventId: id, organizationId, ledgerId, logSeq, eventType },
        'Event refused by the broker and poisoned: its ledger is blocked until it is fixed',
      );
    } else if (result.failure !== undefined) {
      this.logFailure(result.failure);
    }
    if (result.published > 0) {
      this.logger.debug({ published: result.published }, 'Published events');
    }
  }

  private logFailure(error: unknown): void {
    if (this.abortController.signal.aborted) {
      // Expected on a slow shutdown, not an error: the events are sent again on the next start.
      this.logger.warn('Publish aborted by shutdown, its events stay unpublished');
      return;
    }
    this.logger.error({ err: error, batchSize: this.batchSize }, 'Publishing failed, will retry');
  }
}
