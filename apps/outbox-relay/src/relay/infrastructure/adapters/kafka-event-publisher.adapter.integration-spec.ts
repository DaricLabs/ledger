import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import {
  Admin,
  Consumer,
  MessagesStreamModes,
  stringDeserializers,
  type Message,
} from '@platformatic/kafka';
import type { Env } from '../../../core/config/env.config.js';
import {
  createKafkaProducer,
  type KafkaProducer,
} from '../../../core/kafka/kafka-producer.config.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';
import { KafkaEventPublisher } from './kafka-event-publisher.adapter.js';

const brokers = process.env.KAFKA_BROKERS!.split(',');
type ReceivedMessage = Message<string, string, string, string>;

function configFor(topic: string): ConfigService<Env, true> {
  return {
    get: (key: keyof Env) => (key === 'KAFKA_TOPIC' ? topic : undefined),
  } as unknown as ConfigService<Env, true>;
}

function event(ledgerId: string, logSeq: number): IRelayEvent {
  return {
    id: String(Math.floor(Math.random() * 1_000_000)),
    organizationId: 'org-1',
    ledgerId,
    logSeq: String(logSeq),
    aggregateType: 'transaction',
    aggregateId: `tx-${logSeq}`,
    eventType: 'ledger.transaction.created',
    eventVersion: 1,
    payload: { amount: '100' },
    createdAt: new Date('2026-12-07T10:00:00.000Z'),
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

  it('rejects when the topic does not exist: the relay never creates topics', async () => {
    const missing = new KafkaEventPublisher(
      producer,
      configFor(`relay-test.missing.${randomUUID()}`),
    );

    await expect(
      missing.publish([event(randomUUID(), 1)], new AbortController().signal),
    ).rejects.toThrow();
  }, 60_000);
});
