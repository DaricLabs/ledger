import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ProduceAcks, type MessageToProduce } from '@platformatic/kafka';
import type { Env } from '../../../core/config/env.config.js';
import { KAFKA_PRODUCER } from '../../../core/kafka/kafka.constant.js';
import type { KafkaProducer } from '../../../core/kafka/kafka-producer.config.js';
import type { IEventPublisher } from '../../application/ports/event-publisher.port.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';

type KafkaMessage = MessageToProduce<string, string, string, string>;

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
 * One `send` carries the whole batch, and it resolves only when the brokers have stored every
 * message on all in-sync replicas (`acks=all`). If it fails, some messages may be stored
 * already; the relay sends the batch again (at-least-once, see {@link IEventPublisher}).
 */
@Injectable()
export class KafkaEventPublisher implements IEventPublisher {
  private readonly topic: string;

  constructor(
    @Inject(KAFKA_PRODUCER) private readonly producer: KafkaProducer,
    config: ConfigService<Env, true>,
  ) {
    this.topic = config.get('KAFKA_TOPIC', { infer: true });
  }

  async publish(events: readonly IRelayEvent[], signal: AbortSignal): Promise<void> {
    if (events.length === 0) {
      return;
    }
    signal.throwIfAborted();

    const sending = this.producer.send({
      messages: events.map((event) => this.toMessage(event)),
      acks: ProduceAcks.ALL,
    });
    await rejectWhenAborted(sending, signal);
  }

  private toMessage(event: IRelayEvent): KafkaMessage {
    return {
      topic: this.topic,
      key: event.ledgerId,
      value: JSON.stringify({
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
      }),
      headers: {
        'event-type': event.eventType,
        'event-version': String(event.eventVersion),
      },
    };
  }
}

/**
 * Stops waiting for `promise` when `signal` aborts. The Kafka client cannot cancel a send, so
 * the send goes on in the background: it ends by itself after the client's retry bounds, and
 * the client sends later batches of the same partition after it, never before. If it still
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
