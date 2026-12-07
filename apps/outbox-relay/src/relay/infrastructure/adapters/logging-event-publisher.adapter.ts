import { Injectable, Logger } from '@nestjs/common';
import type { IEventPublisher } from '../../application/ports/event-publisher.port.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';

/**
 * Stand-in publisher: it only logs. It sends events nowhere, so the relay
 * marks them published even though no broker has them. It exists so the
 * relay core can run before the Kafka adapter is added, which replaces it.
 * Do not run the relay against data that still has to reach a broker.
 */
@Injectable()
export class LoggingEventPublisher implements IEventPublisher {
  private readonly logger = new Logger(LoggingEventPublisher.name);

  async publish(events: readonly IRelayEvent[]): Promise<void> {
    for (const event of events) {
      this.logger.debug(
        `${event.eventType} ledger=${event.ledgerId} logSeq=${event.logSeq} outboxId=${event.id}`,
      );
    }
    await Promise.resolve();
  }
}
