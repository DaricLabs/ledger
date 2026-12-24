# Bootstrap

One-time setup that creates the database users. It is **not** a migration.

## Who runs it

A **superuser** (for example `postgres`), never the app and never the normal deploy pipeline.

A user with only `CREATEROLE` is not enough. Changing `NOBYPASSRLS` needs a superuser, and the default privileges step needs membership in `ledger_migrator`.

## Roles it creates

| Role              | Used by             | Can do                                                            |
| ----------------- | ------------------- | ----------------------------------------------------------------- |
| `ledger_migrator` | `pnpm migrate` only | Create and change tables (owns them)                              |
| `ledger_runtime`  | `ledger-api`        | Only what each migration grants it (see below)                    |
| `ledger_relay`    | the outbox relay    | Read, publish-status update and delete on `outbox_events` only    |
| `ledger_anchor`   | the anchor worker   | Read the journal of all tenants; add anchors and publication rows |
| `ledger_verifier` | the anchor verifier | Read the journal and the anchors of all tenants; no writes at all |

Tables are **not** granted automatically. Every migration that creates a table must also `grant` the least access `ledger_runtime` needs (see the end of `0001_init.sql`). A table without a grant fails with `permission denied`, so a missing grant is easy to notice. Append-only tables get `select` and `insert` at most; this protects them even if a trigger is dropped by mistake.

`ledger_runtime` must NOT be superuser or have BYPASSRLS. Row-level security
(tenant isolation) does not apply to such roles.

Three roles read across tenants. None has BYPASSRLS: each gets its own row-level policies in `0001_init.sql`, and no policy is shared between two roles.

- `ledger_relay` (`outbox_events_relay_*`) sees every tenant's events, changes only unpublished ones, and deletes only published ones. It has no access to any other table.
- `ledger_anchor` (`*_anchor_select`) reads ledgers, the journal, anchors and publication rows of every tenant. Its cross-tenant policies are `SELECT` only, so an insert still has to match the tenant it set.
- `ledger_verifier` (`*_verifier_select`) reads ledgers, the journal and anchors. It has no write grant.

`ledger_anchor` and `ledger_verifier` read only `organization_id`, `id` and `last_log_seq` of `ledgers`, not names or metadata. `ledger_runtime` can read anchors but not add one. Every role's access is written down in `roles.integration-spec.ts`.

Tenant isolation relies on row-level security alone. Repositories do not add `organization_id = ...` to every query: the database already limits the rows to the tenant of the transaction. This is safe because each app refuses to start unless its role is the expected one and cannot skip RLS (`assertRoleEnforcesRls`), and `row-level-security.integration-spec.ts` fails if a table has no RLS. An explicit `organization_id` condition is only added where it helps the query itself (for example `accounts` and `balances`, where it is the first column of the primary keys). A role that skips RLS must never be added; if one is ever needed, every query it runs needs explicit filters.

## Before you run it

- The database must already exist (the script connects to it).
- Postgres 15 or newer.

## Run it

```bash
psql "$LEDGER_ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v dbname=ledger \
  -v migrator_password="$MIGRATOR_PW" -v runtime_password="$RUNTIME_PW" \
  -v relay_password="$RELAY_PW" -v anchor_password="$ANCHOR_PW" \
  -v verifier_password="$VERIFIER_PW" \
  -f packages/database/bootstrap/0001_roles.sql
```

`LEDGER_ADMIN_DATABASE_URL` must connect as a superuser.

With Postgres in Docker and no local `psql`:

```bash
docker compose exec -T postgres psql -U postgres -d ledger -v ON_ERROR_STOP=1 \
  -v dbname=ledger -v migrator_password="$MIGRATOR_PW" -v runtime_password="$RUNTIME_PW" \
  -v relay_password="$RELAY_PW" -v anchor_password="$ANCHOR_PW" \
  -v verifier_password="$VERIFIER_PW" \
  -f - < packages/database/bootstrap/0001_roles.sql
```

## Safe to re-run

Running it again fixes role attributes and rotates all the passwords.

If it fails halfway (for example, you ran it as a non-superuser), fix the cause
and run it again. Nothing needs to be cleaned up first.

## Compose helper

`compose-entrypoint.sh` is used only by the `bootstrap` service in the compose
files. It waits for Postgres, then runs the SQL file. For real environments,
use the `psql` command above and skip this script.

## Check it worked

```sql
select rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
from pg_roles
where rolname in (
  'ledger_migrator', 'ledger_runtime', 'ledger_relay', 'ledger_anchor', 'ledger_verifier'
);
```

You should see five rows, and all four flags must be `false`.

## Order

1. bootstrap (superuser) -> 2. `pnpm migrate` (migrator) -> 3. app runs (runtime)
