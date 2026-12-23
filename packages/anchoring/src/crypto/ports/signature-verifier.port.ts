/** Checks signatures of one algorithm. Public keys are SPKI PEM texts. */
export interface ISignatureVerifier {
  readonly algorithm: string;

  /** @throws {InvalidPinnedKeysError} If this is not a public key of the algorithm. */
  assertPublicKey(publicKeyPem: string): void;

  /**
   * `false` for a wrong or malformed signature.
   *
   * @throws {InvalidPinnedKeysError} If the public key itself is not usable.
   */
  verify(message: Uint8Array, signature: Uint8Array, publicKeyPem: string): boolean;
}
