import { DomainError } from '@ledger/domain';

/** Status of each error that the caller can understand and log. */
const STATUS_BY_CODE: Record<string, number> = {
  INVALID_SIGNER_MESSAGE: 400,
  INVALID_ANCHOR_HEADER: 422,
  BROKEN_ANCHOR_CHAIN: 422,
  UNSUPPORTED_ALGORITHM: 422,
  PREVIOUS_ANCHOR_REFUSED: 422,
  SIGNING_KEY_NOT_ACTIVE: 503,
};

export interface ISigningErrorResponse {
  readonly status: number;
  readonly errorCode: string;
  readonly errorMessage: string;
}

/** Anything unexpected is a plain 500: its details stay in the log. */
export function toSigningErrorResponse(error: unknown): ISigningErrorResponse {
  // Errors of the anchoring package are domain errors too.
  if (error instanceof DomainError) {
    const status = STATUS_BY_CODE[error.code];
    if (status !== undefined) {
      return { status, errorCode: error.code, errorMessage: error.message };
    }
  }
  return { status: 500, errorCode: 'INTERNAL', errorMessage: 'Internal server error' };
}
