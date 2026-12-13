/**
 * The broker did not accept all the events of a batch, and the failure may pass
 * (broker down, slow, leader change, an abort). The relay tries again later.
 *
 * It says which events the broker DID store before the failure, so the relay
 * does not send them again. See `IEventPublisher` for the rules the list follows.
 */
export class PublishFailedError extends Error {
  /**
   * Ids of the events that the broker confirmed. They are the first events of the batch,
   * in the order given, with no gap. Empty when none is known to be stored.
   */
  readonly storedEventIds: readonly string[];

  constructor(
    message: string,
    options: { storedEventIds?: readonly string[]; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.storedEventIds = options.storedEventIds ?? [];
  }
}
