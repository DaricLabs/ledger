import {
  checkAnchorSignature,
  type AlgorithmRegistry,
  type PinnedKeyRing,
} from '@ledger/anchoring';
import { PreviousAnchorUntrustedError } from '../errors/previous-anchor-untrusted.error.js';
import type { IStoredAnchor } from '../types/stored-anchor.type.js';

/**
 * The newest anchor comes from the database, which anchoring does not trust.
 * The signer checks its signature too; checking here first means a forged or
 * revoked anchor never reaches it. The stored digest is checked because the
 * database links the next anchor to that column.
 *
 * @throws {PreviousAnchorUntrustedError}
 * @throws {UnsupportedAlgorithmError}
 */
export function assertPreviousAnchorTrusted(
  previous: IStoredAnchor,
  keys: PinnedKeyRing,
  algorithms: AlgorithmRegistry,
): void {
  if (!Buffer.from(previous.header.digest(algorithms)).equals(previous.digest)) {
    throw new PreviousAnchorUntrustedError('DIGEST_MISMATCH');
  }
  const status = checkAnchorSignature(previous, keys, algorithms);
  if (status !== 'VALID') {
    throw new PreviousAnchorUntrustedError(status);
  }
}
