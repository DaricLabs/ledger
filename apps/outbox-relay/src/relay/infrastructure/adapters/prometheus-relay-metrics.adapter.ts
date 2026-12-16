import { Inject, Injectable, Logger } from '@nestjs/common';
import { Counter, Gauge, Registry } from '@prometheus-io/client';
import { METRICS_REGISTRY } from '../../../core/metrics/metrics.constant.js';
import type { IRelayMetrics } from '../../application/ports/relay-metrics.port.js';
import {
  OUTBOX_EVENT_REPOSITORY,
  type IOutboxEventRepository,
} from '../../application/ports/outbox-event-repository.port.js';

/**
 * Reports the relay metrics to Prometheus.
 *
 * Two kinds of metric:
 * - What this instance does (counters, the leader flag, the heartbeat): updated by the relay as
 *   it works. They belong to the instance, so sum the counters over instances, and expect the
 *   leader flag to be 1 on exactly one of them.
 * - What the outbox looks like (the oldest unpublished event, the poisoned events): read from the
 *   database on each scrape, by every instance, because a standby can report them as well as the
 *   leader. They describe the outbox, not the instance, so take the max over instances, not the sum.
 *
 * Alerts worth having: no instance is the leader; the heartbeat is older than a few minutes;
 * `outbox_relay_poisoned_events` above 0; `outbox_relay_oldest_unpublished_event_age_seconds`
 * above what the consumers can live with; `outbox_relay_backlog_read_failures_total` growing.
 */
@Injectable()
export class PrometheusRelayMetrics implements IRelayMetrics {
  private readonly logger = new Logger(PrometheusRelayMetrics.name);

  private readonly leader: Gauge;
  private readonly leadershipChanges: Counter<'change'>;
  private readonly lastHeartbeat: Gauge;
  private readonly published: Counter;
  private readonly failures: Counter<'kind'>;
  private readonly pruned: Counter;
  private readonly oldestUnpublishedAge: Gauge;
  private readonly poisoned: Gauge;
  private readonly backlogReadFailures: Counter;

  /** The read of the backlog that is going on. Both gauges wait for the same one. */
  private backlogRead: Promise<void> | undefined;

  constructor(
    @Inject(METRICS_REGISTRY) registry: Registry,
    @Inject(OUTBOX_EVENT_REPOSITORY) private readonly outbox: IOutboxEventRepository,
  ) {
    const registers = [registry];

    this.leader = new Gauge({
      name: 'outbox_relay_leader',
      help: '1 while this instance is the leader and publishes, 0 while it waits.',
      registers,
    });
    this.leadershipChanges = new Counter({
      name: 'outbox_relay_leadership_changes_total',
      help: 'Times this instance became the leader (acquired) or lost the lock without choosing to (lost). Many of them mean flapping.',
      labelNames: ['change'],
      registers,
    });
    this.lastHeartbeat = new Gauge({
      name: 'outbox_relay_heartbeat_timestamp_seconds',
      help: 'Unix time of the last pass of the relay loop. Stale means the loop is stuck.',
      registers,
    });
    this.published = new Counter({
      name: 'outbox_relay_events_published_total',
      help: 'Events confirmed by the broker and marked as published.',
      registers,
    });
    this.failures = new Counter({
      name: 'outbox_relay_publish_failures_total',
      help: 'Publishes that failed: transient (retried with a backoff) or rejected (an event was refused for good and poisoned).',
      labelNames: ['kind'],
      registers,
    });
    this.pruned = new Counter({
      name: 'outbox_relay_events_pruned_total',
      help: 'Published events deleted from the outbox after the retention.',
      registers,
    });

    this.oldestUnpublishedAge = new Gauge({
      name: 'outbox_relay_oldest_unpublished_event_age_seconds',
      help: 'Age of the oldest event that is not published yet, 0 when everything is published. Keeps its last value while the database cannot be read.',
      registers,
      collect: () => this.readBacklog(),
    });
    this.poisoned = new Gauge({
      name: 'outbox_relay_poisoned_events',
      help: 'Events that the broker refused for good and nobody fixed yet. Each blocks its ledger. Keeps its last value while the database cannot be read.',
      registers,
      collect: () => this.readBacklog(),
    });
    this.backlogReadFailures = new Counter({
      name: 'outbox_relay_backlog_read_failures_total',
      help: 'Scrapes where the outbox could not be measured. While it grows, the two backlog gauges are stale.',
      registers,
    });

    // A series that is 0 from the start is better than one that appears at the first event: a
    // rate or an alert over a series that does not exist yet misses the first one.
    this.leader.set(0);
    this.leadershipChanges.inc({ change: 'acquired' }, 0);
    this.leadershipChanges.inc({ change: 'lost' }, 0);
    this.failures.inc({ kind: 'transient' }, 0);
    this.failures.inc({ kind: 'rejected' }, 0);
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
    if (reason === 'lost') {
      this.leadershipChanges.inc({ change: 'lost' });
    }
  }

  eventsPublished(count: number): void {
    this.published.inc(count);
  }

  publishFailed(kind: 'transient' | 'rejected'): void {
    this.failures.inc({ kind });
  }

  eventsPruned(count: number): void {
    this.pruned.inc(count);
  }

  /**
   * Fills both backlog gauges from one read, however many gauges ask for it during one scrape.
   * A failed read must not fail the scrape (the other metrics are still good, and they say
   * more than a 500 does). A gauge without labels cannot be dropped from the output (the
   * library turns it back into 0, which would say "all good" when nothing is known), so the
   * gauges keep their last values and the failure is counted for an alert to catch.
   */
  private readBacklog(): Promise<void> {
    this.backlogRead ??= this.loadBacklog().finally(() => {
      this.backlogRead = undefined;
    });
    return this.backlogRead;
  }

  private async loadBacklog(): Promise<void> {
    try {
      const backlog = await this.outbox.measureBacklog();
      this.poisoned.set(backlog.poisoned);
      this.oldestUnpublishedAge.set((backlog.oldestUnpublishedAgeMs ?? 0) / 1_000);
    } catch (error) {
      this.backlogReadFailures.inc();
      this.logger.warn({ err: error }, 'Could not measure the outbox for the metrics');
    }
  }
}
