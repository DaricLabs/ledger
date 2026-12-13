/**
 * An event that ledger-api saved in the outbox and the relay has to publish.
 *
 * It is a plain read model: the fields are the `outbox_events` columns the
 * relay needs. The relay never makes or changes events (ledger-api writes
 * them, and the database does not let the relay change what an event says),
 * so there is no class with rules, and the object can be serialized as it is.
 *
 * Delivery is at-least-once, so a consumer can get an event twice. It tells
 * them apart by `ledgerId` and `logSeq`: inside one ledger, `logSeq` only
 * grows, so a consumer drops an event whose `logSeq` it has already handled.
 */
export interface IRelayEvent {
  /** Database id (`bigint`, so a string). Grows with time: it is the order the relay publishes in. */
  readonly id: string;
  readonly organizationId: string;
  readonly ledgerId: string;
  /** `ledger_logs.seq` of the same change. With `ledgerId` it names the event for good. */
  readonly logSeq: string;
  /** What the event is about, like `ledger` or `transaction`. */
  readonly aggregateType: string;
  readonly aggregateId: string;
  /** Dotted lowercase name, like `ledger.transaction.created`. */
  readonly eventType: string;
  readonly eventVersion: number;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly createdAt: Date;
  /** How many times publishing this event failed so far. 0 for an event never tried. Not sent to consumers. */
  readonly publishAttempts: number;
}
