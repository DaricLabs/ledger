import {
  AnchorHeader,
  checkAnchorSignature,
  SignerSelfTestError,
  toUtcTimestamp,
  type AlgorithmRegistry,
  type ISignAnchorRequest,
  type ISignedAnchor,
  type ISigner,
  type PinnedKeyRing,
} from '@ledger/anchoring';
import { PreviousAnchorRefusedError } from '../../domain/errors/previous-anchor-refused.error.js';
import { assertKeyMaySign } from '../../domain/policies/assert-key-may-sign.policy.js';

/**
 * Signs the next anchor of a ledger. It keeps no state: the caller passes the
 * previous anchor, and it is believed only if its signature is one of ours.
 *
 * What this stops: a caller cannot make the signer link to an anchor that was
 * invented or changed, skip entries or choose the signing time.
 *
 * What it cannot stop: the signer sees a Merkle root, not the entries, and does
 * not remember what it signed. A caller can ask for two different next anchors
 * (a fork) or start a chain again. Verifiers and outside copies detect those.
 */
export class SignAnchorUseCase {
  constructor(
    private readonly signer: ISigner,
    private readonly keys: PinnedKeyRing,
    private readonly algorithms: AlgorithmRegistry,
    private readonly now: () => Date,
  ) {}

  /**
   * @throws {PreviousAnchorRefusedError}
   * @throws {SigningKeyNotActiveError}
   * @throws {BrokenAnchorChainError} If `previous` belongs to another ledger.
   * @throws {InvalidAnchorHeaderError}
   * @throws {UnsupportedAlgorithmError}
   */
  async execute(request: ISignAnchorRequest): Promise<ISignedAnchor> {
    const { previous } = request;
    if (previous) {
      const status = checkAnchorSignature(previous, this.keys, this.algorithms);
      if (status !== 'VALID') {
        throw new PreviousAnchorRefusedError(status);
      }
    }

    const signedAt = toUtcTimestamp(this.now());
    assertKeyMaySign(this.keys, this.signer.keyId, signedAt);

    const header = AnchorHeader.create(
      {
        previous: previous?.header ?? null,
        organizationId: request.organizationId,
        ledgerId: request.ledgerId,
        toSeq: request.toSeq,
        root: request.root,
        hashAlgorithm: request.hashAlgorithm,
        signatureAlgorithm: this.signer.algorithm,
        keyId: this.signer.keyId,
        signedAt,
      },
      this.algorithms,
    );
    const anchor = { header, signature: await this.signer.sign(header.encode()) };

    // A faulty signature would be stored for ever, so it is checked before it leaves.
    if (checkAnchorSignature(anchor, this.keys, this.algorithms) !== 'VALID') {
      throw new SignerSelfTestError(`Key "${this.signer.keyId}" made a signature that fails`);
    }
    return anchor;
  }
}
