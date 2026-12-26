import { canonicalizeJson } from '../canonical/canonical-json.js';
import {
  ALGORITHM_NAME_PATTERN,
  isUtcTimestamp,
  KEY_ID_PATTERN,
  MAX_SEQ,
  UUID_PATTERN,
} from '../canonical/formats.js';
import type { AlgorithmRegistry } from '../crypto/algorithm-registry.js';
import { BrokenAnchorChainError } from '../errors/broken-anchor-chain.error.js';
import { InvalidAnchorHeaderError } from '../errors/invalid-anchor-header.error.js';

export const ANCHOR_DOMAIN = 'daric.ledger.anchor';
export const SCHEME_VERSION = 1;

export interface IAnchorHeaderFields {
  readonly schemeVersion: number;
  readonly hashAlgorithm: string;
  readonly signatureAlgorithm: string;
  readonly keyId: string;
  readonly organizationId: string;
  readonly ledgerId: string;
  readonly fromSeq: bigint;
  readonly toSeq: bigint;
  readonly signedAt: string;
  readonly previousDigest: Uint8Array | null;
  readonly root: Uint8Array;
}

/** What the caller chooses for a new anchor. The rest follows from `previous`. */
export interface INewAnchorHeader {
  /** The newest anchor of the ledger, or `null` to make the first one. */
  readonly previous: AnchorHeader | null;
  readonly organizationId: string;
  readonly ledgerId: string;
  readonly toSeq: bigint;
  readonly root: Uint8Array;
  readonly hashAlgorithm: string;
  readonly signatureAlgorithm: string;
  readonly keyId: string;
  readonly signedAt: string;
}

/**
 * Everything an anchor says, and exactly what gets signed. Immutable.
 *
 * Make a new one with `create`, which links it to the previous anchor, so it
 * cannot skip or repeat an entry. Load a stored one with `reconstitute`.
 */
export class AnchorHeader {
  private constructor(private readonly fields: IAnchorHeaderFields) {}

  /**
   * @throws {BrokenAnchorChainError} If `previous` belongs to another ledger.
   * @throws {InvalidAnchorHeaderError} If a field is malformed, for example
   * `toSeq` is before the first entry that is not anchored yet.
   * @throws {UnsupportedAlgorithmError}
   */
  static create(input: INewAnchorHeader, algorithms: AlgorithmRegistry): AnchorHeader {
    const { previous } = input;
    // Fail now, not on the day someone tries to verify.
    algorithms.hasher(input.hashAlgorithm);
    algorithms.signatureVerifier(input.signatureAlgorithm);

    const header = AnchorHeader.reconstitute({
      schemeVersion: SCHEME_VERSION,
      hashAlgorithm: input.hashAlgorithm,
      signatureAlgorithm: input.signatureAlgorithm,
      keyId: input.keyId,
      organizationId: input.organizationId,
      ledgerId: input.ledgerId,
      fromSeq: previous ? previous.toSeq + 1n : 1n,
      toSeq: input.toSeq,
      signedAt: input.signedAt,
      previousDigest: previous ? previous.digest(algorithms) : null,
      root: input.root,
    });
    header.assertContinues(previous, algorithms);
    // A root of another length was not made with this hash algorithm, and
    // nothing could ever verify it.
    if (input.root.length !== header.digest(algorithms).length) {
      throw new InvalidAnchorHeaderError('Invalid anchor header field: root');
    }
    return header;
  }

  /**
   * Loads a header from stored fields. Unlike most `reconstitute` methods it
   * checks them, because storage is exactly what anchoring does not trust.
   *
   * @throws {InvalidAnchorHeaderError}
   */
  static reconstitute(fields: IAnchorHeaderFields): AnchorHeader {
    assertValid(fields);
    return new AnchorHeader({
      schemeVersion: fields.schemeVersion,
      hashAlgorithm: fields.hashAlgorithm,
      signatureAlgorithm: fields.signatureAlgorithm,
      keyId: fields.keyId,
      organizationId: fields.organizationId,
      ledgerId: fields.ledgerId,
      fromSeq: fields.fromSeq,
      toSeq: fields.toSeq,
      signedAt: fields.signedAt,
      previousDigest: fields.previousDigest && Uint8Array.from(fields.previousDigest),
      root: Uint8Array.from(fields.root),
    });
  }

  get schemeVersion(): number {
    return this.fields.schemeVersion;
  }

  get hashAlgorithm(): string {
    return this.fields.hashAlgorithm;
  }

  get signatureAlgorithm(): string {
    return this.fields.signatureAlgorithm;
  }

  get keyId(): string {
    return this.fields.keyId;
  }

  get organizationId(): string {
    return this.fields.organizationId;
  }

  get ledgerId(): string {
    return this.fields.ledgerId;
  }

  get fromSeq(): bigint {
    return this.fields.fromSeq;
  }

  get toSeq(): bigint {
    return this.fields.toSeq;
  }

  get signedAt(): string {
    return this.fields.signedAt;
  }

  /** A copy: changing it does not change the header. */
  get previousDigest(): Uint8Array | null {
    return this.fields.previousDigest && Uint8Array.from(this.fields.previousDigest);
  }

  /** A copy: changing it does not change the header. */
  get root(): Uint8Array {
    return Uint8Array.from(this.fields.root);
  }

  /** The canonical bytes. These are signed, and their hash is the digest. */
  encode(): Uint8Array {
    const { previousDigest, root, fromSeq, toSeq, ...rest } = this.fields;
    return new TextEncoder().encode(
      canonicalizeJson({
        ...rest,
        domain: ANCHOR_DOMAIN,
        fromSeq: fromSeq.toString(),
        toSeq: toSeq.toString(),
        previousDigest: previousDigest && toHex(previousDigest),
        root: toHex(root),
      }),
    );
  }

  /** Names this anchor: the next one links to it, and it is published outside. */
  digest(algorithms: AlgorithmRegistry): Uint8Array {
    return algorithms.hasher(this.hashAlgorithm).hash(this.encode());
  }

  /**
   * Checks the link to the anchor before this one (`null`: this is the first).
   *
   * @throws {BrokenAnchorChainError}
   */
  assertContinues(previous: AnchorHeader | null, algorithms: AlgorithmRegistry): void {
    if (previous === null) {
      if (this.fromSeq !== 1n) {
        throw new BrokenAnchorChainError('The first anchor of a ledger must start at seq 1');
      }
      return;
    }
    if (this.organizationId !== previous.organizationId || this.ledgerId !== previous.ledgerId) {
      throw new BrokenAnchorChainError('The previous anchor belongs to another ledger');
    }
    if (this.fromSeq !== previous.toSeq + 1n) {
      throw new BrokenAnchorChainError('The anchor does not start right after the previous one');
    }
    // Hashed with the previous anchor's own algorithm, so algorithms can change.
    const expected = previous.digest(algorithms);
    if (!this.fields.previousDigest || toHex(this.fields.previousDigest) !== toHex(expected)) {
      throw new BrokenAnchorChainError('The anchor does not link to the previous digest');
    }
  }
}

function assertValid(fields: IAnchorHeaderFields): void {
  const rules: [field: string, holds: boolean][] = [
    ['schemeVersion', fields.schemeVersion === SCHEME_VERSION],
    ['hashAlgorithm', ALGORITHM_NAME_PATTERN.test(fields.hashAlgorithm)],
    ['signatureAlgorithm', ALGORITHM_NAME_PATTERN.test(fields.signatureAlgorithm)],
    ['keyId', KEY_ID_PATTERN.test(fields.keyId)],
    ['organizationId', UUID_PATTERN.test(fields.organizationId)],
    ['ledgerId', UUID_PATTERN.test(fields.ledgerId)],
    ['fromSeq', fields.fromSeq >= 1n],
    ['toSeq', fields.toSeq >= fields.fromSeq && fields.toSeq <= MAX_SEQ],
    ['signedAt', isUtcTimestamp(fields.signedAt)],
    // Only the first anchor of a ledger has no previous digest.
    ['previousDigest', (fields.previousDigest === null) === (fields.fromSeq === 1n)],
    ['previousDigest', fields.previousDigest === null || isDigest(fields.previousDigest)],
    ['root', isDigest(fields.root)],
  ];
  const broken = rules.find(([, holds]) => !holds);
  if (broken) {
    throw new InvalidAnchorHeaderError(`Invalid anchor header field: ${broken[0]}`);
  }
}

/** Nothing shorter than 256 bits: a short digest would be weak. */
function isDigest(bytes: Uint8Array): boolean {
  return bytes.length >= 32 && bytes.length <= 64;
}

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}
