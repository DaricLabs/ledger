import { UnstoredSignatureError } from './unstored-signature.error.js';

/** A signed anchor passed every check and saving it failed. */
export class AnchorNotStoredError extends UnstoredSignatureError {
  readonly code = 'ANCHOR_NOT_STORED';

  constructor(digest: string, options: ErrorOptions) {
    super('A signed anchor could not be stored', digest, options);
  }
}
