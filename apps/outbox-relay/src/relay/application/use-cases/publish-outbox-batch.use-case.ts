import { Inject, Injectable } from '@nestjs/common';
import { EVENT_PUBLISHER, type IEventPublisher } from '../ports/event-publisher.port.js';
import {
  OUTBOX_EVENT_REPOSITORY,
  type IOutboxEventRepository,
} from '../ports/outbox-event-repository.port.js';

/**
 * Publishes one batch of the oldest due events and marks them as published.
 *
 * The order is on purpose: publish first, mark after. If the process dies in
 * between, the events stay unpublished and go out again on the next run (a
 * duplicate, never a loss). That is the at-least-once promise.
 *
 * If the publisher fails, nothing is marked and the error goes up, so the
 * same batch is tried again later. The batch is never skipped, because a
 * later event must not overtake an earlier one.
 *
 * Not yet handled (later relay steps): recording failed attempts with a
 * backoff, holding back only the ledger that fails, and running only one
 * relay at a time. Until then, run one relay, and one failing event stops
 * the whole relay.
 */
@Injectable()
export class PublishOutboxBatchUseCase {
  constructor(
    @Inject(OUTBOX_EVENT_REPOSITORY) private readonly outbox: IOutboxEventRepository,
    @Inject(EVENT_PUBLISHER) private readonly publisher: IEventPublisher,
  ) {}

  /**
   * @param batchSize The most events to publish in this run.
   * @param signal Aborts the publish. Passed to the publisher, which must stop soon after.
   * @returns How many events were published. It is `batchSize` when more may be waiting.
   * @throws The error of the publisher or of the database, or the reason of the signal.
   */
  async execute(batchSize: number, signal: AbortSignal): Promise<number> {
    const events = await this.outbox.findDue(batchSize);
    if (events.length === 0) {
      return 0;
    }

    signal.throwIfAborted(); // the app may have started to stop while the events were read
    await this.publisher.publish(events, signal);
    await this.outbox.markPublished(events.map((event) => event.id));
    return events.length;
  }
}
