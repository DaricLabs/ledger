import { readFile } from 'node:fs/promises';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AlgorithmRegistry, PinnedKeyRing, SHA_256 } from '@ledger/anchoring';
import type { Env } from '../core/config/env.config.js';
import { DatabaseModule } from '../core/database/database.module.js';
import { MetricsModule } from '../core/metrics/metrics.module.js';
import { ANCHOR_REPOSITORY } from './application/ports/anchor-repository.port.js';
import { ANCHOR_SIGNER } from './application/ports/anchor-signer.port.js';
import { LEADER_ELECTION } from './application/ports/leader-election.port.js';
import { WORKER_METRICS } from './application/ports/worker-metrics.port.js';
import {
  ANCHOR_SETTINGS,
  AnchorLedgerUseCase,
  type IAnchorSettings,
} from './application/use-cases/anchor-ledger.use-case.js';
import {
  SWEEP_SETTINGS,
  SweepLedgersUseCase,
  type ISweepSettings,
} from './application/use-cases/sweep-ledgers.use-case.js';
import { FailedLedgers } from './domain/entities/failed-ledgers.entity.js';
import {
  HttpsAnchorSigner,
  SIGNER_CLIENT_OPTIONS,
  type ISignerClientOptions,
} from './infrastructure/adapters/https-anchor-signer.adapter.js';
import { PostgresLeaderElection } from './infrastructure/adapters/postgres-leader-election.adapter.js';
import { PrometheusWorkerMetrics } from './infrastructure/adapters/prometheus-worker-metrics.adapter.js';
import { KyselyAnchorRepository } from './infrastructure/repositories/kysely-anchor.repository.js';
import { AnchorWorkerPoller } from './presentation/pollers/anchor-worker.poller.js';

/** Ledgers looked at with one query of a sweep. */
const LEDGER_PAGE_SIZE = 1_000;

@Module({
  imports: [DatabaseModule, MetricsModule],
  providers: [
    { provide: AlgorithmRegistry, useFactory: () => AlgorithmRegistry.standard() },
    {
      // Read once: a new key file (rotation, revocation) needs a restart.
      provide: PinnedKeyRing,
      inject: [ConfigService, AlgorithmRegistry],
      useFactory: (config: ConfigService<Env, true>, algorithms: AlgorithmRegistry) =>
        PinnedKeyRing.load(config.get('ANCHOR_PINNED_KEYS_FILE', { infer: true }), algorithms),
    },
    {
      provide: SIGNER_CLIENT_OPTIONS,
      inject: [ConfigService],
      useFactory: async (config: ConfigService<Env, true>): Promise<ISignerClientOptions> => ({
        url: config.get('ANCHOR_SIGNER_URL', { infer: true }),
        cert: await readFile(config.get('ANCHOR_WORKER_TLS_CERT_FILE', { infer: true })),
        key: await readFile(config.get('ANCHOR_WORKER_TLS_KEY_FILE', { infer: true })),
        ca: await readFile(config.get('ANCHOR_WORKER_TLS_CA_FILE', { infer: true })),
        timeoutMs: config.get('ANCHOR_SIGNER_TIMEOUT_MS', { infer: true }),
        maxConnections: config.get('ANCHOR_CONCURRENCY', { infer: true }),
      }),
    },
    {
      provide: ANCHOR_SETTINGS,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>): IAnchorSettings => ({
        batchSize: config.get('ANCHOR_BATCH_SIZE', { infer: true }),
        maxDelayMs: config.get('ANCHOR_MAX_DELAY_MS', { infer: true }),
        hashAlgorithm: SHA_256,
      }),
    },
    {
      provide: SWEEP_SETTINGS,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>): ISweepSettings => ({
        batchSize: config.get('ANCHOR_BATCH_SIZE', { infer: true }),
        maxDelayMs: config.get('ANCHOR_MAX_DELAY_MS', { infer: true }),
        concurrency: config.get('ANCHOR_CONCURRENCY', { infer: true }),
        pageSize: LEDGER_PAGE_SIZE,
      }),
    },
    {
      provide: FailedLedgers,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) =>
        FailedLedgers.create({
          baseDelayMs: config.get('ANCHOR_RETRY_BASE_DELAY_MS', { infer: true }),
          maxDelayMs: config.get('ANCHOR_RETRY_MAX_DELAY_MS', { infer: true }),
        }),
    },
    { provide: ANCHOR_REPOSITORY, useClass: KyselyAnchorRepository },
    { provide: ANCHOR_SIGNER, useClass: HttpsAnchorSigner },
    { provide: LEADER_ELECTION, useClass: PostgresLeaderElection },
    { provide: WORKER_METRICS, useClass: PrometheusWorkerMetrics },
    AnchorLedgerUseCase,
    SweepLedgersUseCase,
    AnchorWorkerPoller,
  ],
})
export class AnchoringModule {}
