# @ledger/anchoring

The writing side of audit anchoring: canonical form, Merkle tree, anchor header, signing ports and the pinned key file. The anchor worker and the anchor signer use it.

The rules live in [`specs/anchoring/spec.md`](../../specs/anchoring/spec.md). Change the spec and its vectors first, then the code.

| Folder      | What is inside                                                  |
| :---------- | :-------------------------------------------------------------- |
| `canonical` | RFC 8785 JSON, the hashed form of a journal entry, text formats |
| `merkle`    | RFC 6962 Merkle tree                                            |
| `anchor`    | the anchor header, its chain rules, the signature check         |
| `crypto`    | hasher, signer and verifier ports with SHA-256 and ML-DSA-65    |
| `keys`      | the pinned public key file                                      |
| `protocol`  | the messages between the anchor worker and the signer           |
| `testing`   | second algorithms and helpers for tests, never built into dist  |

## Rules

1. **No third-party runtime dependency.** The signer holds the private key and loads this package.
2. **The verifier must not import it.** It has its own code, so a bug here cannot hide itself. The shared vectors keep the two in step.
3. **Node.js 24.6 or newer, built with OpenSSL 3.5 or newer**, for ML-DSA.
