import type { FailureReason } from '../../domain/policies/classify-failure.policy.js';

export interface ISweepMeasurement {
  readonly durationMs: number;
  /** How long the oldest unanchored entry of any ledger had waited. */
  readonly longestWaitMs: number;
  readonly blockedLedgers: number;
}

/** What the worker reports about itself, for the operators. */
export interface IWorkerMetrics {
  /** The loop is alive: called on every pass and every page, leader or not. */
  heartbeat(): void;

  leadershipAcquired(): void;

  /** `lost` was not the worker's own choice; `stopped` means it is shutting down. */
  leadershipEnded(reason: 'lost' | 'stopped'): void;

  /** An anchor over `entries` journal entries was stored. */
  anchorStored(entries: number): void;

  /** A signature was made and no anchor of it was stored. */
  signatureNotStored(): void;

  ledgerFailed(reason: FailureReason): void;

  /** A sweep stopped before the end, because the ledgers could not be read. */
  sweepFailed(): void;

  /** Every ledger was looked at. */
  sweepCompleted(measurement: ISweepMeasurement): void;
}

/** Nest DI token for {@link IWorkerMetrics}. */
export const WORKER_METRICS = Symbol('WORKER_METRICS');
