import type { IRelayEvent } from '../../domain/types/relay-event.type.js';

/**
 * Hands events to the message broker.
 *
 * The contract the relay relies on:
 * - `publish` resolves only when the broker has accepted ALL the events.
 * - It rejects if any event may be missing. Some of them may have arrived
 *   anyway (a publisher may send a batch in several requests, in order, and
 *   the first ones stay stored when a later one fails). Delivery is
 *   at-least-once and consumers drop duplicates by `ledgerId` and `logSeq`.
 * - The rejection says what the publisher knows, with these errors:
 *   - `PublishFailedError`: the failure may pass. `storedEventIds` lists the events
 *     that are certainly stored. They must be the FIRST events of the batch, in the order
 *     given, with no gap (the relay marks them as published and never sends them again, so
 *     a gap would let a later event overtake an earlier one). An empty list is always safe.
 *   - `EventRejectedError` (a `PublishFailedError`): the broker refused one event for good,
 *     and it is the first event that is not stored. Only report this for a refusal that
 *     comes from the event itself (too large, invalid), never for one that comes from the
 *     setup (no topic, no permission) or from the broker being unavailable: a wrong report
 *     blocks the whole ledger of that event.
 *   - Any other error counts as a `PublishFailedError` that stored nothing.
 * - Events of one ledger leave in the order given. The relay gives them in
 *   outbox id order, which is also `logSeq` order inside a ledger.
 * - It must stop and reject soon after `signal` aborts. The relay aborts the
 *   signal when a publish takes too long, and when the app shuts down and the
 *   publish does not finish in time. A publisher that ignores the signal can
 *   hang the relay and its shutdown.
 */
export interface IEventPublisher {
  publish(events: readonly IRelayEvent[], signal: AbortSignal): Promise<void>;
}

/** Nest DI token for {@link IEventPublisher}. */
export const EVENT_PUBLISHER = Symbol('EVENT_PUBLISHER');
