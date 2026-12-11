import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ProduceAcks, type MessageToProduce } from '@platformatic/kafka';
import type { Env } from '../../../core/config/env.config.js';
import { KAFKA_PRODUCER } from '../../../core/kafka/kafka.constant.js';
import type { KafkaProducer } from '../../../core/kafka/kafka-producer.config.js';
import type { IEventPublisher } from '../../application/ports/event-publisher.port.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';

type KafkaMessage = MessageToProduce<string, string, string, string>;

/** A message ready to send, with its estimated size in a Kafka record batch. */
interface IPreparedMessage {
  readonly message: KafkaMessage;
  readonly bytes: number;
}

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
    signal.throwIfAborted();

    const deadline = performance.now() + this.publishTimeoutMs;
    const chunks = groupByBytes(
      events.map((event) => this.toMessage(event)),
      this.maxBatchBytes,
    );
    for (const messages of chunks) {
      signal.throwIfAborted();
      const sending = this.producer.send({
        messages,
        acks: ProduceAcks.ALL,
        // What is left of the publish time, so the client gives up when the relay stops waiting.
        sendTimeout: Math.max(1, Math.ceil(deadline - performance.now())),
      });
      await rejectWhenAborted(sending, signal);
    }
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
    return { message: { topic: this.topic, key, value, headers }, bytes };
  }
}

/**
 * Cuts the messages into groups of at most `maxBytes` each, without changing their order:
 * the groups, read one after the other, give the messages as they came. A group is only
 * closed when the next message would not fit, so a message bigger than `maxBytes` ends up
 * alone in its group, never dropped or split.
 */
function groupByBytes(messages: readonly IPreparedMessage[], maxBytes: number): KafkaMessage[][] {
  const groups: KafkaMessage[][] = [];
  let group: KafkaMessage[] = [];
  let groupBytes = 0;
  for (const { message, bytes } of messages) {
    if (group.length > 0 && groupBytes + bytes > maxBytes) {
      groups.push(group);
      group = [];
      groupBytes = 0;
    }
    group.push(message);
    groupBytes += bytes;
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
