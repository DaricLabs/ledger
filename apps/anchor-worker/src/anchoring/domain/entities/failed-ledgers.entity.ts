import type { FailureReason } from '../policies/classify-failure.policy.js';
import { retryDelayMs, type IRetrySettings } from '../policies/retry-delay.policy.js';

interface IFailure {
  readonly reason: FailureReason;
  readonly attempts: number;
  readonly retryAt: number;
}

export interface IScheduledAttempt {
  readonly attempts: number;
  readonly retryInMs: number;
}

/**
 * The ledgers that failed and when each may be tried again. It lives in memory:
 * a restart or a new leader tries every ledger once more, which is harmless.
 */
export class FailedLedgers {
  private readonly failures = new Map<string, IFailure>();

  private constructor(
    private readonly settings: IRetrySettings,
    private readonly now: () => number,
    private readonly random: () => number,
  ) {}

  static create(
    settings: IRetrySettings,
    now: () => number = () => performance.now(),
    random: () => number = Math.random,
  ): FailedLedgers {
    return new FailedLedgers(settings, now, random);
  }

  /** How many ledgers are blocked: they need a person. */
  get blockedCount(): number {
    let count = 0;
    for (const failure of this.failures.values()) {
      if (failure.reason === 'blocked') {
        count++;
      }
    }
    return count;
  }

  has(ledgerId: string): boolean {
    return this.failures.has(ledgerId);
  }

  isWaiting(ledgerId: string): boolean {
    const failure = this.failures.get(ledgerId);
    return failure !== undefined && failure.retryAt > this.now();
  }

  record(ledgerId: string, reason: FailureReason): IScheduledAttempt {
    const attempts = (this.failures.get(ledgerId)?.attempts ?? 0) + 1;
    const retryInMs = retryDelayMs(attempts, this.settings, this.random);
    this.failures.set(ledgerId, { reason, attempts, retryAt: this.now() + retryInMs });
    return { attempts, retryInMs };
  }

  clear(ledgerId: string): void {
    this.failures.delete(ledgerId);
  }

  /** Forgets every ledger that is not listed, for example one that another writer anchored. */
  retain(ledgerIds: ReadonlySet<string>): void {
    for (const ledgerId of this.failures.keys()) {
      if (!ledgerIds.has(ledgerId)) {
        this.failures.delete(ledgerId);
      }
    }
  }

  reset(): void {
    this.failures.clear();
  }
}
