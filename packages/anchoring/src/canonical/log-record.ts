import { CanonicalizationError } from '../errors/canonicalization.error.js';
import { canonicalizeJson, isPlainObject } from './canonical-json.js';
import { isUtcTimestamp, MAX_SEQ, UUID_PATTERN } from './formats.js';

/** One row of `ledger_logs`, with every value read from the database as text. */
export interface ILogRecord {
  /** `seq::text` */
  readonly seq: string;
  readonly type: string;
  /** `transaction_id::text` */
  readonly transactionId: string | null;
  /** UTC with microseconds, made by the SQL in `specs/anchoring/spec.md`. */
  readonly createdAt: string;
  /** `payload::text`. Text, so numbers can be checked before anything rounds them. */
  readonly payloadJson: string;
}

const SEQ_PATTERN = /^[1-9]\d{0,18}$/;

/**
 * The bytes of a journal entry that go into the Merkle tree (scheme version 1).
 *
 * It is strict on purpose: the database is not trusted, and a value that could
 * be read in two ways must fail instead of being hashed.
 *
 * @throws {CanonicalizationError} If a field does not follow the format.
 */
export function encodeLogRecord(record: ILogRecord): Uint8Array {
  const { seq, type, transactionId, createdAt, payloadJson } = record;
  if (!SEQ_PATTERN.test(seq) || BigInt(seq) > MAX_SEQ) {
    throw new CanonicalizationError('seq must be a positive 64-bit integer in decimal');
  }
  if (type === '') {
    throw new CanonicalizationError('type must not be empty');
  }
  if (transactionId !== null && !UUID_PATTERN.test(transactionId)) {
    throw new CanonicalizationError('transactionId must be a lowercase UUID or null');
  }
  if (!isUtcTimestamp(createdAt)) {
    throw new CanonicalizationError('createdAt must be a UTC time with 6 fraction digits');
  }
  const payload = parsePayload(payloadJson);
  return new TextEncoder().encode(
    canonicalizeJson({ seq, type, transactionId, createdAt, payload }),
  );
}

function parsePayload(payloadJson: string): Record<string, unknown> {
  let payload: unknown;
  try {
    payload = JSON.parse(payloadJson, assertExactNumber);
  } catch (error) {
    if (error instanceof CanonicalizationError) {
      throw error;
    }
    // The parser's message quotes the input, which may hold client data.
    throw new CanonicalizationError('payload is not valid JSON');
  }
  if (!isPlainObject(payload)) {
    throw new CanonicalizationError('payload must be a JSON object');
  }
  return payload;
}

/**
 * A `JSON.parse` reviver. Parsing rounds `9007199254740993` or
 * `1.0000000000000000000001` without a word, so the number is compared with
 * its text in the source. Without that text (an old runtime) it fails closed.
 */
function assertExactNumber(_key: string, value: unknown, context?: { source: string }): unknown {
  if (
    typeof value === 'number' &&
    (!Number.isSafeInteger(value) || context?.source !== String(value))
  ) {
    throw new CanonicalizationError('A number in payload must be a plain safe integer');
  }
  return value;
}
