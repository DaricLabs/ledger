import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { LoggerModule } from 'nestjs-pino';
import { unwrapTenantTransaction, withTenant, type LedgerDatabase } from '@ledger/database/storage';
import { KYSELY_DB } from '../core/database/database.constant.js';
import {
  LEDGER_LOG_WRITER,
  type ILedgerLogWriter,
} from '../journal/application/ports/ledger-log-writer.port.js';
import {
  LEDGER_REPOSITORY,
  type ILedgerRepository,
} from './application/ports/ledger-repository.port.js';
import { CreateLedgerUseCase } from './application/use-cases/create-ledger.use-case.js';
import { DeleteLedgerMetadataUseCase } from './application/use-cases/delete-ledger-metadata.use-case.js';
import { DeleteLedgerUseCase } from './application/use-cases/delete-ledger.use-case.js';
import { GetLedgerUseCase } from './application/use-cases/get-ledger.use-case.js';
import { ListLedgersUseCase } from './application/use-cases/list-ledgers.use-case.js';
import { SaveLedgerMetadataUseCase } from './application/use-cases/save-ledger-metadata.use-case.js';
import { LedgerAlreadyExistsError } from './domain/errors/ledger-already-exists.error.js';
import { LedgerNotFoundError } from './domain/errors/ledger-not-found.error.js';
import { Uuidv7IdGenerator } from '../ids/infrastructure/adapters/uuidv7-id-generator.adapter.js';
import { LedgersModule } from './ledgers.module.js';
import { configureNodeApp, createNodeAdapter } from '../core/http/node-http.config.js';

// Every test uses new organization ids, so tests never see each other's rows
// and nothing has to be cleaned up (the append-only tables cannot be cleaned anyway).
const newOrganizationId = () => new Uuidv7IdGenerator().next();

async function buildApp(
  customize?: (builder: ReturnType<typeof Test.createTestingModule>) => void,
): Promise<NestNodeApplication> {
  const builder = Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        load: [() => ({ LEDGER_RUNTIME_DATABASE_URL: process.env.LEDGER_RUNTIME_DATABASE_URL })],
      }),
      // The controller uses TenantGuard, and the guard needs PinoLogger.
      LoggerModule.forRoot({ pinoHttp: { level: 'silent' } }),
      LedgersModule,
    ],
  });
  customize?.(builder);
  const app = (await builder.compile()).createNestApplication<NestNodeApplication>(
    createNodeAdapter(),
  );
  configureNodeApp(app);
  await app.init();
  return app;
}

describe('LedgersModule (real database)', () => {
  let app: NestNodeApplication;
  let db: LedgerDatabase;
  let createLedger: CreateLedgerUseCase;
  let getLedger: GetLedgerUseCase;
  let listLedgers: ListLedgersUseCase;
  let saveMetadata: SaveLedgerMetadataUseCase;
  let deleteMetadata: DeleteLedgerMetadataUseCase;
  let deleteLedger: DeleteLedgerUseCase;

  beforeAll(async () => {
    app = await buildApp();
    db = app.get<LedgerDatabase>(KYSELY_DB);
    createLedger = app.get(CreateLedgerUseCase);
    getLedger = app.get(GetLedgerUseCase);
    listLedgers = app.get(ListLedgersUseCase);
    saveMetadata = app.get(SaveLedgerMetadataUseCase);
    deleteMetadata = app.get(DeleteLedgerMetadataUseCase);
    deleteLedger = app.get(DeleteLedgerUseCase);
  });

  afterAll(async () => {
    await app.close();
  });

  /** Reads the three tables the way the API would: as one tenant, with row-level security on. */
  const readState = (organizationId: string) =>
    withTenant(db, organizationId, async (trx) => {
      const k = unwrapTenantTransaction(trx);
      return {
        ledgers: await k.selectFrom('ledgers').selectAll().execute(),
        logs: await k.selectFrom('ledger_logs').selectAll().orderBy('seq').execute(),
        // `id` is an identity column, so it follows insert order. Without ORDER BY Postgres may return rows in any order.
        events: await k.selectFrom('outbox_events').selectAll().orderBy('id').execute(),
      };
    });

  it('saves the ledger, its first log and its outbox event together', async () => {
    const organizationId = newOrganizationId();

    const ledger = await createLedger.execute({
      organizationId,
      name: 'main',
      metadata: { env: 'prod' },
    });
    const { ledgers, logs, events } = await readState(organizationId);

    expect(ledgers).toHaveLength(1);
    expect(ledgers[0]).toMatchObject({
      id: ledger.id,
      organization_id: organizationId,
      name: 'main',
      metadata: { env: 'prod' },
      last_log_seq: '1', // one log was written
    });
    expect(ledgers[0]?.created_at).toEqual(ledger.createdAt);

    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      organization_id: organizationId,
      ledger_id: ledger.id,
      seq: '1', // the trigger assigned it
      type: 'LEDGER_CREATED',
      payload: { name: 'main', metadata: { env: 'prod' } },
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      organization_id: organizationId,
      ledger_id: ledger.id,
      aggregate_type: 'ledger',
      aggregate_id: ledger.id,
      event_type: 'ledger.created',
      event_version: 1,
      log_seq: logs[0]?.seq, // the event is tied to the log entry of the same change
      published_at: null, // the relay worker has not published it yet
      payload: {
        ledgerId: ledger.id,
        organizationId,
        name: 'main',
        metadata: { env: 'prod' },
        createdAt: ledger.createdAt.toISOString(),
      },
    });
  });

  it('rejects a second ledger with the same name in the same organization', async () => {
    const organizationId = newOrganizationId();
    await createLedger.execute({ organizationId, name: 'main', metadata: {} });

    await expect(
      createLedger.execute({ organizationId, name: 'main', metadata: {} }),
    ).rejects.toBeInstanceOf(LedgerAlreadyExistsError);

    // The failed attempt left nothing behind.
    const { ledgers, logs, events } = await readState(organizationId);
    expect([ledgers.length, logs.length, events.length]).toEqual([1, 1, 1]);
  });

  it('allows the same ledger name in another organization', async () => {
    const first = newOrganizationId();
    const second = newOrganizationId();

    await createLedger.execute({ organizationId: first, name: 'main', metadata: {} });

    await expect(
      createLedger.execute({ organizationId: second, name: 'main', metadata: {} }),
    ).resolves.toBeDefined();
  });

  it('does not show one organization the rows of another', async () => {
    const owner = newOrganizationId();
    const other = newOrganizationId();
    await createLedger.execute({ organizationId: owner, name: 'main', metadata: {} });

    const state = await readState(other);

    expect([state.ledgers.length, state.logs.length, state.events.length]).toEqual([0, 0, 0]);
  });

  describe('getting a ledger', () => {
    it('returns the ledger that was created', async () => {
      const organizationId = newOrganizationId();
      const created = await createLedger.execute({
        organizationId,
        name: 'main',
        metadata: { env: 'prod' },
      });

      const found = await getLedger.execute({ organizationId, name: 'main' });

      expect(found.id).toBe(created.id);
      expect(found.metadata.entries).toEqual({ env: 'prod' });
      expect(found.createdAt).toEqual(created.createdAt);
    });

    it('throws LedgerNotFoundError for a name the organization does not have', async () => {
      await expect(
        getLedger.execute({ organizationId: newOrganizationId(), name: 'main' }),
      ).rejects.toBeInstanceOf(LedgerNotFoundError);
    });

    it('throws LedgerNotFoundError for the ledger of another organization', async () => {
      const owner = newOrganizationId();
      await createLedger.execute({ organizationId: owner, name: 'main', metadata: {} });

      await expect(
        getLedger.execute({ organizationId: newOrganizationId(), name: 'main' }),
      ).rejects.toBeInstanceOf(LedgerNotFoundError);
    });

    it('does not write any log or outbox event', async () => {
      const organizationId = newOrganizationId();
      await createLedger.execute({ organizationId, name: 'main', metadata: {} });

      await getLedger.execute({ organizationId, name: 'main' });
      const { logs, events } = await readState(organizationId);

      expect([logs.length, events.length]).toEqual([1, 1]); // only the ones from create
    });
  });

  describe('listing ledgers', () => {
    const createAll = async (organizationId: string, names: string[]) => {
      for (const name of names) {
        await createLedger.execute({ organizationId, name, metadata: {} });
      }
    };

    it('returns the ledgers that were created, sorted by name', async () => {
      const organizationId = newOrganizationId();
      await createAll(organizationId, ['gamma', 'alpha', 'beta']);

      const page = await listLedgers.execute({ organizationId, pageSize: 10 });

      expect(page.ledgers.map((ledger) => ledger.name)).toEqual(['alpha', 'beta', 'gamma']);
      expect(page.hasMore).toBe(false);
    });

    it('gives the next page when the last name of the page is used as the position', async () => {
      const organizationId = newOrganizationId();
      await createAll(organizationId, ['alpha', 'beta', 'gamma']);

      const first = await listLedgers.execute({ organizationId, pageSize: 2 });
      const second = await listLedgers.execute({
        organizationId,
        pageSize: 2,
        afterName: first.ledgers.at(-1)?.name,
      });

      expect(first.hasMore).toBe(true);
      expect(second.ledgers.map((ledger) => ledger.name)).toEqual(['gamma']);
      expect(second.hasMore).toBe(false);
    });

    it('returns an empty page for an organization with no ledgers, even when others have some', async () => {
      await createAll(newOrganizationId(), ['main']);

      const page = await listLedgers.execute({ organizationId: newOrganizationId(), pageSize: 10 });

      expect(page).toEqual({ ledgers: [], hasMore: false });
    });

    it('does not write any log or outbox event', async () => {
      const organizationId = newOrganizationId();
      await createAll(organizationId, ['alpha', 'beta']);

      await listLedgers.execute({ organizationId, pageSize: 10 });
      const { logs, events } = await readState(organizationId);

      expect([logs.length, events.length]).toEqual([2, 2]); // only the ones from the two creates
    });
  });

  describe('saving metadata', () => {
    const createMain = (organizationId: string, metadata: Record<string, string> = {}) =>
      createLedger.execute({ organizationId, name: 'main', metadata });

    it('saves the metadata, a log and an outbox event together', async () => {
      const organizationId = newOrganizationId();
      const ledger = await createMain(organizationId, { env: 'prod', team: 'payments' });

      await saveMetadata.execute({
        organizationId,
        name: 'main',
        metadata: { env: 'staging', tier: '1' },
      });
      const { ledgers, logs, events } = await readState(organizationId);

      // The old keys stay, a key that was there gets the new value, and new keys are added.
      expect(ledgers[0]).toMatchObject({
        metadata: { env: 'staging', team: 'payments', tier: '1' },
        last_log_seq: '2', // create wrote log 1, this wrote log 2
      });
      expect(logs).toHaveLength(2);
      expect(logs[1]).toMatchObject({
        ledger_id: ledger.id,
        seq: '2',
        type: 'LEDGER_METADATA_SAVED',
        payload: { metadata: { env: 'staging', tier: '1' } },
      });
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({
        ledger_id: ledger.id,
        aggregate_type: 'ledger',
        aggregate_id: ledger.id,
        event_type: 'ledger.metadata.saved',
        event_version: 1,
        published_at: null,
        payload: {
          ledgerId: ledger.id,
          organizationId,
          name: 'main',
          metadata: { env: 'staging', tier: '1' },
        },
      });
    });

    it('is visible when the ledger is read again', async () => {
      const organizationId = newOrganizationId();
      await createMain(organizationId, { env: 'prod' });

      await saveMetadata.execute({ organizationId, name: 'main', metadata: { tier: '1' } });
      const found = await getLedger.execute({ organizationId, name: 'main' });

      expect(found.metadata.entries).toEqual({ env: 'prod', tier: '1' });
    });

    it('writes nothing when every key already has the requested value', async () => {
      const organizationId = newOrganizationId();
      await createMain(organizationId, { env: 'prod' });

      await saveMetadata.execute({ organizationId, name: 'main', metadata: { env: 'prod' } });
      const { ledgers, logs, events } = await readState(organizationId);

      expect(ledgers[0]).toMatchObject({ metadata: { env: 'prod' }, last_log_seq: '1' });
      expect([logs.length, events.length]).toEqual([1, 1]); // only the ones from create
    });

    it('throws LedgerNotFoundError for a name the organization does not have', async () => {
      await expect(
        saveMetadata.execute({
          organizationId: newOrganizationId(),
          name: 'main',
          metadata: { env: 'prod' },
        }),
      ).rejects.toBeInstanceOf(LedgerNotFoundError);
    });

    it('throws LedgerNotFoundError for the ledger of another organization, and does not change it', async () => {
      const owner = newOrganizationId();
      await createMain(owner, { env: 'prod' });

      await expect(
        saveMetadata.execute({
          organizationId: newOrganizationId(),
          name: 'main',
          metadata: { env: 'hacked' },
        }),
      ).rejects.toBeInstanceOf(LedgerNotFoundError);

      const { ledgers, logs, events } = await readState(owner);
      expect(ledgers[0]?.metadata).toEqual({ env: 'prod' });
      expect([logs.length, events.length]).toEqual([1, 1]);
    });

    it('keeps every change when many edits run at the same time', async () => {
      const organizationId = newOrganizationId();
      await createMain(organizationId);
      const count = 8;

      // Without the row lock, two edits could read the same old metadata and
      // one of them would be lost.
      await Promise.all(
        Array.from({ length: count }, (_, i) =>
          saveMetadata.execute({ organizationId, name: 'main', metadata: { [`k${i}`]: `${i}` } }),
        ),
      );
      const { ledgers, logs, events } = await readState(organizationId);

      expect(Object.keys(ledgers[0]!.metadata as object)).toHaveLength(count);
      // The journal has no gaps: create + one entry per edit, numbered 1..count+1.
      expect(logs.map((log) => log.seq)).toEqual(
        Array.from({ length: count + 1 }, (_, i) => `${i + 1}`),
      );
      expect(events).toHaveLength(count + 1);
    });
  });

  describe('deleting a metadata key', () => {
    const createMain = (organizationId: string, metadata: Record<string, string>) =>
      createLedger.execute({ organizationId, name: 'main', metadata });

    it('removes the key and writes a log and an outbox event together', async () => {
      const organizationId = newOrganizationId();
      const ledger = await createMain(organizationId, { env: 'prod', team: 'payments' });

      await deleteMetadata.execute({ organizationId, name: 'main', key: 'env' });
      const { ledgers, logs, events } = await readState(organizationId);

      expect(ledgers[0]).toMatchObject({ metadata: { team: 'payments' }, last_log_seq: '2' });
      expect(logs).toHaveLength(2);
      expect(logs[1]).toMatchObject({
        ledger_id: ledger.id,
        seq: '2',
        type: 'LEDGER_METADATA_DELETED',
        payload: { key: 'env' },
      });
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({
        ledger_id: ledger.id,
        aggregate_type: 'ledger',
        aggregate_id: ledger.id,
        event_type: 'ledger.metadata.deleted',
        event_version: 1,
        published_at: null,
        payload: { ledgerId: ledger.id, organizationId, name: 'main', key: 'env' },
      });
    });

    it('is visible when the ledger is read again', async () => {
      const organizationId = newOrganizationId();
      await createMain(organizationId, { env: 'prod', team: 'payments' });

      await deleteMetadata.execute({ organizationId, name: 'main', key: 'team' });
      const found = await getLedger.execute({ organizationId, name: 'main' });

      expect(found.metadata.entries).toEqual({ env: 'prod' });
    });

    it('writes nothing when the key is not there', async () => {
      const organizationId = newOrganizationId();
      await createMain(organizationId, { env: 'prod' });

      await deleteMetadata.execute({ organizationId, name: 'main', key: 'unknown' });
      const { ledgers, logs, events } = await readState(organizationId);

      expect(ledgers[0]).toMatchObject({ metadata: { env: 'prod' }, last_log_seq: '1' });
      expect([logs.length, events.length]).toEqual([1, 1]); // only the ones from create
    });

    it('writes nothing the second time, so a repeated call is safe', async () => {
      const organizationId = newOrganizationId();
      await createMain(organizationId, { env: 'prod' });

      await deleteMetadata.execute({ organizationId, name: 'main', key: 'env' });
      await deleteMetadata.execute({ organizationId, name: 'main', key: 'env' });
      const { logs, events } = await readState(organizationId);

      expect([logs.length, events.length]).toEqual([2, 2]); // create + the first delete
    });

    it('throws LedgerNotFoundError for a name the organization does not have', async () => {
      await expect(
        deleteMetadata.execute({ organizationId: newOrganizationId(), name: 'main', key: 'env' }),
      ).rejects.toBeInstanceOf(LedgerNotFoundError);
    });

    it('throws LedgerNotFoundError for the ledger of another organization, and does not change it', async () => {
      const owner = newOrganizationId();
      await createMain(owner, { env: 'prod' });

      await expect(
        deleteMetadata.execute({ organizationId: newOrganizationId(), name: 'main', key: 'env' }),
      ).rejects.toBeInstanceOf(LedgerNotFoundError);

      const { ledgers, logs, events } = await readState(owner);
      expect(ledgers[0]?.metadata).toEqual({ env: 'prod' });
      expect([logs.length, events.length]).toEqual([1, 1]);
    });
  });

  describe('deleting a ledger', () => {
    const createMain = (organizationId: string, metadata: Record<string, string> = {}) =>
      createLedger.execute({ organizationId, name: 'main', metadata });

    it('marks the ledger deleted and writes a log and an outbox event together', async () => {
      const organizationId = newOrganizationId();
      const ledger = await createMain(organizationId, { env: 'prod' });

      await deleteLedger.execute({ organizationId, name: 'main' });
      const { ledgers, logs, events } = await readState(organizationId);

      expect(ledgers).toHaveLength(1);
      expect(ledgers[0]).toMatchObject({
        id: ledger.id,
        metadata: { env: 'prod' },
        last_log_seq: '2',
      });
      expect(ledgers[0]?.deleted_at).toBeInstanceOf(Date);
      expect(logs).toHaveLength(2);
      expect(logs[1]).toMatchObject({
        ledger_id: ledger.id,
        seq: '2',
        type: 'LEDGER_DELETED',
        payload: { name: 'main' },
      });
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({
        ledger_id: ledger.id,
        aggregate_type: 'ledger',
        aggregate_id: ledger.id,
        event_type: 'ledger.deleted',
        event_version: 1,
        published_at: null,
        payload: {
          ledgerId: ledger.id,
          organizationId,
          name: 'main',
          deletedAt: ledgers[0]?.deleted_at?.toISOString(),
        },
      });
    });

    it('keeps the ledger row and every earlier log and event', async () => {
      const organizationId = newOrganizationId();
      await createMain(organizationId);
      await saveMetadata.execute({ organizationId, name: 'main', metadata: { env: 'prod' } });

      await deleteLedger.execute({ organizationId, name: 'main' });
      const { ledgers, logs, events } = await readState(organizationId);

      expect(ledgers).toHaveLength(1);
      expect(logs.map((log) => log.type)).toEqual([
        'LEDGER_CREATED',
        'LEDGER_METADATA_SAVED',
        'LEDGER_DELETED',
      ]);
      expect(events.map((event) => event.event_type)).toEqual([
        'ledger.created',
        'ledger.metadata.saved',
        'ledger.deleted',
      ]);
    });

    describe('afterwards', () => {
      let organizationId: string;

      beforeEach(async () => {
        organizationId = newOrganizationId();
        await createMain(organizationId);
        await deleteLedger.execute({ organizationId, name: 'main' });
      });

      it('get throws LedgerNotFoundError', async () => {
        await expect(getLedger.execute({ organizationId, name: 'main' })).rejects.toBeInstanceOf(
          LedgerNotFoundError,
        );
      });

      it('list leaves the ledger out', async () => {
        const page = await listLedgers.execute({ organizationId, pageSize: 10 });

        expect(page.ledgers).toEqual([]);
        expect(page.hasMore).toBe(false);
      });

      it('saving metadata throws LedgerNotFoundError and writes nothing', async () => {
        await expect(
          saveMetadata.execute({ organizationId, name: 'main', metadata: { env: 'prod' } }),
        ).rejects.toBeInstanceOf(LedgerNotFoundError);

        const { logs, events } = await readState(organizationId);
        expect([logs.length, events.length]).toEqual([2, 2]);
      });

      it('deleting a metadata key throws LedgerNotFoundError', async () => {
        await expect(
          deleteMetadata.execute({ organizationId, name: 'main', key: 'env' }),
        ).rejects.toBeInstanceOf(LedgerNotFoundError);
      });

      it('deleting again throws LedgerNotFoundError and writes nothing', async () => {
        await expect(deleteLedger.execute({ organizationId, name: 'main' })).rejects.toBeInstanceOf(
          LedgerNotFoundError,
        );

        const { ledgers, logs, events } = await readState(organizationId);
        expect([ledgers.length, logs.length, events.length]).toEqual([1, 2, 2]);
      });

      it('creating the same name again throws LedgerAlreadyExistsError, so the name stays reserved', async () => {
        await expect(createMain(organizationId)).rejects.toBeInstanceOf(LedgerAlreadyExistsError);
      });

      it('lets another organization create a ledger with the same name', async () => {
        await expect(createMain(newOrganizationId())).resolves.toMatchObject({ name: 'main' });
      });
    });

    it('throws LedgerNotFoundError for a name the organization does not have', async () => {
      await expect(
        deleteLedger.execute({ organizationId: newOrganizationId(), name: 'unknown' }),
      ).rejects.toBeInstanceOf(LedgerNotFoundError);
    });

    it('throws LedgerNotFoundError for the ledger of another organization, and does not delete it', async () => {
      const owner = newOrganizationId();
      await createMain(owner);

      await expect(
        deleteLedger.execute({ organizationId: newOrganizationId(), name: 'main' }),
      ).rejects.toBeInstanceOf(LedgerNotFoundError);

      const { ledgers, logs } = await readState(owner);
      expect(ledgers[0]?.deleted_at).toBeNull();
      expect(logs).toHaveLength(1);
    });

    it('lets only one of two deletes at the same time succeed, with one log and one event', async () => {
      const organizationId = newOrganizationId();
      await createMain(organizationId);

      const results = await Promise.allSettled([
        deleteLedger.execute({ organizationId, name: 'main' }),
        deleteLedger.execute({ organizationId, name: 'main' }),
      ]);

      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      const rejected = results.find((result) => result.status === 'rejected');
      expect(rejected?.reason).toBeInstanceOf(LedgerNotFoundError);
      const { logs, events } = await readState(organizationId);
      expect(logs.filter((log) => log.type === 'LEDGER_DELETED')).toHaveLength(1);
      expect(events.filter((event) => event.event_type === 'ledger.deleted')).toHaveLength(1);
    });

    it('stops a writer that found the ledger before the delete and writes its log after it', async () => {
      const organizationId = newOrganizationId();
      const ledger = await createMain(organizationId);
      const repository = app.get<ILedgerRepository>(LEDGER_REPOSITORY);
      const logs = app.get<ILedgerLogWriter>(LEDGER_LOG_WRITER);

      let proceed!: () => void;
      const gate = new Promise<void>((resolve) => {
        proceed = resolve;
      });
      let found!: () => void;
      const ledgerFound = new Promise<void>((resolve) => {
        found = resolve;
      });
      // Like create transaction: a plain read without the lock, then the work.
      const staleWriter = withTenant(db, organizationId, async (trx) => {
        await repository.findByName(trx, 'main');
        found();
        await gate;
        await logs.append(trx, { ledgerId: ledger.id, type: 'LEDGER_METADATA_SAVED', payload: {} });
      });
      await Promise.race([ledgerFound, staleWriter]);

      await deleteLedger.execute({ organizationId, name: 'main' });
      proceed();

      await expect(staleWriter).rejects.toMatchObject({
        code: 'P0001',
        message: expect.stringContaining('ledger not found for log'),
      });
      const state = await readState(organizationId);
      expect(state.logs.map((log) => log.type)).toEqual(['LEDGER_CREATED', 'LEDGER_DELETED']);
    });
  });

  describe('when a step fails after the ledger row was written', () => {
    let failingApp: NestNodeApplication;

    beforeAll(async () => {
      failingApp = await buildApp((builder) => {
        builder
          .overrideProvider(LEDGER_LOG_WRITER)
          .useValue({ append: () => Promise.reject(new Error('log write failed')) });
      });
    });

    afterAll(async () => {
      await failingApp.close();
    });

    it('rolls everything back, so no ledger row stays', async () => {
      const organizationId = newOrganizationId();

      await expect(
        failingApp.get(CreateLedgerUseCase).execute({ organizationId, name: 'main', metadata: {} }),
      ).rejects.toThrow('log write failed');

      // Read with the healthy app. The pools are separate, so this also proves it was never committed.
      const { ledgers, logs, events } = await readState(organizationId);
      expect([ledgers.length, logs.length, events.length]).toEqual([0, 0, 0]);
    });

    it('rolls back a metadata save, so the old metadata stays', async () => {
      const organizationId = newOrganizationId();
      await createLedger.execute({ organizationId, name: 'main', metadata: { env: 'prod' } });

      await expect(
        failingApp
          .get(SaveLedgerMetadataUseCase)
          .execute({ organizationId, name: 'main', metadata: { env: 'staging' } }),
      ).rejects.toThrow('log write failed');

      const { ledgers, logs, events } = await readState(organizationId);
      expect(ledgers[0]).toMatchObject({ metadata: { env: 'prod' }, last_log_seq: '1' });
      expect([logs.length, events.length]).toEqual([1, 1]); // only the ones from create
    });

    it('rolls back a ledger delete, so the ledger stays live', async () => {
      const organizationId = newOrganizationId();
      await createLedger.execute({ organizationId, name: 'main', metadata: {} });

      await expect(
        failingApp.get(DeleteLedgerUseCase).execute({ organizationId, name: 'main' }),
      ).rejects.toThrow('log write failed');

      const { ledgers, logs, events } = await readState(organizationId);
      expect(ledgers[0]).toMatchObject({ deleted_at: null, last_log_seq: '1' });
      expect([logs.length, events.length]).toEqual([1, 1]); // only the ones from create
      await expect(getLedger.execute({ organizationId, name: 'main' })).resolves.toMatchObject({
        name: 'main',
      });
    });

    it('rolls back a metadata delete, so the key stays', async () => {
      const organizationId = newOrganizationId();
      await createLedger.execute({ organizationId, name: 'main', metadata: { env: 'prod' } });

      await expect(
        failingApp
          .get(DeleteLedgerMetadataUseCase)
          .execute({ organizationId, name: 'main', key: 'env' }),
      ).rejects.toThrow('log write failed');

      const { ledgers, logs, events } = await readState(organizationId);
      expect(ledgers[0]).toMatchObject({ metadata: { env: 'prod' }, last_log_seq: '1' });
      expect([logs.length, events.length]).toEqual([1, 1]); // only the ones from create
    });
  });
});
