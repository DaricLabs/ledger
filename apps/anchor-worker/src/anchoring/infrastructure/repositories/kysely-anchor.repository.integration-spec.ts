import { randomUUIDv7 } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { encodeLogRecord, SHA_256, type ISignAnchorRequest } from '@ledger/anchoring';
import { createDb, type LedgerDatabase } from '@ledger/database/storage';
import {
  createSeedDb,
  deleteLedger,
  seedEntries,
  seedLedger,
} from '../../../../test/support/ledger-fixtures.js';
import { algorithms, makeKey, signAsAsked } from '../../../../test/support/signing.js';
import type { ILedgerRef, IUnanchoredLedger } from '../../domain/types/unanchored-ledger.type.js';
import { KyselyAnchorRepository } from './kysely-anchor.repository.js';

const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const key = makeKey();

describe('KyselyAnchorRepository', () => {
  let db: LedgerDatabase;
  let seed: LedgerDatabase;
  let repository: KyselyAnchorRepository;

  beforeAll(() => {
    db = createDb(process.env.LEDGER_ANCHOR_DATABASE_URL!, { onPoolError: () => {} });
    seed = createSeedDb();
    repository = new KyselyAnchorRepository(db);
  });

  afterAll(async () => {
    await Promise.all([db.destroy(), seed.destroy()]);
  });

  /** The request for the anchor after the newest one, over the entries up to `toSeq`. */
  async function requestFor(ledger: ILedgerRef, toSeq: bigint): Promise<ISignAnchorRequest> {
    const previous = await repository.findLatestAnchor(ledger);
    return {
      ...ledger,
      toSeq,
      root: new Uint8Array(32).fill(1), // the root is not what these tests are about
      hashAlgorithm: SHA_256,
      previous,
    };
  }

  async function addAnchor(ledger: ILedgerRef, toSeq: bigint) {
    const anchor = await signAsAsked(key, await requestFor(ledger, toSeq));
    const digest = anchor.header.digest(algorithms);
    return { anchor, digest, saved: await repository.save(anchor, digest) };
  }

  describe('findUnanchored', () => {
    let start: ILedgerRef;
    let busy: ILedgerRef;
    let empty: ILedgerRef;
    let deleted: ILedgerRef;

    beforeAll(async () => {
      // Ids are ordered by time, so a walk from here skips the ledgers of older runs.
      start = { organizationId: randomUUIDv7(), ledgerId: NIL_UUID };
      await sleep(5);
      busy = await seedLedger(seed);
      await seedEntries(seed, busy, 12);
      await sleep(5);
      empty = await seedLedger(seed);
      await sleep(5);
      deleted = await seedLedger(seed);
      await deleteLedger(seed, deleted);
    });

    async function walk(pageSize: number): Promise<IUnanchoredLedger[]> {
      const own = new Set([busy, empty, deleted].map(({ ledgerId }) => ledgerId));
      const found: IUnanchoredLedger[] = [];
      let after: ILedgerRef | null = start;
      do {
        const page = await repository.findUnanchored(after, pageSize);
        found.push(...page.ledgers.filter(({ ledgerId }) => own.has(ledgerId)));
        after = page.next;
      } while (after !== null);
      return found;
    }

    it.each([1, 2, 1_000])(
      'finds the ledgers with unanchored entries, %i ledgers to a page',
      async (pageSize) => {
        const found = await walk(pageSize);

        // Not the empty one, whose page must not end the walk. The deleted one too.
        expect(found).toEqual([
          { ...busy, anchoredSeq: 0n, lastSeq: 12n, waitingMs: expect.any(Number) },
          { ...deleted, anchoredSeq: 0n, lastSeq: 1n, waitingMs: expect.any(Number) },
        ]);
        expect(found.every(({ waitingMs }) => waitingMs! >= 0)).toBe(true);
      },
    );

    it('starts after the newest anchor, and drops a fully anchored ledger', async () => {
      await addAnchor(busy, 2n);
      expect((await walk(1_000))[0]).toMatchObject({ anchoredSeq: 2n, lastSeq: 12n });

      await addAnchor(busy, 12n);
      expect((await walk(1_000)).map(({ ledgerId }) => ledgerId)).toEqual([deleted.ledgerId]);
    });
  });

  describe('findLogRecords', () => {
    it('gives every value as the text that is hashed, in seq order', async () => {
      const ledger = await seedLedger(seed);
      await seed
        .insertInto('ledger_logs')
        .values({
          organization_id: ledger.organizationId,
          ledger_id: ledger.ledgerId,
          seq: 0,
          type: 'TRANSACTION_CREATED',
          transaction_id: null,
          payload: { amount: '10' },
          created_at: '2026-01-02T03:04:05.000007+02:00',
        })
        .execute();
      await seedEntries(seed, ledger, 11);

      const records = await repository.findLogRecords(ledger, 1n, 11n);

      expect(records.map(({ seq }) => seq)).toEqual(
        Array.from({ length: 11 }, (_unused, index) => String(index + 1)),
      );
      expect(records[0]).toEqual({
        seq: '1',
        type: 'TRANSACTION_CREATED',
        transactionId: null,
        createdAt: '2026-01-02T01:04:05.000007Z',
        payloadJson: '{"amount": "10"}',
      });
      expect(() => records.map(encodeLogRecord)).not.toThrow();
    });
  });

  describe('anchors', () => {
    let ledger: ILedgerRef;

    beforeEach(async () => {
      ledger = await seedLedger(seed);
      await seedEntries(seed, ledger, 11);
    });

    it('has none for a new ledger', async () => {
      await expect(repository.findLatestAnchor(ledger)).resolves.toBeNull();
    });

    it('gives back exactly what was signed', async () => {
      const { anchor, digest, saved } = await addAnchor(ledger, 2n);

      const stored = await repository.findLatestAnchor(ledger);

      expect(saved).toBe('saved');
      expect(stored!.header.encode()).toEqual(anchor.header.encode());
      expect(Buffer.from(stored!.signature).equals(anchor.signature)).toBe(true);
      expect(Buffer.from(stored!.digest).equals(digest)).toBe(true);
    });

    it('takes the newest by number, not by text', async () => {
      await addAnchor(ledger, 2n);
      await addAnchor(ledger, 11n); // as text, "11" sorts before "2"

      const stored = await repository.findLatestAnchor(ledger);

      expect(stored!.header.toSeq).toBe(11n);
    });

    it('says that another writer was first over the same entries', async () => {
      const late = await signAsAsked(key, await requestFor(ledger, 5n));
      await addAnchor(ledger, 3n);

      await expect(repository.save(late, late.header.digest(algorithms))).resolves.toBe(
        'superseded',
      );
    });

    it('lets the refusal of the database through for anything else', async () => {
      const anchor = await signAsAsked(key, await requestFor(ledger, 50n)); // no such entry

      await expect(repository.save(anchor, anchor.header.digest(algorithms))).rejects.toThrow(
        'foreign key',
      );
    });
  });
});
