import { AnchoringError } from './anchoring.error.js';

/** A message between the anchor worker and the signer is malformed. */
export class InvalidSignerMessageError extends AnchoringError {
  readonly code = 'INVALID_SIGNER_MESSAGE';
}
