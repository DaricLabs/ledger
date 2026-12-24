import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB } from '../../src/storage.js';
import { createAnchorDb, createRuntimeDb, createVerifierDb, inTenant } from '../support/db.js';
import {
  insertAccount,
  insertAnchor,
  insertIdempotencyKey,
  insertLedger,
  insertLog,
  insertOutboxEvent,
  insertPosting,
  insertPublication,
  insertTransaction,
  seedTenant,
  type SeededTenant,
} from '../support/fixtures.js';

const TENANT_TABLES = [
  'ledgers',
  'accounts',
  'transactions',
  'postings',
  'balances',
  'ledger_logs',
  'ledger_audit_anchors',
  'anchor_publications',
  'outbox_events',
  'idempotency_keys',
] as const;

// No tenant-scoped role reads publications: ledger_runtime has no grant on them.
const RUNTIME_READABLE_TABLES = TENANT_TABLES.filter((t) => t !== 'anchor_publications');

// Created by Kysely's migrator to track applied migrations. They hold no tenant data.
const MIGRATION_TABLES = ['kysely_migration', 'kysely_migration_lock'] as const;

describe('row-level security', () => {
  let db: Kysely<DB>;
  let anchor: Kysely<DB>;
  let verifier: Kysely<DB>;
  let tenantA: SeededTenant;
  let tenantB: SeededTenant;

  beforeAll(async () => {
    db = createRuntimeDb();
    anchor = createAnchorDb();
    verifier = createVerifierDb(2);
    tenantA = await seedTenant({ runtime: db, anchor });
    tenantB = await seedTenant({ runtime: db, anchor });
  });

  afterAll(async () => {
    await Promise.all([db.destroy(), anchor.destroy(), verifier.destroy()]);
  });

  async function organizationIdsSeen(organizationId: string, table: string): Promise<string[]> {
    return inTenant(db, organizationId, async (trx) => {
      const { rows } = await sql<{ organization_id: string }>`
        select organization_id from ${sql.table(table)}
      `.execute(trx);
      return rows.map((r) => r.organization_id);
    });
  }

  describe('policies', () => {
    it('covers exactly the tenant tables, which are all the tables with organization_id', async () => {
      // Not information_schema: it hides the columns that the role cannot read.
      const { rows } = await sql<{ table_name: string }>`
        select c.relname as table_name
        from pg_class c
        join pg_attribute a on a.attrelid = c.oid and not a.attisdropped
        where c.relnamespace = 'public'::regnamespace
          and c.relkind in ('r', 'p')
          and a.attname = 'organization_id'
        order by c.relname
      `.execute(db);

      expect(rows.map((r) => r.table_name)).toEqual([...TENANT_TABLES].sort());
    });

    // The test above only sees tables that have an `organization_id` column. This one also
    // catches a new table without that column: it must get RLS, or be added to MIGRATION_TABLES
    // on purpose, in review.
    it('has RLS on every table in the public schema, except the migration tables', async () => {
      const { rows } = await sql<{ relname: string }>`
        select relname from pg_class
        where relnamespace = 'public'::regnamespace
          and relkind in ('r', 'p')
          and not relrowsecurity
        order by relname
      `.execute(db);

      expect(rows.map((r) => r.relname)).toEqual([...MIGRATION_TABLES].sort());
    });

    it.each(TENANT_TABLES)('%s: RLS is on, with one tenant policy for all roles', async (table) => {
      const { rows: tables } = await sql<{ relrowsecurity: boolean }>`
        select relrowsecurity from pg_class
        where relnamespace = 'public'::regnamespace and relname = ${table}
      `.execute(db);
      const { rows: policies } = await sql<{
        policyname: string;
        cmd: string;
        qual: string;
        with_check: string;
      }>`
        select policyname, cmd, qual, with_check from pg_policies
        where schemaname = 'public' and tablename = ${table} and roles = '{public}'
      `.execute(db);

      expect(tables).toEqual([{ relrowsecurity: true }]);
      expect(policies).toHaveLength(1);
      expect(policies[0].policyname).toBe(`${table}_tenant_isolation`);
      expect(policies[0].cmd).toBe('ALL');
      expect(policies[0].qual).toContain('current_organization_id()');
      expect(policies[0].with_check).toContain('current_organization_id()');
    });

    it('gives extra policies to the cross-tenant roles only, each with its own', async () => {
      const { rows } = await sql<{
        tablename: string;
        policyname: string;
        permissive: string;
        cmd: string;
        roles: string[];
        qual: string | null;
      }>`
        select tablename, policyname, permissive, cmd, roles::text[] as roles, qual
        from pg_policies
        where schemaname = 'public' and roles <> '{public}'
        order by policyname
      `.execute(db);

      const relay = { tablename: 'outbox_events', roles: ['ledger_relay'] };
      const readsAll = (tablename: string, role: 'anchor' | 'verifier') => ({
        tablename,
        roles: [`ledger_${role}`],
        policyname: `${tablename}_${role}_select`,
        permissive: 'PERMISSIVE',
        cmd: 'SELECT',
        qual: 'true',
      });
      expect(rows).toEqual([
        readsAll('anchor_publications', 'anchor'),
        readsAll('ledger_audit_anchors', 'anchor'),
        readsAll('ledger_audit_anchors', 'verifier'),
        readsAll('ledger_logs', 'anchor'),
        readsAll('ledger_logs', 'verifier'),
        readsAll('ledgers', 'anchor'),
        readsAll('ledgers', 'verifier'),
        {
          ...relay,
          policyname: 'outbox_events_relay_delete',
          permissive: 'PERMISSIVE',
          cmd: 'DELETE',
          qual: 'true',
        },
        {
          ...relay,
          policyname: 'outbox_events_relay_delete_published_only',
          permissive: 'RESTRICTIVE',
          cmd: 'DELETE',
          qual: '(published_at IS NOT NULL)',
        },
        {
          ...relay,
          policyname: 'outbox_events_relay_select',
          permissive: 'PERMISSIVE',
          cmd: 'SELECT',
          qual: 'true',
        },
        {
          ...relay,
          policyname: 'outbox_events_relay_update',
          permissive: 'PERMISSIVE',
          cmd: 'UPDATE',
          qual: 'true',
        },
        {
          ...relay,
          policyname: 'outbox_events_relay_update_unpublished_only',
          permissive: 'RESTRICTIVE',
          cmd: 'UPDATE',
          qual: '(published_at IS NULL)',
        },
      ]);
    });
  });

  describe('reading', () => {
    it.each(RUNTIME_READABLE_TABLES)('%s: a tenant sees only its own rows', async (table) => {
      const seenByA = await organizationIdsSeen(tenantA.organizationId, table);
      const seenByB = await organizationIdsSeen(tenantB.organizationId, table);

      expect(seenByA.length).toBeGreaterThan(0);
      expect(new Set(seenByA)).toEqual(new Set([tenantA.organizationId]));
      expect(seenByB.length).toBeGreaterThan(0);
      expect(new Set(seenByB)).toEqual(new Set([tenantB.organizationId]));
    });

    it.each(RUNTIME_READABLE_TABLES)(
      '%s: no tenant set means no rows (fails closed)',
      async (table) => {
        // Plain query on the pool: no withTenant, so no tenant is set.
        const { rows } = await sql<{ count: string }>`
        select count(*) from ${sql.table(table)}
      `.execute(db);

        expect(rows[0].count).toBe('0');
      },
    );

    it('treats an empty tenant id like no tenant', async () => {
      const seen = await organizationIdsSeen('', 'ledgers');

      expect(seen).toEqual([]);
    });

    it('rejects a tenant id that is not a UUID as soon as a tenant table is read', async () => {
      await expect(organizationIdsSeen('not-a-uuid', 'ledgers')).rejects.toMatchObject({
        code: '22P02',
      });
    });
  });

  describe('the anchor roles read every tenant without setting one', () => {
    const asAnchor = () => anchor;
    const asVerifier = () => verifier;

    it.each([
      ['anchor', 'ledgers', asAnchor],
      ['anchor', 'ledger_logs', asAnchor],
      ['anchor', 'ledger_audit_anchors', asAnchor],
      ['anchor', 'anchor_publications', asAnchor],
      ['verifier', 'ledgers', asVerifier],
      ['verifier', 'ledger_logs', asVerifier],
      ['verifier', 'ledger_audit_anchors', asVerifier],
    ])('%s: sees both tenants in %s', async (_role, table, getDb) => {
      const { rows } = await sql<{ organization_id: string }>`
        select organization_id from ${sql.table(table)}
        where organization_id in (${tenantA.organizationId}, ${tenantB.organizationId})
      `.execute(getDb());

      expect(new Set(rows.map((r) => r.organization_id))).toEqual(
        new Set([tenantA.organizationId, tenantB.organizationId]),
      );
    });

    it.each([
      ['anchor', () => anchor],
      ['verifier', () => verifier],
    ])('%s: cannot read the name or the metadata of a ledger', async (_role, getDb) => {
      for (const column of ['name', 'metadata']) {
        await expect(
          sql`select ${sql.ref(column)} from ledgers`.execute(getDb()),
        ).rejects.toMatchObject({ code: '42501' });
      }
    });

    it('anchor: cannot add an anchor without setting a tenant (fails closed)', async () => {
      const { organizationId, ledgerId, anchor: previous } = tenantA;

      await expect(
        anchor.transaction().execute((trx) =>
          insertAnchor(trx, organizationId, ledgerId, {
            from: previous.toSeq + 1,
            to: previous.toSeq + 1,
            previous_anchor_digest: previous.digest,
          }),
        ),
      ).rejects.toMatchObject({
        code: '42501',
        message: expect.stringContaining('row-level security'),
      });
    });
  });

  describe('writing', () => {
    // Every insert targets tenant B's data while tenant A's context is set.
    const insertsForTenantB: Record<
      (typeof TENANT_TABLES)[number],
      (trx: Transaction<DB>, b: SeededTenant) => Promise<unknown>
    > = {
      ledgers: (trx, b) => insertLedger(trx, b.organizationId),
      accounts: (trx, b) => insertAccount(trx, b.organizationId, b.ledgerId, 'extra'),
      transactions: (trx, b) => insertTransaction(trx, b.organizationId, b.ledgerId),
      postings: (trx, b) =>
        insertPosting(trx, b.organizationId, b.ledgerId, b.transactionId, { seq: 2 }),
      balances: (trx, b) =>
        trx
          .insertInto('balances')
          .values({
            organization_id: b.organizationId,
            ledger_id: b.ledgerId,
            account_address: 'world',
            asset: 'EUR',
          })
          .execute(),
      ledger_logs: (trx, b) => insertLog(trx, b.organizationId, b.ledgerId),
      // A correct next link of tenant B's chain, so only the policy can refuse it.
      // The anchor role reads B's anchors, so the chain trigger sees them.
      ledger_audit_anchors: (trx, b) =>
        insertAnchor(trx, b.organizationId, b.ledgerId, {
          from: b.anchor.toSeq + 1,
          to: b.anchor.toSeq + 1,
          previous_anchor_digest: b.anchor.digest,
        }),
      anchor_publications: (trx, b) =>
        insertPublication(trx, b.organizationId, b.ledgerId, b.anchor.id, {
          provider: 'second-provider',
        }),
      // Point to tenant B's first log entry. Without a seq the helper would add
      // a log entry first, and that insert would be refused instead of this one.
      outbox_events: (trx, b) =>
        insertOutboxEvent(trx, b.organizationId, b.ledgerId, { log_seq: 1 }),
      idempotency_keys: (trx, b) =>
        insertIdempotencyKey(trx, b.organizationId, b.ledgerId, {
          transaction_id: b.transactionId,
        }),
    };

    it.each(TENANT_TABLES.filter((t) => t !== 'balances'))(
      '%s: a tenant cannot insert a row for another tenant',
      async (table) => {
        // Anchors and publications are written by the anchor role only.
        const writer =
          table === 'ledger_audit_anchors' || table === 'anchor_publications' ? anchor : db;

        await expect(
          inTenant(writer, tenantA.organizationId, (trx) => insertsForTenantB[table](trx, tenantB)),
        ).rejects.toMatchObject({
          code: '42501',
          // The message names the table whose policy refused the row, so
          // outbox_events must be the one that refuses it, not a log entry.
          message: expect.stringContaining(
            table === 'outbox_events'
              ? 'row-level security policy for table "outbox_events"'
              : 'row-level security',
          ),
        });
      },
    );

    it('balances: a tenant cannot insert a row for another tenant', async () => {
      // The BEFORE INSERT trigger runs first and cannot see the other
      // tenant's account (RLS), so it fails before the policy check.
      await expect(
        inTenant(db, tenantA.organizationId, (trx) => insertsForTenantB.balances(trx, tenantB)),
      ).rejects.toMatchObject({
        code: 'P0001',
        message: expect.stringContaining('account not found'),
      });
    });

    it("does not update another tenant's rows", async () => {
      const result = await inTenant(db, tenantA.organizationId, (trx) =>
        trx
          .updateTable('ledgers')
          .set({ metadata: { hacked: true } })
          .where('id', '=', tenantB.ledgerId)
          .executeTakeFirstOrThrow(),
      );

      const metadata = await inTenant(db, tenantB.organizationId, (trx) =>
        trx
          .selectFrom('ledgers')
          .select('metadata')
          .where('id', '=', tenantB.ledgerId)
          .executeTakeFirstOrThrow(),
      );
      expect(result.numUpdatedRows).toBe(0n);
      expect(metadata.metadata).toEqual({});
    });

    it("does not delete another tenant's rows", async () => {
      const result = await inTenant(db, tenantA.organizationId, (trx) =>
        trx
          .deleteFrom('idempotency_keys')
          .where('ledger_id', '=', tenantB.ledgerId)
          .executeTakeFirstOrThrow(),
      );

      const remaining = await organizationIdsSeen(tenantB.organizationId, 'idempotency_keys');
      expect(result.numDeletedRows).toBe(0n);
      expect(remaining.length).toBe(1);
    });
  });
});
