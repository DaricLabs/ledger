import { setTimeout as sleep } from 'node:timers/promises';
import type { ConfigService } from '@nestjs/config';
import { ResponseError, TimeoutError } from '@platformatic/kafka';
import type { Env } from '../../../core/config/env.config.js';
import type { KafkaProducer } from '../../../core/kafka/kafka-producer.config.js';
import { EventRejectedError } from '../../domain/errors/event-rejected.error.js';
import { PublishFailedError } from '../../domain/errors/publish-failed.error.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';
import { KafkaEventPublisher } from './kafka-event-publisher.adapter.js';

const topic = 'test.events';
const publishTimeoutMs = 30_000;

interface ISentMessage {
  topic: string;
  key: string;
  value: string;
  headers: Record<string, string>;
}
interface ISendOptions {
  messages: ISentMessage[];
  acks: number;
  sendTimeout: number;
}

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
    publishAttempts: 0,
    ...overrides,
  };
}

/** A broker refusal, built like the client builds it: a response error that holds the protocol error. */
function brokerError(code: number): ResponseError {
  return new ResponseError(0, 12, { '/topics/0/partitions/0': [code, null] }, {});
}
const MESSAGE_TOO_LARGE = 10;
const RECORD_LIST_TOO_LARGE = 18;
const INVALID_RECORD = 87;
const UNKNOWN_TOPIC_OR_PARTITION = 3;
const NOT_ENOUGH_REPLICAS = 19;
const TOPIC_AUTHORIZATION_FAILED = 29;

/** What `publish` rejected with, as an error to look at. */
async function failureOf(publishing: Promise<void>): Promise<PublishFailedError> {
  const error: unknown = await publishing.then(
    () => undefined,
    (rejected: unknown) => rejected,
  );
  expect(error).toBeInstanceOf(PublishFailedError);
  return error as PublishFailedError;
}

/** An event whose payload is about `characters` characters of text. */
function bigEvent(id: number, characters: number, character = 'x'): IRelayEvent {
  return event({ id: String(id), payload: { blob: character.repeat(characters) } });
}

describe('KafkaEventPublisher', () => {
  const send = vi.fn<(options: unknown) => Promise<unknown>>();
  const producer = { send } as unknown as KafkaProducer;

  function publisherWith(maxBatchBytes = 786_432): KafkaEventPublisher {
    const values: Partial<Env> = {
      KAFKA_TOPIC: topic,
      KAFKA_MAX_BATCH_BYTES: maxBatchBytes,
      RELAY_PUBLISH_TIMEOUT_MS: publishTimeoutMs,
    };
    const config = { get: (key: keyof Env) => values[key] } as unknown as ConfigService<Env, true>;
    return new KafkaEventPublisher(producer, config);
  }

  const publisher = publisherWith();

  /** The options of the n-th `send` call (0-based). */
  function sendCall(n: number): ISendOptions {
    return send.mock.calls[n]![0] as ISendOptions;
  }

  /** The event ids of every `send` call, in order: one list per call. */
  function sentIds(): string[][] {
    return send.mock.calls.map(([options]) =>
      (options as ISendOptions).messages.map((m) => (JSON.parse(m.value) as { id: string }).id),
    );
  }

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
    const { messages, acks } = sendCall(0);
    expect(acks).toBe(-1); // all in-sync replicas
    expect(messages.map((m) => [m.topic, m.key])).toEqual([
      [topic, 'ledger-1'],
      [topic, 'ledger-2'],
    ]);
  });

  it('writes the value as JSON with a fixed shape and the event type and version as headers', async () => {
    await publisher.publish([event()], new AbortController().signal);

    const { messages } = sendCall(0);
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

  it('rejects with a PublishFailedError that keeps the error of the producer as its cause', async () => {
    const original = new Error('broker down');
    send.mockRejectedValue(original);

    const failure = await failureOf(publisher.publish([event()], new AbortController().signal));

    expect(failure).not.toBeInstanceOf(EventRejectedError);
    expect(failure.message).toBe('Kafka publish failed: broker down');
    expect(failure.cause).toBe(original);
    expect(failure.storedEventIds).toEqual([]);
  });

  it('rejects at once when the signal is already aborted, without sending', async () => {
    const reason = new Error('shutting down');

    const failure = await failureOf(publisher.publish([event()], AbortSignal.abort(reason)));

    expect(failure.cause).toBe(reason);
    expect(failure.storedEventIds).toEqual([]);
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

    expect((await failureOf(publishing)).cause).toBe(reason);
    failSend(new Error('send gave up later')); // the background send ends: must not throw anywhere
    await new Promise((resolve) => setImmediate(resolve));
  });

  describe('send timeout', () => {
    it('gives the send the time the relay waits, so the client drops it when the relay stops waiting', async () => {
      await publisher.publish([event()], new AbortController().signal);

      const { sendTimeout } = sendCall(0);
      expect(sendTimeout).toBeLessThanOrEqual(publishTimeoutMs);
      expect(sendTimeout).toBeGreaterThan(publishTimeoutMs - 1_000);
    });

    it('gives a later send only what is left of that time, not a fresh one', async () => {
      send.mockImplementationOnce(async () => {
        await sleep(30);
        return { offsets: [] };
      });
      const small = publisherWith(2_000);

      await small.publish([bigEvent(1, 1_000), bigEvent(2, 1_000)], new AbortController().signal);

      expect(send).toHaveBeenCalledTimes(2);
      expect(sendCall(1).sendTimeout).toBeLessThan(sendCall(0).sendTimeout);
    });

    it('never asks for less than 1 ms, even when the time is already used up', async () => {
      let now = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 60_000));

      try {
        await publisher.publish([event()], new AbortController().signal);
      } finally {
        clock.mockRestore();
      }

      expect(sendCall(0).sendTimeout).toBe(1);
    });
  });

  describe('a batch bigger than the size limit', () => {
    // A 1,000-character event is about 1,400 bytes with its record framing, so a limit of 3,000 holds two.
    const limited = publisherWith(3_000);

    it('goes out in several sends, in the order given', async () => {
      const batch = [1, 2, 3, 4, 5].map((id) => bigEvent(id, 1_000));

      await limited.publish(batch, new AbortController().signal);

      expect(sentIds()).toEqual([['1', '2'], ['3', '4'], ['5']]);
    });

    it('keeps one ledger in one send stream: the keys never change on the way', async () => {
      const batch = [1, 2, 3].map((id) => ({
        ...bigEvent(id, 1_000),
        ledgerId: `ledger-${id % 2}`,
      }));

      await limited.publish(batch, new AbortController().signal);

      const keys = send.mock.calls.flatMap(([options]) =>
        (options as ISendOptions).messages.map((m) => m.key),
      );
      expect(keys).toEqual(['ledger-1', 'ledger-0', 'ledger-1']);
    });

    it('sends one after the other: the next one starts only when the one before is stored', async () => {
      const finish: (() => void)[] = [];
      send.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish.push(() => resolve({ offsets: [] }));
          }),
      );
      const batch = [1, 2, 3].map((id) => bigEvent(id, 1_500));

      const publishing = limited.publish(batch, new AbortController().signal);
      await sleep(10);
      expect(send).toHaveBeenCalledTimes(1);

      finish[0]!();
      await sleep(10);
      expect(send).toHaveBeenCalledTimes(2);

      finish[1]!();
      await sleep(10);
      expect(send).toHaveBeenCalledTimes(3);

      finish[2]!();
      await publishing;
    });

    it('counts bytes, not characters', async () => {
      // 1,000 euro signs are 1,000 characters but 3,000 bytes: two do not fit under 5,000 bytes.
      const bytes = publisherWith(5_000);

      await bytes.publish(
        [bigEvent(1, 1_000, '€'), bigEvent(2, 1_000, '€')],
        new AbortController().signal,
      );

      expect(sentIds()).toEqual([['1'], ['2']]);
    });

    it('puts an event above the limit in a send of its own, in its place', async () => {
      const batch = [bigEvent(1, 100), bigEvent(2, 6_000), bigEvent(3, 100)];

      await limited.publish(batch, new AbortController().signal);

      expect(sentIds()).toEqual([['1'], ['2'], ['3']]);
    });

    it('fits small events together in one send', async () => {
      const batch = [1, 2, 3].map((id) => bigEvent(id, 100));

      await limited.publish(batch, new AbortController().signal);

      expect(sentIds()).toEqual([['1', '2', '3']]);
    });

    it('stops at the first send that fails, does not start the next ones, and rejects with its error', async () => {
      send.mockResolvedValueOnce({ offsets: [] });
      send.mockRejectedValueOnce(new Error('message too large'));
      const batch = [1, 2, 3, 4, 5].map((id) => bigEvent(id, 1_000));

      const failure = await failureOf(limited.publish(batch, new AbortController().signal));

      expect(failure.message).toContain('message too large');
      expect(failure.storedEventIds).toEqual(['1', '2']); // the first send is stored
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('does not start the next send once the signal aborts', async () => {
      const controller = new AbortController();
      const reason = new Error('shutting down');
      send.mockImplementationOnce(async () => {
        controller.abort(reason); // the abort comes while the first send is stored
        return { offsets: [] };
      });
      const batch = [1, 2, 3, 4].map((id) => bigEvent(id, 1_000));

      const failure = await failureOf(limited.publish(batch, controller.signal));

      expect(failure.cause).toBe(reason);
      expect(failure.storedEventIds).toEqual(['1', '2']); // the send that finished is reported
      expect(send).toHaveBeenCalledOnce();
    });
  });

  describe('what it reports when the broker refuses', () => {
    const limited = publisherWith(3_000); // two 1,000-character events per send

    it.each([
      ['MESSAGE_TOO_LARGE', MESSAGE_TOO_LARGE],
      ['RECORD_LIST_TOO_LARGE', RECORD_LIST_TOO_LARGE],
      ['INVALID_RECORD', INVALID_RECORD],
    ])('blames a single event refused with %s', async (name, code) => {
      send.mockRejectedValue(brokerError(code));

      const failure = await failureOf(
        publisher.publish([event({ id: '9' })], new AbortController().signal),
      );

      expect(failure).toBeInstanceOf(EventRejectedError);
      expect((failure as EventRejectedError).eventId).toBe('9');
      expect(failure.message).toContain(name); // the operator sees the broker error name
      expect(failure.storedEventIds).toEqual([]);
    });

    it('finds the refused event of a group by sending its events one by one, in order', async () => {
      send.mockResolvedValueOnce({ offsets: [] }); // the group [1, 2]
      send.mockRejectedValueOnce(brokerError(MESSAGE_TOO_LARGE)); // the group [3, 4] is refused
      send.mockResolvedValueOnce({ offsets: [] }); // 3 alone is stored
      send.mockRejectedValueOnce(brokerError(MESSAGE_TOO_LARGE)); // 4 alone is refused
      const batch = [1, 2, 3, 4, 5].map((id) => bigEvent(id, 1_000));

      const failure = await failureOf(limited.publish(batch, new AbortController().signal));

      expect(sentIds()).toEqual([['1', '2'], ['3', '4'], ['3'], ['4']]);
      expect(failure).toBeInstanceOf(EventRejectedError);
      expect((failure as EventRejectedError).eventId).toBe('4');
      expect(failure.storedEventIds).toEqual(['1', '2', '3']); // 5 was never sent
    });

    it('stores a refused group when each of its events is accepted alone, and goes on', async () => {
      send.mockResolvedValueOnce({ offsets: [] }); // the group [1, 2]
      send.mockRejectedValueOnce(brokerError(MESSAGE_TOO_LARGE)); // the group [3, 4] is too big together
      const batch = [1, 2, 3, 4, 5].map((id) => bigEvent(id, 1_000));

      await limited.publish(batch, new AbortController().signal);

      expect(sentIds()).toEqual([['1', '2'], ['3', '4'], ['3'], ['4'], ['5']]);
    });

    it('does not blame an event when a send fails while it looks for the refused one', async () => {
      send.mockRejectedValueOnce(brokerError(MESSAGE_TOO_LARGE)); // the group [1, 2]
      send.mockResolvedValueOnce({ offsets: [] }); // 1 alone is stored
      send.mockRejectedValueOnce(new TimeoutError('Producing messages timed out after 30000 ms.'));
      const batch = [1, 2, 3].map((id) => bigEvent(id, 1_000));

      const failure = await failureOf(limited.publish(batch, new AbortController().signal));

      expect(failure).not.toBeInstanceOf(EventRejectedError);
      expect(failure.storedEventIds).toEqual(['1']);
    });

    it.each([
      ['UNKNOWN_TOPIC_OR_PARTITION', UNKNOWN_TOPIC_OR_PARTITION],
      ['NOT_ENOUGH_REPLICAS', NOT_ENOUGH_REPLICAS],
      ['TOPIC_AUTHORIZATION_FAILED', TOPIC_AUTHORIZATION_FAILED],
    ])(
      'does not blame the event for %s: the setup or the broker is at fault',
      async (name, code) => {
        send.mockRejectedValue(brokerError(code));

        const failure = await failureOf(publisher.publish([event()], new AbortController().signal));

        expect(failure).not.toBeInstanceOf(EventRejectedError);
        expect(failure.message).toContain(name);
        expect(send).toHaveBeenCalledOnce(); // no search for a guilty event
      },
    );

    it('does not blame the event for a timeout of the client', async () => {
      send.mockRejectedValue(new TimeoutError('Producing messages timed out after 30000 ms.'));

      const failure = await failureOf(publisher.publish([event()], new AbortController().signal));

      expect(failure).not.toBeInstanceOf(EventRejectedError);
    });

    it('finds a refusal inside the cause of another error', async () => {
      send.mockRejectedValue(new Error('send failed', { cause: brokerError(MESSAGE_TOO_LARGE) }));

      const failure = await failureOf(publisher.publish([event()], new AbortController().signal));

      expect(failure).toBeInstanceOf(EventRejectedError);
    });

    it('survives an error that is not an Error', async () => {
      send.mockRejectedValue('boom');

      const failure = await failureOf(publisher.publish([event()], new AbortController().signal));

      expect(failure.message).toBe('Kafka publish failed: boom');
    });
  });
});
