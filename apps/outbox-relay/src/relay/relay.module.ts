import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../core/config/env.config.js';
import { DatabaseModule } from '../core/database/database.module.js';
import { KafkaModule } from '../core/kafka/kafka.module.js';
import { MetricsModule } from '../core/metrics/metrics.module.js';
import { LEADER_ELECTION } from './application/ports/leader-election.port.js';
import { EVENT_PUBLISHER } from './application/ports/event-publisher.port.js';
import { OUTBOX_EVENT_REPOSITORY } from './application/ports/outbox-event-repository.port.js';
import { RELAY_METRICS } from './application/ports/relay-metrics.port.js';
import {
  PRUNE_SETTINGS,
  PruneOutboxUseCase,
  type IPruneSettings,
} from './application/use-cases/prune-outbox.use-case.js';
import {
  PublishOutboxBatchUseCase,
  RETRY_SETTINGS,
} from './application/use-cases/publish-outbox-batch.use-case.js';
import type { IRetrySettings } from './domain/policies/retry-delay.policy.js';
import { KafkaEventPublisher } from './infrastructure/adapters/kafka-event-publisher.adapter.js';
import { PostgresLeaderElection } from './infrastructure/adapters/postgres-leader-election.adapter.js';
import { PrometheusRelayMetrics } from './infrastructure/adapters/prometheus-relay-metrics.adapter.js';
import { KyselyOutboxEventRepository } from './infrastructure/repositories/kysely-outbox-event.repository.js';
import { OutboxRelayPoller } from './presentation/pollers/outbox-relay.poller.js';

const MS_PER_DAY = 86_400_000;

@Module({
  imports: [DatabaseModule, KafkaModule, MetricsModule],
  providers: [
    { provide: OUTBOX_EVENT_REPOSITORY, useClass: KyselyOutboxEventRepository },
    { provide: EVENT_PUBLISHER, useClass: KafkaEventPublisher },
    { provide: LEADER_ELECTION, useClass: PostgresLeaderElection },
    { provide: RELAY_METRICS, useClass: PrometheusRelayMetrics },
    {
      provide: RETRY_SETTINGS,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>): IRetrySettings => ({
        baseDelayMs: config.get('RELAY_RETRY_BASE_DELAY_MS', { infer: true }),
        maxDelayMs: config.get('RELAY_RETRY_MAX_DELAY_MS', { infer: true }),
      }),
    },
    {
      provide: PRUNE_SETTINGS,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>): IPruneSettings => ({
        retentionMs: config.get('RELAY_RETENTION_DAYS', { infer: true }) * MS_PER_DAY,
      }),
    },
    PublishOutboxBatchUseCase,
    PruneOutboxUseCase,
    OutboxRelayPoller,
  ],
})
export class RelayModule {}
