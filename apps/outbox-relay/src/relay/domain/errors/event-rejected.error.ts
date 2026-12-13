import { PublishFailedError } from './publish-failed.error.js';

/**
 * The broker refused one event for good: it is the event itself that is wrong
 * (too large, invalid), so sending it again would fail again. The relay marks it
 * as poisoned, and holds back the later events of its ledger until someone fixes it.
 *
 * A refusal that does not depend on the event (a missing topic, no permission, a
 * broker that is down) is NOT this error: it is a plain {@link PublishFailedError}.
 */
export class EventRejectedError extends PublishFailedError {
  /** The refused event. It is the first event of the batch that the broker did not store. */
  readonly eventId: string;

  constructor(
    eventId: string,
    message: string,
    options: { storedEventIds?: readonly string[]; cause?: unknown } = {},
  ) {
    super(message, options);
    this.eventId = eventId;
  }
}
