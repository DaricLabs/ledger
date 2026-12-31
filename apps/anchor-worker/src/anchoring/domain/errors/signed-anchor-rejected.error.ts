import { UnstoredSignatureError } from './unstored-signature.error.js';

/** The signer answered with an anchor that the worker will not store. */
export class SignedAnchorRejectedError extends UnstoredSignatureError {
  readonly code = 'SIGNED_ANCHOR_REJECTED';
}
