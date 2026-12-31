import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUIDv7 } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { NodeAdapter, type NestNodeApplication } from '@nestjs/platform-node';
import { Test } from '@nestjs/testing';
import {
  AnchorHeader,
  checkAnchorSignature,
  encodeLogRecord,
  merkleRoot,
  ML_DSA_65,
  PinnedKeyRing,
  SHA_256,
  toUtcTimestamp,
} from '@ledger/anchoring';
import { sql, type LedgerDatabase } from '@ledger/database/storage';
import request from 'supertest';
import { ANCHOR_REPOSITORY } from '../src/anchoring/application/ports/anchor-repository.port.js';
import type { ILedgerRef } from '../src/anchoring/domain/types/unanchored-ledger.type.js';
import { KyselyAnchorRepository } from '../src/anchoring/infrastructure/repositories/kysely-anchor.repository.js';
import { KYSELY_DB } from '../src/core/database/database.constant.js';
import { makeDevCerts } from './support/dev-certs.js';
import { createSeedDb, deleteLedger, seedEntries, seedLedger } from './support/ledger-fixtures.js';
import { OwnLedgersRepository } from './support/own-ledgers-repository.js';
import { algorithms } from './support/signing.js';

const signerDist = fileURLToPath(new URL('../../anchor-signer/dist/', import.meta.url));

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

/** The real worker, the real signer in its own process, and the test database. */
describe('anchor worker (e2e)', () => {
  let directory: string;
  let seed: LedgerDatabase;
  let signerProcess: ChildProcess;
  let app: NestNodeApplication;
  let keys: PinnedKeyRing;
  let busy: ILedgerRef;
  let deleted: ILedgerRef;
  let forged: ILedgerRef;
  /** The digests in the audit log of the signer. */
  const audited: string[] = [];
  const ownLedgers = new Set<string>();

  beforeAll(async () => {
    if (!existsSync(join(signerDist, 'main.js'))) {
      throw new Error('Build the signer first: pnpm --filter "@ledger/anchor-signer..." build');
    }
    directory = mkdtempSync(join(tmpdir(), 'anchor-worker-e2e-'));
    const certs = makeDevCerts(join(directory, 'tls'));
    const privateKeyFile = join(directory, 'anchor-key.pem');
    const pinnedKeysFile = join(directory, 'pinned-keys.json');
    execFileSync(
      process.execPath,
      [
        join(signerDist, 'keygen.js'),
        '--key-id',
        'anchor-e2e',
        '--private-key-out',
        privateKeyFile,
        '--pinned-keys-out',
        pinnedKeysFile,
      ],
      { stdio: 'ignore' },
    );
    keys = await PinnedKeyRing.load(pinnedKeysFile, algorithms);

    seed = createSeedDb();
    busy = await seedLedger(seed);
    await seedEntries(seed, busy, 25);
    deleted = await seedLedger(seed);
    await seedEntries(seed, deleted, 2);
    await deleteLedger(seed, deleted);
    forged = await seedLedger(seed);
    await seedEntries(seed, forged, 4);
    await insertForgedAnchor(forged);
    [busy, deleted, forged].forEach(({ ledgerId }) => ownLedgers.add(ledgerId));

    const port = await freePort();
    signerProcess = spawn(process.execPath, [join(signerDist, 'main.js')], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {
        PORT: String(port),
        ANCHOR_SIGNER_KEY_ID: 'anchor-e2e',
        ANCHOR_SIGNER_PRIVATE_KEY_FILE: privateKeyFile,
        ANCHOR_PINNED_KEYS_FILE: pinnedKeysFile,
        ANCHOR_SIGNER_TLS_CERT_FILE: certs.signerCertFile,
        ANCHOR_SIGNER_TLS_KEY_FILE: certs.signerKeyFile,
        ANCHOR_SIGNER_TLS_CA_FILE: certs.caFile,
      },
    });
    await new Promise<void>((resolve, reject) => {
      signerProcess.once('exit', (code) => reject(new Error(`The signer exited with ${code}`)));
      createInterface({ input: signerProcess.stdout! }).on('line', (line) => {
        const entry = JSON.parse(line) as { msg: string; digest?: string; audit?: boolean };
        if (entry.audit) {
          audited.push(entry.digest!);
        }
        if (entry.msg === 'signer listening') {
          resolve();
        }
      });
    });

    Object.assign(process.env, {
      ANCHOR_SIGNER_URL: `https://127.0.0.1:${port}`,
      ANCHOR_WORKER_TLS_CERT_FILE: certs.workerCertFile,
      ANCHOR_WORKER_TLS_KEY_FILE: certs.workerKeyFile,
      ANCHOR_WORKER_TLS_CA_FILE: certs.caFile,
      ANCHOR_PINNED_KEYS_FILE: pinnedKeysFile,
      ANCHOR_BATCH_SIZE: '10',
      ANCHOR_MAX_DELAY_MS: '200',
      ANCHOR_POLL_INTERVAL_MS: '50',
      LOG_LEVEL: 'silent',
    });
    // Imported only now: the environment is checked when the module is loaded.
    const { AppModule } = await import('../src/app.module.js');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ANCHOR_REPOSITORY)
      .useFactory({
        inject: [KYSELY_DB],
        factory: (db: LedgerDatabase) =>
          new OwnLedgersRepository(new KyselyAnchorRepository(db), ownLedgers),
      })
      .compile();
    moduleRef.useLogger(false); // the forged ledger is logged as an error, as it should be
    app = moduleRef.createNestApplication<NestNodeApplication>(new NodeAdapter(), {
      bodyParser: false,
    });
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    if (signerProcess?.exitCode === null) {
      signerProcess.kill('SIGTERM');
      await once(signerProcess, 'exit');
    }
    await seed?.destroy();
    rmSync(directory, { recursive: true, force: true });
  });

  /**
   * A first anchor as an attacker on the database could add it: everything about
   * it is consistent, its digest too, but no pinned key signed it.
   */
  async function insertForgedAnchor({ organizationId, ledgerId }: ILedgerRef): Promise<void> {
    const header = AnchorHeader.create(
      {
        previous: null,
        organizationId,
        ledgerId,
        toSeq: 2n,
        root: new Uint8Array(32).fill(1),
        hashAlgorithm: SHA_256,
        signatureAlgorithm: ML_DSA_65,
        keyId: 'anchor-e2e',
        signedAt: toUtcTimestamp(new Date()),
      },
      algorithms,
    );
    await seed
      .insertInto('ledger_audit_anchors')
      .values({
        id: randomUUIDv7(),
        organization_id: organizationId,
        ledger_id: ledgerId,
        from_log_seq: 1,
        to_log_seq: 2,
        scheme_version: header.schemeVersion,
        hash_algorithm: header.hashAlgorithm,
        signature_algorithm: header.signatureAlgorithm,
        key_id: header.keyId,
        signed_at: header.signedAt,
        root_hash: Buffer.from(header.root),
        previous_anchor_digest: null,
        anchor_digest: Buffer.from(header.digest(algorithms)),
        signature: Buffer.alloc(3309, 3),
      })
      .execute();
  }

  /**
   * Checks the chain of a ledger the way a reader would, from the database and
   * the pinned keys alone, and returns the ranges of its anchors.
   */
  async function verifyChain(ledger: ILedgerRef): Promise<[bigint, bigint][]> {
    const rows = await seed
      .selectFrom('ledger_audit_anchors')
      .selectAll()
      // The time exactly as `specs/anchoring/spec.md` reads it.
      .select(
        sql<string>`to_char(signed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
          'signed_at_text',
        ),
      )
      .where('ledger_id', '=', ledger.ledgerId)
      .orderBy('from_log_seq')
      .execute();
    const journal = new KyselyAnchorRepository(seed);

    let previous: AnchorHeader | null = null;
    const ranges: [bigint, bigint][] = [];
    for (const row of rows) {
      const header: AnchorHeader = AnchorHeader.reconstitute({
        schemeVersion: row.scheme_version,
        hashAlgorithm: row.hash_algorithm,
        signatureAlgorithm: row.signature_algorithm,
        keyId: row.key_id,
        organizationId: row.organization_id,
        ledgerId: row.ledger_id,
        fromSeq: BigInt(row.from_log_seq),
        toSeq: BigInt(row.to_log_seq),
        signedAt: row.signed_at_text,
        previousDigest: row.previous_anchor_digest,
        root: row.root_hash,
      });
      header.assertContinues(previous, algorithms);
      expect(checkAnchorSignature({ header, signature: row.signature }, keys, algorithms)).toBe(
        'VALID',
      );
      expect(Buffer.from(header.digest(algorithms))).toEqual(row.anchor_digest);
      const records = await journal.findLogRecords(ledger, header.fromSeq, header.toSeq);
      const root = merkleRoot(
        records.map(encodeLogRecord),
        algorithms.hasher(header.hashAlgorithm),
      );
      expect(Buffer.from(root)).toEqual(row.root_hash);
      expect(audited).toContain(row.anchor_digest.toString('hex'));
      ranges.push([header.fromSeq, header.toSeq]);
      previous = header;
    }
    return ranges;
  }

  const anchoredUpTo = (ledger: ILedgerRef, seq: number) =>
    vi.waitFor(
      async () => {
        const newest = await new KyselyAnchorRepository(seed).findLatestAnchor(ledger);
        expect(newest?.header.toSeq).toBe(BigInt(seq));
      },
      { timeout: 15_000, interval: 50 },
    );

  it('anchors a journal in batches into one chain that verifies', async () => {
    await anchoredUpTo(busy, 25);

    await expect(verifyChain(busy)).resolves.toEqual([
      [1n, 10n],
      [11n, 20n],
      [21n, 25n],
    ]);
  });

  it('anchors entries that are added later', async () => {
    await anchoredUpTo(busy, 25);
    await seedEntries(seed, busy, 1);

    await anchoredUpTo(busy, 26);

    expect((await verifyChain(busy)).at(-1)).toEqual([26n, 26n]);
  });

  it('anchors a deleted ledger up to its last entry', async () => {
    await anchoredUpTo(deleted, 3);

    await expect(verifyChain(deleted)).resolves.toEqual([[1n, 3n]]);
  });

  it('adds nothing to a chain whose newest anchor is forged, and reports it', async () => {
    await vi.waitFor(async () => {
      const { text } = await request(app.getHttpServer()).get('/metrics').expect(200);
      expect(text).toContain('anchor_worker_blocked_ledgers 1');
      expect(text).toContain('anchor_worker_leader 1');
    });
    const newest = await new KyselyAnchorRepository(seed).findLatestAnchor(forged);
    expect(newest?.header.toSeq).toBe(2n);
  });

  it('answers the liveness probe', async () => {
    await request(app.getHttpServer()).get('/health').expect(200).expect({ status: 'ok' });
  });
});
