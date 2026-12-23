import { AnchoringError } from './anchoring.error.js';

/** No implementation is registered for an algorithm name. */
export class UnsupportedAlgorithmError extends AnchoringError {
  readonly code = 'UNSUPPORTED_ALGORITHM';
}
