import { EventRejectedError } from '../../domain/errors/event-rejected.error.js';
import { PublishFailedError } from '../../domain/errors/publish-failed.error.js';
import type { IRetrySettings } from '../../domain/policies/retry-delay.policy.js';
import type { IRelayEvent } from '../../domain/types/relay-event.type.js';
import type { IEventPublisher } from '../ports/event-publisher.port.js';
import type { IOutboxEventRepository } from '../ports/outbox-event-repository.port.js';
import { PublishOutboxBatchUseCase } from './publish-outbox-batch.use-case.js';

const ledgerA = '0190a000-0000-7000-8000-00000000000a';
const ledgerB = '0190a000-0000-7000-8000-00000000000b';

function event(id: string, overrides: Partial<IRelayEvent> = {}): IRelayEvent {
  return {
    id,
    organizationId: '0190a000-0000-7000-8000-000000000001',
    ledgerId: ledgerA,
    logSeq: id,
    aggregateType: 'transaction',
    aggregateId: `tx-${id}`,
    eventType: 'ledger.transaction.created',
    eventVersion: 1,
    payload: {},
    createdAt: new Date('2026-12-06T10:00:00Z'),
    publishAttempts: 0,
    ...overrides,
  };
}

// Equal jitter with these settings: the wait is between 500 and 1000 ms after the first failure.
const retrySettings: IRetrySettings = { baseDelayMs: 1_000, maxDelayMs: 8_000 };

describe('PublishOutboxBatchUseCase', () => {
  const calls: string[] = [];
  const outbox = {
    findDue: vi.fn<IOutboxEventRepository['findDue']>(),
    markPublished: vi.fn<IOutboxEventRepository['markPublished']>(),
    recordFailedAttempts: vi.fn<IOutboxEventRepository['recordFailedAttempts']>(),
    markPoisoned: vi.fn<IOutboxEventRepository['markPoisoned']>(),
    deletePublished: vi.fn<IOutboxEventRepository['deletePublished']>(),
    measureBacklog: vi.fn<IOutboxEventRepository['measureBacklog']>(),
  };
  const publisher = { publish: vi.fn<IEventPublisher['publish']>() };
  const useCase = new PublishOutboxBatchUseCase(outbox, publisher, retrySettings);
  const signal = new AbortController().signal;

  beforeEach(() => {
    calls.length = 0;
    vi.resetAllMocks();
    outbox.findDue.mockResolvedValue([]);
    outbox.markPublished.mockImplementation(async () => {
      calls.push('mark');
    });
    outbox.recordFailedAttempts.mockResolvedValue(undefined);
    outbox.markPoisoned.mockResolvedValue(undefined);
    publisher.publish.mockImplementation(async () => {
      calls.push('publish');
    });
  });

  it('reads at most batchSize events', async () => {
    await useCase.execute(25, signal);

    expect(outbox.findDue).toHaveBeenCalledWith(25);
  });

  it('does nothing when no event is due', async () => {
    const result = await useCase.execute(10, signal);

    expect(result).toEqual({ read: 0, published: 0 });
    expect(publisher.publish).not.toHaveBeenCalled();
    expect(outbox.markPublished).not.toHaveBeenCalled();
  });

  it('publishes the events in the order read, then marks exactly those', async () => {
    outbox.findDue.mockResolvedValue([event('1'), event('2'), event('3')]);

    const result = await useCase.execute(10, signal);

    expect(result).toEqual({ read: 3, published: 3 });
    expect(publisher.publish.mock.calls[0]?.[0].map((e) => e.id)).toEqual(['1', '2', '3']);
    expect(outbox.markPublished).toHaveBeenCalledWith(['1', '2', '3']);
    expect(calls).toEqual(['publish', 'mark']); // marking before publishing could lose events
  });

  it('gives the signal to the publisher', async () => {
    outbox.findDue.mockResolvedValue([event('1')]);

    await useCase.execute(10, signal);

    expect(publisher.publish.mock.calls[0]?.[1]).toBe(signal);
  });

  it('does not publish when the signal is already aborted', async () => {
    outbox.findDue.mockResolvedValue([event('1')]);
    const aborted = AbortSignal.abort(new Error('stopping'));

    await expect(useCase.execute(10, aborted)).rejects.toThrow('stopping');
    expect(publisher.publish).not.toHaveBeenCalled();
    expect(outbox.markPublished).not.toHaveBeenCalled();
    expect(outbox.recordFailedAttempts).not.toHaveBeenCalled();
  });

  it('throws when marking fails after a publish, so the batch is published again', async () => {
    outbox.findDue.mockResolvedValue([event('1')]);
    outbox.markPublished.mockRejectedValue(new Error('database down'));

    await expect(useCase.execute(10, signal)).rejects.toThrow('database down');
  });

  describe('when the publish fails and the failure may pass', () => {
    it('does not throw: the failure is in the result, and no event is marked published', async () => {
      outbox.findDue.mockResolvedValue([event('1'), event('2')]);
      const failure = new PublishFailedError('broker down');
      publisher.publish.mockRejectedValue(failure);

      const result = await useCase.execute(10, signal);

      expect(result).toEqual({ read: 2, published: 0, failure });
      expect(outbox.markPublished).toHaveBeenCalledWith([]);
      expect(outbox.markPoisoned).not.toHaveBeenCalled();
    });

    it('wraps an error that is not a PublishFailedError, and keeps the original as the cause', async () => {
      outbox.findDue.mockResolvedValue([event('1')]);
      const original = new Error('socket hang up');
      publisher.publish.mockRejectedValue(original);

      const { failure } = await useCase.execute(10, signal);

      expect(failure).toBeInstanceOf(PublishFailedError);
      expect(failure?.message).toBe('socket hang up');
      expect(failure?.cause).toBe(original);
      expect(failure?.storedEventIds).toEqual([]);
    });

    it('records the failure on the oldest event of each ledger, with the error', async () => {
      outbox.findDue.mockResolvedValue([
        event('1', { ledgerId: ledgerA }),
        event('2', { ledgerId: ledgerB }),
        event('3', { ledgerId: ledgerA }),
        event('4', { ledgerId: ledgerB }),
      ]);
      publisher.publish.mockRejectedValue(new PublishFailedError('broker down'));

      await useCase.execute(10, signal);

      const [retries, error] = outbox.recordFailedAttempts.mock.calls[0]!;
      expect(error).toBe('broker down');
      expect(retries.map((retry) => retry.eventId)).toEqual(['1', '2']);
    });

    it('waits longer after each failure of the same event', async () => {
      outbox.findDue.mockResolvedValue([
        event('1', { ledgerId: ledgerA, publishAttempts: 0 }),
        event('2', { ledgerId: ledgerB, publishAttempts: 3 }),
      ]);
      publisher.publish.mockRejectedValue(new PublishFailedError('broker down'));

      await useCase.execute(10, signal);

      const [retries] = outbox.recordFailedAttempts.mock.calls[0]!;
      const [first, second] = retries;
      // first failure: ceiling 1000 ms, fourth failure: ceiling 8000 ms (the maximum)
      expect(first!.delayMs).toBeGreaterThanOrEqual(500);
      expect(first!.delayMs).toBeLessThanOrEqual(1_000);
      expect(second!.delayMs).toBeGreaterThanOrEqual(4_000);
      expect(second!.delayMs).toBeLessThanOrEqual(8_000);
    });

    it('marks the stored events as published first, and records the failure only for the rest', async () => {
      outbox.findDue.mockResolvedValue([
        event('1', { ledgerId: ledgerA }),
        event('2', { ledgerId: ledgerB }),
        event('3', { ledgerId: ledgerA }),
      ]);
      publisher.publish.mockRejectedValue(
        new PublishFailedError('second send failed', { storedEventIds: ['1', '2'] }),
      );

      const result = await useCase.execute(10, signal);

      expect(result.published).toBe(2);
      expect(outbox.markPublished).toHaveBeenCalledWith(['1', '2']);
      const [retries] = outbox.recordFailedAttempts.mock.calls[0]!;
      expect(retries.map((retry) => retry.eventId)).toEqual(['3']);
    });

    it('ignores a stored id that is not in the batch', async () => {
      outbox.findDue.mockResolvedValue([event('1')]);
      publisher.publish.mockRejectedValue(
        new PublishFailedError('failed', { storedEventIds: ['999'] }),
      );

      const result = await useCase.execute(10, signal);

      expect(result.published).toBe(0);
      expect(outbox.markPublished).toHaveBeenCalledWith([]);
      expect(outbox.recordFailedAttempts.mock.calls[0]![0].map((r) => r.eventId)).toEqual(['1']);
    });

    it('counts a timeout or an abort like any failure that may pass', async () => {
      outbox.findDue.mockResolvedValue([event('1')]);
      publisher.publish.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));

      const result = await useCase.execute(10, signal);

      expect(result.failure?.message).toBe('timed out');
      expect(outbox.recordFailedAttempts).toHaveBeenCalledOnce();
      expect(outbox.markPoisoned).not.toHaveBeenCalled();
    });
  });

  describe('when the broker refuses one event for good', () => {
    it('poisons that event with the error, and does not schedule a retry', async () => {
      outbox.findDue.mockResolvedValue([event('1'), event('2'), event('3')]);
      const failure = new EventRejectedError('2', 'Kafka refused the event: too large', {
        storedEventIds: ['1'],
      });
      publisher.publish.mockRejectedValue(failure);

      const result = await useCase.execute(10, signal);

      expect(outbox.markPublished).toHaveBeenCalledWith(['1']);
      expect(outbox.markPoisoned).toHaveBeenCalledWith('2', 'Kafka refused the event: too large');
      expect(outbox.recordFailedAttempts).not.toHaveBeenCalled();
      expect(result).toEqual({
        read: 3,
        published: 1,
        poisoned: expect.objectContaining({ id: '2' }) as IRelayEvent,
        failure,
      });
    });

    it('marks the stored events first, then poisons', async () => {
      outbox.findDue.mockResolvedValue([event('1'), event('2')]);
      publisher.publish.mockRejectedValue(
        new EventRejectedError('2', 'refused', { storedEventIds: ['1'] }),
      );
      outbox.markPoisoned.mockImplementation(async () => {
        calls.push('poison');
      });

      await useCase.execute(10, signal);

      expect(calls).toEqual(['mark', 'poison']); // the stored events first, then the poison
    });

    it('treats a refused event that is not in the batch as a failure that may pass', async () => {
      outbox.findDue.mockResolvedValue([event('1')]);
      publisher.publish.mockRejectedValue(new EventRejectedError('999', 'refused'));

      const result = await useCase.execute(10, signal);

      expect(result.poisoned).toBeUndefined();
      expect(outbox.markPoisoned).not.toHaveBeenCalled();
      expect(outbox.recordFailedAttempts).toHaveBeenCalledOnce();
    });

    it('treats a refused event that is already stored as a failure that may pass', async () => {
      outbox.findDue.mockResolvedValue([event('1'), event('2')]);
      publisher.publish.mockRejectedValue(
        new EventRejectedError('1', 'refused', { storedEventIds: ['1'] }),
      );

      const result = await useCase.execute(10, signal);

      expect(result.poisoned).toBeUndefined();
      expect(outbox.markPoisoned).not.toHaveBeenCalled();
    });
  });

  describe('when the outcome cannot be recorded', () => {
    it('throws both errors, so neither is lost', async () => {
      outbox.findDue.mockResolvedValue([event('1')]);
      const failure = new PublishFailedError('broker down');
      const databaseError = new Error('database down');
      publisher.publish.mockRejectedValue(failure);
      outbox.recordFailedAttempts.mockRejectedValue(databaseError);

      const thrown: unknown = await useCase.execute(10, signal).catch((error: unknown) => error);

      expect(thrown).toBeInstanceOf(AggregateError);
      expect((thrown as AggregateError).errors).toEqual([failure, databaseError]);
    });

    it('throws both errors when poisoning fails', async () => {
      outbox.findDue.mockResolvedValue([event('1')]);
      const failure = new EventRejectedError('1', 'refused');
      publisher.publish.mockRejectedValue(failure);
      outbox.markPoisoned.mockRejectedValue(new Error('database down'));

      await expect(useCase.execute(10, signal)).rejects.toBeInstanceOf(AggregateError);
    });
  });
});
