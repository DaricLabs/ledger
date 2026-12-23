import { AnchoringError } from './anchoring.error.js';

/** A value has no canonical form. The message never contains the value itself. */
export class CanonicalizationError extends AnchoringError {
  readonly code = 'CANONICALIZATION_FAILED';
}
