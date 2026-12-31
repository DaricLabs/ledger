import { DomainError } from '@ledger/domain';

/** The signer answered with an anchor that the worker will not store. */
export class SignedAnchorRejectedError extends DomainError {
  readonly code = 'SIGNED_ANCHOR_REJECTED';
}
