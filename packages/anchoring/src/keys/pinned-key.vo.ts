import { ALGORITHM_NAME_PATTERN, isUtcTimestamp, KEY_ID_PATTERN } from '../canonical/formats.js';
import { InvalidPinnedKeysError } from '../errors/invalid-pinned-keys.error.js';
import { readMembers } from './json-members.js';

export type PinnedKeyStatus = 'ACTIVE' | 'NOT_YET_VALID' | 'EXPIRED' | 'REVOKED';

interface IPinnedKeyFields {
  readonly keyId: string;
  readonly algorithm: string;
  readonly publicKey: string;
  readonly validFrom: string;
  readonly validUntil: string | null;
  readonly revokedAt: string | null;
}

/** One public key that readers trust, and when it was allowed to sign. */
export class PinnedKey {
  private constructor(private readonly fields: IPinnedKeyFields) {}

  /** @throws {InvalidPinnedKeysError} If the entry of the key file is malformed. */
  static reconstitute(entry: unknown): PinnedKey {
    const { keyId, algorithm, publicKey, validFrom, validUntil, revokedAt } = readMembers(
      entry,
      ['keyId', 'algorithm', 'publicKey', 'validFrom', 'validUntil', 'revokedAt'],
      'A pinned key',
    );
    if (typeof keyId !== 'string' || !KEY_ID_PATTERN.test(keyId)) {
      throw new InvalidPinnedKeysError('A pinned key has a wrong keyId');
    }
    const invalid = (field: string): InvalidPinnedKeysError =>
      new InvalidPinnedKeysError(`Pinned key "${keyId}" has a wrong ${field}`);

    if (typeof algorithm !== 'string' || !ALGORITHM_NAME_PATTERN.test(algorithm)) {
      throw invalid('algorithm');
    }
    if (typeof publicKey !== 'string') {
      throw invalid('publicKey');
    }
    if (!isUtcTimestamp(validFrom)) {
      throw invalid('validFrom');
    }
    if (validUntil !== null && (!isUtcTimestamp(validUntil) || validUntil <= validFrom)) {
      throw invalid('validUntil');
    }
    if (revokedAt !== null && !isUtcTimestamp(revokedAt)) {
      throw invalid('revokedAt');
    }
    return new PinnedKey({ keyId, algorithm, publicKey, validFrom, validUntil, revokedAt });
  }

  get keyId(): string {
    return this.fields.keyId;
  }

  get algorithm(): string {
    return this.fields.algorithm;
  }

  /** SPKI PEM. */
  get publicKey(): string {
    return this.fields.publicKey;
  }

  get validFrom(): string {
    return this.fields.validFrom;
  }

  get validUntil(): string | null {
    return this.fields.validUntil;
  }

  get revokedAt(): string | null {
    return this.fields.revokedAt;
  }

  /**
   * May a signature made at `time` be trusted? A revoked key is rejected for
   * every time, because whoever stole it can write any time.
   */
  statusAt(time: string): PinnedKeyStatus {
    const { validFrom, validUntil, revokedAt } = this.fields;
    if (revokedAt !== null) {
      return 'REVOKED';
    }
    // The fixed timestamp format sorts in time order.
    if (time < validFrom) {
      return 'NOT_YET_VALID';
    }
    if (validUntil !== null && time >= validUntil) {
      return 'EXPIRED';
    }
    return 'ACTIVE';
  }
}
