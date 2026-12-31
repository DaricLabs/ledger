import { DomainError } from '@ledger/domain';

/**
 * The signer answered with a signed anchor, and it was not stored. The signer's
 * audit log has a line for that signature, and the digest is what explains it.
 */
export abstract class UnstoredSignatureError extends DomainError {
  constructor(
    message: string,
    /** Hex, as in the signer's audit log. `null` if this worker cannot compute it. */
    readonly digest: string | null,
    options?: ErrorOptions,
  ) {
    super(digest === null ? message : `${message}, digest ${digest}`, options);
  }
}
