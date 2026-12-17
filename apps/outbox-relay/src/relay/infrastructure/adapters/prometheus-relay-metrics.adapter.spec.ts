import { Logger } from '@nestjs/common';
import { Registry } from '@prometheus-io/client';
import type {
  IOutboxBacklog,
  IOutboxEventRepository,
} from '../../application/ports/outbox-event-repository.port.js';
import { PrometheusRelayMetrics } from './prometheus-relay-metrics.adapter.js';

describe('PrometheusRelayMetrics', () => {
  const measureBacklog = vi.fn<IOutboxEventRepository['measureBacklog']>();
  const outbox = { measureBacklog } as unknown as IOutboxEventRepository;
  let registry: Registry;
  let metrics: PrometheusRelayMetrics;

  /** The value of one sample, like `outbox_relay_leader` or `outbox_relay_publish_failures_total{kind="rejected"}`. */
  async function sample(line: string): Promise<number | undefined> {
    const text = await registry.metrics();
    const match = text.split('\n').find((row) => row.startsWith(`${line} `));
    return match === undefined ? undefined : Number(match.slice(line.length + 1));
  }

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    measureBacklog.mockResolvedValue({ oldestUnpublishedAgeMs: undefined, poisoned: 0 });
    registry = new Registry();
    metrics = new PrometheusRelayMetrics(registry, outbox);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('starts with the series at zero, so a rate over them has a first point', async () => {
    expect(await sample('outbox_relay_leader')).toBe(0);
    expect(await sample('outbox_relay_leadership_changes_total{change="acquired"}')).toBe(0);
    expect(await sample('outbox_relay_leadership_changes_total{change="lost"}')).toBe(0);
    expect(await sample('outbox_relay_publish_failures_total{kind="transient"}')).toBe(0);
    expect(await sample('outbox_relay_publish_failures_total{kind="rejected"}')).toBe(0);
  });

  it('shows whether this instance is the leader, and counts the changes', async () => {
    metrics.leadershipAcquired();
    expect(await sample('outbox_relay_leader')).toBe(1);

    metrics.leadershipEnded('lost');
    expect(await sample('outbox_relay_leader')).toBe(0);

    metrics.leadershipAcquired();
    metrics.leadershipEnded('stopped');
    expect(await sample('outbox_relay_leadership_changes_total{change="acquired"}')).toBe(2);
    expect(await sample('outbox_relay_leadership_changes_total{change="lost"}')).toBe(1); // a stop is no loss
  });

  it('counts published, failed and pruned events', async () => {
    metrics.eventsPublished(3);
    metrics.eventsPublished(2);
    metrics.publishFailed('transient');
    metrics.publishFailed('rejected');
    metrics.publishFailed('rejected');
    metrics.eventsPruned(40);

    expect(await sample('outbox_relay_events_published_total')).toBe(5);
    expect(await sample('outbox_relay_publish_failures_total{kind="transient"}')).toBe(1);
    expect(await sample('outbox_relay_publish_failures_total{kind="rejected"}')).toBe(2);
    expect(await sample('outbox_relay_events_pruned_total')).toBe(40);
  });

  it('sets the heartbeat to the current time', async () => {
    const before = Date.now() / 1_000;

    metrics.heartbeat();

    const value = await sample('outbox_relay_heartbeat_timestamp_seconds');
    expect(value).toBeGreaterThanOrEqual(before - 1);
    expect(value).toBeLessThanOrEqual(Date.now() / 1_000 + 1);
  });

  it('reports the backlog read at scrape time, in seconds', async () => {
    measureBacklog.mockResolvedValue({ oldestUnpublishedAgeMs: 12_500, poisoned: 2 });

    expect(await sample('outbox_relay_oldest_unpublished_event_age_seconds')).toBe(12.5);
    expect(await sample('outbox_relay_poisoned_events')).toBe(2);
  });

  it('reads the backlog once per scrape, whatever the number of gauges', async () => {
    await registry.metrics();

    expect(measureBacklog).toHaveBeenCalledTimes(1);
  });

  it('reports an age of 0 when everything is published, and the poisoned count', async () => {
    expect(await sample('outbox_relay_oldest_unpublished_event_age_seconds')).toBe(0);
    expect(await sample('outbox_relay_poisoned_events')).toBe(0);
  });

  it('goes back to 0 when the backlog is cleared', async () => {
    const backlogs: IOutboxBacklog[] = [
      { oldestUnpublishedAgeMs: 1_000, poisoned: 1 },
      { oldestUnpublishedAgeMs: undefined, poisoned: 0 },
    ];
    measureBacklog.mockImplementation(async () => backlogs.shift()!);

    expect(await sample('outbox_relay_oldest_unpublished_event_age_seconds')).toBe(1);
    expect(await sample('outbox_relay_oldest_unpublished_event_age_seconds')).toBe(0);
  });

  it('does not fail the scrape when the database cannot be read: it counts the failure', async () => {
    measureBacklog.mockResolvedValueOnce({ oldestUnpublishedAgeMs: 1_000, poisoned: 1 });
    await registry.metrics();
    measureBacklog.mockRejectedValue(new Error('database down'));
    metrics.eventsPublished(1);

    await expect(registry.metrics()).resolves.toContain('outbox_relay_events_published_total 1');

    expect(await sample('outbox_relay_backlog_read_failures_total')).toBeGreaterThanOrEqual(1);
    // The last values stay: a gauge cannot say "unknown", and a made-up 0 would say "all good".
    expect(await sample('outbox_relay_poisoned_events')).toBe(1);
  });

  it('reads again on the next scrape after a failed read', async () => {
    measureBacklog.mockRejectedValueOnce(new Error('database down'));
    await registry.metrics();

    measureBacklog.mockResolvedValue({ oldestUnpublishedAgeMs: undefined, poisoned: 4 });

    expect(await sample('outbox_relay_poisoned_events')).toBe(4);
  });
});
