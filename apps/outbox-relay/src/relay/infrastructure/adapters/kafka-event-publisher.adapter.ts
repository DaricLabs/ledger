import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ProduceAcks, type MessageToProduce } from '@platformatic/kafka';
import type { Env } from '../../../core/config/env.config.js';
import { KAFKA_PRODUCER } from '../../../core/kafka/kafka.constant.js';
import type { KafkaProducer } from '../../../core/kafka/kafka-producer.config.js';
import type { IEventPublisher } from '../../application/ports/event-publisher.port.js';
import { EventRejectedError } from '../../domain/errors/event-rejected.error.js';
import { PublishFailedError } from '../../domain/errors/publish-failed.error.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';

type KafkaMessage = MessageToProduce<string, string, string, string>;

/** A message ready to send, with the id of its event and its estimated size in a Kafka record batch. */
interface IPreparedMessage {
  readonly eventId: string;
  readonly message: KafkaMessage;
  readonly bytes: number;
}

/**
 * The broker errors that blame the event itself: sending it again, alone or later, fails again.
 * It is a short list on purpose. An error that is not here (no topic, no permission, a broker
 * or a leader that is gone) says nothing about the event, and must never block its ledger.
 * `CORRUPT_MESSAGE` is not here either: the broker also uses it for a damaged request, which
 * passes on a retry.
 */
const REFUSED_FOR_GOOD = ['MESSAGE_TOO_LARGE', 'RECORD_LIST_TOO_LARGE', 'INVALID_RECORD'] as const;

/**
 * What a record costs on top of its key, value and headers: the length, attributes,
 * offsets and the length of every field, all written as small integers. The real
 * number is about 30 bytes, so this leaves room.
 */
const RECORD_OVERHEAD_BYTES = 64;

/**
 * Publishes events to one Kafka topic.
 *
 * The key of every message is the `ledgerId`. Kafka puts all messages with the same key in
 * the same partition and keeps them in the order they were sent, so the events of one ledger
 * reach consumers in `logSeq` order, and different ledgers spread over the partitions. This
 * only holds while the partition count stays the same: a new count can send a ledger to
 * another partition, and then a consumer can see its newest events before its oldest.
 *
 * The value is JSON. The shape is written out field by field, so renaming a property of
 * `IRelayEvent` can never change what consumers receive without a test failing.
 * `eventType` and `eventVersion` are also headers, so a consumer can skip an event
 * without parsing it.
 *
 * The batch goes out in as few `send` calls as the size limit allows, one after the other.
 * The broker refuses a record batch above its `message.max.bytes` (1 MiB by default, counted
 * per partition) and the client does not split one, so events are grouped by their encoded
 * size (`KAFKA_MAX_BATCH_BYTES`), in the order given. Normally that is one `send`. An event
 * bigger than the limit goes alone, and the broker decides: it refuses it for good.
 * A `send` resolves only when the brokers have stored every message of it on all in-sync
 * replicas (`acks=all`). If one fails, the next ones are not started, and the earlier ones
 * stay stored; the relay sends the whole batch again (at-least-once, see {@link IEventPublisher}).
 *
 * When a `send` fails, the publisher says what it knows (see {@link IEventPublisher}): the
 * events of the groups that were stored before it, so the relay does not send them again, and
 * whether the broker refused an event for good. A refusal names no event, so the publisher finds
 * it: a refused group of one event is that event, and a refused group of several is sent again
 * event by event, in order, until one is refused alone. If every one is accepted alone, the group
 * was only too big together, and it is stored. Only the refusals in {@link REFUSED_FOR_GOOD} count.
 *
 * Every `send` also has a `sendTimeout` that ends when the relay's own timeout ends
 * (`RELAY_PUBLISH_TIMEOUT_MS`, counted from the start of `publish`). The client cannot cancel
 * a request that is in flight, but with this timeout it drops a send that is still waiting in its
 * queue and stops retrying one that failed. Without it, every run that timed out would leave a
 * send behind, and the next run would queue another one after it for as long as the broker
 * answers slowly.
 */
@Injectable()
export class KafkaEventPublisher implements IEventPublisher {
  private readonly topic: string;
  private readonly maxBatchBytes: number;
  private readonly publishTimeoutMs: number;

  constructor(
    @Inject(KAFKA_PRODUCER) private readonly producer: KafkaProducer,
    config: ConfigService<Env, true>,
  ) {
    this.topic = config.get('KAFKA_TOPIC', { infer: true });
    this.maxBatchBytes = config.get('KAFKA_MAX_BATCH_BYTES', { infer: true });
    this.publishTimeoutMs = config.get('RELAY_PUBLISH_TIMEOUT_MS', { infer: true });
  }

  async publish(events: readonly IRelayEvent[], signal: AbortSignal): Promise<void> {
    if (events.length === 0) {
      return;
    }

    const deadline = performance.now() + this.publishTimeoutMs;
    const stored: string[] = []; // grows as the groups are stored, so a failure can report it
    try {
      signal.throwIfAborted();
      const groups = groupByBytes(
        events.map((event) => this.toMessage(event)),
        this.maxBatchBytes,
      );
      for (const group of groups) {
        signal.throwIfAborted();
        await this.sendGroup(group, deadline, signal, stored);
      }
    } catch (error) {
      throw toPublishError(error, stored);
    }
  }

  /** Sends one group, and adds the ids of its events to `stored` as they are stored. */
  private async sendGroup(
    group: readonly IPreparedMessage[],
    deadline: number,
    signal: AbortSignal,
    stored: string[],
  ): Promise<void> {
    try {
      await this.send(group, deadline, signal);
      stored.push(...group.map((item) => item.eventId));
      return;
    } catch (error) {
      if (!isRefusedForGood(error)) {
        throw error;
      }
      const [only] = group;
      if (group.length === 1 && only !== undefined) {
        throw rejection(only, error, stored);
      }
    }

    // The broker refused the group but not which event, so find it: one by one, in order.
    for (const item of group) {
      signal.throwIfAborted();
      try {
        await this.send([item], deadline, signal);
        stored.push(item.eventId);
      } catch (error) {
        throw isRefusedForGood(error) ? rejection(item, error, stored) : error;
      }
    }
  }

  private async send(
    messages: readonly IPreparedMessage[],
    deadline: number,
    signal: AbortSignal,
  ): Promise<void> {
    const sending = this.producer.send({
      messages: messages.map((item) => item.message),
      acks: ProduceAcks.ALL,
      // What is left of the publish time, so the client gives up when the relay stops waiting.
      sendTimeout: Math.max(1, Math.ceil(deadline - performance.now())),
    });
    await rejectWhenAborted(sending, signal);
  }

  private toMessage(event: IRelayEvent): IPreparedMessage {
    const key = event.ledgerId;
    const value = JSON.stringify({
      id: event.id,
      organizationId: event.organizationId,
      ledgerId: event.ledgerId,
      logSeq: event.logSeq,
      aggregateType: event.aggregateType,
      aggregateId: event.aggregateId,
      eventType: event.eventType,
      eventVersion: event.eventVersion,
      payload: event.payload,
      createdAt: event.createdAt.toISOString(),
    });
    const headers = {
      'event-type': event.eventType,
      'event-version': String(event.eventVersion),
    };

    let bytes = RECORD_OVERHEAD_BYTES + Buffer.byteLength(key) + Buffer.byteLength(value);
    for (const [name, headerValue] of Object.entries(headers)) {
      bytes += Buffer.byteLength(name) + Buffer.byteLength(headerValue);
    }
    return { eventId: event.id, message: { topic: this.topic, key, value, headers }, bytes };
  }
}

/**
 * Cuts the messages into groups of at most `maxBytes` each, without changing their order:
 * the groups, read one after the other, give the messages as they came. A group is only
 * closed when the next message would not fit, so a message bigger than `maxBytes` ends up
 * alone in its group, never dropped or split.
 */
function groupByBytes(
  messages: readonly IPreparedMessage[],
  maxBytes: number,
): IPreparedMessage[][] {
  const groups: IPreparedMessage[][] = [];
  let group: IPreparedMessage[] = [];
  let groupBytes = 0;
  for (const item of messages) {
    if (group.length > 0 && groupBytes + item.bytes > maxBytes) {
      groups.push(group);
      group = [];
      groupBytes = 0;
    }
    group.push(item);
    groupBytes += item.bytes;
  }
  groups.push(group); // never empty: `publish` returns early for an empty batch
  return groups;
}

/**
 * Stops waiting for `promise` when `signal` aborts. The Kafka client cannot cancel a request
 * that is in flight, so the send goes on in the background until it ends: after its
 * `sendTimeout` (see {@link KafkaEventPublisher}) the client stops retrying it, and it
 * sends later batches of the same partition after it, never before. If it still
 * stores the messages, the relay's next try only makes a copy.
 */
function rejectWhenAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise
      .then(resolve, reject) // after an abort, this settles an already rejected promise: no effect
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** True if the broker refused the request because of the event itself (see {@link REFUSED_FOR_GOOD}). */
function isRefusedForGood(error: unknown): boolean {
  // The client's own `findErrorBy` only looks inside the client's errors, so an error that
  // another layer wrapped would be missed. This walk looks inside any error.
  const apiIds = collectApiIds(error, new Set());
  return REFUSED_FOR_GOOD.some((apiId) => apiIds.includes(apiId));
}

function rejection(
  item: IPreparedMessage,
  cause: unknown,
  stored: readonly string[],
): EventRejectedError {
  return new EventRejectedError(item.eventId, `Kafka refused the event: ${describe(cause)}`, {
    storedEventIds: [...stored],
    cause,
  });
}

/** What `publish` rejects with: the failure, with the events stored before it. */
function toPublishError(error: unknown, stored: readonly string[]): PublishFailedError {
  if (error instanceof PublishFailedError) {
    return error;
  }
  return new PublishFailedError(`Kafka publish failed: ${describe(error)}`, {
    storedEventIds: [...stored],
    cause: error,
  });
}

/**
 * The message of an error, with the names of the broker errors inside it. The top-level message of
 * a failed request is generic ("Received response with error while executing API Produce"), and
 * the name of the broker error (`NOT_ENOUGH_REPLICAS`, `MESSAGE_TOO_LARGE`) is what tells an
 * operator what is wrong. The result goes into `last_error`, which cuts it if it is too long.
 */
function describe(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const apiIds = [...new Set(collectApiIds(error, new Set()))];
  return apiIds.length === 0 ? error.message : `${error.message} (${apiIds.join(', ')})`;
}

/** The `apiId` of every broker error inside `error`, looking into the errors it groups and its causes. */
function collectApiIds(error: unknown, seen: Set<unknown>): string[] {
  if (!(error instanceof Error) || seen.has(error)) {
    return [];
  }
  seen.add(error);
  const own = (error as { apiId?: unknown }).apiId;
  const ids = typeof own === 'string' ? [own] : [];
  const nested = error instanceof AggregateError ? error.errors : [];
  return [...nested, error.cause].reduce<string[]>(
    (all, inner) => [...all, ...collectApiIds(inner, seen)],
    ids,
  );
}
