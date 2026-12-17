import { Inject, Injectable } from '@nestjs/common';
import {
  OUTBOX_EVENT_REPOSITORY,
  type IOutboxEventRepository,
} from '../ports/outbox-event-repository.port.js';

/** Nest DI token for the {@link IPruneSettings} of the use case. */
export const PRUNE_SETTINGS = Symbol('PRUNE_SETTINGS');

export interface IPruneSettings {
  /** A published event is deleted once it was published longer ago than this. */
  readonly retentionMs: number;
}

/** What one pass of the use case did. */
export interface IPruneResult {
  /** How many events the pass deleted. */
  readonly deleted: number;
  /** False when the batch was full, so more may be left and the next pass should come soon. */
  readonly caughtUp: boolean;
}

/**
 * The most events one pass deletes. A starting guess: small enough that a delete stays short
 * and does not hold the publish loop back, big enough that the relay keeps up with a busy ledger.
 */
export const PRUNE_BATCH_SIZE = 1_000;

/**
 * Deletes published events that are older than the retention, one batch at a time.
 *
 * A published event is needed only until the broker has it: the audit log keeps the history.
 * The outbox would grow forever without this, and the indexes with it. Events that are not
 * published are never deleted (the repository and the database policies both enforce it).
 *
 * The caller decides when to run it. It must run only on the leader, so that two relays do not
 * delete the same rows (harmless, but wasted work).
 */
@Injectable()
export class PruneOutboxUseCase {
  constructor(
    @Inject(OUTBOX_EVENT_REPOSITORY) private readonly outbox: IOutboxEventRepository,
    @Inject(PRUNE_SETTINGS) private readonly settings: IPruneSettings,
  ) {}

  /** @throws The error of the database. */
  async execute(): Promise<IPruneResult> {
    const deleted = await this.outbox.deletePublished(this.settings.retentionMs, PRUNE_BATCH_SIZE);
    return { deleted, caughtUp: deleted < PRUNE_BATCH_SIZE };
  }
}
