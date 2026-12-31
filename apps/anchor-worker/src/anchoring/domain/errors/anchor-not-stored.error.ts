import { DomainError } from '@ledger/domain';

/**
 * A signature was made and could not be saved. The signer has a record of it,
 * so the digest is kept here to explain that record.
 */
export class AnchorNotStoredError extends DomainError {
  readonly code = 'ANCHOR_NOT_STORED';

  constructor(
    readonly digest: string,
    options: ErrorOptions,
  ) {
    super(`A signed anchor could not be stored, digest ${digest}`, options);
  }
}
