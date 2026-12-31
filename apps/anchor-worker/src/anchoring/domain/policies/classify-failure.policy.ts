import { AnchoringError } from '@ledger/anchoring';
import { AnchorBlockedError } from '../errors/anchor-blocked.error.js';
import { SignedAnchorRejectedError } from '../errors/signed-anchor-rejected.error.js';
import { SignerUnavailableError } from '../errors/signer-unavailable.error.js';

/**
 * - `blocked`: the data of this ledger is the problem. Someone has to look.
 * - `signer`: the signer or its answer is the problem, whatever the ledger.
 * - `internal`: anything else, such as the database. It may pass.
 */
export type FailureReason = 'blocked' | 'signer' | 'internal';

export function classifyFailure(error: unknown): FailureReason {
  if (error instanceof SignerUnavailableError || error instanceof SignedAnchorRejectedError) {
    return 'signer';
  }
  // The errors of the anchoring package are about a journal entry or a stored
  // anchor that cannot be encoded.
  if (error instanceof AnchorBlockedError || error instanceof AnchoringError) {
    return 'blocked';
  }
  return 'internal';
}
