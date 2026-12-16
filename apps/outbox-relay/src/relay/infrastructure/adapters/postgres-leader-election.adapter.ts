import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { tryAcquireSessionLock } from '@ledger/database/storage';
import type { Env } from '../../../core/config/env.config.js';
import type { ILeaderElection, ILeadership } from '../../application/ports/leader-election.port.js';

/**
 * The name of the leader lock: two numbers, as a Postgres advisory lock takes them.
 *
 * The first, `0x4C444752` (the letters "LDGR"), is for the ledger platform: another app that
 * shares the database and takes locks this way must pick another first number. The second names
 * this lock among the ledger's: 1 is the outbox relay. This pair must NEVER change while relays
 * of an older version can still run, or the old and the new would not exclude each other.
 */
export const OUTBOX_RELAY_LOCK_KEY = [0x4c444752, 1] as const;

/**
 * Elects the leader with a Postgres session advisory lock.
 *
 * Whoever holds the lock is the leader. The lock lives as long as one database connection,
 * which nothing else uses. If the leader dies, the connection dies, and the database frees the
 * lock at once. If the connection fails but the process lives, the heartbeat notices and the
 * leader stops. See `tryAcquireSessionLock` for the details and the limits.
 *
 * It needs a direct connection to Postgres (or a pooler in session mode), because the lock
 * belongs to the connection. PgBouncer in transaction mode would break it.
 */
@Injectable()
export class PostgresLeaderElection implements ILeaderElection {
  private readonly url: string;
  private readonly heartbeatMs: number;

  constructor(config: ConfigService<Env, true>) {
    this.url = config.get('LEDGER_RELAY_DATABASE_URL', { infer: true });
    this.heartbeatMs = config.get('RELAY_LEADER_HEARTBEAT_MS', { infer: true });
  }

  tryAcquire(): Promise<ILeadership | undefined> {
    return tryAcquireSessionLock(this.url, {
      key: OUTBOX_RELAY_LOCK_KEY,
      heartbeatMs: this.heartbeatMs,
      applicationName: 'ledger-outbox-relay-leader',
    });
  }
}
