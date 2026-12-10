import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../core/config/env.config.js';
import type { KafkaProducer } from '../../../core/kafka/kafka-producer.config.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';
import { KafkaEventPublisher } from './kafka-event-publisher.adapter.js';

const topic = 'test.events';

function event(overrides: Partial<IRelayEvent> = {}): IRelayEvent {
  return {
    id: '41',
    organizationId: 'org-1',
    ledgerId: 'ledger-1',
    logSeq: '7',
    aggregateType: 'transaction',
    aggregateId: 'tx-1',
    eventType: 'ledger.transaction.created',
    eventVersion: 1,
    payload: { amount: '100', metadata: { note: 'x' } },
    createdAt: new Date('2026-12-07T10:00:00.000Z'),
    ...overrides,
  };
}

describe('KafkaEventPublisher', () => {
  const send = vi.fn<(options: unknown) => Promise<unknown>>();
  const producer = { send } as unknown as KafkaProducer;
  const config = {
    get: (key: keyof Env) => (key === 'KAFKA_TOPIC' ? topic : undefined),
  } as unknown as ConfigService<Env, true>;
  const publisher = new KafkaEventPublisher(producer, config);

  beforeEach(() => {
    send.mockReset();
    send.mockResolvedValue({ offsets: [] });
  });

  it('sends the whole batch in one call, keyed by ledger, in the order given', async () => {
    await publisher.publish(
      [event({ id: '1', logSeq: '1' }), event({ id: '2', ledgerId: 'ledger-2', logSeq: '1' })],
      new AbortController().signal,
    );

    expect(send).toHaveBeenCalledOnce();
    const { messages, acks } = send.mock.calls[0]![0] as {
      messages: { topic: string; key: string; value: string }[];
      acks: number;
    };
    expect(acks).toBe(-1); // all in-sync replicas
    expect(messages.map((m) => [m.topic, m.key])).toEqual([
      [topic, 'ledger-1'],
      [topic, 'ledger-2'],
    ]);
  });

  it('writes the value as JSON with a fixed shape and the event type and version as headers', async () => {
    await publisher.publish([event()], new AbortController().signal);

    const { messages } = send.mock.calls[0]![0] as {
      messages: { value: string; headers: Record<string, string> }[];
    };
    expect(JSON.parse(messages[0]!.value)).toEqual({
      id: '41',
      organizationId: 'org-1',
      ledgerId: 'ledger-1',
      logSeq: '7',
      aggregateType: 'transaction',
      aggregateId: 'tx-1',
      eventType: 'ledger.transaction.created',
      eventVersion: 1,
      payload: { amount: '100', metadata: { note: 'x' } },
      createdAt: '2026-12-07T10:00:00.000Z',
    });
    expect(messages[0]!.headers).toEqual({
      'event-type': 'ledger.transaction.created',
      'event-version': '1',
    });
  });

  it('sends nothing for an empty batch', async () => {
    await publisher.publish([], new AbortController().signal);

    expect(send).not.toHaveBeenCalled();
  });

  it('rejects with the error of the producer', async () => {
    send.mockRejectedValue(new Error('broker down'));

    await expect(publisher.publish([event()], new AbortController().signal)).rejects.toThrow(
      'broker down',
    );
  });

  it('rejects at once when the signal is already aborted, without sending', async () => {
    const reason = new Error('shutting down');

    await expect(publisher.publish([event()], AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(send).not.toHaveBeenCalled();
  });

  it('stops waiting when the signal aborts during the send, and does not leave an unhandled rejection', async () => {
    let failSend!: (error: Error) => void;
    send.mockReturnValue(
      new Promise((_resolve, reject) => {
        failSend = reject;
      }),
    );
    const controller = new AbortController();
    const reason = new Error('publish timed out');

    const publishing = publisher.publish([event()], controller.signal);
    controller.abort(reason);

    await expect(publishing).rejects.toBe(reason);
    failSend(new Error('send gave up later')); // the background send ends: must not throw anywhere
    await new Promise((resolve) => setImmediate(resolve));
  });
});
