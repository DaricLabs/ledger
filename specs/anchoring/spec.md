# Audit anchoring, scheme version 1

This is the contract between the two implementations of anchoring: the one that writes anchors (`packages/anchoring`, used by the anchor worker and the signer) and the verifier, which has its own code on purpose. Both must produce the same bytes for the same input. The files in `vectors/` test that.

MUST and MUST NOT mark requirements.

## 1. What it proves

An **anchor** is a signed summary of a run of journal entries (`ledger_logs`) of one ledger. The anchors of a ledger form a chain: each one carries the digest (fingerprint) of the one before it.

The signing key lives outside the database. Someone who can only write to the database cannot do the following without a verifier finding out:

- change, remove or add an anchored journal entry
- change an anchor, or remove one from the middle of a chain

These cannot be found from the database alone:

- removing the newest anchors (with or without their entries), or showing different histories to different readers (a fork). Copies of the anchors kept outside are what detect this. The anchor worker would then sign the entries that are left, as they are now, so a rewritten history can carry valid signatures.
- changing entries that are not anchored yet
- changing tables that are not hashed, such as `balances` and `transactions`

A stolen signing key lets the thief create anchors that verify. Revoking the key (section 8) and the outside copies limit the damage.

## 2. Canonical JSON

Canonical JSON is RFC 8785 (JCS), encoded as UTF-8: no whitespace, object members sorted by UTF-16 code units, strings and numbers written the way ECMAScript's `JSON.stringify` writes them. A string with an unpaired surrogate, a number that is not finite, and anything that is not a JSON value MUST be rejected.

## 3. Log record

A row of `ledger_logs` becomes the canonical JSON of an object with exactly these five members:

| Member          | JSON type      | Value                                                                     |
| :-------------- | :------------- | :------------------------------------------------------------------------ |
| `seq`           | string         | `seq` in decimal, no leading zero                                         |
| `type`          | string         | `type`                                                                    |
| `transactionId` | string or null | `transaction_id`, lowercase UUID                                          |
| `createdAt`     | string         | `created_at` in UTC with 6 fraction digits, `2026-01-31T23:59:59.123456Z` |
| `payload`       | object         | `payload`                                                                 |

The column `id` is left out (a row number shared by all ledgers). `organization_id` and `ledger_id` are bound by the anchor header.

A number inside `payload` MUST be an integer in its plain form, within ±(2^53 − 1). `1.5`, `1.0`, `1e3` and `9007199254740993` are errors. A reader that parses numbers as 64-bit floats rounds silently, so two different stored values could give the same hash. Writers put amounts and other large values in strings.

### Reading from PostgreSQL

Every value is read as text, so no driver converts it (a JavaScript `Date` keeps only milliseconds):

```sql
select seq::text,
       type,
       transaction_id::text,
       case
         when created_at >= '0001-01-01 00:00:00+00' and created_at < '10000-01-01 00:00:00+00'
         then to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
       end as created_at,
       payload::text
from ledger_logs
```

The `case` matters: without it `to_char` prints a BC year like the AD year with the same number. A `NULL` `created_at` is an error.

## 4. Merkle tree

The tree of RFC 6962, section 2.1 (the same in RFC 9162). `H` is the hash algorithm of the anchor, `||` joins bytes.

- leaf: `H(0x00 || record)`
- node: `H(0x01 || left || right)`
- the root of one record is its leaf hash
- the root of `n > 1` records is `node(root of the first k, root of the rest)`, where `k` is the largest power of two smaller than `n`

The tree of an anchor has one record for every `seq` from `fromSeq` to `toSeq`, in order. An empty range is not allowed. The two prefixes stop a node from being passed off as a record.

## 5. Anchor header

The canonical JSON of an object with exactly these members:

| Member               | JSON type      | Value                                                    |
| :------------------- | :------------- | :------------------------------------------------------- |
| `domain`             | string         | `daric.ledger.anchor`                                    |
| `schemeVersion`      | number         | `1`                                                      |
| `hashAlgorithm`      | string         | section 7                                                |
| `signatureAlgorithm` | string         | section 7                                                |
| `keyId`              | string         | which pinned key signed                                  |
| `organizationId`     | string         | lowercase UUID                                           |
| `ledgerId`           | string         | lowercase UUID                                           |
| `fromSeq`            | string         | first `seq` covered, decimal                             |
| `toSeq`              | string         | last `seq` covered, decimal                              |
| `signedAt`           | string         | the signer's clock when it signed, format of `createdAt` |
| `previousDigest`     | string or null | digest of the previous anchor, lowercase hex             |
| `root`               | string         | Merkle root, lowercase hex                               |

- **digest** = `H(header)`. It names the anchor, the next anchor links to it, and it is what gets published outside.
- **signature** = `Sign(private key, header)`. The header bytes are signed directly (pure ML-DSA, empty context string), not the digest, so the signature does not depend on `H`.

A header starts with `{` (`0x7B`), so it can never be read as a leaf (`0x00`) or a node (`0x01`).

### Stored in PostgreSQL

A row of `ledger_audit_anchors` holds one signed anchor. Each header member except `domain` comes from a column:

| Member               | Column                   |
| :------------------- | :----------------------- |
| `schemeVersion`      | `scheme_version`         |
| `hashAlgorithm`      | `hash_algorithm`         |
| `signatureAlgorithm` | `signature_algorithm`    |
| `keyId`              | `key_id`                 |
| `organizationId`     | `organization_id`        |
| `ledgerId`           | `ledger_id`              |
| `fromSeq`            | `from_log_seq`           |
| `toSeq`              | `to_log_seq`             |
| `signedAt`           | `signed_at`              |
| `previousDigest`     | `previous_anchor_digest` |
| `root`               | `root_hash`              |

`signature` holds the signature. `anchor_digest` holds the digest, so that the next anchor can be checked against it and it can be published; it is not part of the header, and a reader MUST compute it again instead of believing it.

`signed_at` is written and read as text, like `created_at` of a journal entry (section 3):

```sql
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
```

A `NULL` `signed_at` is an error.

## 6. Chain

- The first anchor of a ledger has `fromSeq` 1 and `previousDigest` null.
- Every other anchor has the same `organizationId` and `ledgerId` as the previous one, `fromSeq` = previous `toSeq` + 1, and `previousDigest` = digest of the previous header, computed with the hash algorithm **of the previous header**.

## 7. Algorithms

| Name        | Meaning                                                                         |
| :---------- | :------------------------------------------------------------------------------ |
| `sha-256`   | SHA-256 (FIPS 180-4), 32-byte digest                                            |
| `ml-dsa-65` | ML-DSA-65 (FIPS 204), pure variant, 3309-byte signature, public key as SPKI PEM |

Every header names its own algorithms, so a chain can move to new ones while old anchors stay verifiable. An implementation MUST keep every algorithm that a stored anchor uses. A digest is 32 to 64 bytes.

## 8. Pinned key file

The public keys a reader trusts come from this file, shipped with the program. They MUST NOT come from the database.

```json
{
  "version": 1,
  "keys": [
    {
      "keyId": "anchor-2026-01",
      "algorithm": "ml-dsa-65",
      "publicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n",
      "validFrom": "2026-01-01T00:00:00.000000Z",
      "validUntil": null,
      "revokedAt": null
    }
  ]
}
```

Every member is required and an unknown member is an error, so a misspelt `revokedAt` cannot be ignored. `keyId` is unique and matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`. `publicKey` MUST be exactly one `PUBLIC KEY` PEM block, with nothing else but white space around it, so private key material cannot ride along. Times have the format of `createdAt`, and `validUntil`, when set, is after `validFrom`.

A signature is checked in this order:

1. Find the key by `keyId`.
2. The key's `algorithm` MUST equal the header's `signatureAlgorithm`, so signed data never chooses how a key is used.
3. Verify the signature over the header bytes.
4. A key with `revokedAt` set is rejected whatever `signedAt` says: whoever stole it can write any `signedAt`.
5. `signedAt` MUST be at or after `validFrom` and, when set, before `validUntil`.

## 9. Changing the scheme

A new `schemeVersion` is needed to change canonicalization, the members of the record or of the header, or the tree.

It is not needed for new log types, new members **inside** `payload` (the whole payload is hashed), new algorithms or new keys. Data recorded later, such as who made a change, therefore goes into `payload`.

## 10. Vectors

| File                  | Checks                                                              |
| :-------------------- | :------------------------------------------------------------------ |
| `canonical-json.json` | RFC 8785 examples                                                   |
| `log-record.json`     | records built from database text, their leaf hashes, rejected input |
| `merkle.json`         | the Certificate Transparency reference trees                        |
| `anchor-chain.json`   | header bytes and digests of a two-anchor chain                      |
| `signed-anchor.json`  | a pinned key file and a signature that MUST stay valid              |
