import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../core/config/env.config.js';
import {
  OUTBOX_RELAY_LOCK_KEY,
  PostgresLeaderElection,
} from './postgres-leader-election.adapter.js';

const { tryAcquireSessionLock } = vi.hoisted(() => ({ tryAcquireSessionLock: vi.fn() }));
vi.mock('@ledger/database/storage', () => ({ tryAcquireSessionLock }));

describe('PostgresLeaderElection', () => {
  const values: Partial<Env> = {
    LEDGER_RELAY_DATABASE_URL: 'postgres://ledger_relay:secret@localhost:5432/ledger',
    RELAY_LEADER_HEARTBEAT_MS: 2_500,
  };
  const config = { get: (key: keyof Env) => values[key] } as unknown as ConfigService<Env, true>;

  it('takes the lock with the relay key, the relay URL and the configured heartbeat', async () => {
    const lock = { lost: new AbortController().signal, release: vi.fn() };
    tryAcquireSessionLock.mockResolvedValue(lock);

    const leadership = await new PostgresLeaderElection(config).tryAcquire();

    expect(leadership).toBe(lock);
    expect(tryAcquireSessionLock).toHaveBeenCalledExactlyOnceWith(
      values.LEDGER_RELAY_DATABASE_URL,
      {
        key: OUTBOX_RELAY_LOCK_KEY,
        heartbeatMs: 2_500,
        applicationName: 'ledger-outbox-relay-leader',
      },
    );
  });

  it('answers undefined when another instance holds the lock', async () => {
    tryAcquireSessionLock.mockResolvedValue(undefined);

    await expect(new PostgresLeaderElection(config).tryAcquire()).resolves.toBeUndefined();
  });

  it('keeps a key that fits the two 32-bit numbers of an advisory lock', () => {
    // A change of this key must be deliberate: old and new relays would stop excluding each other.
    expect(OUTBOX_RELAY_LOCK_KEY).toEqual([0x4c444752, 1]);
    expect(OUTBOX_RELAY_LOCK_KEY.every((part) => Number.isInteger(part) && part < 2 ** 31)).toBe(
      true,
    );
  });
});
