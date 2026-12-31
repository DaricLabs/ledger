import { AnchorBlockedError } from './anchor-blocked.error.js';

/** The signer understood the request and will not sign it. */
export class SignerRefusedError extends AnchorBlockedError {
  readonly code = 'SIGNER_REFUSED';

  constructor(
    readonly signerCode: string,
    reason: string,
  ) {
    super(`The signer refused to sign (${signerCode}): ${reason}`);
  }
}
