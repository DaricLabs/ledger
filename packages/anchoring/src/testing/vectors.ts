import { readFileSync } from 'node:fs';
import type { IAnchorHeaderFields } from '../anchor/anchor-header.vo.js';

/** Reads one of the shared test vectors in `specs/anchoring/vectors`. */
export function readVector<T>(name: string): T {
  const url = new URL(`../../../../specs/anchoring/vectors/${name}`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as T;
}

/** A header as the vectors write it: sequences and digests are texts. */
export interface IHeaderVector extends Omit<
  IAnchorHeaderFields,
  'fromSeq' | 'toSeq' | 'previousDigest' | 'root'
> {
  fromSeq: string;
  toSeq: string;
  previousDigest: string | null;
  root: string;
}

export function toHeaderFields(header: IHeaderVector): IAnchorHeaderFields {
  return {
    ...header,
    fromSeq: BigInt(header.fromSeq),
    toSeq: BigInt(header.toSeq),
    previousDigest: header.previousDigest === null ? null : fromHex(header.previousDigest),
    root: fromHex(header.root),
  };
}

export function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}
