import { DomainError } from '@ledger/domain';

/** The signer, or the link to it, did not work. No ledger is at fault. */
export class SignerUnavailableError extends DomainError {
  readonly code = 'SIGNER_UNAVAILABLE';
}
