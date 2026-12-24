import { Kysely, PostgresDialect, type Transaction } from 'kysely';
import { Pool } from 'pg';
import { unwrapTenantTransaction, withTenant, type DB } from '../../src/storage.js';
import { testDatabaseUrls } from './config.js';

export function createTestDb<T = DB>(connectionString: string, maxConnections = 5): Kysely<T> {
  return new Kysely<T>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString, max: maxConnections, connectionTimeoutMillis: 10_000 }),
    }),
  });
}

/** Connects as `ledger_runtime`, the role the apps use. RLS and grants apply. */
export function createRuntimeDb(maxConnections?: number): Kysely<DB> {
  return createTestDb(testDatabaseUrls.runtime, maxConnections);
}

/**
 * Connects as `ledger_relay`, the outbox relay. It sets no tenant: its own
 * policies on `outbox_events` let it see the events of every tenant.
 */
export function createRelayDb(maxConnections?: number): Kysely<DB> {
  return createTestDb(testDatabaseUrls.relay, maxConnections);
}

/**
 * Connects as `ledger_anchor`, the anchor worker. It reads every tenant, but it
 * writes only for the tenant set with `inTenant`.
 */
export function createAnchorDb(maxConnections?: number): Kysely<DB> {
  return createTestDb(testDatabaseUrls.anchor, maxConnections);
}

/** Connects as `ledger_verifier`, which reads every tenant and writes nothing. */
export function createVerifierDb(maxConnections?: number): Kysely<DB> {
  return createTestDb(testDatabaseUrls.verifier, maxConnections);
}

/** Connects as `ledger_migrator`, the table owner. It bypasses RLS and has all privileges. */
export function createMigratorDb(maxConnections?: number): Kysely<DB> {
  return createTestDb(testDatabaseUrls.migrator, maxConnections);
}

/**
 * Like `withTenant`, but hands the callback the real Kysely transaction.
 * Saves an `unwrapTenantTransaction` call in every test.
 */
export function inTenant<T>(
  db: Kysely<DB>,
  organizationId: string,
  fn: (trx: Transaction<DB>) => Promise<T>,
): Promise<T> {
  return withTenant(db, organizationId, (tenantTrx) => fn(unwrapTenantTransaction(tenantTrx)));
}
