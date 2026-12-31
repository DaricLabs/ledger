import { isAnchorDue } from './anchor-due.policy.js';

const settings = { batchSize: 10, maxDelayMs: 1_000 };
const ledger = {
  organizationId: 'org',
  ledgerId: 'ledger',
  anchoredSeq: 5n,
  lastSeq: 6n,
  waitingMs: 0,
};

describe('isAnchorDue', () => {
  it('waits while the entries are few and new', () => {
    expect(isAnchorDue({ ...ledger, lastSeq: 14n, waitingMs: 999 }, settings)).toBe(false);
  });

  it('is due with a full batch, however new', () => {
    expect(isAnchorDue({ ...ledger, lastSeq: 15n }, settings)).toBe(true);
  });

  it('is due when the oldest entry has waited long enough', () => {
    expect(isAnchorDue({ ...ledger, waitingMs: 1_000 }, settings)).toBe(true);
  });

  it('is due when the next entry is missing, so that the hole is reported', () => {
    expect(isAnchorDue({ ...ledger, waitingMs: null }, settings)).toBe(true);
  });
});
