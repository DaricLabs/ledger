import type { AnchorSignatureStatus } from '@ledger/anchoring';
import { AnchorBlockedError } from './anchor-blocked.error.js';

export type PreviousAnchorProblem = 'DIGEST_MISMATCH' | Exclude<AnchorSignatureStatus, 'VALID'>;

/** The newest stored anchor of a ledger does not check out, so nothing may follow it. */
export class PreviousAnchorUntrustedError extends AnchorBlockedError {
  readonly code = 'PREVIOUS_ANCHOR_UNTRUSTED';

  constructor(readonly problem: PreviousAnchorProblem) {
    super(`The newest stored anchor cannot be continued: ${problem}`);
  }
}
