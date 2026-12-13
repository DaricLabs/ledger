import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import {
  Admin,
  Consumer,
  MessagesStreamModes,
  stringDeserializers,
  type Message,
} from '@platformatic/kafka';
import { envSchema, type Env } from '../../../core/config/env.config.js';
import {
  createKafkaProducer,
  type KafkaProducer,
} from '../../../core/kafka/kafka-producer.config.js';
import { EventRejectedError } from '../../domain/errors/event-rejected.error.js';
import { PublishFailedError } from '../../domain/errors/publish-failed.error.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';
import { KafkaEventPublisher } from './kafka-event-publisher.adapter.js';

const brokers = process.env.KAFKA_BROKERS!.split(',');
type ReceivedMessage = Message<string, string, string, string>;

/** The real defaults of the app (batch size limit, publish timeout), with this test's topic. */
function configFor(topic: string): ConfigService<Env, true> {
  const env = envSchema.parse({
    LEDGER_RELAY_DATABASE_URL: process.env.LEDGER_RELAY_DATABASE_URL,
    KAFKA_BROKERS: process.env.KAFKA_BROKERS,
    KAFKA_TOPIC: topic,
  });
  return { get: (key: keyof Env) => env[key] } as unknown as ConfigService<Env, true>;
}

function event(
  ledgerId: string,
  logSeq: number,
  payload: Record<string, unknown> = { amount: '100' },
): IRelayEvent {
  return {
    id: String(Math.floor(Math.random() * 1_000_000)),
    organizationId: 'org-1',
    ledgerId,
    logSeq: String(logSeq),
    aggregateType: 'transaction',
    aggregateId: `tx-${logSeq}`,
    eventType: 'ledger.transaction.created',
    eventVersion: 1,
    payload,
    createdAt: new Date('2026-12-07T10:00:00.000Z'),
    publishAttempts: 0,
  };
}

// Needs the Kafka of compose.test.yaml (port 9094). Every run uses its own topic, so runs never see each other.
describe('KafkaEventPublisher (with Kafka)', () => {
  const topic = `relay-test.${randomUUID()}`;
  let admin: Admin;
  let producer: KafkaProducer;
  let publisher: KafkaEventPublisher;

  beforeAll(async () => {
    admin = new Admin({ clientId: 'relay-test-admin', bootstrapBrokers: brokers });
    await admin.createTopics({ topics: [topic], partitions: 3, replicas: 1 });
    producer = createKafkaProducer({ brokers, clientId: 'relay-test' });
    publisher = new KafkaEventPublisher(producer, configFor(topic));
  }, 30_000);

  afterAll(async () => {
    await producer.close();
    await admin.deleteTopics({ topics: [topic] });
    await admin.close();
  });

  /** Reads the topic from the start until `count` messages of the given ledgers arrived. */
  async function readTopic(ledgerIds: string[], count: number): Promise<ReceivedMessage[]> {
    const consumer = new Consumer({
      clientId: 'relay-test-consumer',
      groupId: `relay-test-${randomUUID()}`,
      bootstrapBrokers: brokers,
      deserializers: stringDeserializers,
    });
    const stream = await consumer.consume({
      topics: [topic],
      mode: MessagesStreamModes.EARLIEST,
      autocommit: false,
    });
    const received: ReceivedMessage[] = [];
    try {
      for await (const message of stream) {
        if (!ledgerIds.includes(message.key)) {
          continue; // a message of another test
        }
        received.push(message);
        if (received.length === count) {
          break;
        }
      }
    } finally {
      await stream.close();
      await consumer.close();
    }
    return received;
  }

  it('stores the batch, and the messages of one ledger stay in one partition, in order', async () => {
    const ledgerA = randomUUID();
    const ledgerB = randomUUID();
    const batch = [
      event(ledgerA, 1),
      event(ledgerB, 1),
      event(ledgerA, 2),
      event(ledgerB, 2),
      event(ledgerA, 3),
      event(ledgerB, 3),
    ];

    await publisher.publish(batch, new AbortController().signal);

    const received = await readTopic([ledgerA, ledgerB], batch.length);
    for (const ledgerId of [ledgerA, ledgerB]) {
      const own = received.filter((message) => message.key === ledgerId);
      expect(own.map((message) => JSON.parse(message.value).logSeq)).toEqual(['1', '2', '3']);
      expect(new Set(own.map((message) => message.partition)).size).toBe(1);
    }
  }, 60_000);

  it('writes the event as JSON and its type and version as headers', async () => {
    const ledgerId = randomUUID();
    const sent = event(ledgerId, 10);

    await publisher.publish([sent], new AbortController().signal);

    const [received] = await readTopic([ledgerId], 1);
    expect(JSON.parse(received!.value)).toMatchObject({
      ledgerId,
      logSeq: '10',
      eventType: 'ledger.transaction.created',
      payload: { amount: '100' },
      createdAt: '2026-12-07T10:00:00.000Z',
    });
    expect(received!.headers.get('event-type')).toBe('ledger.transaction.created');
    expect(received!.headers.get('event-version')).toBe('1');
  }, 60_000);

  it('stores a batch bigger than the broker limit, in several sends, in order', async () => {
    // 20 events of about 64 KiB of one ledger are 1.3 MB for one partition. The broker refuses a
    // record batch above 1 MiB, so as one send this batch would fail for good.
    const ledgerId = randomUUID();
    const batch = Array.from({ length: 20 }, (_unused, index) =>
      event(ledgerId, index + 1, { blob: 'x'.repeat(64 * 1024) }),
    );

    await publisher.publish(batch, new AbortController().signal);

    const received = await readTopic([ledgerId], batch.length);
    expect(received.map((message) => JSON.parse(message.value).logSeq)).toEqual(
      batch.map((sent) => sent.logSeq),
    );
    expect(new Set(received.map((message) => message.partition)).size).toBe(1);
  }, 60_000);

  it('rejects when the topic does not exist: the relay never creates topics', async () => {
    const missing = new KafkaEventPublisher(
      producer,
      configFor(`relay-test.missing.${randomUUID()}`),
    );

    // A missing topic is a setup problem, not the fault of the event: it must not poison a ledger.
    const failure = await missing
      .publish([event(randomUUID(), 1)], new AbortController().signal)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PublishFailedError);
    expect(failure).not.toBeInstanceOf(EventRejectedError);
  }, 60_000);

  it('rejects an event above the broker limit: it cannot be cut, so it goes alone and is refused', async () => {
    const ledgerId = randomUUID();

    const huge = event(ledgerId, 1, { blob: 'x'.repeat(2 * 1024 * 1024) });

    const failure = await publisher
      .publish([huge], new AbortController().signal)
      .catch((error: unknown) => error);

    // The refusal comes from the event itself, so it is named: the relay poisons it.
    expect(failure).toBeInstanceOf(EventRejectedError);
    expect((failure as EventRejectedError).eventId).toBe(huge.id);
  }, 60_000);
});
