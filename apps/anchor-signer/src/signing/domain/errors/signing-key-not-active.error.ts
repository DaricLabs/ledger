import type { PinnedKeyStatus } from '@ledger/anchoring';
import { DomainError } from '@ledger/domain';

/** The signer's own key is not allowed to sign at this time. */
export class SigningKeyNotActiveError extends DomainError {
  readonly code = 'SIGNING_KEY_NOT_ACTIVE';

  constructor(keyId: string, status: Exclude<PinnedKeyStatus, 'ACTIVE'> | 'UNKNOWN') {
    super(`Key "${keyId}" may not sign: ${status}`);
  }
}
