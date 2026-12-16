/** What the relay reports about itself, for the operators. */
export interface IRelayMetrics {
  /**
   * The loop is alive: called on every pass, leader or not. A stale heartbeat means the loop is
   * stuck, which nothing else shows.
   */
  heartbeat(): void;

  /** This instance became the leader. */
  leadershipAcquired(): void;

  /**
   * This instance is no longer the leader. `lost` means it was not its own choice (the lock
   * connection failed); `stopped` means the relay is shutting down.
   */
  leadershipEnded(reason: 'lost' | 'stopped'): void;

  /** Events that the broker confirmed and that are now marked as published. */
  eventsPublished(count: number): void;

  /**
   * A publish that did not succeed. `transient` may pass and is retried with a backoff.
   * `rejected` means the broker refused an event for good: it is poisoned and its ledger is blocked.
   */
  publishFailed(kind: 'transient' | 'rejected'): void;

  /** Published events that were deleted from the outbox. */
  eventsPruned(count: number): void;
}

/** Nest DI token for {@link IRelayMetrics}. */
export const RELAY_METRICS = Symbol('RELAY_METRICS');
