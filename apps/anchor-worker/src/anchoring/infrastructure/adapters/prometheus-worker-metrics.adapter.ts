import { Inject, Injectable } from '@nestjs/common';
import { Counter, Gauge, Registry } from '@prometheus-io/client';
import { METRICS_REGISTRY } from '../../../core/metrics/metrics.constant.js';
import type {
  ISweepMeasurement,
  IWorkerMetrics,
} from '../../application/ports/worker-metrics.port.js';
import type { FailureReason } from '../../domain/policies/classify-failure.policy.js';

const REASONS: readonly FailureReason[] = ['blocked', 'signer', 'internal'];

/**
 * Reports the worker metrics to Prometheus. Only the leader measures the
 * ledgers, so take the max over instances of the gauges, and the sum of the counters.
 *
 * Alerts worth having: no instance is the leader; the heartbeat or the last full
 * sweep is older than a few minutes; `anchor_worker_blocked_ledgers` above 0;
 * `anchor_worker_oldest_unanchored_entry_age_seconds` well above the maximum
 * delay; `anchor_worker_failures_total{reason="signer"}` growing.
 */
@Injectable()
export class PrometheusWorkerMetrics implements IWorkerMetrics {
  private readonly leader: Gauge;
  private readonly leadershipChanges: Counter<'change'>;
  private readonly lastHeartbeat: Gauge;
  private readonly anchors: Counter;
  private readonly entries: Counter;
  private readonly notStored: Counter;
  private readonly failures: Counter<'reason'>;
  private readonly sweepFailures: Counter;
  private readonly lastSweep: Gauge;
  private readonly sweepDuration: Gauge;
  private readonly blocked: Gauge;
  private readonly oldestAge: Gauge;

  constructor(@Inject(METRICS_REGISTRY) registry: Registry) {
    const registers = [registry];
    const gauge = (name: string, help: string) => new Gauge({ name, help, registers });
    const counter = (name: string, help: string) => new Counter({ name, help, registers });

    this.leader = gauge(
      'anchor_worker_leader',
      '1 while this instance is the leader and anchors, 0 while it waits.',
    );
    this.leadershipChanges = new Counter({
      name: 'anchor_worker_leadership_changes_total',
      help: 'Times this instance became the leader (acquired) or lost the lock without choosing to (lost).',
      labelNames: ['change'],
      registers,
    });
    this.lastHeartbeat = gauge(
      'anchor_worker_heartbeat_timestamp_seconds',
      'Unix time of the last sign of life of the worker loop.',
    );
    this.anchors = counter('anchor_worker_anchors_total', 'Anchors stored.');
    this.entries = counter(
      'anchor_worker_anchored_entries_total',
      'Journal entries covered by the anchors stored.',
    );
    this.notStored = counter(
      'anchor_worker_unstored_signatures_total',
      "Signatures made whose anchor was not stored. Each one is in the signer's audit log.",
    );
    this.failures = new Counter({
      name: 'anchor_worker_failures_total',
      help: 'Failed attempts on a ledger: blocked (its data), signer, or internal (such as the database).',
      labelNames: ['reason'],
      registers,
    });
    this.sweepFailures = counter(
      'anchor_worker_sweep_failures_total',
      'Sweeps that stopped early because the ledgers could not be read.',
    );
    this.lastSweep = gauge(
      'anchor_worker_last_sweep_timestamp_seconds',
      'Unix time when the last full sweep over all ledgers ended.',
    );
    this.sweepDuration = gauge(
      'anchor_worker_last_sweep_duration_seconds',
      'How long the last full sweep took.',
    );
    this.blocked = gauge(
      'anchor_worker_blocked_ledgers',
      'Ledgers that cannot be anchored until someone looks at them.',
    );
    this.oldestAge = gauge(
      'anchor_worker_oldest_unanchored_entry_age_seconds',
      'How long the oldest unanchored entry had waited when the last full sweep saw it.',
    );

    // A series that is 0 from the start is better than one that appears at the first event.
    this.leader.set(0);
    this.leadershipChanges.inc({ change: 'acquired' }, 0);
    this.leadershipChanges.inc({ change: 'lost' }, 0);
    for (const reason of REASONS) {
      this.failures.inc({ reason }, 0);
    }
  }

  heartbeat(): void {
    this.lastHeartbeat.setToCurrentTime();
  }

  leadershipAcquired(): void {
    this.leader.set(1);
    this.leadershipChanges.inc({ change: 'acquired' });
  }

  leadershipEnded(reason: 'lost' | 'stopped'): void {
    this.leader.set(0);
    // A standby does not look at the ledgers, so it must not keep reporting an old view.
    this.sweepDuration.set(0);
    this.blocked.set(0);
    this.oldestAge.set(0);
    if (reason === 'lost') {
      this.leadershipChanges.inc({ change: 'lost' });
    }
  }

  anchorStored(entries: number): void {
    this.anchors.inc();
    this.entries.inc(entries);
  }

  signatureNotStored(): void {
    this.notStored.inc();
  }

  ledgerFailed(reason: FailureReason): void {
    this.failures.inc({ reason });
  }

  sweepFailed(): void {
    this.sweepFailures.inc();
  }

  sweepCompleted({ durationMs, longestWaitMs, blockedLedgers }: ISweepMeasurement): void {
    this.lastSweep.setToCurrentTime();
    this.sweepDuration.set(durationMs / 1_000);
    this.blocked.set(blockedLedgers);
    this.oldestAge.set(longestWaitMs / 1_000);
  }
}
