import { randomBytes, randomUUIDv7 } from 'node:crypto';
import type { Insertable, Kysely, Transaction } from 'kysely';
import type { DB } from '../../src/storage.js';
import { inTenant } from './db.js';

/** Small insert helpers. Each one inserts one row and uses valid defaults. */

export function randomName(prefix = 'l'): string {
  return `${prefix}-${randomBytes(6).toString('hex')}`;
}

export async function insertLedger(
  trx: Transaction<DB>,
  organizationId: string,
  values: { id?: string; name?: string } = {},
): Promise<{ id: string; name: string }> {
  const id = values.id ?? randomUUIDv7();
  const name = values.name ?? randomName();
  await trx.insertInto('ledgers').values({ id, organization_id: organizationId, name }).execute();
  return { id, name };
}

export async function insertAccount(
  trx: Transaction<DB>,
  organizationId: string,
  ledgerId: string,
  address: string,
  options: { allowOverdraft?: boolean } = {},
): Promise<void> {
  await trx
    .insertInto('accounts')
    .values({
      organization_id: organizationId,
      ledger_id: ledgerId,
      address,
      allow_overdraft: options.allowOverdraft ?? false,
    })
    .execute();
}

export async function insertTransaction(
  trx: Transaction<DB>,
  organizationId: string,
  ledgerId: string,
  values: { id?: string; reference?: string | null } = {},
): Promise<string> {
  const id = values.id ?? randomUUIDv7();
  await trx
    .insertInto('transactions')
    .values({
      id,
      organization_id: organizationId,
      ledger_id: ledgerId,
      reference: values.reference ?? null,
    })
    .execute();
  return id;
}

export async function insertPosting(
  trx: Transaction<DB>,
  organizationId: string,
  ledgerId: string,
  transactionId: string,
  values: {
    seq?: number;
    source?: string;
    destination?: string;
    asset?: string;
    amount?: string;
  } = {},
): Promise<void> {
  await trx
    .insertInto('postings')
    .values({
      organization_id: organizationId,
      ledger_id: ledgerId,
      transaction_id: transactionId,
      seq: values.seq ?? 1,
      source_account: values.source ?? 'world',
      destination_account: values.destination ?? 'users:1',
      asset: values.asset ?? 'USD',
      amount: values.amount ?? '100',
    })
    .execute();
}

/**
 * Inserts one log and returns the `seq` the database gave it.
 * The generated type makes `seq` required, but the trigger always overwrites
 * it, so the value passed here is ignored (see ledger_logs_assign_seq).
 */
export async function insertLog(
  trx: Transaction<DB>,
  organizationId: string,
  ledgerId: string,
  values: { type?: string; transactionId?: string | null; seq?: number } = {},
): Promise<number> {
  const row = await trx
    .insertInto('ledger_logs')
    .values({
      organization_id: organizationId,
      ledger_id: ledgerId,
      seq: values.seq ?? 0,
      type: values.type ?? 'TRANSACTION_CREATED',
      transaction_id: values.transactionId ?? null,
      payload: {},
    })
    .returning('seq')
    .executeTakeFirstOrThrow();
  return Number(row.seq);
}

export function sha256Like(fill: number): Buffer {
  return Buffer.alloc(32, fill);
}

type AnchorColumns = Omit<
  Insertable<DB['ledger_audit_anchors']>,
  'id' | 'organization_id' | 'ledger_id' | 'from_log_seq' | 'to_log_seq'
>;

/**
 * Inserts one anchor over the entries `from`..`to` and returns its id. `trx`
 * must come from the anchor role: `ledger_runtime` cannot add anchors.
 *
 * The digests and the signature are placeholders. The database checks their
 * shape and the chain, it cannot check the cryptography.
 */
export async function insertAnchor(
  trx: Transaction<DB>,
  organizationId: string,
  ledgerId: string,
  values: { from: number; to: number } & Partial<AnchorColumns>,
): Promise<string> {
  const { from, to, ...columns } = values;
  const id = randomUUIDv7();
  await trx
    .insertInto('ledger_audit_anchors')
    .values({
      id,
      organization_id: organizationId,
      ledger_id: ledgerId,
      from_log_seq: from,
      to_log_seq: to,
      scheme_version: 1,
      hash_algorithm: 'sha-256',
      signature_algorithm: 'ml-dsa-65',
      key_id: 'anchor-test',
      signed_at: '2026-02-01T00:00:00.000000Z',
      root_hash: sha256Like(1),
      anchor_digest: sha256Like(2),
      signature: Buffer.alloc(3309, 3),
      ...columns,
    })
    .execute();
  return id;
}

/** Inserts one publication receipt for an anchor. Needs the anchor role too. */
export async function insertPublication(
  trx: Transaction<DB>,
  organizationId: string,
  ledgerId: string,
  anchorId: string,
  values: { provider?: string; reference?: string } = {},
): Promise<void> {
  await trx
    .insertInto('anchor_publications')
    .values({
      organization_id: organizationId,
      ledger_id: ledgerId,
      anchor_id: anchorId,
      provider: values.provider ?? 'test-provider',
      provider_reference: values.reference ?? 'ref-1',
      provider_timestamp: '2026-02-01T00:00:01.000000Z',
    })
    .execute();
}

/**
 * Inserts one outbox event. It points to the log entry `log_seq`, or to a new
 * log entry of the ledger when none is given (an event needs one).
 */
export async function insertOutboxEvent(
  trx: Transaction<DB>,
  organizationId: string,
  ledgerId: string,
  values: Partial<{
    log_seq: number;
    aggregate_type: string;
    aggregate_id: string;
    event_type: string;
    event_version: number;
    publish_attempts: number;
    published_at: Date | null;
    next_attempt_at: Date;
    last_error: string | null;
    poisoned_at: Date | null;
  }> = {},
): Promise<number> {
  const logSeq = values.log_seq ?? (await insertLog(trx, organizationId, ledgerId));
  const row = await trx
    .insertInto('outbox_events')
    .values({
      organization_id: organizationId,
      ledger_id: ledgerId,
      log_seq: logSeq,
      aggregate_type: 'transaction',
      aggregate_id: randomUUIDv7(),
      event_type: 'ledger.transaction.created',
      payload: {},
      ...values,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return Number(row.id);
}

/**
 * Inserts one idempotency key. It points to `transaction_id`, or to a new
 * transaction of the ledger when none is given.
 */
export async function insertIdempotencyKey(
  trx: Transaction<DB>,
  organizationId: string,
  ledgerId: string,
  values: Partial<{
    operation: string;
    key: string;
    transaction_id: string;
    created_at: Date;
    expires_at: Date;
    request_hash: Buffer;
  }> = {},
): Promise<string> {
  const { transaction_id: givenTransactionId, ...rest } = values;
  const key = values.key ?? randomName('key');
  const transactionId =
    givenTransactionId ?? (await insertTransaction(trx, organizationId, ledgerId));
  await trx
    .insertInto('idempotency_keys')
    .values({
      organization_id: organizationId,
      ledger_id: ledgerId,
      operation: 'transactions.create',
      key,
      request_hash: sha256Like(7),
      transaction_id: transactionId,
      expires_at: new Date(Date.now() + 24 * 3_600_000),
      ...rest,
    })
    .execute();
  return key;
}

export interface SeededTenant {
  organizationId: string;
  ledgerId: string;
  transactionId: string;
  anchor: { id: string; toSeq: number; digest: Buffer };
}

/**
 * Creates a tenant with at least one row in every table. Used to prove that
 * other tenants cannot see or change any of it.
 *
 * Two transactions, because two roles write: `ledger_runtime` the ledger data,
 * then `ledger_anchor` the anchor and its publication.
 */
export async function seedTenant(
  dbs: { runtime: Kysely<DB>; anchor: Kysely<DB> },
  organizationId: string = randomUUIDv7(),
): Promise<SeededTenant> {
  const seeded = await inTenant(dbs.runtime, organizationId, async (trx) => {
    const ledger = await insertLedger(trx, organizationId);
    await insertAccount(trx, organizationId, ledger.id, 'world', { allowOverdraft: true });
    await insertAccount(trx, organizationId, ledger.id, 'users:1');
    const transactionId = await insertTransaction(trx, organizationId, ledger.id);
    await insertPosting(trx, organizationId, ledger.id, transactionId);
    await trx
      .insertInto('balances')
      .values({
        organization_id: organizationId,
        ledger_id: ledger.id,
        account_address: 'users:1',
        asset: 'USD',
      })
      .execute();
    const seq = await insertLog(trx, organizationId, ledger.id, { transactionId });
    await insertOutboxEvent(trx, organizationId, ledger.id);
    await insertIdempotencyKey(trx, organizationId, ledger.id, { transaction_id: transactionId });
    return { ledgerId: ledger.id, transactionId, seq };
  });

  const { ledgerId, transactionId, seq } = seeded;
  const digest = sha256Like(2);
  const anchorId = await inTenant(dbs.anchor, organizationId, async (trx) => {
    const id = await insertAnchor(trx, organizationId, ledgerId, {
      from: seq,
      to: seq,
      anchor_digest: digest,
    });
    await insertPublication(trx, organizationId, ledgerId, id);
    return id;
  });

  return {
    organizationId,
    ledgerId,
    transactionId,
    anchor: { id: anchorId, toSeq: seq, digest },
  };
}
