# @ledger/anchor-worker

Adds the audit anchors. It finds ledgers with journal entries that no anchor covers, hashes them into a Merkle tree, has the [anchor signer](../anchor-signer/README.md) sign the next anchor, and stores it. The bytes are defined in [`specs/anchoring/spec.md`](../../specs/anchoring/spec.md).

It connects as `ledger_anchor`, which reads every tenant and can only add anchors.

## How it works

- One instance is the leader (a Postgres advisory lock) and the others wait.
- A ledger is anchored when `ANCHOR_BATCH_SIZE` entries wait, or when the oldest has waited `ANCHOR_MAX_DELAY_MS`. **Entries are not protected until they are anchored.**
- It continues a chain only if the newest stored anchor verifies with a pinned key.
- It stores an anchor only if the signer signed exactly what was asked, with a pinned key.
- Deleted ledgers are anchored up to their last entry.

## Run it locally

Start Postgres with its roles and migrations, then the signer (see its README). Then:

```bash
pnpm build

cd apps/anchor-worker && cp .env.example .env

pnpm start
```

## When a ledger fails

A failed ledger is retried with growing delays, and does not stop the others.

| `reason`   | Meaning                                                                                                                  | What to do                                                |
| :--------- | :----------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------- |
| `blocked`  | Its data: a missing entry, a stored anchor that does not verify, a value that cannot be hashed, a refusal by the signer. | Investigate. It stays unanchored until the cause is gone. |
| `signer`   | No answer, a failed TLS handshake, or a signature this worker does not accept.                                           | Check the signer, the certificates and the pinned keys.   |
| `internal` | Anything else, such as the database.                                                                                     | Usually passes by itself.                                 |

After 3 `signer` or `internal` failures in a row, the rest of that sweep signs nothing.

A signature that was made but not stored is logged at `error` level with its digest, which matches a line in the signer's audit log. Some audit lines have no such log: the worker died in between, gave up on a slow answer or could not read it, or runs with `LOG_LEVEL` `fatal` or `silent`.

## Operations

`GET /health` is the liveness probe. `GET /metrics` is for Prometheus. Alert on:

- no instance with `anchor_worker_leader` 1,
- an old `anchor_worker_heartbeat_timestamp_seconds` or `anchor_worker_last_sweep_timestamp_seconds`,
- `anchor_worker_blocked_ledgers` above 0,
- `anchor_worker_oldest_unanchored_entry_age_seconds` well above the maximum delay,
- `anchor_worker_failures_total{reason="signer"}` growing.

The pinned key file is read once. Restart the worker after every change to it (a new key, `validUntil`, `revokedAt`), and before the signer starts to use a new key.

## Limits

- Each sweep looks at every ledger, 1,000 to a query, so its cost grows with the number of ledgers.
- The leader and one signer set the signing rate. `ANCHOR_CONCURRENCY` ledgers are anchored at a time.
- Failures are remembered in memory only.
- Several hundred ledgers that keep failing with `signer` or `internal` would hold up the ledgers after them.

## Tests

`pnpm test` needs nothing. `pnpm test:integration` needs the test database and `openssl`. `pnpm test:e2e` also needs the signer built: `pnpm --filter "@ledger/anchor-signer..." build`.
