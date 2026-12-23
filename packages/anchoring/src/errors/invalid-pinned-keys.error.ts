import { AnchoringError } from './anchoring.error.js';

/** The pinned key file, or a public key in it, is not valid. */
export class InvalidPinnedKeysError extends AnchoringError {
  readonly code = 'INVALID_PINNED_KEYS';
}
