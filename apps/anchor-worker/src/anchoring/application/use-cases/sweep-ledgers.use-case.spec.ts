import { FailedLedgers } from '../../domain/entities/failed-ledgers.entity.js';
import { AnchorNotStoredError } from '../../domain/errors/anchor-not-stored.error.js';
import { PreviousAnchorUntrustedError } from '../../domain/errors/previous-anchor-untrusted.error.js';
import { SignedAnchorRejectedError } from '../../domain/errors/signed-anchor-rejected.error.js';
import { SignerUnavailableError } from '../../domain/errors/signer-unavailable.error.js';
import type { IUnanchoredLedger } from '../../domain/types/unanchored-ledger.type.js';
import type { IAnchorRepository } from '../ports/anchor-repository.port.js';
import type { AnchorLedgerUseCase, AnchorResult } from './anchor-ledger.use-case.js';
import {
  SweepLedgersUseCase,
  type ISweepPage,
  type ISweepSettings,
} from './sweep-ledgers.use-case.js';

/** A ledger with `entries` unanchored entries whose oldest has waited `waitingMs`. */
function ledger(ledgerId: string, entries = 1, waitingMs = 1_000): IUnanchoredLedger {
  return {
    organizationId: 'org',
    ledgerId,
    anchoredSeq: 0n,
    lastSeq: BigInt(entries),
    waitingMs,
  };
}

const anchored = (toSeq = 1n): AnchorResult => ({
  status: 'anchored',
  fromSeq: 1n,
  toSeq,
  digest: 'ab',
});

describe('SweepLedgersUseCase', () => {
  const findUnanchored = vi.fn<IAnchorRepository['findUnanchored']>();
  const repository = { findUnanchored } as unknown as IAnchorRepository;
  const execute = vi.fn<AnchorLedgerUseCase['execute']>();
  const anchorLedger = { execute } as unknown as AnchorLedgerUseCase;
  let now: number;
  let failed: FailedLedgers;

  function createSweep(settings: Partial<ISweepSettings> = {}): SweepLedgersUseCase {
    return new SweepLedgersUseCase(repository, anchorLedger, failed, {
      batchSize: 10,
      maxDelayMs: 500,
      pageSize: 100,
      concurrency: 1,
      ...settings,
    });
  }

  function ledgers(...page: IUnanchoredLedger[]): void {
    findUnanchored.mockResolvedValue({ ledgers: page, next: null });
  }

  async function run(
    sweep: SweepLedgersUseCase,
    stop = new AbortController().signal,
    abort = new AbortController().signal,
  ): Promise<ISweepPage[]> {
    const pages = [];
    for await (const page of sweep.execute(stop, abort)) {
      pages.push(page);
    }
    return pages;
  }

  const attempted = () => execute.mock.calls.map(([{ ledgerId }]) => ledgerId);

  beforeEach(() => {
    vi.resetAllMocks();
    now = 0;
    failed = FailedLedgers.create(
      { baseDelayMs: 1_000, maxDelayMs: 60_000 },
      () => now,
      () => 0,
    );
    execute.mockResolvedValue(anchored());
  });

  it('anchors the ledgers that are due, and reports the longest wait of all', async () => {
    ledgers(ledger('old', 1, 700), ledger('new', 1, 100), ledger('full', 10, 0));

    const [page] = await run(createSweep());

    expect(attempted()).toEqual(['old', 'full']);
    expect(page.longestWaitMs).toBe(700);
    expect(page.signed.map(({ ledgerId }) => ledgerId)).toEqual(['old', 'full']);
    expect(page.backlog).toBe(false);
  });

  it('walks every page', async () => {
    const next = { organizationId: 'org', ledgerId: 'a' };
    findUnanchored
      .mockResolvedValueOnce({ ledgers: [ledger('a')], next })
      .mockResolvedValueOnce({ ledgers: [ledger('b')], next: null });

    await run(createSweep({ pageSize: 1 }));

    expect(findUnanchored.mock.calls).toEqual([
      [null, 1],
      [next, 1],
    ]);
    expect(attempted()).toEqual(['a', 'b']);
  });

  it('reports a backlog when a full batch is left behind', async () => {
    ledgers(ledger('busy', 25));
    execute.mockResolvedValue(anchored(10n));

    const [page] = await run(createSweep());

    expect(page.backlog).toBe(true);
  });

  it('leaves a failed ledger alone for a while, and goes on with the others', async () => {
    ledgers(ledger('bad'), ledger('good'));
    const error = new PreviousAnchorUntrustedError('KEY_REVOKED');
    execute.mockImplementation(async ({ ledgerId }) => {
      if (ledgerId === 'bad') {
        throw error;
      }
      return anchored();
    });
    const sweep = createSweep();

    const [first] = await run(sweep);
    const [second] = await run(sweep);
    now = 1_000;
    const [third] = await run(sweep);

    expect(first.failures).toEqual([
      {
        organizationId: 'org',
        ledgerId: 'bad',
        reason: 'blocked',
        error,
        attempts: 1,
        retryInMs: 500,
      },
    ]);
    expect(second.failures).toEqual([]);
    expect(third.failures[0]).toMatchObject({ attempts: 2 });
    expect(attempted()).toEqual(['bad', 'good', 'good', 'bad', 'good']);
    expect(sweep.blockedLedgers).toBe(1);
  });

  it('stops signing after failures in a row, but still looks at every ledger', async () => {
    const next = { organizationId: 'org', ledgerId: 'd' };
    findUnanchored
      .mockResolvedValueOnce({ ledgers: ['a', 'b', 'c', 'd'].map((id) => ledger(id)), next })
      .mockResolvedValueOnce({ ledgers: [ledger('e', 1, 9_000)], next: null });
    execute.mockRejectedValue(new SignerUnavailableError('down'));

    const pages = await run(createSweep());

    expect(attempted()).toEqual(['a', 'b', 'c']);
    expect(pages.map((page) => page.suspended)).toEqual([true, true]);
    expect(pages[1].longestWaitMs).toBe(9_000);
  });

  it('stays suspended when a ledger in progress succeeds after the failures', async () => {
    const next = { organizationId: 'org', ledgerId: 'd' };
    findUnanchored
      .mockResolvedValueOnce({ ledgers: ['a', 'b', 'c', 'd'].map((id) => ledger(id)), next })
      .mockResolvedValueOnce({ ledgers: [ledger('e')], next: null });
    execute.mockImplementation(async ({ ledgerId }) => {
      if (ledgerId !== 'd') {
        throw new SignerUnavailableError('down');
      }
      await new Promise((resolve) => setImmediate(resolve)); // answers after the failures
      return anchored();
    });

    const pages = await run(createSweep({ concurrency: 4 }));

    expect(attempted()).toEqual(['a', 'b', 'c', 'd']);
    expect(pages.map((page) => page.suspended)).toEqual([true, true]);
  });

  it('moves past the failed ledgers in the next sweep, so they starve no one', async () => {
    ledgers(...['a', 'b', 'c', 'd'].map((id) => ledger(id)));
    execute.mockImplementation(async ({ ledgerId }) => {
      if (ledgerId !== 'd') {
        throw new SignerUnavailableError('this request breaks the signer');
      }
      return anchored();
    });
    const sweep = createSweep();

    await run(sweep);
    const [page] = await run(sweep);

    expect(page.signed.map(({ ledgerId }) => ledgerId)).toEqual(['d']);
    expect(page.suspended).toBe(false);
  });

  it('does not count blocked ledgers as a failing signer', async () => {
    ledgers(...['a', 'b', 'c', 'd'].map((id) => ledger(id)));
    execute.mockRejectedValue(new PreviousAnchorUntrustedError('SIGNATURE_INVALID'));

    const [page] = await run(createSweep());

    expect(attempted()).toHaveLength(4);
    expect(page.suspended).toBe(false);
  });

  it('forgets a failure once the ledger has nothing to anchor', async () => {
    ledgers(ledger('bad'));
    execute.mockRejectedValue(new PreviousAnchorUntrustedError('KEY_UNKNOWN'));
    const sweep = createSweep();
    await run(sweep);

    ledgers();
    await run(sweep);

    expect(sweep.blockedLedgers).toBe(0);
  });

  it('anchors several ledgers at the same time, and no more', async () => {
    ledgers(...['a', 'b', 'c', 'd', 'e'].map((id) => ledger(id)));
    let running = 0;
    let most = 0;
    execute.mockImplementation(async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setImmediate(resolve));
      running--;
      return anchored();
    });

    await run(createSweep({ concurrency: 2 }));

    expect(most).toBe(2);
    expect(attempted()).toHaveLength(5);
  });

  it('starts no further ledger once it is told to stop', async () => {
    const stop = new AbortController();
    findUnanchored.mockResolvedValue({
      ledgers: [ledger('a'), ledger('b')],
      next: { organizationId: 'org', ledgerId: 'b' },
    });
    execute.mockImplementation(async () => {
      stop.abort();
      return anchored();
    });

    await run(createSweep(), stop.signal);

    expect(attempted()).toEqual(['a']);
    expect(findUnanchored).toHaveBeenCalledTimes(1);
  });

  it('does not blame a ledger for an abort', async () => {
    ledgers(ledger('a'));
    const abort = new AbortController();
    execute.mockImplementation(async () => {
      abort.abort();
      throw new SignerUnavailableError('aborted');
    });

    const [page] = await run(createSweep(), new AbortController().signal, abort.signal);

    expect(page.failures).toEqual([]);
    expect(failed.has('a')).toBe(false);
  });

  it.each([
    new AnchorNotStoredError('ab', { cause: new Error('database gone') }),
    new SignedAnchorRejectedError('The signer changed root', 'ab'),
  ])('still reports $name during an abort, because a signature exists', async (error) => {
    ledgers(ledger('a'));
    const abort = new AbortController();
    execute.mockImplementation(async () => {
      abort.abort();
      throw error;
    });

    const [page] = await run(createSweep(), new AbortController().signal, abort.signal);

    expect(page.failures).toMatchObject([{ ledgerId: 'a', error }]);
  });

  it('lets an error of the ledger query through', async () => {
    findUnanchored.mockRejectedValue(new Error('database gone'));

    await expect(run(createSweep())).rejects.toThrow('database gone');
  });
});
