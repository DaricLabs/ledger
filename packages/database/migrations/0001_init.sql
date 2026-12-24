-- =========================================================================
-- Daric Ledger — initial schema
-- PostgreSQL 15+
-- One dedicated database for the Ledger service.
-- =========================================================================
--
-- Tenancy model:
--   organization_id is an opaque reference to the Identity service; it is
--   not a foreign key to another database. Identity remains the source of
--   truth for organizations. Every table carries organization_id and is
--   further protected by a row-level-security tenant-isolation policy.
--
-- Money model:
--   Amounts and balances are integer minor units stored as numeric(78, 0)
--   to cover the uint256 magnitude range. PostgreSQL rounds input to the
--   declared scale BEFORE domain checks run, so fractional input cannot be
--   rejected by a domain check; integrality is validated at the API
--   boundary (DTO layer).
--
-- Audit model:
--   ledger_logs are written synchronously with ledger mutations. Each log
--   gets a per-ledger, gap-free `seq` (assigned by trigger under a lock on
--   the ledgers row), so seq order equals COMMIT order. A plain identity id
--   cannot give that guarantee. ledger_audit_anchors are written
--   asynchronously by the anchor worker; each anchor must start at exactly
--   previous.to_log_seq + 1, so no log can be skipped, and must name the
--   digest of the previous one. Anchors are signed outside the database, so
--   the database is not trusted to check them: specs/anchoring/spec.md says
--   what is hashed and signed, and the verifier re-computes all of it.
--
-- Append-only note:
--   The append-only triggers stop normal clients. The table owner or a
--   superuser can still disable them, so real protection also needs a
--   least-privilege application role (no TRUNCATE, no ownership).
--
-- Stored-program policy:
--   Business logic for creating/reverting transactions lives in the
--   application (create-transaction.use-case.ts). PL/pgSQL is used ONLY to
--   enforce invariants that must hold regardless of which client writes the
--   tables: append-only protection, overdraft-flag sync, and audit-chain
--   continuity. This is a deliberate, narrow exception to the "no stored
--   procedures" guideline.
--
-- Ledger deletion model:
--   A ledger is never removed. Deleting it sets ledgers.deleted_at (a soft
--   delete), because logs, postings and audit anchors are append-only and
--   must stay readable. The row keeps its name, so a deleted name can never be
--   used again (unique (organization_id, name) still holds). After that the
--   row is frozen, and no new log can be written for it, so nothing else can
--   change in a deleted ledger either. The application treats a deleted
--   ledger as "not found".
--
-- Idempotency model:
--   A key is claimed, the money is moved and the transaction is saved in ONE
--   database transaction. So a key row exists only if its transaction exists.
--   There is no "in progress" state to recover from: a crash rolls back both,
--   and a second request with the same key waits on the primary key until the
--   first one commits (then it is a replay) or rolls back (then it runs).
--   Trade-off: all the work must fit inside the ledger's own database
--   transaction, with no slow calls to outside systems in between.
-- =========================================================================


-- ---------- Domains ------------------------------------------------------

create domain uuidv7 as uuid
  check (
    value::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  );
-- Enforces UUID version 7 and the standard RFC variant bits.

create domain ledger_name as text
  check (value ~ '^[a-z0-9][a-z0-9_-]{0,62}$');
-- Lowercase ledger names, max 63 characters.

create domain account_address as text
  check (
    value ~ '^[a-z0-9][a-z0-9_-]*(?::[a-z0-9][a-z0-9_-]*)*$'
    and length(value) <= 256
  );
-- Lowercase colon-separated account addresses, e.g. world, users:1, platform:fees.

create domain asset_code as text
  check (value ~ '^[A-Z][A-Z0-9]{2,15}$');
-- Uppercase asset codes, 3 to 16 characters, e.g. USD, EUR, BTC, ETH, USDC.

create domain json_obj as jsonb
  check (jsonb_typeof(value) = 'object');
-- Ensures JSON columns contain objects, not arrays or scalar values.

create domain money_amount_positive as numeric(78, 0)
  check (value > 0);
-- Positive integer minor units, sized to cover the uint256 magnitude range.
--
-- PostgreSQL coerces input to the declared scale (rounding) BEFORE domain
-- checks run, so a check such as "value = trunc(value)" could never fail on
-- numeric(x,0). Rejecting fractional input is therefore the caller's
-- responsibility and is enforced at the API boundary; this domain only
-- guarantees that stored values are whole, positive numbers.

create domain money_balance as numeric(78, 0);
-- Signed integer minor units; may be negative when overdraft is allowed.
-- The same scale-coercion caveat as money_amount_positive applies. Kept as a
-- domain for semantic typing and as a single point to add future constraints.

create domain sha256_digest as bytea
  check (octet_length(value) = 32);
-- Raw 32-byte SHA-256 digest, for hashes whose algorithm is fixed. Digests are
-- stored as bytea for compactness and consistency; encode to hex only at
-- display/logging boundaries (encode(value, 'hex')).

create domain hash_digest as bytea
  check (octet_length(value) between 32 and 64);
-- Digest of an anchor hash. Each anchor names its own algorithm, so the length
-- is a range: 32 bytes (SHA-256) up to 64 bytes (SHA-512).

create domain algorithm_name as text
  check (value ~ '^[a-z0-9][a-z0-9-]{0,63}$');
-- Name of a hash or signature algorithm, e.g. sha-256, ml-dsa-65. The list of
-- known names lives in the application, so a new algorithm needs no migration.

create domain event_type as text
  check (
    value ~ '^[a-z0-9_]+(?:\.[a-z0-9_]+)+$'
    and length(value) <= 128
  );
-- Dotted lowercase event names, e.g. ledger.transaction.created.

create domain operation_name as text
  check (
    value ~ '^[a-z0-9_]+(?:\.[a-z0-9_]+)+$'
    and length(value) <= 128
  );
-- Dotted lowercase API operation names, e.g. transactions.create.


-- ---------- ledgers ------------------------------------------------------

create table ledgers (
  id              uuidv7 primary key,
  organization_id uuidv7 not null,
  name            ledger_name not null,
  metadata        json_obj not null default '{}',
  last_log_seq    bigint not null default 0,
  created_at      timestamptz not null default now(),
  deleted_at      timestamptz,

  unique (organization_id, name),
  unique (organization_id, id),

  constraint ledgers_last_log_seq_nonnegative check (last_log_seq >= 0)
);
-- Surrogate ledger ID with a tenant-scoped unique ledger name.
-- last_log_seq is the per-ledger log counter; only the ledger_logs
-- trigger below should change it. deleted_at is set once, when the ledger is
-- deleted (see "Ledger deletion model" above).


-- ---------- accounts -----------------------------------------------------

create table accounts (
  organization_id uuidv7 not null,
  ledger_id       uuidv7 not null,
  address         account_address not null,
  metadata        json_obj not null default '{}',
  allow_overdraft boolean not null default false,
  created_at      timestamptz not null default now(),

  primary key (organization_id, ledger_id, address),

  foreign key (organization_id, ledger_id)
    references ledgers (organization_id, id)
);
-- Accounts are auto-created by the application when first used in postings.


-- ---------- transactions -------------------------------------------------

create table transactions (
  id                          uuidv7 primary key,
  organization_id             uuidv7 not null,
  ledger_id                   uuidv7 not null,
  reference                   text,
  posted_at                   timestamptz not null default now(),
  metadata                    json_obj not null default '{}',
  reverted_at                 timestamptz,
  reverted_by_transaction_id  uuidv7,
  created_at                  timestamptz not null default now(),

  unique (organization_id, ledger_id, id),
  unique (organization_id, ledger_id, reference),

  foreign key (organization_id, ledger_id)
    references ledgers (organization_id, id),

  foreign key (organization_id, ledger_id, reverted_by_transaction_id)
    references transactions (organization_id, ledger_id, id),

  constraint transactions_reference_length
    check (reference is null or (length(reference) between 1 and 128)),

  constraint transactions_revert_fields_consistent
    check (
      (reverted_at is null and reverted_by_transaction_id is null)
      or
      (reverted_at is not null and reverted_by_transaction_id is not null)
    )
);
-- Transactions are tenant-scoped and ledger-scoped.
-- reference is an optional external business identifier; NULLs are treated
-- as distinct by the unique constraint, so multiple rows may omit it.

create index idx_transactions_org_ledger_posted_at
  on transactions (organization_id, ledger_id, posted_at desc, id desc);
-- Supports time-range queries ordered by business time.


-- ---------- postings -----------------------------------------------------

create table postings (
  transaction_id      uuidv7 not null,
  organization_id     uuidv7 not null,
  ledger_id           uuidv7 not null,
  seq                 integer not null,
  source_account      account_address not null,
  destination_account account_address not null,
  asset               asset_code not null,
  amount              money_amount_positive not null,
  created_at          timestamptz not null default now(),

  primary key (transaction_id, seq),

  foreign key (organization_id, ledger_id, transaction_id)
    references transactions (organization_id, ledger_id, id),

  foreign key (organization_id, ledger_id, source_account)
    references accounts (organization_id, ledger_id, address),

  foreign key (organization_id, ledger_id, destination_account)
    references accounts (organization_id, ledger_id, address),

  constraint postings_seq_positive
    check (seq >= 1),

  constraint postings_seq_max
    check (seq <= 100),

  constraint postings_accounts_distinct
    check (source_account <> destination_account)
);
-- Postings are immutable legs of a transaction.
-- seq is bounded to [1, 100]. The upper bound is a deliberate business limit
-- enforced in DDL; changing it is a schema migration, not a configuration
-- change.

create index idx_postings_source
  on postings (organization_id, ledger_id, source_account, transaction_id desc, seq);
-- Supports source-side account history queries.

create index idx_postings_destination
  on postings (organization_id, ledger_id, destination_account, transaction_id desc, seq);
-- Supports destination-side account history queries.


-- ---------- balances -----------------------------------------------------

create table balances (
  organization_id  uuidv7 not null,
  ledger_id        uuidv7 not null,
  account_address  account_address not null,
  asset            asset_code not null,
  balance          money_balance not null default 0,
  allow_overdraft  boolean not null default false,
  updated_at       timestamptz not null default now(),

  primary key (organization_id, ledger_id, account_address, asset),

  foreign key (organization_id, ledger_id, account_address)
    references accounts (organization_id, ledger_id, address),

  constraint balances_nonnegative_unless_overdraft
    check (balance >= 0 or allow_overdraft)
);
-- Current balance projection, updated atomically with transactions.
-- allow_overdraft is a denormalised copy of accounts.allow_overdraft so the
-- non-negative check can be enforced locally (PostgreSQL CHECK constraints
-- cannot reference another table); it is kept in sync by triggers.


-- ---------- ledger_logs --------------------------------------------------

create table ledger_logs (
  id              bigint generated always as identity primary key,
  organization_id uuidv7 not null,
  ledger_id       uuidv7 not null,
  seq             bigint not null,
  transaction_id  uuidv7,
  type            text not null,
  payload         json_obj not null,
  created_at      timestamptz not null default now(),

  unique (organization_id, ledger_id, id),
  unique (organization_id, ledger_id, seq),

  foreign key (organization_id, ledger_id)
    references ledgers (organization_id, id),

  foreign key (organization_id, ledger_id, transaction_id)
    references transactions (organization_id, ledger_id, id),

  constraint ledger_logs_type_valid
    check (type ~ '^[A-Z][A-Z0-9_]{2,63}$'),

  constraint ledger_logs_seq_positive
    check (seq >= 1)
);
-- Authoritative append-only journal, written synchronously.
-- Example types: TRANSACTION_CREATED, TRANSACTION_REVERTED.

create index idx_ledger_logs_transaction
  on ledger_logs (organization_id, ledger_id, transaction_id);
-- Supports looking up logs for one transaction.


-- ---------- ledger_audit_anchors -----------------------------------------

create table ledger_audit_anchors (
  id                      uuidv7 primary key,
  organization_id         uuidv7 not null,
  ledger_id               uuidv7 not null,
  from_log_seq            bigint not null,
  to_log_seq              bigint not null,
  scheme_version          smallint not null,
  hash_algorithm          algorithm_name not null,
  signature_algorithm     algorithm_name not null,
  key_id                  text not null,
  signed_at               timestamptz not null,
  root_hash               hash_digest not null,
  previous_anchor_digest  hash_digest,
  anchor_digest           hash_digest not null,
  signature               bytea not null,
  created_at              timestamptz not null default now(),

  unique (organization_id, ledger_id, id),
  unique (organization_id, ledger_id, from_log_seq),
  unique (organization_id, ledger_id, to_log_seq),

  foreign key (organization_id, ledger_id)
    references ledgers (organization_id, id),

  foreign key (organization_id, ledger_id, from_log_seq)
    references ledger_logs (organization_id, ledger_id, seq),

  foreign key (organization_id, ledger_id, to_log_seq)
    references ledger_logs (organization_id, ledger_id, seq),

  constraint ledger_audit_anchors_range_valid
    check (from_log_seq <= to_log_seq),

  constraint ledger_audit_anchors_scheme_version_positive
    check (scheme_version >= 1),

  constraint ledger_audit_anchors_key_id_valid
    check (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),

  -- signed_at is hashed as text with a four-digit year. This also refuses
  -- 'infinity' and BC dates.
  constraint ledger_audit_anchors_signed_at_in_range
    check (
      signed_at >= '0001-01-01 00:00:00+00'
      and signed_at < '10000-01-01 00:00:00+00'
    ),

  -- Wide on purpose, so a new algorithm needs no migration (an ML-DSA-65
  -- signature is 3309 bytes). It only stops junk.
  constraint ledger_audit_anchors_signature_length
    check (octet_length(signature) between 64 and 65536),

  -- Both are made with this anchor's hash_algorithm. previous_anchor_digest
  -- may differ: it uses the algorithm of the previous anchor.
  constraint ledger_audit_anchors_digest_lengths_match
    check (octet_length(root_hash) = octet_length(anchor_digest))
);
-- Signed batch anchors for tamper-evident auditing, one chain per ledger. The
-- columns hold the members of the signed header (specs/anchoring/spec.md,
-- section 5) plus anchor_digest = hash(header) and the signature over the
-- header. previous_anchor_digest is NULL only for the first anchor of a ledger.
--
-- The database cannot compute a digest or check a signature; it keeps the chain
-- in order. A reader recomputes anchor_digest instead of believing the column.
--
-- unique (from_log_seq): two anchors that follow the same one (a fork) start at
-- the same seq. The chain trigger alone cannot stop that in a REPEATABLE READ
-- transaction, whose snapshot does not see the other anchor; a unique index does.
--
-- unique (to_log_seq) also serves "the latest anchor of a ledger".


-- ---------- anchor_publications ------------------------------------------

create table anchor_publications (
  organization_id     uuidv7 not null,
  ledger_id           uuidv7 not null,
  anchor_id           uuidv7 not null,
  provider            text not null,
  provider_reference  text not null,
  provider_timestamp  timestamptz not null,
  published_at        timestamptz not null default now(),

  primary key (organization_id, ledger_id, anchor_id, provider),

  foreign key (organization_id, ledger_id, anchor_id)
    references ledger_audit_anchors (organization_id, ledger_id, id),

  constraint anchor_publications_provider_valid
    check (provider ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),

  constraint anchor_publications_provider_reference_length
    check (length(provider_reference) between 1 and 1024)
);
-- One row per anchor that an external provider has accepted: its receipt. An
-- anchor without a row is not published yet, so the anchor row itself never
-- changes. These rows are bookkeeping for the publisher, not evidence: the
-- verifier asks the provider, never this table.


-- ---------- outbox_events ------------------------------------------------

create table outbox_events (
  id               bigint generated always as identity primary key,
  organization_id  uuidv7 not null,
  ledger_id        uuidv7 not null,
  log_seq          bigint not null,
  aggregate_type   text not null,
  aggregate_id     text not null,
  event_type       event_type not null,
  event_version    integer not null default 1,
  payload          json_obj not null,
  created_at       timestamptz not null default now(),
  published_at     timestamptz,
  publish_attempts integer not null default 0,
  next_attempt_at  timestamptz not null default now(),
  last_error       text,
  poisoned_at      timestamptz,

  unique (organization_id, ledger_id, log_seq),

  foreign key (organization_id, ledger_id)
    references ledgers (organization_id, id),

  foreign key (organization_id, ledger_id, log_seq)
    references ledger_logs (organization_id, ledger_id, seq),

  constraint outbox_events_aggregate_type_valid
    check (aggregate_type ~ '^[a-z0-9_]+$' and length(aggregate_type) <= 64),

  constraint outbox_events_aggregate_id_length
    check (length(aggregate_id) between 1 and 256),

  constraint outbox_events_event_version_positive
    check (event_version >= 1),

  constraint outbox_events_publish_attempts_nonnegative
    check (publish_attempts >= 0),

  constraint outbox_events_published_after_created
    check (published_at is null or published_at >= created_at),

  constraint outbox_events_published_requires_attempt
    check (published_at is null or publish_attempts >= 1),

  constraint outbox_events_last_error_requires_attempt
    check (last_error is null or publish_attempts > 0),

  constraint outbox_events_last_error_length
    check (last_error is null or length(last_error) <= 1000),

  constraint outbox_events_poisoned_after_created
    check (poisoned_at is null or poisoned_at >= created_at),

  constraint outbox_events_poisoned_requires_attempt
    check (poisoned_at is null or publish_attempts >= 1),

  constraint outbox_events_poisoned_requires_error
    check (poisoned_at is null or last_error is not null),

  constraint outbox_events_poisoned_not_published
    check (poisoned_at is null or published_at is null)
);
-- Transactional outbox for reliable event publishing. Each event is written
-- with the log entry of the same change, so (ledger_id, log_seq) names it for
-- good: a consumer uses it to drop an event it already handled, because
-- delivery is at-least-once. The unique constraint allows one event per log
-- entry, the foreign key allows no event without one.
--
-- Order: two changes to one ledger never overlap (the log insert locks the
-- ledgers row until commit), so inside one ledger the ids and the log_seq
-- values grow together. The relay reads unpublished rows in id order and
-- publishes them one relay at a time, so each ledger's events leave in order.
-- It must NOT claim rows in parallel with FOR UPDATE SKIP LOCKED: that would
-- let a later event of a ledger overtake an earlier one.
--
-- Retry: when a publish fails, the relay records the attempt and sets
-- next_attempt_at to a later time (backoff). While an event of a ledger waits
-- for its retry, the relay must hold back the later events of that same ledger,
-- or they would overtake it. Other ledgers go on.
--
-- Poison: an event that the broker refuses for good (too large, invalid) would
-- fail on every retry. The relay marks it with poisoned_at and stops retrying
-- it. It holds back the later events of its ledger until an operator fixes the
-- cause and clears poisoned_at (and sets next_attempt_at to now()). Other
-- ledgers go on. The relay never clears the mark itself.
--
-- Cleanup: a published event is needed only until the broker has it (the log
-- keeps the history), so the relay role may delete published rows, see the
-- policies and grants below.

create index idx_outbox_events_unpublished
  on outbox_events (id)
  where published_at is null;
-- Supports the relay's read of the oldest unpublished events, in id order.

create index idx_outbox_events_published
  on outbox_events (published_at)
  where published_at is not null;
-- Supports the cleanup of old published events, oldest first.

create index idx_outbox_events_blocking
  on outbox_events (organization_id, ledger_id, id)
  where published_at is null and publish_attempts > 0;
-- Supports the check that an event is not behind an earlier event of its
-- ledger that waits for a retry or is poisoned. Only an event that failed at
-- least once can wait, so the index stays small (it holds only failing events).


-- ---------- idempotency_keys ---------------------------------------------

create table idempotency_keys (
  organization_id uuidv7 not null,
  ledger_id       uuidv7 not null,
  operation       operation_name not null,
  key             text not null,
  request_hash    sha256_digest not null,
  transaction_id  uuidv7 not null,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,

  primary key (organization_id, ledger_id, operation, key),

  foreign key (organization_id, ledger_id)
    references ledgers (organization_id, id),

  foreign key (organization_id, ledger_id, transaction_id)
    references transactions (organization_id, ledger_id, id)
    deferrable initially deferred,

  constraint idempotency_keys_key_valid
    check (key ~ '^[ -~]{1,255}$'),

  constraint idempotency_keys_expiry_after_created
    check (expires_at > created_at)
);
-- One row per request that was done with an Idempotency-Key, scoped by
-- organization, ledger, operation and key. It points to the transaction the
-- request created, so a repeated request can answer with that transaction.
-- The key row is written before the transaction row (the key is claimed
-- first), so the foreign key to the transaction is checked at COMMIT. If the
-- transaction row is missing then, the whole database transaction fails.

create index idx_idempotency_keys_expires_at
  on idempotency_keys (expires_at);
-- Supports cleanup of expired idempotency records.


-- ---------- Balance overdraft enforcement --------------------------------

create or replace function account_overdraft_lock_key(
  p_organization_id uuid,
  p_ledger_id       uuid,
  p_address         text
)
returns bigint
language sql
immutable
as $$
  select hashtextextended(
    'account_overdraft:' || p_organization_id::text || ':' || p_ledger_id::text || ':' || p_address,
    0
  );
$$;
-- Key of the advisory lock that guards the overdraft flag of one account.
-- Two accounts can share a key by chance (64-bit hash). That only makes one
-- wait for the other, it never breaks the rules.

create or replace function balances_set_allow_overdraft()
returns trigger
language plpgsql
as $$
begin
  -- A shared lock: many inserts for the same account run together. It is held
  -- until this transaction ends, so the flag cannot change before the new
  -- balance row is committed (see accounts_lock_overdraft_change).
  perform pg_advisory_xact_lock_shared(
    account_overdraft_lock_key(new.organization_id, new.ledger_id, new.account_address)
  );

  select a.allow_overdraft
    into new.allow_overdraft
  from accounts a
  where a.organization_id = new.organization_id
    and a.ledger_id = new.ledger_id
    and a.address = new.account_address;

  if not found then
    raise exception 'account not found for balance: org=% ledger=% account=%',
      new.organization_id,
      new.ledger_id,
      new.account_address;
  end if;

  return new;
end;
$$;
-- The advisory lock stops a concurrent flag change until this insert commits;
-- otherwise the new balance row could keep a stale flag. The account ROW is
-- not locked on purpose: a row lock (FOR SHARE) would make every balance
-- insert wait for any other update of the account, such as a metadata edit,
-- which has nothing to do with the flag.
-- Copies the account's overdraft flag into a balance row. The account is
-- guaranteed to exist by the balances -> accounts foreign key; the explicit
-- lookup both materialises the flag and yields a clear error if invariants
-- are ever violated.

create trigger balances_set_allow_overdraft_before_insert
before insert on balances
for each row execute function balances_set_allow_overdraft();
-- Runs only on INSERT. Deliberately NOT fired on balance updates: re-deriving
-- the flag on every posting would add a lookup against accounts to the
-- hottest write path. Existing rows stay in sync via
-- accounts_sync_allow_overdraft.

create or replace function balances_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;
-- Refreshes updated_at whenever the balance value changes.

create trigger balances_touch_updated_at_before_update
before update of balance
on balances
for each row execute function balances_touch_updated_at();
-- Keeps updated_at current for balance mutations.

create or replace function accounts_lock_overdraft_change()
returns trigger
language plpgsql
as $$
begin
  -- Waits for the balance inserts of this account that are still open (they
  -- hold the shared lock), and keeps new ones out until this transaction ends.
  perform pg_advisory_xact_lock(
    account_overdraft_lock_key(new.organization_id, new.ledger_id, new.address)
  );
  return new;
end;
$$;
-- Lock order: the account row (taken by the UPDATE), then this advisory lock.
-- Balance inserts take only the advisory lock (shared), so they never wait for
-- a row, and no cycle is possible.

create trigger accounts_lock_overdraft_before_update
before update of allow_overdraft
on accounts
for each row
when (old.allow_overdraft is distinct from new.allow_overdraft)
execute function accounts_lock_overdraft_change();
-- Fires only when the flag changes. Edits of other columns (metadata) do not
-- take the lock, so they never block balance inserts.

create or replace function accounts_sync_allow_overdraft()
returns trigger
language plpgsql
as $$
begin
  update balances b
     set allow_overdraft = new.allow_overdraft
   where b.organization_id = new.organization_id
     and b.ledger_id = new.ledger_id
     and b.account_address = new.address;

  return new;
end;
$$;
-- Propagates account overdraft changes to existing balances.

create trigger accounts_sync_allow_overdraft_after_update
after update of allow_overdraft
on accounts
for each row
when (old.allow_overdraft is distinct from new.allow_overdraft)
execute function accounts_sync_allow_overdraft();
-- Keeps balances consistent with accounts; fires only when the flag changes.


-- ---------- Append-only protection ---------------------------------------

create or replace function prevent_row_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception '% rows are append-only', tg_table_name;
end;
$$;
-- Generic guard for append-only tables.

create trigger postings_no_update
before update on postings
for each row execute function prevent_row_mutation();
-- Postings cannot be updated.

create trigger postings_no_delete
before delete on postings
for each row execute function prevent_row_mutation();
-- Postings cannot be deleted.

create trigger ledger_logs_no_update
before update on ledger_logs
for each row execute function prevent_row_mutation();
-- Ledger logs cannot be updated.

create trigger ledger_logs_no_delete
before delete on ledger_logs
for each row execute function prevent_row_mutation();
-- Ledger logs cannot be deleted.

create trigger ledger_audit_anchors_no_update
before update on ledger_audit_anchors
for each row execute function prevent_row_mutation();
-- Audit anchors cannot be updated.

create trigger ledger_audit_anchors_no_delete
before delete on ledger_audit_anchors
for each row execute function prevent_row_mutation();
-- Audit anchors cannot be deleted.

create trigger anchor_publications_no_update
before update on anchor_publications
for each row execute function prevent_row_mutation();
-- Publication receipts cannot be updated.

create trigger anchor_publications_no_delete
before delete on anchor_publications
for each row execute function prevent_row_mutation();
-- Publication receipts cannot be deleted.

create or replace function prevent_row_deletion()
returns trigger
language plpgsql
as $$
begin
  raise exception '% rows cannot be deleted', tg_table_name;
end;
$$;
-- Generic deletion guard for tables that may be updated but not deleted.

create trigger transactions_no_delete
before delete on transactions
for each row execute function prevent_row_deletion();
-- Transactions cannot be deleted; corrections must be new transactions.


-- ---------- Ledger log sequence ------------------------------------------

create or replace function ledger_logs_assign_seq()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
begin
  -- Runs with the owner's rights (SECURITY DEFINER) so the app role does not
  -- need UPDATE on ledgers.last_log_seq. The owner bypasses row-level
  -- security, but a log row for another tenant still fails the policy
  -- WITH CHECK on ledger_logs, which rolls this update back too.
  --
  -- Bumping the counter takes a row lock on the ledger that is held until
  -- this transaction ends. Two log writers on one ledger therefore commit in
  -- seq order, and a rollback also rolls the counter back (no gaps).
  --
  -- A deleted ledger matches no row here, so no log can be added to it. Every
  -- change to a ledger writes a log, so this one check stops all of them. If a
  -- delete commits while another transaction is still working on the ledger,
  -- the waiting log insert re-checks the row, finds it deleted, and fails.
  update public.ledgers l
     set last_log_seq = l.last_log_seq + 1
   where l.organization_id = new.organization_id
     and l.id = new.ledger_id
     and l.deleted_at is null
  returning l.last_log_seq into new.seq;

  if not found then
    raise exception 'ledger not found for log (missing or deleted): org=% ledger=%',
      new.organization_id,
      new.ledger_id;
  end if;

  return new;
end;
$$;
-- Assigns ledger_logs.seq. Any value supplied by the client is overwritten,
-- so every writer gets the same guarantee. NOT NULL is checked after BEFORE
-- triggers, so callers can simply omit seq.

create trigger ledger_logs_assign_seq_before_insert
before insert on ledger_logs
for each row execute function ledger_logs_assign_seq();
-- Runs before every log insert.

create or replace function ledgers_refuse_update_when_deleted()
returns trigger
language plpgsql
as $$
begin
  raise exception 'ledger % is deleted and cannot be changed', old.id;
end;
$$;
-- A deleted ledger is frozen: its row cannot change any more, so the deletion
-- cannot be undone and the metadata of a deleted ledger cannot be edited.

create trigger ledgers_frozen_when_deleted
before update on ledgers
for each row
when (old.deleted_at is not null)
execute function ledgers_refuse_update_when_deleted();
-- The WHEN clause skips the call for every live ledger, so normal updates
-- (metadata, the log counter, the delete itself) pay nothing.


-- ---------- TRUNCATE protection ------------------------------------------
-- Row-level DELETE triggers do NOT fire on TRUNCATE, so each protected table
-- needs its own statement-level trigger.

create trigger postings_no_truncate
before truncate on postings
for each statement execute function prevent_row_mutation();

create trigger ledger_logs_no_truncate
before truncate on ledger_logs
for each statement execute function prevent_row_mutation();

create trigger ledger_audit_anchors_no_truncate
before truncate on ledger_audit_anchors
for each statement execute function prevent_row_mutation();

create trigger anchor_publications_no_truncate
before truncate on anchor_publications
for each statement execute function prevent_row_mutation();

create trigger transactions_no_truncate
before truncate on transactions
for each statement execute function prevent_row_deletion();
-- TRUNCATE is blocked on every append-only or delete-protected table.


-- ---------- Audit anchor chain enforcement -------------------------------

create or replace function ledger_audit_anchors_enforce_chain()
returns trigger
language plpgsql
as $$
declare
  v_lock_key         bigint;
  v_prev_digest      bytea;
  v_prev_to_log_seq  bigint;
begin
  -- Serialize anchor insertion per ledger. A 64-bit key (hashtextextended)
  -- is used instead of the 32-bit hashtext so that unrelated ledgers are
  -- negligibly likely to collide on the same advisory lock (collisions would
  -- cause false serialization, not corruption).
  v_lock_key := hashtextextended(
    'audit_anchor:' || new.organization_id::text || ':' || new.ledger_id::text,
    0
  );
  perform pg_advisory_xact_lock(v_lock_key);

  select a.anchor_digest, a.to_log_seq
    into v_prev_digest, v_prev_to_log_seq
  from ledger_audit_anchors a
  where a.organization_id = new.organization_id
    and a.ledger_id = new.ledger_id
  order by a.to_log_seq desc
  limit 1;

  if not found then
    if new.previous_anchor_digest is not null then
      raise exception 'first audit anchor for ledger must have null previous_anchor_digest';
    end if;
    if new.from_log_seq <> 1 then
      raise exception 'first audit anchor for ledger must start at log seq 1';
    end if;
  else
    if new.previous_anchor_digest is distinct from v_prev_digest then
      raise exception 'audit anchor previous_anchor_digest does not match previous anchor';
    end if;
    -- ledger_logs.seq is gap-free and follows commit order, so the next
    -- anchor must start exactly after the previous one. No scan needed.
    if new.from_log_seq <> v_prev_to_log_seq + 1 then
      raise exception 'audit anchor from_log_seq must equal previous to_log_seq + 1';
    end if;
  end if;

  return new;
end;
$$;
-- Enforces sequential, gap-free audit anchoring per ledger.

create trigger ledger_audit_anchors_enforce_chain_before_insert
before insert on ledger_audit_anchors
for each row execute function ledger_audit_anchors_enforce_chain();
-- Validates audit anchor chaining before insert.


-- ---------- Row-level security -------------------------------------------

create or replace function current_organization_id()
returns uuid
language sql
stable
as $$
  select nullif(current_setting('daric.organization_id', true), '')::uuid
$$;
-- Tenant boundary used by every row-level-security policy below. The
-- application must run SET LOCAL daric.organization_id = '<uuid>' at the
-- start of each transaction. Returns NULL when the setting is absent, which
-- matches no row, so access fails closed.

alter table ledgers               enable row level security;
alter table accounts              enable row level security;
alter table transactions          enable row level security;
alter table postings              enable row level security;
alter table balances              enable row level security;
alter table ledger_logs           enable row level security;
alter table ledger_audit_anchors  enable row level security;
alter table anchor_publications   enable row level security;
alter table outbox_events         enable row level security;
alter table idempotency_keys      enable row level security;
-- RLS is enabled but NOT forced, so the table owner (used by migrations)
-- still bypasses it. Application connections must use a least-privilege,
-- non-owner role for these policies to take effect. Programs that work across
-- tenants have their own roles with their own policies, see below: the outbox
-- relay (ledger_relay), the anchor worker (ledger_anchor) and the anchor
-- verifier (ledger_verifier). No role has BYPASSRLS.

create policy ledgers_tenant_isolation on ledgers
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());

create policy accounts_tenant_isolation on accounts
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());

create policy transactions_tenant_isolation on transactions
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());

create policy postings_tenant_isolation on postings
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());

create policy balances_tenant_isolation on balances
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());

create policy ledger_logs_tenant_isolation on ledger_logs
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());

create policy ledger_audit_anchors_tenant_isolation on ledger_audit_anchors
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());

create policy anchor_publications_tenant_isolation on anchor_publications
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());

create policy outbox_events_tenant_isolation on outbox_events
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());

create policy idempotency_keys_tenant_isolation on idempotency_keys
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
-- Uniform tenant-isolation policies: USING filters reads/updates/deletes,
-- WITH CHECK prevents writing a row for another tenant.

-- The outbox relay publishes events of every tenant, so it cannot set one
-- tenant. These policies apply to ledger_relay only. Table grants (end of file)
-- already limit what the relay can touch. The policies add the row rules.
--
-- Policies of one kind are OR-ed, and the tenant policy above also applies to
-- ledger_relay. So the relay would pass the row rules just by setting the
-- tenant of an event. That is why the row rules are RESTRICTIVE: they are
-- AND-ed with everything else and hold whatever tenant the relay sets.
create policy outbox_events_relay_select on outbox_events
  for select to ledger_relay
  using (true);

create policy outbox_events_relay_update on outbox_events
  for update to ledger_relay
  using (true)
  with check (true);

create policy outbox_events_relay_delete on outbox_events
  for delete to ledger_relay
  using (true);

-- A published event is frozen: the relay can only change rows not yet published.
-- WITH CHECK is true, otherwise the new row would also have to be unpublished
-- and the relay could never mark an event as published.
create policy outbox_events_relay_update_unpublished_only on outbox_events
  as restrictive
  for update to ledger_relay
  using (published_at is null)
  with check (true);

-- Cleanup removes published events only, never one that still has to be sent.
create policy outbox_events_relay_delete_published_only on outbox_events
  as restrictive
  for delete to ledger_relay
  using (published_at is not null);

-- The anchor worker looks for unanchored entries in every ledger, so it reads
-- across tenants. These are SELECT policies only. No policy of this role covers
-- INSERT, so an insert is checked by the tenant policy alone: the worker must
-- set the tenant and can write for that tenant only.
create policy ledgers_anchor_select on ledgers
  for select to ledger_anchor
  using (true);

create policy ledger_logs_anchor_select on ledger_logs
  for select to ledger_anchor
  using (true);

create policy ledger_audit_anchors_anchor_select on ledger_audit_anchors
  for select to ledger_anchor
  using (true);

create policy anchor_publications_anchor_select on anchor_publications
  for select to ledger_anchor
  using (true);

-- The verifier checks every ledger. It has its own policies, so that a change
-- for the anchor worker can never widen what the verifier sees, or the reverse.
create policy ledgers_verifier_select on ledgers
  for select to ledger_verifier
  using (true);

create policy ledger_logs_verifier_select on ledger_logs
  for select to ledger_verifier
  using (true);

create policy ledger_audit_anchors_verifier_select on ledger_audit_anchors
  for select to ledger_verifier
  using (true);


-- ---------- Column comments ----------------------------------------------

comment on column ledgers.organization_id is
  'Opaque tenant reference owned by the Identity service.';

comment on column ledgers.deleted_at is
  'When the ledger was deleted, or NULL while it is live. Set once, never cleared. The name stays reserved.';

comment on column accounts.organization_id is
  'Opaque tenant reference owned by the Identity service.';

comment on column transactions.organization_id is
  'Opaque tenant reference owned by the Identity service.';

comment on column transactions.reference is
  'Optional external business identifier, unique per ledger.';

comment on column transactions.posted_at is
  'Business timestamp of the transaction.';

comment on column postings.amount is
  'Positive integer minor units.';

comment on column balances.balance is
  'Signed integer minor units. Negative allowed only when allow_overdraft is true.';

comment on column balances.allow_overdraft is
  'Denormalised copy of accounts.allow_overdraft, kept in sync by triggers.';

comment on column ledger_logs.type is
  'Synchronous journal mutation type, e.g. TRANSACTION_CREATED.';

comment on column ledger_audit_anchors.root_hash is
  'Merkle root of the anchored ledger_logs entries, made with hash_algorithm.';

comment on column ledger_audit_anchors.previous_anchor_digest is
  'anchor_digest of the previous anchor; NULL for the first anchor in a ledger.';

comment on column ledger_audit_anchors.anchor_digest is
  'Hash of the signed header. Names this anchor: the next one links to it.';

comment on column ledger_audit_anchors.signature is
  'Signature over the header bytes (not over anchor_digest), made with the private key that key_id names.';

comment on column ledger_audit_anchors.signed_at is
  'Clock of the signer, part of the signed header. created_at is the clock of the database and is not signed.';

comment on column ledger_audit_anchors.from_log_seq is
  'First ledger_logs.seq covered by this anchor (inclusive).';

comment on column ledger_audit_anchors.to_log_seq is
  'Last ledger_logs.seq covered by this anchor (inclusive).';

comment on column anchor_publications.provider_reference is
  'What the provider calls the published record, used to find it again.';

comment on column anchor_publications.provider_timestamp is
  'When the provider says it accepted the record.';

comment on column outbox_events.log_seq is
  'ledger_logs.seq of the log entry written for the same change. With ledger_id it is the stable identity of the event.';

comment on column outbox_events.next_attempt_at is
  'Earliest time the relay may try to publish the event. Set to a later time after a failed attempt (backoff).';

comment on column outbox_events.last_error is
  'Error of the last failed attempt, at most 1000 characters (the relay cuts it).';

comment on column outbox_events.poisoned_at is
  'Set when the broker refused the event for good. The relay stops retrying it and holds back the later events of its ledger. An operator clears it after fixing the cause.';

comment on column outbox_events.aggregate_type is
  'Aggregate type name, e.g. transaction, account, ledger.';

comment on column outbox_events.aggregate_id is
  'Id of the aggregate, 1 to 256 characters: a uuid, or an account address (the longest valid address has 256).';

comment on column idempotency_keys.operation is
  'Stable API operation name, e.g. transactions.create.';

comment on column idempotency_keys.key is
  'Idempotency-Key sent by the caller: 1 to 255 printable ASCII characters.';

comment on column idempotency_keys.request_hash is
  'SHA-256 digest (32 bytes) of the canonical request, used to detect key reuse with a changed payload.';

comment on column idempotency_keys.transaction_id is
  'The transaction that the first request with this key created.';

comment on column idempotency_keys.expires_at is
  'After this time the key is free again: a new request with the same key runs as a new one.';


-- ---------- Runtime role grants ------------------------------------------
-- ledger_runtime (created by bootstrap) gets the least access the app needs.
-- Nothing is granted by default. A table without a grant fails with
-- "permission denied". Every future migration that creates a table must add
-- its own grants here or in its own file.
-- UPDATE is limited to columns where possible, so identity columns
-- (id, organization_id, ...) can never be rewritten by the app.

-- Append-only tables: read and add only. The triggers above are a second lock.
grant select, insert on postings, ledger_logs to ledger_runtime;

-- Anchors: the app reads them and never writes one. Only ledger_anchor does, so
-- a compromised API cannot add anchors. anchor_publications is not granted.
grant select on ledger_audit_anchors to ledger_runtime;

-- ledgers: last_log_seq is NOT updatable by the app. Only the SECURITY DEFINER
-- trigger function ledger_logs_assign_seq changes it. deleted_at is updatable
-- so the app can delete a ledger; the frozen trigger makes that a one-way step.
-- No DELETE: a ledger row is never removed.
grant select, insert on ledgers to ledger_runtime;
grant update (metadata, deleted_at) on ledgers to ledger_runtime;

-- accounts: the app edits metadata and may change the overdraft flag (the flag
-- is guarded by an advisory lock, see balances_set_allow_overdraft). The column
-- UPDATE grant is also what allows the locking read FOR NO KEY UPDATE.
grant select, insert on accounts to ledger_runtime;
grant update (metadata, allow_overdraft) on accounts to ledger_runtime;

-- balances: no delete; a balance row is never removed.
grant select, insert on balances to ledger_runtime;
grant update (balance, allow_overdraft) on balances to ledger_runtime;

-- transactions: metadata can be edited; revert fields are set when reverting.
grant select, insert on transactions to ledger_runtime;
grant update (metadata, reverted_at, reverted_by_transaction_id)
  on transactions to ledger_runtime;

-- outbox_events: the app only adds events. It never updates or deletes them.
-- (SELECT stays because the app's integration tests read events back.)
grant select, insert on outbox_events to ledger_runtime;

-- idempotency_keys: an expired key is replaced by the next request with the
-- same key (INSERT ... ON CONFLICT DO UPDATE), so those columns are updatable.
-- Expired keys are deleted by a cleanup job, so delete is allowed.
grant select, insert, delete on idempotency_keys to ledger_runtime;
grant update (request_hash, transaction_id, created_at, expires_at)
  on idempotency_keys to ledger_runtime;

-- ledger_relay (created by bootstrap) is the outbox relay and nothing else. It
-- reads events of all tenants, records publish attempts, and deletes published
-- events. The row rules are the outbox_events_relay_* policies. It gets no
-- access to any other table, and cannot change what an event says.
grant select, delete on outbox_events to ledger_relay;
grant update (published_at, publish_attempts, next_attempt_at, last_error, poisoned_at)
  on outbox_events to ledger_relay;

-- ledger_anchor (created by bootstrap) is the anchor worker. It reads the
-- journal and the anchors of all tenants, and adds anchors and publication
-- receipts for one tenant at a time. It cannot change or delete anything. Of
-- ledgers it reads only what finding unanchored entries needs, not names or
-- metadata.
grant select (organization_id, id, last_log_seq) on ledgers to ledger_anchor;
grant select on ledger_logs to ledger_anchor;
grant select, insert on ledger_audit_anchors, anchor_publications to ledger_anchor;

-- ledger_verifier (created by bootstrap) is the anchor verifier: read only.
grant select (organization_id, id, last_log_seq) on ledgers to ledger_verifier;
grant select on ledger_logs, ledger_audit_anchors to ledger_verifier;
