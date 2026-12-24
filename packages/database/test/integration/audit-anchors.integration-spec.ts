import { randomUUIDv7 } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { DB } from '../../src/storage.js';
import { createAnchorDb, createRuntimeDb, inTenant } from '../support/db.js';
import {
  insertAnchor,
  insertLedger,
  insertLog,
  insertPublication,
  sha256Like,
} from '../support/fixtures.js';

const LOGS_PER_LEDGER = 6;
const FIRST_DIGEST = sha256Like(0xa1);

describe('audit anchors', () => {
  let runtime: Kysely<DB>;
  let anchor: Kysely<DB>;

  beforeAll(() => {
    runtime = createRuntimeDb();
    anchor = createAnchorDb();
  });

  afterAll(async () => {
    await Promise.all([runtime.destroy(), anchor.destroy()]);
  });

  /** A ledger that already has logs 1..6, so anchors have something to cover. */
  async function ledgerWithLogs(
    org: string = randomUUIDv7(),
  ): Promise<{ org: string; ledgerId: string }> {
    const ledgerId = await inTenant(runtime, org, async (trx) => {
      const ledger = await insertLedger(trx, org);
      for (let i = 0; i < LOGS_PER_LEDGER; i++) await insertLog(trx, org, ledger.id);
      return ledger.id;
    });
    return { org, ledgerId };
  }

  /** Adds one anchor as the anchor worker and returns its id. */
  function addAnchor(
    { org, ledgerId }: { org: string; ledgerId: string },
    values: Parameters<typeof insertAnchor>[3],
  ): Promise<string> {
    return inTenant(anchor, org, (trx) => insertAnchor(trx, org, ledgerId, values));
  }

  describe('the chain', () => {
    it('accepts a first anchor that starts at log 1 and has no previous digest', async () => {
      const ledger = await ledgerWithLogs();

      await expect(addAnchor(ledger, { from: 1, to: 3 })).resolves.toBeDefined();
    });

    it('rejects a first anchor that has a previous digest', async () => {
      const ledger = await ledgerWithLogs();

      await expect(
        addAnchor(ledger, { from: 1, to: 3, previous_anchor_digest: sha256Like(9) }),
      ).rejects.toMatchObject({
        code: 'P0001',
        message: expect.stringContaining('null previous_anchor_digest'),
      });
    });

    it('rejects a first anchor that does not start at log 1', async () => {
      const ledger = await ledgerWithLogs();

      await expect(addAnchor(ledger, { from: 2, to: 3 })).rejects.toMatchObject({
        code: 'P0001',
        message: expect.stringContaining('start at log seq 1'),
      });
    });

    describe('after a first anchor (logs 1-3)', () => {
      let ledger: { org: string; ledgerId: string };

      beforeEach(async () => {
        ledger = await ledgerWithLogs();
        await addAnchor(ledger, { from: 1, to: 3, anchor_digest: FIRST_DIGEST });
      });

      it('accepts the next anchor when it starts right after and names the digest', async () => {
        await expect(
          addAnchor(ledger, { from: 4, to: 6, previous_anchor_digest: FIRST_DIGEST }),
        ).resolves.toBeDefined();
      });

      it.each([
        ['the wrong previous digest', sha256Like(0xee)],
        // The default root of the fixtures: linking by the Merkle root is not enough.
        ['the previous root instead of the previous digest', sha256Like(1)],
        ['no previous digest', null],
      ])('rejects %s', async (_label, previous) => {
        await expect(
          addAnchor(ledger, { from: 4, to: 6, previous_anchor_digest: previous }),
        ).rejects.toMatchObject({
          code: 'P0001',
          message: expect.stringContaining('does not match'),
        });
      });

      it.each([
        ['a gap (skips log 4)', 5],
        ['an overlap (repeats log 3)', 3],
      ])('rejects %s', async (_label, from) => {
        await expect(
          addAnchor(ledger, { from, to: 6, previous_anchor_digest: FIRST_DIGEST }),
        ).rejects.toMatchObject({
          code: 'P0001',
          message: expect.stringContaining('previous to_log_seq + 1'),
        });
      });

      it('rejects an anchor for logs that do not exist yet', async () => {
        await expect(
          addAnchor(ledger, { from: 4, to: 99, previous_anchor_digest: FIRST_DIGEST }),
        ).rejects.toMatchObject({ code: '23503' });
      });
    });

    it('accepts a chain that moves to a hash with a longer digest', async () => {
      const ledger = await ledgerWithLogs();
      await addAnchor(ledger, { from: 1, to: 3, anchor_digest: FIRST_DIGEST });

      await expect(
        addAnchor(ledger, {
          from: 4,
          to: 6,
          hash_algorithm: 'sha-384',
          root_hash: Buffer.alloc(48, 4),
          anchor_digest: Buffer.alloc(48, 5),
          // Still 32 bytes: it was made with the previous anchor's algorithm.
          previous_anchor_digest: FIRST_DIGEST,
        }),
      ).resolves.toBeDefined();
    });

    it('chains every ledger on its own', async () => {
      const org = randomUUIDv7();
      const one = await ledgerWithLogs(org);
      const two = await ledgerWithLogs(org);

      await addAnchor(one, { from: 1, to: 3 });
      // Ledger two has no anchor yet, so it must also start at 1 with no previous digest.
      await expect(addAnchor(two, { from: 1, to: 2 })).resolves.toBeDefined();
    });

    it('lets only one of two competing anchors win (they are serialized per ledger)', async () => {
      const ledger = await ledgerWithLogs();

      const results = await Promise.allSettled([
        addAnchor(ledger, { from: 1, to: 3 }),
        addAnchor(ledger, { from: 1, to: 4 }),
      ]);

      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      // The loser fails the chain check, not a timeout or a lost connection.
      expect(rejected[0].reason).toMatchObject({ code: 'P0001' });
    });

    // The trigger reads with the snapshot of the transaction, which here is older
    // than the first anchor. Only the unique index can still see that anchor.
    it('cannot fork, even in a transaction that does not see the other anchor', async () => {
      const ledger = await ledgerWithLogs();
      const { org, ledgerId } = ledger;

      const fork = anchor
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (trx) => {
          await sql`select set_config('daric.organization_id', ${org}, true)`.execute(trx);
          // The first query fixes the snapshot.
          await trx.selectFrom('ledger_audit_anchors').select('id').execute();
          // Committed by another connection, after that snapshot.
          await addAnchor(ledger, { from: 1, to: 3 });
          await insertAnchor(trx, org, ledgerId, { from: 1, to: 4 });
        });

      await expect(fork).rejects.toMatchObject({
        code: '23505',
        message: expect.stringContaining('from_log_seq'),
      });
    });
  });

  describe('columns', () => {
    it.each<[string, Partial<Parameters<typeof insertAnchor>[3]>, string]>([
      ['scheme version 0', { scheme_version: 0 }, 'scheme_version_positive'],
      ['a key id with a space', { key_id: 'anchor 1' }, 'key_id_valid'],
      ['an empty key id', { key_id: '' }, 'key_id_valid'],
      ['signed_at infinity', { signed_at: 'infinity' }, 'signed_at_in_range'],
      ['signed_at before year 1', { signed_at: '2026-01-01 00:00:00+00 BC' }, 'signed_at_in_range'],
      ['signed_at after year 9999', { signed_at: '10000-01-01 00:00:00+00' }, 'signed_at_in_range'],
      ['a 63-byte signature', { signature: Buffer.alloc(63) }, 'signature_length'],
      ['a 65537-byte signature', { signature: Buffer.alloc(65_537) }, 'signature_length'],
      ['a root of another length', { root_hash: Buffer.alloc(48) }, 'digest_lengths_match'],
    ])('rejects %s', async (_label, values, constraint) => {
      const ledger = await ledgerWithLogs();

      await expect(addAnchor(ledger, { from: 1, to: 3, ...values })).rejects.toMatchObject({
        code: '23514',
        constraint: `ledger_audit_anchors_${constraint}`,
      });
    });

    it.each<[string, Partial<Parameters<typeof insertAnchor>[3]>, string]>([
      ['a 31-byte root', { root_hash: Buffer.alloc(31) }, 'hash_digest_check'],
      ['a 65-byte digest', { anchor_digest: Buffer.alloc(65) }, 'hash_digest_check'],
      ['an upper-case hash name', { hash_algorithm: 'SHA-256' }, 'algorithm_name_check'],
      ['an empty signature name', { signature_algorithm: '' }, 'algorithm_name_check'],
    ])('rejects %s (domain)', async (_label, values, constraint) => {
      const ledger = await ledgerWithLogs();

      await expect(addAnchor(ledger, { from: 1, to: 3, ...values })).rejects.toMatchObject({
        code: '23514',
        constraint,
      });
    });

    it('rejects a range that ends before it starts', async () => {
      const ledger = await ledgerWithLogs();

      await expect(addAnchor(ledger, { from: 1, to: 0 })).rejects.toMatchObject({
        code: '23514',
        constraint: 'ledger_audit_anchors_range_valid',
      });
    });

    // signed_at is part of the signed bytes: losing one digit would break the
    // signature. This is the query of specs/anchoring/spec.md, section 5.
    it('returns signed_at with every microsecond when read as text', async () => {
      const ledger = await ledgerWithLogs();
      const signedAt = '2026-01-31T23:59:59.123456Z';
      const id = await addAnchor(ledger, { from: 1, to: 3, signed_at: signedAt });

      const { rows } = await inTenant(anchor, ledger.org, (trx) =>
        sql<{ signed_at: string | null }>`
          select case
                   when signed_at >= '0001-01-01 00:00:00+00' and signed_at < '10000-01-01 00:00:00+00'
                   then to_char(signed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
                 end as signed_at
          from ledger_audit_anchors
          where id = ${id}
        `.execute(trx),
      );

      expect(rows).toEqual([{ signed_at: signedAt }]);
    });
  });

  describe('publications', () => {
    async function anchoredLedger() {
      const ledger = await ledgerWithLogs();
      const anchorId = await addAnchor(ledger, { from: 1, to: 3 });
      return { ...ledger, anchorId };
    }

    function publish(
      { org, ledgerId }: { org: string; ledgerId: string },
      anchorId: string,
      values: Parameters<typeof insertPublication>[4] = {},
    ): Promise<void> {
      return inTenant(anchor, org, (trx) =>
        insertPublication(trx, org, ledgerId, anchorId, values),
      );
    }

    it('keeps one receipt per anchor and provider', async () => {
      const ledger = await anchoredLedger();
      await publish(ledger, ledger.anchorId);

      await expect(publish(ledger, ledger.anchorId, { reference: 'ref-2' })).rejects.toMatchObject({
        code: '23505',
        constraint: 'anchor_publications_pkey',
      });
      await expect(
        publish(ledger, ledger.anchorId, { provider: 'second-provider' }),
      ).resolves.toBeUndefined();
    });

    it('rejects a receipt for an anchor of another ledger', async () => {
      const mine = await anchoredLedger();
      const other = await ledgerWithLogs(mine.org);

      await expect(publish(other, mine.anchorId)).rejects.toMatchObject({ code: '23503' });
    });

    it.each([
      ['an upper-case provider', { provider: 'S3' }, 'anchor_publications_provider_valid'],
      ['an empty reference', { reference: '' }, 'anchor_publications_provider_reference_length'],
      [
        'a reference of 1025 characters',
        { reference: 'r'.repeat(1025) },
        'anchor_publications_provider_reference_length',
      ],
    ])('rejects %s', async (_label, values, constraint) => {
      const ledger = await anchoredLedger();

      await expect(publish(ledger, ledger.anchorId, values)).rejects.toMatchObject({
        code: '23514',
        constraint,
      });
    });
  });
});
