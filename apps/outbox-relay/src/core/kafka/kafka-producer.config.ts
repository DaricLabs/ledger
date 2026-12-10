import { Producer, stringSerializers } from '@platformatic/kafka';

/** The producer type of this app: the key, the value and the headers are all strings. */
export type KafkaProducer = Producer<string, string, string, string>;

export interface IKafkaProducerSettings {
  brokers: readonly string[];
  clientId: string;
}

/**
 * Makes the one Kafka producer of the process. The connections open on the first send.
 *
 * Idempotent on purpose. When the client retries a request, the broker would store the
 * message twice, or in the wrong order, because the first try may have worked after all.
 * In idempotent mode the broker recognizes the retry and drops the copy, so the messages
 * of a partition (all the messages of a ledger, see the publisher) keep their order.
 * The library also forces `acks=all` and one request at a time per broker connection.
 * Copies that come from the relay sending a batch again are not caught here: consumers
 * drop them by `ledgerId` and `logSeq`.
 *
 * The retry numbers are bounds, not tuned values. The client retries a failed request a
 * few times, then the error goes up and the relay sends the batch again on its next run.
 * Keep `retries` above 1: the library turns a value of 1 or less into endless retries.
 * Worst case, a send gives up after about 40 s. The relay stops waiting earlier, at
 * `RELAY_PUBLISH_TIMEOUT_MS` (30 s by default); the send then ends by itself in the background.
 */
export function createKafkaProducer(settings: IKafkaProducerSettings): KafkaProducer {
  return new Producer({
    clientId: settings.clientId,
    bootstrapBrokers: [...settings.brokers],
    serializers: stringSerializers,
    idempotent: true,
    retries: 3,
    retryDelay: 500,
    connectTimeout: 5_000,
    requestTimeout: 10_000,
  });
}
