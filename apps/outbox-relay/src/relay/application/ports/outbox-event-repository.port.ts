import type { IRelayEvent } from '../../domain/types/relay-event.type.js';

/** Reads the outbox and records which events are published. */
export interface IOutboxEventRepository {
  /**
   * The oldest events that are due: not published, and past their
   * `next_attempt_at`. Oldest first (outbox id order). At most `limit`.
   */
  findDue(limit: number): Promise<IRelayEvent[]>;

  /**
   * Marks events as published and counts the attempt. An event that is
   * already published is left as it is. Does nothing for an empty list.
   */
  markPublished(ids: readonly string[]): Promise<void>;
}

/** Nest DI token for {@link IOutboxEventRepository}. */
export const OUTBOX_EVENT_REPOSITORY = Symbol('OUTBOX_EVENT_REPOSITORY');
