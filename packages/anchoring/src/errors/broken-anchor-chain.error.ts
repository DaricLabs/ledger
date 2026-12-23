import { AnchoringError } from './anchoring.error.js';

/** An anchor does not continue the anchor before it. */
export class BrokenAnchorChainError extends AnchoringError {
  readonly code = 'BROKEN_ANCHOR_CHAIN';
}
