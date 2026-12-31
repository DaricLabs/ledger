# @ledger/anchor-signer

The only process that holds the anchor signing key. The anchor worker asks it for the next anchor of a ledger over mutual TLS. It has no database, no message broker and no third-party runtime dependency.

The bytes that get signed are defined in [`specs/anchoring/spec.md`](../../specs/anchoring/spec.md).

## What it checks

The caller sends the ledger, the new `toSeq`, the Merkle root and the previous anchor with its signature. The signer:

- continues the previous anchor only if its signature verifies with a pinned key,
- works out `fromSeq` and `previousDigest` itself,
- puts its own clock in `signedAt` and its own key in the header,
- signs only while that key is valid, and verifies the signature before returning it.

It keeps no state and never sees the journal. So a compromised caller can get a signature over a wrong root, ask for two different next anchors (a fork), or start a chain again from seq 1. Verifiers and the copies kept outside are what detect this.

## Protocol

`POST /v1/anchors/sign` with JSON, TLS 1.3 only. The client needs a certificate of `ANCHOR_SIGNER_TLS_CA_FILE` with the DNS name `ANCHOR_SIGNER_CLIENT_NAME`. The message format is in [`packages/anchoring/src/protocol`](../../packages/anchoring/src/protocol/signer-messages.ts).

| Status | `errorCode`                                       |
| :----- | :------------------------------------------------ |
| 400    | `INVALID_SIGNER_MESSAGE`                          |
| 403    | `FORBIDDEN` (certificate of another service)      |
| 422    | `PREVIOUS_ANCHOR_REFUSED`, `BROKEN_ANCHOR_CHAIN`, |
|        | `INVALID_ANCHOR_HEADER`, `UNSUPPORTED_ALGORITHM`  |
| 503    | `SIGNING_KEY_NOT_ACTIVE`                          |

There is no health route: probe the TCP port.

## Audit trail

Every signature writes one `anchor signed` line with `"audit": true`, whatever `LOG_LEVEL` is. Keep these lines where the anchor worker and the database administrator cannot change them. A line whose digest has no stored anchor needs an explanation.

## Run it locally

```bash
pnpm build

cd apps/anchor-signer && mkdir -p secrets

scripts/dev-certs.sh secrets/tls

node dist/keygen.js \
  --key-id anchor-dev-1 \
  --private-key-out secrets/anchor-dev-1.key \
  --pinned-keys-out secrets/pinned-keys.json

cp .env.example .env

pnpm start
```

`secrets/` is ignored by git. `scripts/dev-certs.sh` is for development and tests only.

## Keys

The signer reads its files once, so every change below needs a restart.

To rotate:

1. Make a new key with `keygen` into new files.
2. Add its entry to the pinned key file that every reader uses, and restart the readers that read it once, such as the anchor worker.
3. Start the signer with the new key.
4. Set `validUntil` on the old entry to a time **after** its last signature, and restart the signer and those readers again, or they keep accepting the old key without that limit. Then destroy the old private key. Never remove the entry: its anchors still need it.

To revoke a leaked key, set `revokedAt` on its entry. The signer then refuses to continue any chain whose newest anchor that key signed. There is no recovery procedure for those chains yet.
