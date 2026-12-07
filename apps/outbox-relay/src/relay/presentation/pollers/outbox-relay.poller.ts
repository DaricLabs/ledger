import { setTimeout as sleep } from 'node:timers/promises';
import { Injectable, Logger } from '@nestjs/common';
import type { BeforeApplicationShutdown, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../../core/config/env.config.js';
import { PublishOutboxBatchUseCase } from '../../application/use-cases/publish-outbox-batch.use-case.js';

/**
 * Drives the relay: it runs the publish use case again and again, for the life
 * of the process. It is the entry point of this app, like a controller is for
 * an HTTP API.
 *
 * One run at a time, never in parallel, so events leave in order. After a run
 * it goes on at once when the batch was full (a backlog), and otherwise waits
 * `RELAY_POLL_INTERVAL_MS`. A failed run is logged and tried again after the
 * same wait, so the loop never dies from an error.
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
      const published = await this.runOnce();
      if (published === this.batchSize) {
        continue; // the batch was full, so more events may be waiting
      }
      // Only the stop signal can end the wait early, and then the loop ends.
      await sleep(this.intervalMs, undefined, { signal: stop }).catch(() => undefined);
    }
  }

  /** One run of the use case. It never throws: a failure is logged and counts as 0 published. */
  private async runOnce(): Promise<number> {
    const signal = AbortSignal.any([
      this.abortController.signal,
      AbortSignal.timeout(this.publishTimeoutMs),
    ]);
    try {
      const published = await this.publishBatch.execute(this.batchSize, signal);
      if (published > 0) {
        this.logger.debug({ published }, 'Published events');
      }
      return published;
    } catch (error) {
      this.logFailure(error);
      return 0;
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
