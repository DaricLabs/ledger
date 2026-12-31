import {
  checkAnchorSignature,
  type AlgorithmRegistry,
  type ISignAnchorRequest,
  type ISignedAnchor,
  type PinnedKeyRing,
} from '@ledger/anchoring';
import { SignedAnchorRejectedError } from '../errors/signed-anchor-rejected.error.js';

/**
 * Anchors can never be changed or removed, so a wrong one blocks its ledger for
 * ever. Before one is stored, this checks that the signer signed what it was
 * asked to, linked it correctly, and used a key that readers will accept.
 *
 * @throws {SignedAnchorRejectedError}
 */
export function assertSignedAsAsked(
  request: ISignAnchorRequest,
  anchor: ISignedAnchor,
  keys: PinnedKeyRing,
  algorithms: AlgorithmRegistry,
): void {
  const { header } = anchor;
  const changed = [
    ['organizationId', header.organizationId !== request.organizationId],
    ['ledgerId', header.ledgerId !== request.ledgerId],
    ['toSeq', header.toSeq !== request.toSeq],
    ['root', !Buffer.from(header.root).equals(request.root)],
    ['hashAlgorithm', header.hashAlgorithm !== request.hashAlgorithm],
  ].find(([, differs]) => differs);
  if (changed) {
    throw new SignedAnchorRejectedError(`The signer changed ${String(changed[0])}`);
  }

  try {
    header.assertContinues(request.previous?.header ?? null, algorithms);
  } catch (error) {
    throw new SignedAnchorRejectedError('The signed anchor does not follow the previous one', {
      cause: error,
    });
  }

  // Also catches a key that is missing from this worker's pinned key file.
  const status = checkAnchorSignature(anchor, keys, algorithms);
  if (status !== 'VALID') {
    throw new SignedAnchorRejectedError(
      `The signature of key "${header.keyId}" is not accepted: ${status}`,
    );
  }
}
