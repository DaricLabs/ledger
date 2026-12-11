import type { IRelayEvent } from '../../domain/types/relay-event.type.js';

/**
 * Hands events to the message broker.
 *
 * The contract the relay relies on:
 * - `publish` resolves only when the broker has accepted ALL the events.
 * - It rejects if any event may be missing. Some of them may have arrived
 *   anyway (a publisher may send a batch in several requests, in order, and
 *   the first ones stay stored when a later one fails), and the relay will
 *   send the whole batch again. That is fine:
 *   delivery is at-least-once and consumers drop duplicates by
 *   `ledgerId` and `logSeq`.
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
