import type { PinnedKeyRing } from '@ledger/anchoring';
import { SigningKeyNotActiveError } from '../errors/signing-key-not-active.error.js';

/**
 * A signature made outside the key's validity is rejected by every reader, and
 * anchors can never be removed. So it must not be made at all.
 *
 * @throws {SigningKeyNotActiveError}
 */
export function assertKeyMaySign(keys: PinnedKeyRing, keyId: string, time: string): void {
  const status = keys.find(keyId)?.statusAt(time) ?? 'UNKNOWN';
  if (status !== 'ACTIVE') {
    throw new SigningKeyNotActiveError(keyId, status);
  }
}
