import type { AnchorSignatureStatus } from '@ledger/anchoring';
import { DomainError } from '@ledger/domain';

/** The signer does not continue a chain from an anchor it cannot believe. */
export class PreviousAnchorRefusedError extends DomainError {
  readonly code = 'PREVIOUS_ANCHOR_REFUSED';

  constructor(readonly status: Exclude<AnchorSignatureStatus, 'VALID'>) {
    super(`The previous anchor does not verify: ${status}`);
  }
}
