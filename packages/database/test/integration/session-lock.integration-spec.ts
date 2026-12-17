import { randomInt } from 'node:crypto';
import { sql } from 'kysely';
import { createDb, tryAcquireSessionLock, type LedgerDatabase } from '../../src/storage.js';
import { testDatabaseUrls } from '../support/config.js';

/** A key of its own for each test, so a lock that a failed test leaves behind cannot affect another. */
function freshKey(): readonly [number, number] {
  return [randomInt(1, 2_000_000_000), randomInt(1, 2_000_000_000)];
}

describe('tryAcquireSessionLock', () => {
  let admin: LedgerDatabase;

  beforeAll(() => {
    admin = createDb(testDatabaseUrls.superuser, { maxConnections: 2, onPoolError: () => {} });
  });

  afterAll(async () => {
    await admin.destroy();
  });

  const open = (key: readonly [number, number], heartbeatMs = 200) =>
    tryAcquireSessionLock(testDatabaseUrls.relay, {
      key,
      heartbeatMs,
      applicationName: 'session-lock-test',
    });

  it('takes a free lock, and refuses it to a second holder until it is released', async () => {
    const key = freshKey();

    const first = await open(key);
    const second = await open(key);
    expect(first).toBeDefined();
    expect(second).toBeUndefined();
    expect(first!.lost.aborted).toBe(false);

    await first!.release();
    const third = await open(key);
    expect(third).toBeDefined();
    await third!.release();
  });

  it('keeps different keys apart', async () => {
    const a = await open(freshKey());
    const b = await open(freshKey());

    expect(a).toBeDefined();
    expect(b).toBeDefined();

    await a!.release();
    await b!.release();
  });

  it('does not clash with the one-number lock of the same value', async () => {
    const [classId, objectId] = freshKey();
    // The triggers of the schema use the one-number form. Its key space is a different one.
    await admin.connection().execute(async (connection) => {
      await sql`select pg_advisory_lock(${classId}::bigint)`.execute(connection);
      try {
        const lock = await open([classId, objectId]);
        expect(lock).toBeDefined();
        await lock!.release();
      } finally {
        await sql`select pg_advisory_unlock_all()`.execute(connection);
      }
    });
  });

  it('shows who holds it in pg_stat_activity', async () => {
    const lock = await open(freshKey());

    const { rows } = await sql<{ count: string }>`
      select count(*) from pg_stat_activity where application_name = 'session-lock-test'
    `.execute(admin);

    expect(Number(rows[0]?.count)).toBeGreaterThanOrEqual(1);
    await lock!.release();
  });

  it('aborts `lost` with the reason when the connection is killed, and frees the lock', async () => {
    const key = freshKey();
    const lock = await open(key, 60_000); // a long heartbeat: the kill must be noticed without it

    await sql`
      select pg_terminate_backend(pid) from pg_stat_activity
      where application_name = 'session-lock-test' and pid <> pg_backend_pid()
    `.execute(admin);
    await vi.waitFor(() => expect(lock!.lost.aborted).toBe(true));

    expect(lock!.lost.reason).toBeInstanceOf(Error);
    await lock!.release(); // after a loss it is still safe
    const next = await open(key);
    expect(next).toBeDefined();
    await next!.release();
  });

  it('aborts `lost` when release is called, and release can be called twice', async () => {
    const lock = await open(freshKey());

    await lock!.release();
    await lock!.release();

    expect(lock!.lost.aborted).toBe(true);
  });

  it('rejects when the database cannot be reached', async () => {
    await expect(
      tryAcquireSessionLock('postgres://ledger_relay:password@127.0.0.1:1/ledger', {
        key: freshKey(),
        heartbeatMs: 200,
        applicationName: 'session-lock-test',
      }),
    ).rejects.toThrow();
  });

  it('keeps the lock across several heartbeats', async () => {
    const key = freshKey();
    const lock = await open(key, 50);

    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(lock!.lost.aborted).toBe(false);
    expect(await open(key)).toBeUndefined();
    await lock!.release();
  });
});
