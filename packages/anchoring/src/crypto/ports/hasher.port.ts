export interface IHasher {
  /** Name written into anchor headers, for example `sha-256`. */
  readonly algorithm: string;

  /** Digest of the chunks, joined in order. 32 to 64 bytes. */
  hash(...chunks: Uint8Array[]): Uint8Array;
}
