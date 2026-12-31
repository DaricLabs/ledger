import { Inject, Injectable } from '@nestjs/common';
import {
  AlgorithmRegistry,
  encodeLogRecord,
  merkleLeaf,
  merkleRootOfLeaves,
  PinnedKeyRing,
  type ISignAnchorRequest,
} from '@ledger/anchoring';
import { AnchorNotStoredError } from '../../domain/errors/anchor-not-stored.error.js';
import { LogRangeIncompleteError } from '../../domain/errors/log-range-incomplete.error.js';
import type { IBatchSettings } from '../../domain/policies/anchor-due.policy.js';
import { assertPreviousAnchorTrusted } from '../../domain/policies/assert-previous-anchor-trusted.policy.js';
import { assertSignedAsAsked } from '../../domain/policies/assert-signed-as-asked.policy.js';
import type { ILedgerRef, IUnanchoredLedger } from '../../domain/types/unanchored-ledger.type.js';
import { ANCHOR_REPOSITORY, type IAnchorRepository } from '../ports/anchor-repository.port.js';
import { ANCHOR_SIGNER, type IAnchorSigner } from '../ports/anchor-signer.port.js';

/** Entries read at once. One entry can be hundreds of kilobytes, and only its hash is kept. */
const LOG_PAGE_SIZE = 50n;

/** Nest DI token for the {@link IAnchorSettings}. */
export const ANCHOR_SETTINGS = Symbol('ANCHOR_SETTINGS');

export interface IAnchorSettings extends IBatchSettings {
  /** The hash of new anchors. Older anchors keep the one they name. */
  readonly hashAlgorithm: string;
}

export type AnchorResult =
  /** `superseded`: signed, but another writer stored its anchor first. */
  | {
      readonly status: 'anchored' | 'superseded';
      readonly fromSeq: bigint;
      readonly toSeq: bigint;
      /** Hex, the same as in the signer's audit log. */
      readonly digest: string;
    }
  /** Another writer anchored the entries first, and nothing was signed. */
  | { readonly status: 'up-to-date' };

/**
 * Adds the next anchor to one ledger: hashes the entries that have none yet,
 * asks the signer to sign, checks the answer and stores it.
 *
 * No database transaction is open while the signer is called. Nothing can
 * change in between that matters: entries are append-only, and the database
 * refuses a second anchor over the same ones.
 */
@Injectable()
export class AnchorLedgerUseCase {
  constructor(
    @Inject(ANCHOR_REPOSITORY) private readonly repository: IAnchorRepository,
    @Inject(ANCHOR_SIGNER) private readonly signer: IAnchorSigner,
    private readonly keys: PinnedKeyRing,
    private readonly algorithms: AlgorithmRegistry,
    @Inject(ANCHOR_SETTINGS) private readonly settings: IAnchorSettings,
  ) {}

  /**
   * @param signal Stops the work before anything is stored.
   * @throws {AnchorBlockedError | AnchoringError} If the ledger needs a person.
   * @throws {SignerUnavailableError}
   * @throws {SignedAnchorRejectedError} If the signed answer is not what was asked for.
   * @throws {AnchorNotStoredError} If the anchor was signed and saving it failed.
   */
  async execute(ledger: IUnanchoredLedger, signal: AbortSignal): Promise<AnchorResult> {
    const previous = await this.repository.findLatestAnchor(ledger);
    if (previous) {
      assertPreviousAnchorTrusted(previous, this.keys, this.algorithms);
    }

    const fromSeq = previous ? previous.header.toSeq + 1n : 1n;
    if (fromSeq > ledger.lastSeq) {
      return { status: 'up-to-date' };
    }
    const toSeq = smaller(ledger.lastSeq, fromSeq + BigInt(this.settings.batchSize) - 1n);

    const request: ISignAnchorRequest = {
      organizationId: ledger.organizationId,
      ledgerId: ledger.ledgerId,
      toSeq,
      root: await this.computeRoot(ledger, fromSeq, toSeq, signal),
      hashAlgorithm: this.settings.hashAlgorithm,
      previous: previous && { header: previous.header, signature: previous.signature },
    };
    signal.throwIfAborted();
    const anchor = await this.signer.sign(request, signal);
    assertSignedAsAsked(request, anchor, this.keys, this.algorithms);

    const digestBytes = anchor.header.digest(this.algorithms);
    const digest = Buffer.from(digestBytes).toString('hex');
    try {
      const saved = await this.repository.save(anchor, digestBytes);
      return { status: saved === 'saved' ? 'anchored' : 'superseded', fromSeq, toSeq, digest };
    } catch (error) {
      throw new AnchorNotStoredError(digest, { cause: error });
    }
  }

  /** The Merkle root of the entries, read in pages. */
  private async computeRoot(
    ledger: ILedgerRef,
    fromSeq: bigint,
    toSeq: bigint,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    const hasher = this.algorithms.hasher(this.settings.hashAlgorithm);
    const leaves: Uint8Array[] = [];
    for (let start = fromSeq; start <= toSeq; start += LOG_PAGE_SIZE) {
      signal.throwIfAborted();
      const end = smaller(toSeq, start + LOG_PAGE_SIZE - 1n);
      const records = await this.repository.findLogRecords(ledger, start, end);
      // The database only guarantees that the first and the last entry of an anchor exist.
      const complete =
        records.length === Number(end - start + 1n) &&
        records.every((record, index) => record.seq === String(start + BigInt(index)));
      if (!complete) {
        throw new LogRangeIncompleteError(start, end);
      }
      for (const record of records) {
        leaves.push(merkleLeaf(encodeLogRecord(record), hasher));
      }
    }
    return merkleRootOfLeaves(leaves, hasher);
  }
}

function smaller(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
