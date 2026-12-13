import { Inject, Injectable } from '@nestjs/common';
import { EventRejectedError } from '../../domain/errors/event-rejected.error.js';
import { PublishFailedError } from '../../domain/errors/publish-failed.error.js';
import { retryDelayMs, type IRetrySettings } from '../../domain/policies/retry-delay.policy.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';
import { EVENT_PUBLISHER, type IEventPublisher } from '../ports/event-publisher.port.js';
import {
  OUTBOX_EVENT_REPOSITORY,
  type IOutboxEventRepository,
  type IScheduledRetry,
} from '../ports/outbox-event-repository.port.js';

/** Nest DI token for the {@link IRetrySettings} of the use case. */
export const RETRY_SETTINGS = Symbol('RETRY_SETTINGS');

/** What one run did. */
export interface IPublishBatchResult {
  /** How many events the run read. It equals the batch size when more may be waiting. */
  readonly read: number;
  /** How many events are now marked as published. */
  readonly published: number;
  /**
   * The event that the broker refused for good. It is poisoned, and the later events of its
   * ledger are held back. Someone must be told: nothing else will unblock them.
   */
  readonly poisoned?: IRelayEvent;
  /**
   * Why the publish failed. Set when it failed, whether the events were scheduled for a retry
   * (the failure may pass) or one was poisoned (then `poisoned` is set too).
   */
  readonly failure?: PublishFailedError;
}

/**
 * Publishes one batch of the oldest due events and records what happened to each.
 *
 * Success: publish first, mark after. If the process dies in between, the events stay
 * unpublished and go out again on the next run (a duplicate, never a loss). That is the
 * at-least-once promise.
 *
 * Failure: first, the events the publisher says are stored are marked as published, so they
 * are not sent again. For the rest, it depends on what the publisher reports (see
 * `IEventPublisher`):
 * - The broker refused one event for good: that event is poisoned. Its ledger waits, the
 *   other ledgers go on.
 * - Anything else (the failure may pass): each ledger that still has events to send gets a
 *   failed attempt on its OLDEST unconfirmed event, with a wait that grows after each failure
 *   (see {@link retryDelayMs}). `findDue` holds back the later events of that ledger until the
 *   wait is over, so events never overtake each other. Only the oldest event of a ledger is
 *   recorded: the ones behind it are held back by it anyway, and they did not fail by
 *   themselves. A transient failure never counts toward poison.
 *
 * A failed run does not throw: the failure is in the result, and the poller decides how loud to
 * be about it. It throws only when the database fails (reading, or recording the outcome).
 */
@Injectable()
export class PublishOutboxBatchUseCase {
  constructor(
    @Inject(OUTBOX_EVENT_REPOSITORY) private readonly outbox: IOutboxEventRepository,
    @Inject(EVENT_PUBLISHER) private readonly publisher: IEventPublisher,
    @Inject(RETRY_SETTINGS) private readonly retrySettings: IRetrySettings,
  ) {}

  /**
   * @param batchSize The most events to publish in this run.
   * @param signal Aborts the publish. Passed to the publisher, which must stop soon after.
   * @throws The reason of the signal if it was aborted before the publish started, or the
   *   error of the database.
   */
  async execute(batchSize: number, signal: AbortSignal): Promise<IPublishBatchResult> {
    const events = await this.outbox.findDue(batchSize);
    if (events.length === 0) {
      return { read: 0, published: 0 };
    }

    signal.throwIfAborted(); // the app may have started to stop while the events were read
    try {
      await this.publisher.publish(events, signal);
    } catch (error) {
      return this.recordFailure(events, toPublishFailedError(error));
    }
    await this.outbox.markPublished(events.map((event) => event.id));
    return { read: events.length, published: events.length };
  }

  private async recordFailure(
    events: readonly IRelayEvent[],
    failure: PublishFailedError,
  ): Promise<IPublishBatchResult> {
    // Only trust ids of this batch: an id the batch does not have must not mark anything.
    const storedIds = new Set(failure.storedEventIds);
    const stored = events.filter((event) => storedIds.has(event.id));
    const unconfirmed = events.filter((event) => !storedIds.has(event.id));
    const rejected =
      failure instanceof EventRejectedError
        ? unconfirmed.find((event) => event.id === failure.eventId)
        : undefined;

    try {
      await this.outbox.markPublished(stored.map((event) => event.id));
      if (rejected !== undefined) {
        await this.outbox.markPoisoned(rejected.id, failure.message);
      } else {
        await this.outbox.recordFailedAttempts(this.scheduleRetries(unconfirmed), failure.message);
      }
    } catch (recordError) {
      // Keep both: the publish error says why it failed, the other why it is not recorded.
      throw new AggregateError(
        [failure, recordError],
        'Publishing failed and the failure could not be recorded',
      );
    }

    return {
      read: events.length,
      published: stored.length,
      ...(rejected === undefined ? {} : { poisoned: rejected }),
      failure,
    };
  }

  /** One retry for the oldest event of each ledger, with a wait that grows with its failures. */
  private scheduleRetries(unconfirmed: readonly IRelayEvent[]): IScheduledRetry[] {
    const oldestOfLedger = new Map<string, IRelayEvent>();
    for (const event of unconfirmed) {
      // `unconfirmed` is in id order, so the first one seen of a ledger is its oldest.
      if (!oldestOfLedger.has(event.ledgerId)) {
        oldestOfLedger.set(event.ledgerId, event);
      }
    }
    return [...oldestOfLedger.values()].map((event) => ({
      eventId: event.id,
      delayMs: retryDelayMs(event.publishAttempts + 1, this.retrySettings),
    }));
  }
}

/** Any error from a publisher counts as a failure that stored nothing, unless it says otherwise. */
function toPublishFailedError(error: unknown): PublishFailedError {
  if (error instanceof PublishFailedError) {
    return error;
  }
  return new PublishFailedError(error instanceof Error ? error.message : String(error), {
    cause: error,
  });
}
