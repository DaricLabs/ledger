import {
  checkAnchorSignature,
  encodeLogRecord,
  merkleRoot,
  SHA_256,
  type ILogRecord,
  type ISignAnchorRequest,
  type ISignedAnchor,
  type PinnedKeyRing,
} from '@ledger/anchoring';
import { algorithms, makeKey, ringOf, signAsAsked } from '../../../../test/support/signing.js';
import { AnchorNotStoredError } from '../../domain/errors/anchor-not-stored.error.js';
import { LogRangeIncompleteError } from '../../domain/errors/log-range-incomplete.error.js';
import { PreviousAnchorUntrustedError } from '../../domain/errors/previous-anchor-untrusted.error.js';
import { SignedAnchorRejectedError } from '../../domain/errors/signed-anchor-rejected.error.js';
import type { IStoredAnchor } from '../../domain/types/stored-anchor.type.js';
import type { IAnchorRepository } from '../ports/anchor-repository.port.js';
import type { IAnchorSigner } from '../ports/anchor-signer.port.js';
import { AnchorLedgerUseCase } from './anchor-ledger.use-case.js';

const key = makeKey();
const keys = ringOf([key]);
const hasher = algorithms.hasher(SHA_256);

const ledger = {
  organizationId: '01930000-0000-7000-8000-000000000001',
  ledgerId: '01930000-0000-7000-8000-000000000002',
  anchoredSeq: 0n,
  lastSeq: 3n,
  waitingMs: 100,
};

function record(seq: bigint): ILogRecord {
  return {
    seq: String(seq),
    type: 'TRANSACTION_CREATED',
    transactionId: null,
    createdAt: '2026-02-01T00:00:00.000001Z',
    payloadJson: `{"n": "${seq}"}`,
  };
}

const rootOf = (from: bigint, to: bigint): Uint8Array => {
  const records = [];
  for (let seq = from; seq <= to; seq++) {
    records.push(encodeLogRecord(record(seq)));
  }
  return merkleRoot(records, hasher);
};

/** The anchor over `1..toSeq` as the database would give it back. */
async function storedAnchor(toSeq: bigint, signingKey = key): Promise<IStoredAnchor> {
  const anchor = await signAsAsked(signingKey, {
    ...ledger,
    toSeq,
    root: rootOf(1n, toSeq),
    hashAlgorithm: SHA_256,
    previous: null,
  });
  return { ...anchor, digest: anchor.header.digest(algorithms) };
}

describe('AnchorLedgerUseCase', () => {
  const findLatestAnchor = vi.fn<IAnchorRepository['findLatestAnchor']>();
  const findLogRecords = vi.fn<IAnchorRepository['findLogRecords']>();
  const save = vi.fn<IAnchorRepository['save']>();
  const repository: IAnchorRepository = {
    findUnanchored: vi.fn(),
    findLatestAnchor,
    findLogRecords,
    save,
  };
  const sign = vi.fn<IAnchorSigner['sign']>();
  const signal = new AbortController().signal;

  function createUseCase(ring: PinnedKeyRing = keys, batchSize = 1_000): AnchorLedgerUseCase {
    return new AnchorLedgerUseCase(repository, { sign }, ring, algorithms, {
      batchSize,
      maxDelayMs: 0,
      hashAlgorithm: SHA_256,
    });
  }

  beforeEach(() => {
    vi.resetAllMocks();
    findLatestAnchor.mockResolvedValue(null);
    findLogRecords.mockImplementation(async (_ledger, from, to) => {
      const records = [];
      for (let seq = from; seq <= to; seq++) {
        records.push(record(seq));
      }
      return records;
    });
    save.mockResolvedValue('saved');
    sign.mockImplementation((request) => signAsAsked(key, request));
  });

  it('signs the Merkle root of the entries and stores the anchor', async () => {
    const result = await createUseCase().execute(ledger, signal);

    const [anchor, digest] = save.mock.calls[0];
    expect(anchor.header.root).toEqual(Uint8Array.from(rootOf(1n, 3n)));
    expect(anchor.header.fromSeq).toBe(1n);
    expect(checkAnchorSignature(anchor, keys, algorithms)).toBe('VALID');
    expect(result).toEqual({
      status: 'anchored',
      fromSeq: 1n,
      toSeq: 3n,
      digest: Buffer.from(digest).toString('hex'),
    });
  });

  it('continues the newest anchor, at most one batch far', async () => {
    const previous = await storedAnchor(2n);
    findLatestAnchor.mockResolvedValue(previous);

    const result = await createUseCase(keys, 4).execute({ ...ledger, lastSeq: 20n }, signal);

    expect(result).toMatchObject({ fromSeq: 3n, toSeq: 6n });
    const [anchor] = save.mock.calls[0];
    expect(() => anchor.header.assertContinues(previous.header, algorithms)).not.toThrow();
  });

  it('reads the entries in pages and hashes them as one tree', async () => {
    await createUseCase().execute({ ...ledger, lastSeq: 120n }, signal);

    expect(findLogRecords.mock.calls.map(([, from, to]) => [from, to])).toEqual([
      [1n, 50n],
      [51n, 100n],
      [101n, 120n],
    ]);
    expect(save.mock.calls[0][0].header.root).toEqual(Uint8Array.from(rootOf(1n, 120n)));
  });

  it('signs nothing when the entries are anchored by now', async () => {
    findLatestAnchor.mockResolvedValue(await storedAnchor(3n));

    await expect(createUseCase().execute(ledger, signal)).resolves.toEqual({
      status: 'up-to-date',
    });
    expect(sign).not.toHaveBeenCalled();
  });

  it.each([
    ['a digest column that is not the digest of the header', 'DIGEST_MISMATCH'],
    ['a signature that fails', 'SIGNATURE_INVALID'],
    ['a key that is not pinned', 'KEY_UNKNOWN'],
    ['a revoked key', 'KEY_REVOKED'],
  ] as const)('does not continue an anchor with %s', async (_name, problem) => {
    const previous = await storedAnchor(2n, problem === 'KEY_UNKNOWN' ? makeKey('other') : key);
    const tampered: Record<typeof problem, IStoredAnchor> = {
      DIGEST_MISMATCH: { ...previous, digest: new Uint8Array(32) },
      SIGNATURE_INVALID: { ...previous, signature: new Uint8Array(3309) },
      KEY_UNKNOWN: previous,
      KEY_REVOKED: previous,
    };
    findLatestAnchor.mockResolvedValue(tampered[problem]);
    const ring =
      problem === 'KEY_REVOKED'
        ? ringOf([key], { revokedAt: '2026-03-01T00:00:00.000000Z' })
        : keys;

    const run = createUseCase(ring).execute(ledger, signal);

    await expect(run).rejects.toThrow(PreviousAnchorUntrustedError);
    await expect(run).rejects.toMatchObject({ problem });
    expect(sign).not.toHaveBeenCalled();
  });

  it.each([
    ['an entry is missing at the end', [record(1n), record(2n)]],
    ['an entry is missing in the middle', [record(1n), record(3n), record(4n)]],
  ])('signs nothing when %s', async (_name, records) => {
    findLogRecords.mockResolvedValue(records);

    await expect(createUseCase().execute(ledger, signal)).rejects.toThrow(LogRangeIncompleteError);
    expect(sign).not.toHaveBeenCalled();
  });

  type Signing = (request: ISignAnchorRequest) => Promise<ISignedAnchor>;

  it.each<[string, Signing]>([
    ['another root', (r) => signAsAsked(key, { ...r, root: new Uint8Array(32) })],
    ['another range', (r) => signAsAsked(key, { ...r, toSeq: r.toSeq + 1n })],
    [
      'another ledger',
      (r) => signAsAsked(key, { ...r, ledgerId: '01930000-0000-7000-8000-0000000000ff' }),
    ],
    ['a key that the worker does not pin', (r) => signAsAsked(makeKey('newer'), r)],
    [
      'a wrong signature',
      async (r) => ({ ...(await signAsAsked(key, r)), signature: new Uint8Array(3309) }),
    ],
  ])('stores nothing when the signer answers with %s', async (_name, answer) => {
    let answered: ISignedAnchor | undefined;
    sign.mockImplementation(async (request) => (answered = await answer(request)));

    const run = createUseCase().execute(ledger, signal);

    await expect(run).rejects.toThrow(SignedAnchorRejectedError);
    // The signer logged this signature, so the worker must be able to name it.
    await expect(run).rejects.toMatchObject({
      digest: Buffer.from(answered!.header.digest(algorithms)).toString('hex'),
    });
    expect(save).not.toHaveBeenCalled();
  });

  it('stores nothing when the signer starts the chain again', async () => {
    findLatestAnchor.mockResolvedValue(await storedAnchor(2n));
    sign.mockImplementation((request) => signAsAsked(key, { ...request, previous: null }));

    await expect(createUseCase().execute(ledger, signal)).rejects.toThrow(
      SignedAnchorRejectedError,
    );
    expect(save).not.toHaveBeenCalled();
  });

  it('says when another writer stored its anchor first', async () => {
    save.mockResolvedValue('superseded');

    await expect(createUseCase().execute(ledger, signal)).resolves.toMatchObject({
      status: 'superseded',
    });
  });

  it('keeps the digest of a signature that could not be stored', async () => {
    const cause = new Error('database gone');
    save.mockRejectedValue(cause);

    const run = createUseCase().execute(ledger, signal);

    await expect(run).rejects.toThrow(AnchorNotStoredError);
    await expect(run).rejects.toMatchObject({
      digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      cause,
    });
  });

  it('does not ask for a signature after an abort', async () => {
    const aborted = AbortSignal.abort(new Error('stopping'));

    await expect(createUseCase().execute(ledger, aborted)).rejects.toThrow('stopping');
    expect(sign).not.toHaveBeenCalled();
  });
});
