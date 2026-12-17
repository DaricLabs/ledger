import type { IOutboxEventRepository } from '../ports/outbox-event-repository.port.js';
import { PRUNE_BATCH_SIZE, PruneOutboxUseCase } from './prune-outbox.use-case.js';

describe('PruneOutboxUseCase', () => {
  const deletePublished = vi.fn<IOutboxEventRepository['deletePublished']>();
  const outbox = { deletePublished } as unknown as IOutboxEventRepository;
  const useCase = new PruneOutboxUseCase(outbox, { retentionMs: 604_800_000 });

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('deletes one batch older than the retention', async () => {
    deletePublished.mockResolvedValue(3);

    await useCase.execute();

    expect(deletePublished).toHaveBeenCalledExactlyOnceWith(604_800_000, PRUNE_BATCH_SIZE);
  });

  it('says it caught up when the batch was not full', async () => {
    deletePublished.mockResolvedValue(PRUNE_BATCH_SIZE - 1);

    await expect(useCase.execute()).resolves.toEqual({
      deleted: PRUNE_BATCH_SIZE - 1,
      caughtUp: true,
    });
  });

  it('says it did not catch up when the batch was full, because more may be left', async () => {
    deletePublished.mockResolvedValue(PRUNE_BATCH_SIZE);

    await expect(useCase.execute()).resolves.toEqual({
      deleted: PRUNE_BATCH_SIZE,
      caughtUp: false,
    });
  });

  it('lets a database error through, for the caller to log', async () => {
    deletePublished.mockRejectedValue(new Error('connection lost'));

    await expect(useCase.execute()).rejects.toThrow('connection lost');
  });
});
