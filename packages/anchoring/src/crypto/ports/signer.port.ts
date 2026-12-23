/**
 * Holds one private key and signs with it. Asynchronous, because the key may
 * live in another system (a KMS or an HSM) that never hands it out.
 */
export interface ISigner {
  /** Names the public key in the pinned key file. */
  readonly keyId: string;
  readonly algorithm: string;

  sign(message: Uint8Array): Promise<Uint8Array>;
}
