import { tryAcquireSessionLock } from '../../src/storage.js';

// The checks run before any connection opens, so the URL is never used.
const url = 'postgres://ledger_relay:password@127.0.0.1:1/ledger';
const valid = { key: [1, 1], heartbeatMs: 1_000, applicationName: 'test' } as const;

describe('tryAcquireSessionLock (arguments)', () => {
  it.each([
    ['a fraction', [1.5, 1]],
    ['above 32 bits', [2_147_483_648, 1]],
    ['below 32 bits', [1, -2_147_483_649]],
    ['not a number', [Number.NaN, 1]],
  ] as const)('rejects a key part that is %s', async (_name, key) => {
    await expect(tryAcquireSessionLock(url, { ...valid, key })).rejects.toThrow(RangeError);
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects a heartbeat of %s', async (heartbeatMs) => {
    await expect(tryAcquireSessionLock(url, { ...valid, heartbeatMs })).rejects.toThrow(
      'heartbeatMs must be a positive integer',
    );
  });

  it('rejects a heartbeat above the longest timer delay, which Node.js would turn into 1 ms', async () => {
    await expect(
      tryAcquireSessionLock(url, { ...valid, heartbeatMs: 2_147_483_648 }),
    ).rejects.toThrow('heartbeatMs must be at most 2147483647');
  });

  it('accepts the longest timer delay (it fails later, on the unreachable database)', async () => {
    await expect(
      tryAcquireSessionLock(url, { ...valid, heartbeatMs: 2_147_483_647 }),
    ).rejects.not.toThrow(RangeError);
  });

  it('accepts the edges of 32 bits (it fails later, on the unreachable database)', async () => {
    await expect(
      tryAcquireSessionLock(url, { ...valid, key: [-2_147_483_648, 2_147_483_647] }),
    ).rejects.not.toThrow(RangeError);
  });

  it('rejects a timeout in the URL, like createDb', async () => {
    await expect(tryAcquireSessionLock(`${url}?statement_timeout=0`, valid)).rejects.toThrow(
      'statement_timeout',
    );
  });
});
