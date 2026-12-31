import { Inject, Logger, Module } from '@nestjs/common';
import type { OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { assertRoleEnforcesRls, createDb } from '@ledger/database/storage';
import type { LedgerDatabase } from '@ledger/database/storage';
import { ANCHOR_ROLE } from '../config/env.config.js';
import type { Env } from '../config/env.config.js';
import { KYSELY_DB } from './database.constant.js';

const logger = new Logger('Database');

@Module({
  providers: [
    {
      provide: KYSELY_DB,
      inject: [ConfigService],
      // One pool for the whole process. The pool is lazy: no connection opens here.
      useFactory: (config: ConfigService<Env, true>): LedgerDatabase =>
        createDb(config.get('LEDGER_ANCHOR_DATABASE_URL', { infer: true }), {
          // One per ledger anchored at the same time, and one for the metrics and the rest.
          maxConnections: config.get('ANCHOR_CONCURRENCY', { infer: true }) + 1,
          onPoolError: (error) =>
            logger.error(`Idle database connection failed: ${error.message}`, error.stack),
        }),
    },
  ],
  exports: [KYSELY_DB],
})
export class DatabaseModule implements OnModuleInit, OnApplicationShutdown {
  constructor(@Inject(KYSELY_DB) private readonly db: LedgerDatabase) {}

  /**
   * Runs on startup. If the role is not `ledger_anchor`,
   * or is unsafe (superuser, BYPASSRLS, table owner), the app does not start.
   */
  async onModuleInit(): Promise<void> {
    try {
      await assertRoleEnforcesRls(this.db, ANCHOR_ROLE);
    } catch (error) {
      await this.db.destroy(); // startup failed, so close the pool before rethrowing
      throw error;
    }
  }

  /** Runs after the HTTP server has stopped, so nothing can still use the pool. */
  async onApplicationShutdown(): Promise<void> {
    await this.db.destroy();
  }
}
