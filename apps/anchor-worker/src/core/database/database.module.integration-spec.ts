import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { NodeAdapter } from '@nestjs/platform-node';
import type { NestNodeApplication } from '@nestjs/platform-node';
import type { LedgerDatabase } from '@ledger/database/storage';
import { KYSELY_DB } from './database.constant.js';
import { DatabaseModule } from './database.module.js';

const superuserUrl =
  process.env.TEST_LEDGER_SUPERUSER_DATABASE_URL ??
  'postgres://postgres:postgres@127.0.0.1:5433/ledger';

// A plain ConfigModule (no env schema), so a wrong role can reach the role check.
const configFor = (url: string) =>
  ConfigModule.forRoot({
    isGlobal: true,
    ignoreEnvFile: true,
    load: [() => ({ LEDGER_ANCHOR_DATABASE_URL: url, ANCHOR_CONCURRENCY: 1 })],
  });

describe('DatabaseModule', () => {
  it('starts with the anchor role and destroys the pool when the app closes', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [configFor(process.env.LEDGER_ANCHOR_DATABASE_URL!), DatabaseModule],
    }).compile();
    const app = moduleRef.createNestApplication<NestNodeApplication>(new NodeAdapter());
    await app.init();

    const db = app.get<LedgerDatabase>(KYSELY_DB);
    // The worker reads the journal of every tenant, so this query needs no tenant.
    const rows = await db.selectFrom('ledger_logs').select('id').limit(1).execute();
    expect(Array.isArray(rows)).toBe(true);

    await app.close();
    await expect(db.selectFrom('ledger_logs').select('id').limit(1).execute()).rejects.toThrow();
  });

  it('refuses to start when connected as another role', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [configFor(superuserUrl), DatabaseModule],
    }).compile();
    const app = moduleRef.createNestApplication<NestNodeApplication>(new NodeAdapter());

    await expect(app.init()).rejects.toThrow('must be "ledger_anchor"');
  });
});
