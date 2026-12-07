import { Module } from '@nestjs/common';
import { DatabaseModule } from '../core/database/database.module.js';
import { EVENT_PUBLISHER } from './application/ports/event-publisher.port.js';
import { OUTBOX_EVENT_REPOSITORY } from './application/ports/outbox-event-repository.port.js';
import { PublishOutboxBatchUseCase } from './application/use-cases/publish-outbox-batch.use-case.js';
import { UnavailableEventPublisher } from './infrastructure/adapters/unavailable-event-publisher.adapter.js';
import { KyselyOutboxEventRepository } from './infrastructure/repositories/kysely-outbox-event.repository.js';
import { OutboxRelayPoller } from './presentation/pollers/outbox-relay.poller.js';

@Module({
  imports: [DatabaseModule],
  providers: [
    { provide: OUTBOX_EVENT_REPOSITORY, useClass: KyselyOutboxEventRepository },
    // Fails on purpose until the Kafka publisher replaces it in the next relay step.
    { provide: EVENT_PUBLISHER, useClass: UnavailableEventPublisher },
    PublishOutboxBatchUseCase,
    OutboxRelayPoller,
  ],
})
export class RelayModule {}
