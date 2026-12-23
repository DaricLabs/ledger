import type { AlgorithmRegistry } from '../crypto/algorithm-registry.js';
import type { PinnedKeyStatus } from '../keys/pinned-key.vo.js';
import type { PinnedKeyRing } from '../keys/pinned-key-ring.js';
import type { AnchorHeader } from './anchor-header.vo.js';

export interface ISignedAnchor {
  readonly header: AnchorHeader;
  readonly signature: Uint8Array;
}

export type AnchorSignatureStatus =
  | 'VALID'
  | 'KEY_UNKNOWN'
  | 'ALGORITHM_MISMATCH'
  | 'SIGNATURE_INVALID'
  | 'KEY_NOT_YET_VALID'
  | 'KEY_EXPIRED'
  | 'KEY_REVOKED';

const STATUS_BY_KEY_STATUS: Record<PinnedKeyStatus, AnchorSignatureStatus> = {
  ACTIVE: 'VALID',
  NOT_YET_VALID: 'KEY_NOT_YET_VALID',
  EXPIRED: 'KEY_EXPIRED',
  REVOKED: 'KEY_REVOKED',
};

/**
 * Was this anchor signed by a key we trust, at a time that key was allowed to
 * sign? Only `VALID` means the header can be believed. The key statuses are
 * reported only for a signature that is otherwise correct.
 */
export function checkAnchorSignature(
  anchor: ISignedAnchor,
  keys: PinnedKeyRing,
  algorithms: AlgorithmRegistry,
): AnchorSignatureStatus {
  const { header, signature } = anchor;
  const key = keys.find(header.keyId);
  if (!key) {
    return 'KEY_UNKNOWN';
  }
  // The pinned key decides the algorithm, never the data being checked.
  if (key.algorithm !== header.signatureAlgorithm) {
    return 'ALGORITHM_MISMATCH';
  }
  const verifier = algorithms.signatureVerifier(key.algorithm);
  if (!verifier.verify(header.encode(), signature, key.publicKey)) {
    return 'SIGNATURE_INVALID';
  }
  return STATUS_BY_KEY_STATUS[key.statusAt(header.signedAt)];
}
