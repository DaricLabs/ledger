import type { IRelayEvent } from '../../domain/types/relay-event.type.js';
import type { IEventPublisher } from '../ports/event-publisher.port.js';
import type { IOutboxEventRepository } from '../ports/outbox-event-repository.port.js';
import { PublishOutboxBatchUseCase } from './publish-outbox-batch.use-case.js';

function event(id: string): IRelayEvent {
  return {
    id,
    organizationId: '0190a000-0000-7000-8000-000000000001',
    ledgerId: '0190a000-0000-7000-8000-000000000002',
    logSeq: id,
    aggregateType: 'transaction',
    aggregateId: `tx-${id}`,
    eventType: 'ledger.transaction.created',
    eventVersion: 1,
    payload: {},
    createdAt: new Date('2026-12-06T10:00:00Z'),
  };
}

describe('PublishOutboxBatchUseCase', () => {
  const calls: string[] = [];
  const outbox = {
    findDue: vi.fn<IOutboxEventRepository['findDue']>(),
    markPublished: vi.fn<IOutboxEventRepository['markPublished']>(),
  };
  const publisher = { publish: vi.fn<IEventPublisher['publish']>() };
  const useCase = new PublishOutboxBatchUseCase(outbox, publisher);
  const signal = new AbortController().signal;

  beforeEach(() => {
    calls.length = 0;
    vi.resetAllMocks();
    outbox.findDue.mockResolvedValue([]);
    outbox.markPublished.mockImplementation(async () => {
      calls.push('mark');
    });
    publisher.publish.mockImplementation(async () => {
      calls.push('publish');
    });
  });

  it('reads at most batchSize events', async () => {
    await useCase.execute(25, signal);

    expect(outbox.findDue).toHaveBeenCalledWith(25);
  });

  it('does nothing when no event is due', async () => {
    const published = await useCase.execute(10, signal);

    expect(published).toBe(0);
    expect(publisher.publish).not.toHaveBeenCalled();
    expect(outbox.markPublished).not.toHaveBeenCalled();
  });

  it('publishes the events in the order read, then marks exactly those', async () => {
    outbox.findDue.mockResolvedValue([event('1'), event('2'), event('3')]);

    const published = await useCase.execute(10, signal);

    expect(published).toBe(3);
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
  });

  it('marks nothing and rethrows when the publisher fails', async () => {
    outbox.findDue.mockResolvedValue([event('1'), event('2')]);
    publisher.publish.mockRejectedValue(new Error('broker down'));

    await expect(useCase.execute(10, signal)).rejects.toThrow('broker down');
    expect(outbox.markPublished).not.toHaveBeenCalled();
  });

  it('rethrows when marking fails, so the batch is published again', async () => {
    outbox.findDue.mockResolvedValue([event('1')]);
    outbox.markPublished.mockRejectedValue(new Error('database down'));

    await expect(useCase.execute(10, signal)).rejects.toThrow('database down');
  });
});
