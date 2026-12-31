import { Registry } from '@prometheus-io/client';
import { PrometheusWorkerMetrics } from './prometheus-worker-metrics.adapter.js';

describe('PrometheusWorkerMetrics', () => {
  let registry: Registry;
  let metrics: PrometheusWorkerMetrics;

  beforeEach(() => {
    registry = new Registry();
    metrics = new PrometheusWorkerMetrics(registry);
  });

  it('starts every series at 0', async () => {
    const text = await registry.metrics();

    expect(text).toContain('anchor_worker_leader 0');
    expect(text).toContain('anchor_worker_failures_total{reason="signer"} 0');
    expect(text).toContain('anchor_worker_blocked_ledgers 0');
  });

  it('reports the work of the leader', async () => {
    metrics.leadershipAcquired();
    metrics.anchorStored(5);
    metrics.ledgerFailed('blocked');
    metrics.signatureNotStored();
    metrics.sweepCompleted({ durationMs: 1_500, longestWaitMs: 2_000, blockedLedgers: 1 });

    const text = await registry.metrics();

    expect(text).toContain('anchor_worker_leader 1');
    expect(text).toContain('anchor_worker_anchors_total 1');
    expect(text).toContain('anchor_worker_anchored_entries_total 5');
    expect(text).toContain('anchor_worker_failures_total{reason="blocked"} 1');
    expect(text).toContain('anchor_worker_unstored_signatures_total 1');
    expect(text).toContain('anchor_worker_last_sweep_duration_seconds 1.5');
    expect(text).toContain('anchor_worker_oldest_unanchored_entry_age_seconds 2');
    expect(text).toContain('anchor_worker_blocked_ledgers 1');
  });

  it('does not keep an old view of the ledgers after the leadership', async () => {
    metrics.sweepCompleted({ durationMs: 1_500, longestWaitMs: 2_000, blockedLedgers: 3 });

    metrics.leadershipEnded('lost');

    const text = await registry.metrics();
    expect(text).toContain('anchor_worker_last_sweep_duration_seconds 0');
    expect(text).toContain('anchor_worker_blocked_ledgers 0');
    expect(text).toContain('anchor_worker_oldest_unanchored_entry_age_seconds 0');
    expect(text).toContain('anchor_worker_leadership_changes_total{change="lost"} 1');
  });
});
