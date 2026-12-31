import { FailedLedgers } from './failed-ledgers.entity.js';

describe('FailedLedgers', () => {
  let now: number;
  let failed: FailedLedgers;

  beforeEach(() => {
    now = 0;
    failed = FailedLedgers.create(
      { baseDelayMs: 1_000, maxDelayMs: 60_000 },
      () => now,
      () => 0,
    );
  });

  it('makes a failed ledger wait, longer after each failure', () => {
    expect(failed.record('a', 'blocked')).toEqual({ attempts: 1, retryInMs: 500 });
    expect(failed.isWaiting('a')).toBe(true);
    now = 500;
    expect(failed.isWaiting('a')).toBe(false);
    expect(failed.record('a', 'blocked')).toEqual({ attempts: 2, retryInMs: 1_000 });
  });

  it('starts over after a ledger succeeds', () => {
    failed.record('a', 'signer');
    failed.clear('a');

    expect(failed.has('a')).toBe(false);
    expect(failed.record('a', 'signer').attempts).toBe(1);
  });

  it('counts only the ledgers that are blocked', () => {
    failed.record('a', 'blocked');
    failed.record('b', 'signer');
    failed.record('c', 'internal');

    expect(failed.blockedCount).toBe(1);
  });

  it('forgets the ledgers that are no longer listed, or all of them', () => {
    failed.record('a', 'blocked');
    failed.record('b', 'blocked');

    failed.retain(new Set(['b']));
    expect([failed.has('a'), failed.has('b')]).toEqual([false, true]);

    failed.reset();
    expect(failed.blockedCount).toBe(0);
  });
});
