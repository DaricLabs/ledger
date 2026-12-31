import { Inject, Injectable } from '@nestjs/common';
import { FailedLedgers } from '../../domain/entities/failed-ledgers.entity.js';
import { UnstoredSignatureError } from '../../domain/errors/unstored-signature.error.js';
import { isAnchorDue, type IBatchSettings } from '../../domain/policies/anchor-due.policy.js';
import {
  classifyFailure,
  type FailureReason,
} from '../../domain/policies/classify-failure.policy.js';
import type { ILedgerRef, IUnanchoredLedger } from '../../domain/types/unanchored-ledger.type.js';
import {
  ANCHOR_REPOSITORY,
  type IAnchorRepository,
  type IUnanchoredPage,
} from '../ports/anchor-repository.port.js';
import { AnchorLedgerUseCase } from './anchor-ledger.use-case.js';

/** After this many signer or database failures in a row, the rest of a sweep signs nothing. */
const MAX_FAILURES_IN_A_ROW = 3;

/** Nest DI token for the {@link ISweepSettings}. */
export const SWEEP_SETTINGS = Symbol('SWEEP_SETTINGS');

export interface ISweepSettings extends IBatchSettings {
  /** Ledgers looked at with one query. */
  readonly pageSize: number;
  /** Ledgers anchored at the same time. */
  readonly concurrency: number;
}

/** A ledger whose next anchor was signed. */
export interface ISignedLedger extends ILedgerRef {
  readonly status: 'anchored' | 'superseded';
  readonly fromSeq: bigint;
  readonly toSeq: bigint;
  readonly digest: string;
}

export interface ILedgerFailure extends ILedgerRef {
  readonly reason: FailureReason;
  readonly error: unknown;
  readonly attempts: number;
  readonly retryInMs: number;
}

/** What happened in one page of a sweep. */
export interface ISweepPage {
  readonly signed: readonly ISignedLedger[];
  readonly failures: readonly ILedgerFailure[];
  /** How long the oldest unanchored entry of these ledgers had waited. */
  readonly longestWaitMs: number;
  /** A ledger still has a full batch waiting, so the next sweep should start at once. */
  readonly backlog: boolean;
  /** Signing stopped for the rest of this sweep after too many failures in a row. */
  readonly suspended: boolean;
}

/**
 * Looks at every ledger once and anchors those that are due.
 *
 * A ledger gets at most one anchor in a sweep, so a busy ledger cannot keep the
 * others waiting. A failed ledger is left alone for a growing time, and does not
 * stop the others. When the signer or the database keeps failing, it stops
 * signing but goes on looking, so the reported waiting time stays true.
 */
@Injectable()
export class SweepLedgersUseCase {
  constructor(
    @Inject(ANCHOR_REPOSITORY) private readonly repository: IAnchorRepository,
    private readonly anchorLedger: AnchorLedgerUseCase,
    private readonly failed: FailedLedgers,
    @Inject(SWEEP_SETTINGS) private readonly settings: ISweepSettings,
  ) {}

  /** How many ledgers need a person, as far as this instance has seen. */
  get blockedLedgers(): number {
    return this.failed.blockedCount;
  }

  /** Forgets the failures, for an instance that stops being the leader. */
  reset(): void {
    this.failed.reset();
  }

  /**
   * @param stop No further ledger is started after it aborts.
   * @param abort Gives up the ledgers in progress.
   * @throws The error of the database if the ledgers cannot be read.
   */
  async *execute(stop: AbortSignal, abort: AbortSignal): AsyncGenerator<ISweepPage, void, void> {
    const stillFailing = new Set<string>();
    let cursor: ILedgerRef | null = null;
    let failuresInARow = 0;
    // Stays set for the whole sweep: a ledger that was already in progress may still succeed.
    let suspended = false;

    do {
      const found: IUnanchoredPage = await this.repository.findUnanchored(
        cursor,
        this.settings.pageSize,
      );
      const signed: ISignedLedger[] = [];
      const failures: ILedgerFailure[] = [];
      let longestWaitMs = 0;
      let backlog = false;

      const due: IUnanchoredLedger[] = [];
      for (const ledger of found.ledgers) {
        longestWaitMs = Math.max(longestWaitMs, ledger.waitingMs ?? 0);
        if (this.failed.has(ledger.ledgerId)) {
          stillFailing.add(ledger.ledgerId);
        }
        if (isAnchorDue(ledger, this.settings) && !this.failed.isWaiting(ledger.ledgerId)) {
          due.push(ledger);
        }
      }

      let position = 0;
      const work = async (): Promise<void> => {
        while (position < due.length && !stop.aborted && !suspended) {
          const ledger = due[position++];
          const { organizationId, ledgerId } = ledger;
          try {
            const result = await this.anchorLedger.execute(ledger, abort);
            this.failed.clear(ledgerId);
            failuresInARow = 0;
            if (result.status !== 'up-to-date') {
              signed.push({ organizationId, ledgerId, ...result });
              backlog ||= ledger.lastSeq - result.toSeq >= BigInt(this.settings.batchSize);
            }
          } catch (error) {
            // An abort that the app asked for says nothing about the ledger or the signer.
            // A signature that was made and not stored is still reported.
            if (abort.aborted && !(error instanceof UnstoredSignatureError)) {
              return;
            }
            const reason = classifyFailure(error);
            // A blocked ledger was answered, so the signer and the database work.
            failuresInARow = reason === 'blocked' ? 0 : failuresInARow + 1;
            suspended ||= failuresInARow >= MAX_FAILURES_IN_A_ROW;
            const attempt = this.failed.record(ledgerId, reason);
            stillFailing.add(ledgerId);
            failures.push({ organizationId, ledgerId, reason, error, ...attempt });
          }
        }
      };
      await Promise.all(Array.from({ length: this.settings.concurrency }, () => work()));

      yield { signed, failures, longestWaitMs, backlog, suspended };
      cursor = found.next;
    } while (cursor !== null && !stop.aborted);

    if (!stop.aborted) {
      this.failed.retain(stillFailing);
    }
  }
}
