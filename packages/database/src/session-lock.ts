import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from 'pg';
import { assertNoTimeoutInUrl, assertPositiveInteger } from './connection.js';

const INT4_MIN = -2_147_483_648;
const INT4_MAX = 2_147_483_647;

/** The longest delay a Node.js timer takes: a larger one fires after 1 ms instead. */
const MAX_TIMER_MS = 2_147_483_647;

/** How long opening the connection may take. */
const CONNECT_TIMEOUT_MS = 10_000;

/** How long closing waits for the connection to say it is closed. See {@link closeClient}. */
const CLOSE_TIMEOUT_MS = 2_000;

/** Options for {@link tryAcquireSessionLock}. */
export interface ISessionLockOptions {
  /**
   * Names the lock: two whole numbers that fit in 32 bits.
   *
   * It is the two-number form of a Postgres advisory lock. That form has its own key space,
   * apart from the one-number form that the triggers of the schema use, so a key here can
   * never collide with a lock of those triggers. Pick a first number that belongs to your
   * app and a second one for each lock of the app. Two services that share a database must
   * not pick the same pair.
   */
  key: readonly [classId: number, objectId: number];

  /**
   * Time between two checks that the connection still works, in milliseconds.
   * A check that takes longer than this counts as failed. A whole number, from 1 to
   * 2147483647 (the longest delay of a Node.js timer).
   *
   * It bounds how late the holder learns that it lost the lock: up to two intervals.
   */
  heartbeatMs: number;

  /** Shows in `pg_stat_activity`, so an operator can see who holds the lock. */
  applicationName: string;
}

/** A lock that this process holds. Get it from {@link tryAcquireSessionLock}. */
export interface ISessionLock {
  /**
   * Aborts as soon as the lock may no longer be held: the connection ended, a check failed
   * or was too slow, or `release` was called. When it aborts because of a failure, its
   * `reason` is the error. Stop the work that the lock protects when it aborts.
   */
  readonly lost: AbortSignal;

  /**
   * Gives the lock up by closing its connection. Safe to call again, and after the lock
   * was lost. It never throws and does not wait long: a connection that does not answer
   * is given up after a short time.
   */
  release(): Promise<void>;
}

/**
 * Tries to take a lock that only one process can hold at a time, without waiting.
 *
 * The lock is a Postgres session-level advisory lock. Postgres ties it to the connection that
 * took it, so the lock is released at once, with no cleanup, when that connection ends for any
 * reason: a release, a crash of the process, a killed backend. That is why it suits a leader
 * lock: a dead leader can never keep the lock.
 *
 * The connection is opened here, outside any pool, and is used for nothing else. A pool would
 * be wrong for two reasons. A connection that goes back to the pool keeps its lock, and the
 * next user of that connection would hold it without knowing. And a pool does not listen to
 * errors of a connection that is checked out, so a dropped connection would crash the process.
 * The connection must also not go through a pooler in transaction mode (PgBouncer): it hands
 * the same Postgres connection to different clients, and a session lock would not belong to
 * the right one.
 *
 * While the lock is held, a heartbeat runs a trivial query on the connection. If that fails,
 * the connection is closed and {@link ISessionLock.lost} aborts, so the holder stops its work.
 * A stop can come late (up to two heartbeats), and another process may take over in that
 * time, so the work under the lock must still be safe when two holders overlap briefly (for
 * the outbox relay: at-least-once delivery, and consumers drop duplicates).
 *
 * Limit: if the network between the holder and the database breaks silently, the database
 * keeps the lock until it notices that the connection is dead. By default Linux waits two
 * hours for that, unless `tcp_keepalives_idle` and its related settings are tuned on the
 * server. The holder itself stops at once, but no other process can take the lock before then.
 *
 * @param url - Postgres connection string.
 * @returns The lock, or `undefined` when another session holds it.
 * @throws {RangeError} If the key or `heartbeatMs` is not valid.
 * @throws {Error} If the URL sets a timeout, or the database cannot be reached.
 */
export async function tryAcquireSessionLock(
  url: string,
  options: ISessionLockOptions,
): Promise<ISessionLock | undefined> {
  const [classId, objectId] = options.key;
  assertInt4('key[0]', classId);
  assertInt4('key[1]', objectId);
  assertPositiveInteger('heartbeatMs', options.heartbeatMs);
  if (options.heartbeatMs > MAX_TIMER_MS) {
    throw new RangeError(`heartbeatMs must be at most ${MAX_TIMER_MS}`);
  }
  assertNoTimeoutInUrl(url);

  const client = new Client({
    connectionString: url,
    application_name: options.applicationName,
    keepAlive: true, // lets the operating system notice a dead connection
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: options.heartbeatMs, // the check, and the lock query, must answer in time
  });

  const lost = new AbortController();
  let heartbeat: NodeJS.Timeout | undefined;
  let closing: Promise<void> | undefined;

  const close = (): Promise<void> => (closing ??= closeClient(client));

  const fail = (reason: Error): void => {
    if (lost.signal.aborted) {
      return;
    }
    clearTimeout(heartbeat);
    lost.abort(reason);
    void close(); // nobody waits for it: the holder is told through the signal
  };

  // Without this listener, Node.js would treat a dropped connection as an uncaught exception.
  client.on('error', (error) => fail(error));
  client.on('end', () => fail(new Error('The connection of the lock ended')));

  try {
    await client.connect();
    const { rows } = await client.query<{ acquired: boolean }>(
      'select pg_try_advisory_lock($1::int, $2::int) as acquired',
      [classId, objectId],
    );
    if (rows[0]?.acquired !== true) {
      lost.abort(new Error('The lock is held by another session')); // before `end` can report it
      await close();
      return undefined;
    }
  } catch (error) {
    lost.abort(error); // the same reason as above: quiet the `end` listener
    await close();
    throw error;
  }

  const beat = async (): Promise<void> => {
    try {
      await client.query('select 1');
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    if (!lost.signal.aborted) {
      heartbeat = setTimeout(() => void beat(), options.heartbeatMs);
    }
  };
  heartbeat = setTimeout(() => void beat(), options.heartbeatMs);

  return {
    lost: lost.signal,
    release: async () => {
      if (!lost.signal.aborted) {
        clearTimeout(heartbeat);
        lost.abort(new Error('The lock was released'));
      }
      await close();
    },
  };
}

function assertInt4(name: string, value: number): void {
  if (!Number.isInteger(value) || value < INT4_MIN || value > INT4_MAX) {
    throw new RangeError(`${name} must be a whole number that fits in 32 bits`);
  }
}

/**
 * Closes the connection. Closing it ends the Postgres session, which releases the lock.
 *
 * `end()` tells the server to hang up, and the server does that at once, so the lock is gone
 * as soon as the message arrives. The promise only settles when the local socket is closed too,
 * and that can take very long when the peer does not answer. So the wait is bounded: a holder
 * that stops must not be stuck on a dead connection. When the wait runs out the socket is
 * destroyed, because `end()` only half-closes it, and an open socket would keep the process
 * alive and leak one socket for each release that timed out.
 */
async function closeClient(client: Client): Promise<void> {
  const cancelWait = new AbortController();
  try {
    const closed = await Promise.race([
      client.end().then(
        () => true,
        () => true,
      ),
      sleep(CLOSE_TIMEOUT_MS, false, { signal: cancelWait.signal }).catch(() => true),
    ]);
    if (!closed) {
      client.connection.stream.destroy();
    }
  } finally {
    cancelWait.abort();
  }
}
