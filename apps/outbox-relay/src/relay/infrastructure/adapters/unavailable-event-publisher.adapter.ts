import { Injectable } from '@nestjs/common';
import type { IEventPublisher } from '../../application/ports/event-publisher.port.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';

/**
 * Stand-in publisher that always fails. There is no broker adapter yet, and
 * the relay marks an event published once `publish` resolves, so a stand-in
 * that resolved would lose events. This one rejects: nothing is marked and
 * every event stays in the outbox until the Kafka adapter replaces this class.
 */
@Injectable()
export class UnavailableEventPublisher implements IEventPublisher {
  publish(_events: readonly IRelayEvent[], _signal: AbortSignal): Promise<void> {
    return Promise.reject(
      new Error('No broker publisher is wired yet, refusing to mark events as published'),
    );
  }
}
