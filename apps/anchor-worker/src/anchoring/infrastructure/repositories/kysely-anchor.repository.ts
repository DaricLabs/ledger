import { randomUUIDv7 } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AnchorHeader, type ILogRecord, type ISignedAnchor } from '@ledger/anchoring';
import {
  sql,
  unwrapTenantTransaction,
  withTenant,
  type LedgerDatabase,
} from '@ledger/database/storage';
import { KYSELY_DB } from '../../../core/database/database.constant.js';
import type {
  IAnchorRepository,
  IUnanchoredPage,
} from '../../application/ports/anchor-repository.port.js';
import type { IStoredAnchor } from '../../domain/types/stored-anchor.type.js';
import type { ILedgerRef } from '../../domain/types/unanchored-ledger.type.js';

/** Sorts before every ledger. */
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

interface IPageRow {
  organization_id: string;
  ledger_id: string;
  anchored_seq: string;
  last_seq: string;
  waiting_ms: number | null;
  page_rows: number;
}

interface IAnchorRow {
  organization_id: string;
  ledger_id: string;
  from_log_seq: string;
  to_log_seq: string;
  scheme_version: number;
  hash_algorithm: string;
  signature_algorithm: string;
  key_id: string;
  signed_at: string | null;
  previous_anchor_digest: Buffer | null;
  root_hash: Buffer;
  anchor_digest: Buffer;
  signature: Buffer;
}

interface ILogRow {
  seq: string;
  type: string;
  transaction_id: string | null;
  created_at: string | null;
  payload: string;
}

/**
 * Reads the journal and the anchors as the `ledger_anchor` role, and adds anchors.
 *
 * The role reads every tenant, so row-level security does not narrow its
 * queries: each one names the organization and the ledger itself. An insert is
 * still limited to the tenant of the transaction.
 *
 * The values that are hashed are read as text, with the SQL of
 * `specs/anchoring/spec.md`, so no driver converts them on the way.
 */
@Injectable()
export class KyselyAnchorRepository implements IAnchorRepository {
  constructor(@Inject(KYSELY_DB) private readonly db: LedgerDatabase) {}

  async findUnanchored(after: ILedgerRef | null, pageSize: number): Promise<IUnanchoredPage> {
    const organizationId = after?.organizationId ?? NIL_UUID;
    const ledgerId = after?.ledgerId ?? NIL_UUID;
    // The page is cut before anything is filtered, so one query never costs more than
    // `pageSize` ledgers, however many have nothing to anchor. The last ledger of the
    // page is returned even then, because the next page starts after it. The two
    // `lateral` joins are one index lookup per ledger each.
    const { rows } = await sql<IPageRow>`
      with page as (
        select organization_id, id, last_log_seq
        from ledgers
        where (organization_id, id) > (${organizationId}::uuid, ${ledgerId}::uuid)
        order by organization_id, id
        limit ${pageSize}
      ),
      covered as (
        select page.organization_id, page.id, page.last_log_seq,
               coalesce(latest.to_log_seq, 0) as anchored_seq,
               count(*) over () as page_rows,
               row_number() over (order by page.organization_id, page.id) as position
        from page
        left join lateral (
          select a.to_log_seq
          from ledger_audit_anchors a
          where a.organization_id = page.organization_id and a.ledger_id = page.id
          order by a.to_log_seq desc
          limit 1
        ) latest on true
      )
      select covered.organization_id::text as organization_id,
             covered.id::text as ledger_id,
             covered.anchored_seq::text as anchored_seq,
             covered.last_log_seq::text as last_seq,
             (extract(epoch from now() - oldest.created_at) * 1000)::float8 as waiting_ms,
             covered.page_rows::int as page_rows
      from covered
      left join lateral (
        select l.created_at
        from ledger_logs l
        where l.organization_id = covered.organization_id
          and l.ledger_id = covered.id
          and l.seq = covered.anchored_seq + 1
          and covered.last_log_seq > covered.anchored_seq
        -- At most one row matches. Without the limit Postgres may turn this into a
        -- join that reads the whole journal.
        limit 1
      ) oldest on true
      where covered.last_log_seq > covered.anchored_seq or covered.position = covered.page_rows
      order by covered.organization_id, covered.id
    `.execute(this.db);

    const last = rows.at(-1);
    return {
      ledgers: rows
        .map((row) => ({
          organizationId: row.organization_id,
          ledgerId: row.ledger_id,
          anchoredSeq: BigInt(row.anchored_seq),
          lastSeq: BigInt(row.last_seq),
          // An entry written while this query ran can look younger than nothing.
          waitingMs: row.waiting_ms === null ? null : Math.max(0, row.waiting_ms),
        }))
        .filter((ledger) => ledger.lastSeq > ledger.anchoredSeq),
      next:
        last?.page_rows === pageSize
          ? { organizationId: last.organization_id, ledgerId: last.ledger_id }
          : null,
    };
  }

  async findLatestAnchor({ organizationId, ledgerId }: ILedgerRef): Promise<IStoredAnchor | null> {
    const { rows } = await sql<IAnchorRow>`
      select organization_id::text,
             ledger_id::text,
             from_log_seq::text,
             to_log_seq::text,
             scheme_version,
             hash_algorithm,
             signature_algorithm,
             key_id,
             case
               when signed_at >= '0001-01-01 00:00:00+00' and signed_at < '10000-01-01 00:00:00+00'
               then to_char(signed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
             end as signed_at,
             previous_anchor_digest,
             root_hash,
             anchor_digest,
             signature
      from ledger_audit_anchors
      where organization_id = ${organizationId} and ledger_id = ${ledgerId}
      order by ledger_audit_anchors.to_log_seq desc
      limit 1
    `.execute(this.db);

    const row = rows[0];
    if (!row) {
      return null;
    }
    return {
      header: AnchorHeader.reconstitute({
        schemeVersion: row.scheme_version,
        hashAlgorithm: row.hash_algorithm,
        signatureAlgorithm: row.signature_algorithm,
        keyId: row.key_id,
        organizationId: row.organization_id,
        ledgerId: row.ledger_id,
        fromSeq: BigInt(row.from_log_seq),
        toSeq: BigInt(row.to_log_seq),
        // A missing time fails the header check.
        signedAt: row.signed_at ?? '',
        previousDigest: row.previous_anchor_digest,
        root: row.root_hash,
      }),
      signature: row.signature,
      digest: row.anchor_digest,
    };
  }

  async findLogRecords(
    { organizationId, ledgerId }: ILedgerRef,
    fromSeq: bigint,
    toSeq: bigint,
  ): Promise<ILogRecord[]> {
    const { rows } = await sql<ILogRow>`
      select seq::text,
             type,
             transaction_id::text,
             case
               when created_at >= '0001-01-01 00:00:00+00' and created_at < '10000-01-01 00:00:00+00'
               then to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
             end as created_at,
             payload::text
      from ledger_logs
      where organization_id = ${organizationId}
        and ledger_id = ${ledgerId}
        and seq between ${fromSeq.toString()} and ${toSeq.toString()}
      order by ledger_logs.seq
    `.execute(this.db);

    return rows.map((row) => ({
      seq: row.seq,
      type: row.type,
      transactionId: row.transaction_id,
      // A missing time is refused when the record is encoded.
      createdAt: row.created_at ?? '',
      payloadJson: row.payload,
    }));
  }

  async save(anchor: ISignedAnchor, digest: Uint8Array): Promise<'saved' | 'superseded'> {
    const { header, signature } = anchor;
    const id = randomUUIDv7();
    const previousDigest = header.previousDigest;
    try {
      await withTenant(this.db, header.organizationId, async (trx) => {
        await unwrapTenantTransaction(trx)
          .insertInto('ledger_audit_anchors')
          .values({
            id,
            organization_id: header.organizationId,
            ledger_id: header.ledgerId,
            from_log_seq: header.fromSeq.toString(),
            to_log_seq: header.toSeq.toString(),
            scheme_version: header.schemeVersion,
            hash_algorithm: header.hashAlgorithm,
            signature_algorithm: header.signatureAlgorithm,
            key_id: header.keyId,
            signed_at: header.signedAt,
            root_hash: Buffer.from(header.root),
            previous_anchor_digest: previousDigest && Buffer.from(previousDigest),
            anchor_digest: Buffer.from(digest),
            signature: Buffer.from(signature),
          })
          .execute();
      });
      return 'saved';
    } catch (error) {
      // Either another writer was first, or the commit went through and only its answer
      // was lost. The anchor that now starts at the same entry tells which.
      const stored = await this.db
        .selectFrom('ledger_audit_anchors')
        .select('id')
        .where('organization_id', '=', header.organizationId)
        .where('ledger_id', '=', header.ledgerId)
        .where('from_log_seq', '=', header.fromSeq.toString())
        .executeTakeFirst()
        .catch(() => undefined); // the first error says more than the second
      if (!stored) {
        throw error;
      }
      return stored.id === id ? 'saved' : 'superseded';
    }
  }
}
