import type { IRelayEvent } from '../../domain/types/relay-event.type.js';

/** An event to try again later, and how long to wait. */
export interface IScheduledRetry {
  readonly eventId: string;
  readonly delayMs: number;
}

/** Reads the outbox and records what happened to each event. */
export interface IOutboxEventRepository {
  /**
   * The oldest events that the relay may publish now, oldest first (outbox id order), at
   * most `limit`. An event is returned only if it is not published, not poisoned, and past
   * its `next_attempt_at`, AND no earlier event of the same ledger is poisoned or waiting
   * for its retry: that event must go first, or this one would overtake it. The other
   * ledgers are not affected.
   */
  findDue(limit: number): Promise<IRelayEvent[]>;

  /**
   * Marks events as published and counts the attempt. An event that is
   * already published is left as it is. Does nothing for an empty list.
   */
  markPublished(ids: readonly string[]): Promise<void>;

  /**
   * Records one failed attempt for each event: counts it, keeps `error`, and sets the time
   * of the next attempt to `delayMs` from now. Does nothing for an empty list. The error is
   * cut to fit the column.
   */
  recordFailedAttempts(retries: readonly IScheduledRetry[], error: string): Promise<void>;

  /**
   * Marks an event as poisoned and counts the attempt: the broker refused it for good. It
   * is not returned by `findDue` again, and it holds back the later events of its ledger,
   * until an operator clears the mark. The error is cut to fit the column.
   */
  markPoisoned(id: string, error: string): Promise<void>;
}

/** Nest DI token for {@link IOutboxEventRepository}. */
export const OUTBOX_EVENT_REPOSITORY = Symbol('OUTBOX_EVENT_REPOSITORY');
