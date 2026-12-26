/**
 * The messages between the anchor worker (client) and the anchor signer
 * (server), as JSON. Both sides use this file, so they cannot drift apart.
 *
 * Parsing is strict: the exact members, the exact types, one way to write each
 * value. A header that parses has also passed `AnchorHeader.reconstitute`, but
 * it is NOT trusted until its signature has been checked.
 */
import { AnchorHeader } from '../anchor/anchor-header.vo.js';
import type { ISignedAnchor } from '../anchor/check-anchor-signature.js';
import { hasExactMembers } from '../canonical/json-members.js';
import { InvalidSignerMessageError } from '../errors/invalid-signer-message.error.js';

export const SIGN_ANCHOR_PATH = '/v1/anchors/sign';

/** Room for the biggest signature the database accepts (64 KiB), in base64. */
export const MAX_SIGNER_MESSAGE_BYTES = 128 * 1024;

/**
 * What the worker asks for. The signer derives `fromSeq` and `previousDigest`
 * from `previous`, and chooses `signedAt` and the key itself.
 */
export interface ISignAnchorRequest {
  readonly organizationId: string;
  readonly ledgerId: string;
  readonly toSeq: bigint;
  /** Merkle root of the new entries, made with `hashAlgorithm`. */
  readonly root: Uint8Array;
  readonly hashAlgorithm: string;
  /** The newest anchor of the ledger, or `null` to make the first one. */
  readonly previous: ISignedAnchor | null;
}

const REQUEST_MEMBERS = [
  'organizationId',
  'ledgerId',
  'toSeq',
  'root',
  'hashAlgorithm',
  'previous',
] as const;

const ANCHOR_MEMBERS = ['header', 'signature'] as const;

const HEADER_MEMBERS = [
  'schemeVersion',
  'hashAlgorithm',
  'signatureAlgorithm',
  'keyId',
  'organizationId',
  'ledgerId',
  'fromSeq',
  'toSeq',
  'signedAt',
  'previousDigest',
  'root',
] as const;

const SEQ_PATTERN = /^[1-9]\d{0,18}$/;

export function encodeSignAnchorRequest(request: ISignAnchorRequest): string {
  const { organizationId, ledgerId, toSeq, root, hashAlgorithm, previous } = request;
  return JSON.stringify({
    organizationId,
    ledgerId,
    toSeq: toSeq.toString(),
    root: toHex(root),
    hashAlgorithm,
    previous: previous && toAnchorMessage(previous),
  });
}

/**
 * @throws {InvalidSignerMessageError}
 * @throws {InvalidAnchorHeaderError} If the previous header has a bad value.
 */
export function parseSignAnchorRequest(text: string): ISignAnchorRequest {
  const message = readObject(parseJson(text), REQUEST_MEMBERS, 'request');
  return {
    organizationId: readText(message.organizationId, 'organizationId'),
    ledgerId: readText(message.ledgerId, 'ledgerId'),
    toSeq: readSeq(message.toSeq, 'toSeq'),
    root: readHex(message.root, 'root'),
    hashAlgorithm: readText(message.hashAlgorithm, 'hashAlgorithm'),
    previous: message.previous === null ? null : readAnchor(message.previous),
  };
}

export function encodeSignedAnchor(anchor: ISignedAnchor): string {
  return JSON.stringify(toAnchorMessage(anchor));
}

/**
 * @throws {InvalidSignerMessageError}
 * @throws {InvalidAnchorHeaderError}
 */
export function parseSignedAnchor(text: string): ISignedAnchor {
  return readAnchor(parseJson(text));
}

function toAnchorMessage({ header, signature }: ISignedAnchor): object {
  const { previousDigest } = header;
  return {
    header: {
      schemeVersion: header.schemeVersion,
      hashAlgorithm: header.hashAlgorithm,
      signatureAlgorithm: header.signatureAlgorithm,
      keyId: header.keyId,
      organizationId: header.organizationId,
      ledgerId: header.ledgerId,
      fromSeq: header.fromSeq.toString(),
      toSeq: header.toSeq.toString(),
      signedAt: header.signedAt,
      previousDigest: previousDigest && toHex(previousDigest),
      root: toHex(header.root),
    },
    signature: Buffer.from(signature).toString('base64'),
  };
}

function readAnchor(value: unknown): ISignedAnchor {
  const anchor = readObject(value, ANCHOR_MEMBERS, 'anchor');
  const header = readObject(anchor.header, HEADER_MEMBERS, 'header');
  const { schemeVersion, previousDigest } = header;
  if (typeof schemeVersion !== 'number') {
    throw invalid('schemeVersion');
  }
  // Every text is type-checked here: a pattern test would turn `["sha-256"]` into a match.
  return {
    header: AnchorHeader.reconstitute({
      schemeVersion,
      hashAlgorithm: readText(header.hashAlgorithm, 'hashAlgorithm'),
      signatureAlgorithm: readText(header.signatureAlgorithm, 'signatureAlgorithm'),
      keyId: readText(header.keyId, 'keyId'),
      organizationId: readText(header.organizationId, 'organizationId'),
      ledgerId: readText(header.ledgerId, 'ledgerId'),
      fromSeq: readSeq(header.fromSeq, 'fromSeq'),
      toSeq: readSeq(header.toSeq, 'toSeq'),
      signedAt: readText(header.signedAt, 'signedAt'),
      previousDigest: previousDigest === null ? null : readHex(previousDigest, 'previousDigest'),
      root: readHex(header.root, 'root'),
    }),
    signature: readBytes(anchor.signature, 'base64', 'signature'),
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // The parser's message quotes the input, so it is not passed on.
    throw new InvalidSignerMessageError('The message is not valid JSON');
  }
}

function readObject<Name extends string>(
  value: unknown,
  names: readonly Name[],
  what: string,
): Record<Name, unknown> {
  if (!hasExactMembers(value, names)) {
    throw new InvalidSignerMessageError(`The ${what} must have exactly: ${names.join(', ')}`);
  }
  return value;
}

function readText(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw invalid(field);
  }
  return value;
}

function readSeq(value: unknown, field: string): bigint {
  const text = readText(value, field);
  if (!SEQ_PATTERN.test(text)) {
    throw invalid(field);
  }
  return BigInt(text);
}

function readHex(value: unknown, field: string): Uint8Array {
  return readBytes(value, 'hex', field);
}

/**
 * `Buffer.from` skips or cuts off what it cannot read, so the bytes are written
 * back and compared: only the one exact spelling is accepted.
 */
function readBytes(value: unknown, encoding: 'hex' | 'base64', field: string): Uint8Array {
  const text = readText(value, field);
  const bytes = Buffer.from(text, encoding);
  if (bytes.length === 0 || bytes.toString(encoding) !== text) {
    throw invalid(field);
  }
  return Uint8Array.from(bytes);
}

function invalid(field: string): InvalidSignerMessageError {
  return new InvalidSignerMessageError(`Invalid field: ${field}`);
}

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}
