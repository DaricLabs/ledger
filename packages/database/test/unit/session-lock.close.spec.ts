import { tryAcquireSessionLock } from '../../src/storage.js';

// The pg client is replaced: the point is what the lock does when the connection does not close.
const fake = vi.hoisted(() => ({
  end: undefined as unknown as () => Promise<void>,
  destroy: undefined as unknown as ReturnType<typeof import('vitest').vi.fn>,
}));

vi.mock('pg', () => ({
  Client: class {
    readonly connection = { stream: { destroy: fake.destroy } };
    on() {
      return this;
    }
    connect() {
      return Promise.resolve();
    }
    query() {
      return Promise.resolve({ rows: [{ acquired: true }] });
    }
    end() {
      return fake.end();
    }
  },
}));

const url = 'postgres://ledger_relay:password@127.0.0.1:1/ledger';
const options = { key: [1, 1], heartbeatMs: 60_000, applicationName: 'test' } as const;

describe('tryAcquireSessionLock (closing the connection)', () => {
  beforeEach(() => {
    fake.destroy = vi.fn();
  });

  it('does not touch the socket when the connection closes by itself', async () => {
    fake.end = () => Promise.resolve();
    const lock = await tryAcquireSessionLock(url, options);

    await lock!.release();

    expect(fake.destroy).not.toHaveBeenCalled();
  });

  it('destroys the socket when the peer does not answer, and does not wait for it', async () => {
    fake.end = () => new Promise<void>(() => {}); // a peer that never finishes the shutdown
    const lock = await tryAcquireSessionLock(url, options);
    const started = Date.now();

    await lock!.release();

    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900); // it waited for its time limit
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(fake.destroy).toHaveBeenCalledTimes(1);
  });

  it('does not destroy the socket when closing failed fast (it is gone already)', async () => {
    fake.end = () => Promise.reject(new Error('socket already closed'));
    const lock = await tryAcquireSessionLock(url, options);

    await lock!.release();

    expect(fake.destroy).not.toHaveBeenCalled();
  });
});
