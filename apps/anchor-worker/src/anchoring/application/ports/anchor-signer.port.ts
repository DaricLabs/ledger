import type { ISignAnchorRequest, ISignedAnchor } from '@ledger/anchoring';

/**
 * Asks the process that holds the private key for the next anchor. The answer
 * is not trusted before it has been checked.
 */
export interface IAnchorSigner {
  /**
   * @param signal Gives up the request. The signer may still have signed it.
   * @throws {SignerRefusedError} If the signer will not sign this ledger's request.
   * @throws {SignerUnavailableError} If there is no usable answer.
   */
  sign(request: ISignAnchorRequest, signal: AbortSignal): Promise<ISignedAnchor>;
}

/** Nest DI token for {@link IAnchorSigner}. */
export const ANCHOR_SIGNER = Symbol('ANCHOR_SIGNER');
