import { randomBytes, randomUUIDv7 } from 'node:crypto';
import { createDb, sql, type LedgerDatabase } from '@ledger/database/storage';
import type { ILedgerRef } from '../../src/anchoring/domain/types/unanchored-ledger.type.js';

/**
 * The anchor role cannot write the journal, so tests seed it as the superuser
 * of the test database (compose.test.yaml, port 5433). A superuser skips
 * row-level security, so no tenant is needed to write.
 */
const superuserUrl =
  process.env.TEST_LEDGER_SUPERUSER_DATABASE_URL ??
  'postgres://postgres:postgres@127.0.0.1:5433/ledger';

export function createSeedDb(): LedgerDatabase {
  return createDb(superuserUrl, { onPoolError: () => {} });
}

/** A fresh ledger of a fresh organization, so a test only sees its own rows. */
export async function seedLedger(db: LedgerDatabase): Promise<ILedgerRef> {
  const organizationId = randomUUIDv7();
  const ledgerId = randomUUIDv7();
  await db
    .insertInto('ledgers')
    .values({
      id: ledgerId,
      organization_id: organizationId,
      name: `anchor-${randomBytes(6).toString('hex')}`,
    })
    .execute();
  return { organizationId, ledgerId };
}

/** Appends journal entries. The database numbers them. */
export async function seedEntries(
  db: LedgerDatabase,
  { organizationId, ledgerId }: ILedgerRef,
  count: number,
  type = 'TRANSACTION_CREATED',
): Promise<void> {
  await db
    .insertInto('ledger_logs')
    .values(
      Array.from({ length: count }, (_unused, index) => ({
        organization_id: organizationId,
        ledger_id: ledgerId,
        seq: 0,
        type,
        transaction_id: null,
        payload: {
          postings: [{ source: 'world', destination: 'users:1', amount: '100', asset: 'EUR/2' }],
          metadata: { note: `entry ${index} \u2603 "quoted" \u2028` },
        },
      })),
    )
    .execute();
}

/** Deletes a ledger the way the API does: a last journal entry, then the mark. */
export async function deleteLedger(db: LedgerDatabase, ledger: ILedgerRef): Promise<void> {
  await seedEntries(db, ledger, 1, 'LEDGER_DELETED');
  await db
    .updateTable('ledgers')
    .set({ deleted_at: sql<Date>`now()` })
    .where('id', '=', ledger.ledgerId)
    .execute();
}
