import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { tryAcquireSessionLock } from '@ledger/database/storage';
import type { Env } from '../../../core/config/env.config.js';
import type { ILeaderElection, ILeadership } from '../../application/ports/leader-election.port.js';

/**
 * The name of the leader lock. The first number is for the ledger platform, the
 * second names the lock among the ledger's: 1 is the outbox relay, 2 is the
 * anchor worker. It must never change while workers of an older version can run.
 */
export const ANCHOR_WORKER_LOCK_KEY = [0x4c444752, 2] as const;

/**
 * Elects the leader with a Postgres session advisory lock, like the outbox relay
 * does. It needs a direct connection to Postgres (or a pooler in session mode).
 */
@Injectable()
export class PostgresLeaderElection implements ILeaderElection {
  private readonly url: string;
  private readonly heartbeatMs: number;

  constructor(config: ConfigService<Env, true>) {
    this.url = config.get('LEDGER_ANCHOR_DATABASE_URL', { infer: true });
    this.heartbeatMs = config.get('ANCHOR_LEADER_HEARTBEAT_MS', { infer: true });
  }

  tryAcquire(): Promise<ILeadership | undefined> {
    return tryAcquireSessionLock(this.url, {
      key: ANCHOR_WORKER_LOCK_KEY,
      heartbeatMs: this.heartbeatMs,
      applicationName: 'ledger-anchor-worker-leader',
    });
  }
}
