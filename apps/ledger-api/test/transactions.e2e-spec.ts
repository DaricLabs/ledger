import { randomUUIDv7 } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { NestNodeApplication } from '@nestjs/platform-node';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { ORGANIZATION_ID_HEADER } from '../src/core/tenant/tenant.guard.js';
import { configureNodeApp, createNodeAdapter } from '../src/core/http/node-http.config.js';

describe('transactions (e2e)', () => {
  let app: NestNodeApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication<NestNodeApplication>(createNodeAdapter());
    configureNodeApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  // Every test uses a new organization id, so tests never see each other's
  // ledgers and nothing has to be cleaned up (the log tables are append-only).
  const createLedger = (organizationId: string, name = 'main') =>
    request(app.getHttpServer())
      .post('/ledgers')
      .set(ORGANIZATION_ID_HEADER, organizationId)
      .send({ name })
      .expect(201);

  const createTransaction = (organizationId: string, body: object, ledger = 'main') =>
    request(app.getHttpServer())
      .post(`/ledgers/${ledger}/transactions`)
      .set(ORGANIZATION_ID_HEADER, organizationId)
      .send(body);

  const getTransaction = (organizationId: string, id: string, ledger = 'main') =>
    request(app.getHttpServer())
      .get(`/ledgers/${ledger}/transactions/${id}`)
      .set(ORGANIZATION_ID_HEADER, organizationId);

  const listTransactions = (organizationId: string, query = '', ledger = 'main') =>
    request(app.getHttpServer())
      .get(`/ledgers/${ledger}/transactions${query}`)
      .set(ORGANIZATION_ID_HEADER, organizationId);

  const posting = (source: string, destination: string, amount: string) => ({
    source,
    destination,
    asset: 'USD',
    amount,
  });

  it('creates a transaction', async () => {
    const organizationId = randomUUIDv7();
    await createLedger(organizationId);

    const res = await createTransaction(organizationId, {
      reference: 'order-1',
      postings: [posting('world', 'users:1', '1050')],
    }).expect(201);

    expect(res.body).toEqual({
      id: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
      reference: 'order-1',
      postings: [{ source: 'world', destination: 'users:1', asset: 'USD', amount: '1050' }],
      postedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
      createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
      metadata: {},
      revertedAt: null,
      revertedByTransactionId: null,
    });
  });

  it('returns 404 LEDGER_NOT_FOUND for a ledger that does not exist', async () => {
    const res = await createTransaction(
      randomUUIDv7(),
      { postings: [posting('world', 'users:1', '1')] },
      'missing',
    ).expect(404);

    expect(res.body.errorCode).toBe('LEDGER_NOT_FOUND');
  });

  it('returns 404 for the ledger of another organization', async () => {
    const organizationId = randomUUIDv7();
    await createLedger(organizationId);

    const res = await createTransaction(randomUUIDv7(), {
      postings: [posting('world', 'users:1', '1')],
    }).expect(404);

    expect(res.body.errorCode).toBe('LEDGER_NOT_FOUND');
  });

  it('returns 422 INSUFFICIENT_FUNDS when an account spends more than it has', async () => {
    const organizationId = randomUUIDv7();
    await createLedger(organizationId);
    await createTransaction(organizationId, {
      postings: [posting('world', 'users:1', '100')],
    }).expect(201);

    const res = await createTransaction(organizationId, {
      postings: [posting('users:1', 'users:2', '101')],
    }).expect(422);

    expect(res.body).toEqual({
      errorCode: 'INSUFFICIENT_FUNDS',
      errorMessage: 'Account "users:1" has not enough USD: balance is 100, but 101 is needed',
    });
  });

  it('returns 409 TRANSACTION_REFERENCE_ALREADY_EXISTS for a repeated reference', async () => {
    const organizationId = randomUUIDv7();
    await createLedger(organizationId);
    const body = { reference: 'order-1', postings: [posting('world', 'users:1', '5')] };
    await createTransaction(organizationId, body).expect(201);

    const res = await createTransaction(organizationId, body).expect(409);

    expect(res.body.errorCode).toBe('TRANSACTION_REFERENCE_ALREADY_EXISTS');
  });

  it('allows the same reference in another ledger', async () => {
    const organizationId = randomUUIDv7();
    await createLedger(organizationId, 'one');
    await createLedger(organizationId, 'two');
    const body = { reference: 'order-1', postings: [posting('world', 'users:1', '5')] };

    await createTransaction(organizationId, body, 'one').expect(201);
    await createTransaction(organizationId, body, 'two').expect(201);
  });

  it('returns 400 INVALID_POSTING when source and destination are the same', async () => {
    const organizationId = randomUUIDv7();
    await createLedger(organizationId);

    const res = await createTransaction(organizationId, {
      postings: [posting('users:1', 'users:1', '5')],
    }).expect(400);

    expect(res.body.errorCode).toBe('INVALID_POSTING');
  });

  it('returns 400 VALIDATION for a JSON number as amount', async () => {
    const organizationId = randomUUIDv7();
    await createLedger(organizationId);

    const res = await createTransaction(organizationId, {
      postings: [{ source: 'world', destination: 'users:1', asset: 'USD', amount: 5 }],
    }).expect(400);

    expect(res.body.errorCode).toBe('VALIDATION');
  });

  it('sends the URL of the new transaction in the Location header', async () => {
    const organizationId = randomUUIDv7();
    await createLedger(organizationId);

    const res = await createTransaction(organizationId, {
      postings: [posting('world', 'users:1', '5')],
    }).expect(201);

    expect(res.headers.location).toBe(`/ledgers/main/transactions/${res.body.id}`);
  });

  describe('Idempotency-Key', () => {
    const withKey = (organizationId: string, key: string, body: object, ledger = 'main') =>
      createTransaction(organizationId, body, ledger).set('Idempotency-Key', key);

    const balanceOf = async (organizationId: string, address: string) => {
      const res = await request(app.getHttpServer())
        .get(`/ledgers/main/accounts/${address}`)
        .set(ORGANIZATION_ID_HEADER, organizationId)
        .expect(200);
      return res.body.balances.find((b: { asset: string }) => b.asset === 'USD').amount as string;
    };

    it('creates once and answers a repeat with the same body and Location, marked as a replay', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      const body = { reference: 'order-1', postings: [posting('world', 'users:1', '1050')] };

      const first = await withKey(organizationId, 'key-1', body).expect(201);
      const second = await withKey(organizationId, 'key-1', body).expect(201);

      expect(first.headers['idempotent-replayed']).toBeUndefined();
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(second.headers.location).toBe(first.headers.location);
      expect(second.body).toEqual(first.body);
      expect(await balanceOf(organizationId, 'users:1')).toBe('1050');
      const list = await listTransactions(organizationId).expect(200);
      expect(list.body.data).toHaveLength(1);
    });

    it('returns 422 IDEMPOTENCY_KEY_REUSED when the key is used for another request', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      await withKey(organizationId, 'key-1', {
        postings: [posting('world', 'users:1', '10')],
      }).expect(201);

      const res = await withKey(organizationId, 'key-1', {
        postings: [posting('world', 'users:1', '11')],
      }).expect(422);

      expect(res.body.errorCode).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(await balanceOf(organizationId, 'users:1')).toBe('10');
    });

    it('lets the same key run again after a request that failed', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      const body = { postings: [posting('users:1', 'users:2', '5')] };
      const failed = await withKey(organizationId, 'key-1', body).expect(422);
      expect(failed.body.errorCode).toBe('INSUFFICIENT_FUNDS');
      await createTransaction(organizationId, {
        postings: [posting('world', 'users:1', '5')],
      }).expect(201);

      const retry = await withKey(organizationId, 'key-1', body).expect(201);

      expect(retry.headers['idempotent-replayed']).toBeUndefined();
      expect(await balanceOf(organizationId, 'users:2')).toBe('5');
    });

    it('works as before without the header', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      const body = { postings: [posting('world', 'users:1', '5')] };

      const first = await createTransaction(organizationId, body).expect(201);
      const second = await createTransaction(organizationId, body).expect(201);

      expect(second.body.id).not.toBe(first.body.id);
      expect(second.headers['idempotent-replayed']).toBeUndefined();
      expect(await balanceOf(organizationId, 'users:1')).toBe('10');
    });

    it('returns 400 VALIDATION for a key that is empty or too long, and does not create anything', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      const body = { postings: [posting('world', 'users:1', '5')] };

      for (const key of ['', 'k'.repeat(256)]) {
        const res = await withKey(organizationId, key, body).expect(400);
        expect(res.body.errorCode).toBe('VALIDATION');
        expect(res.body.details).toEqual([expect.objectContaining({ path: 'Idempotency-Key' })]);
      }
      const list = await listTransactions(organizationId).expect(200);
      expect(list.body.data).toHaveLength(0);
    });

    it('does not share a key between ledgers', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      await createLedger(organizationId, 'second');
      const body = { postings: [posting('world', 'users:1', '5')] };

      const a = await withKey(organizationId, 'key-1', body).expect(201);
      const b = await withKey(organizationId, 'key-1', body, 'second').expect(201);

      expect(b.body.id).not.toBe(a.body.id);
      expect(b.headers['idempotent-replayed']).toBeUndefined();
    });

    it('creates one transaction for many requests with the same key at the same time', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      const body = { postings: [posting('world', 'users:1', '5')] };

      const responses = await Promise.all(
        Array.from({ length: 6 }, () => withKey(organizationId, 'key-1', body)),
      );

      expect(responses.map((r) => r.status)).toEqual(Array.from({ length: 6 }, () => 201));
      expect(responses.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(5);
      expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
      expect(await balanceOf(organizationId, 'users:1')).toBe('5');
    });
  });

  describe('get', () => {
    it('gets a transaction, the same as the create response', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      const created = await createTransaction(organizationId, {
        reference: 'order-1',
        postings: [posting('world', 'users:1', '1050'), posting('users:1', 'fees', '50')],
      }).expect(201);

      const res = await getTransaction(organizationId, created.body.id).expect(200);

      expect(res.body).toEqual(created.body);
    });

    it('follows the Location header of create', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      const created = await createTransaction(organizationId, {
        postings: [posting('world', 'users:1', '5')],
      }).expect(201);

      const res = await request(app.getHttpServer())
        .get(created.headers.location as string)
        .set(ORGANIZATION_ID_HEADER, organizationId)
        .expect(200);

      expect(res.body.id).toBe(created.body.id);
    });

    it('returns 404 TRANSACTION_NOT_FOUND for an id that does not exist', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);

      const res = await getTransaction(organizationId, randomUUIDv7()).expect(404);

      expect(res.body.errorCode).toBe('TRANSACTION_NOT_FOUND');
    });

    it('returns 404 LEDGER_NOT_FOUND for a ledger that does not exist', async () => {
      const res = await getTransaction(randomUUIDv7(), randomUUIDv7(), 'missing').expect(404);

      expect(res.body.errorCode).toBe('LEDGER_NOT_FOUND');
    });

    it('returns 404 for the transaction of another organization', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      const created = await createTransaction(organizationId, {
        postings: [posting('world', 'users:1', '5')],
      }).expect(201);
      const otherOrganizationId = randomUUIDv7();
      await createLedger(otherOrganizationId);

      const res = await getTransaction(otherOrganizationId, created.body.id).expect(404);

      expect(res.body.errorCode).toBe('TRANSACTION_NOT_FOUND');
    });

    it('returns 404 for the transaction of another ledger', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId, 'one');
      await createLedger(organizationId, 'two');
      const created = await createTransaction(
        organizationId,
        { postings: [posting('world', 'users:1', '5')] },
        'one',
      ).expect(201);

      const res = await getTransaction(organizationId, created.body.id, 'two').expect(404);

      expect(res.body.errorCode).toBe('TRANSACTION_NOT_FOUND');
    });

    it('returns 400 VALIDATION for an id that is not a UUIDv7', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);

      const res = await getTransaction(organizationId, 'abc').expect(400);

      expect(res.body.errorCode).toBe('VALIDATION');
    });
  });

  describe('list', () => {
    /** Creates one transaction per amount, one after the other. Returns the created bodies. */
    const createAll = async (organizationId: string, amounts: string[], ledger = 'main') => {
      const created: { id: string }[] = [];
      for (const amount of amounts) {
        const res = await createTransaction(
          organizationId,
          { postings: [posting('world', 'users:1', amount)] },
          ledger,
        ).expect(201);
        created.push(res.body);
      }
      return created;
    };

    const idsOf = (body: { data: { id: string }[] }) => body.data.map((t) => t.id);

    it('returns an empty page for a ledger with no transactions', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);

      const res = await listTransactions(organizationId).expect(200);

      expect(res.body).toEqual({ data: [], hasMore: false });
    });

    it('lists the transactions newest first, with the same fields as get', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      const [older, newer] = await createAll(organizationId, ['1', '2']);

      const res = await listTransactions(organizationId).expect(200);
      const got = await getTransaction(organizationId, older!.id).expect(200);

      expect(idsOf(res.body)).toEqual([newer!.id, older!.id]);
      expect(res.body.data[1]).toEqual(got.body);
      expect(res.body.hasMore).toBe(false);
      expect(res.body).not.toHaveProperty('next');
    });

    it('reads every transaction once when the "next" cursors are followed', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      const created = await createAll(organizationId, ['1', '2', '3', '4', '5']);

      const pages: string[][] = [];
      let query = '?pageSize=2';
      for (;;) {
        const res = await listTransactions(organizationId, query).expect(200);
        pages.push(idsOf(res.body));
        if (!res.body.hasMore) break;
        query = `?pageSize=2&cursor=${res.body.next}`;
      }

      const newestFirst = created.map((t) => t.id).toReversed();
      expect(pages).toEqual([
        newestFirst.slice(0, 2),
        newestFirst.slice(2, 4),
        newestFirst.slice(4),
      ]);
    });

    it('does not move the next page when a new transaction is created in between', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      const created = await createAll(organizationId, ['1', '2', '3']);

      const first = await listTransactions(organizationId, '?pageSize=2').expect(200);
      await createAll(organizationId, ['4']);
      const second = await listTransactions(
        organizationId,
        `?pageSize=2&cursor=${first.body.next}`,
      ).expect(200);

      expect(idsOf(second.body)).toEqual([created[0]!.id]);
    });

    it('lists only the transactions of the ledger in the URL', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId, 'one');
      await createLedger(organizationId, 'two');
      const [inOne] = await createAll(organizationId, ['1'], 'one');
      await createAll(organizationId, ['2'], 'two');

      const res = await listTransactions(organizationId, '', 'one').expect(200);

      expect(idsOf(res.body)).toEqual([inOne!.id]);
    });

    it('does not list the transactions of another organization', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      await createAll(organizationId, ['1']);
      const otherOrganizationId = randomUUIDv7();
      await createLedger(otherOrganizationId);

      const res = await listTransactions(otherOrganizationId).expect(200);

      expect(res.body).toEqual({ data: [], hasMore: false });
    });

    it('returns 404 LEDGER_NOT_FOUND for a ledger that does not exist', async () => {
      const res = await listTransactions(randomUUIDv7(), '', 'missing').expect(404);

      expect(res.body.errorCode).toBe('LEDGER_NOT_FOUND');
    });

    it('returns 400 VALIDATION for a pageSize that is out of range', async () => {
      const res = await listTransactions(randomUUIDv7(), '?pageSize=101').expect(400);

      expect(res.body.errorCode).toBe('VALIDATION');
    });

    it('returns 400 VALIDATION for a cursor that we did not give', async () => {
      const res = await listTransactions(randomUUIDv7(), '?cursor=hello').expect(400);

      expect(res.body.errorCode).toBe('VALIDATION');
    });
  });

  describe('revert', () => {
    const revertTransaction = (organizationId: string, id: string, ledger = 'main') =>
      request(app.getHttpServer())
        .post(`/ledgers/${ledger}/transactions/${id}/revert`)
        .set(ORGANIZATION_ID_HEADER, organizationId);

    const getAccount = (organizationId: string, address: string) =>
      request(app.getHttpServer())
        .get(`/ledgers/main/accounts/${address}`)
        .set(ORGANIZATION_ID_HEADER, organizationId);

    /** Creates a ledger and one transaction (1000 from world to users:1), and returns the ids. */
    const prepare = async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      const created = await createTransaction(organizationId, {
        reference: 'order-1',
        postings: [posting('world', 'users:1', '1000')],
      }).expect(201);
      return { organizationId, id: created.body.id as string };
    };

    it('makes a new transaction that moves the money back', async () => {
      const { organizationId, id } = await prepare();

      const res = await revertTransaction(organizationId, id).expect(201);

      expect(res.body).toEqual({
        id: expect.not.stringMatching(id),
        reference: null,
        postings: [{ source: 'users:1', destination: 'world', asset: 'USD', amount: '1000' }],
        postedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
        createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
        metadata: {},
        revertedAt: null,
        revertedByTransactionId: null,
      });
      const account = await getAccount(organizationId, 'users:1').expect(200);
      expect(account.body.balances).toEqual([{ asset: 'USD', amount: '0' }]);
    });

    it('sends the Location of the new transaction, and the old one shows the revert', async () => {
      const { organizationId, id } = await prepare();

      const res = await revertTransaction(organizationId, id).expect(201);

      expect(res.headers.location).toBe(`/ledgers/main/transactions/${res.body.id}`);
      const old = await getTransaction(organizationId, id).expect(200);
      expect(old.body.revertedByTransactionId).toBe(res.body.id);
      expect(old.body.revertedAt).toBe(res.body.createdAt);
      const next = await request(app.getHttpServer())
        .get(res.headers.location as string)
        .set(ORGANIZATION_ID_HEADER, organizationId)
        .expect(200);
      expect(next.body).toEqual(res.body);
    });

    it('shows the revert in the list', async () => {
      const { organizationId, id } = await prepare();
      const res = await revertTransaction(organizationId, id).expect(201);

      const list = await listTransactions(organizationId).expect(200);

      expect(list.body.data.map((t: { id: string }) => t.id)).toEqual([res.body.id, id]);
      expect(list.body.data[1].revertedByTransactionId).toBe(res.body.id);
    });

    it('returns 409 TRANSACTION_ALREADY_REVERTED for a second revert', async () => {
      const { organizationId, id } = await prepare();
      await revertTransaction(organizationId, id).expect(201);

      const res = await revertTransaction(organizationId, id).expect(409);

      expect(res.body.errorCode).toBe('TRANSACTION_ALREADY_REVERTED');
      const list = await listTransactions(organizationId).expect(200);
      expect(list.body.data).toHaveLength(2);
    });

    it('returns 422 INSUFFICIENT_FUNDS when the money was spent, and changes nothing', async () => {
      const { organizationId, id } = await prepare();
      await createTransaction(organizationId, {
        postings: [posting('users:1', 'users:2', '900')],
      }).expect(201);

      const res = await revertTransaction(organizationId, id).expect(422);

      expect(res.body.errorCode).toBe('INSUFFICIENT_FUNDS');
      const old = await getTransaction(organizationId, id).expect(200);
      expect(old.body.revertedAt).toBeNull();
      const account = await getAccount(organizationId, 'users:1').expect(200);
      expect(account.body.balances).toEqual([{ asset: 'USD', amount: '100' }]);
    });

    it('returns 404 TRANSACTION_NOT_FOUND for an id that does not exist', async () => {
      const { organizationId } = await prepare();

      const res = await revertTransaction(organizationId, randomUUIDv7()).expect(404);

      expect(res.body.errorCode).toBe('TRANSACTION_NOT_FOUND');
    });

    it('returns 404 LEDGER_NOT_FOUND for a ledger that does not exist', async () => {
      const { organizationId, id } = await prepare();

      const res = await revertTransaction(organizationId, id, 'missing').expect(404);

      expect(res.body.errorCode).toBe('LEDGER_NOT_FOUND');
    });

    it('returns 404 for the transaction of another organization', async () => {
      const { id } = await prepare();
      const other = randomUUIDv7();
      await createLedger(other);

      const res = await revertTransaction(other, id).expect(404);

      expect(res.body.errorCode).toBe('TRANSACTION_NOT_FOUND');
    });

    it('returns 400 VALIDATION for an id that is not a UUIDv7', async () => {
      const { organizationId } = await prepare();

      const res = await revertTransaction(organizationId, 'abc').expect(400);

      expect(res.body.errorCode).toBe('VALIDATION');
    });

    describe('metadata', () => {
      it('saves the metadata of the body on the new transaction, and not on the old one', async () => {
        const { organizationId, id } = await prepare();

        const res = await revertTransaction(organizationId, id)
          .send({ metadata: { reason: 'duplicate charge', ticket: '42' } })
          .expect(201);

        expect(res.body.metadata).toEqual({ reason: 'duplicate charge', ticket: '42' });
        const reversal = await getTransaction(organizationId, res.body.id).expect(200);
        expect(reversal.body.metadata).toEqual({ reason: 'duplicate charge', ticket: '42' });
        const old = await getTransaction(organizationId, id).expect(200);
        expect(old.body.metadata).toEqual({});
        const list = await listTransactions(organizationId).expect(200);
        expect(list.body.data[0].metadata).toEqual({ reason: 'duplicate charge', ticket: '42' });
      });

      it('does not copy the metadata of the old transaction', async () => {
        const organizationId = randomUUIDv7();
        await createLedger(organizationId);
        const created = await createTransaction(organizationId, {
          postings: [posting('world', 'users:1', '1000')],
          metadata: { orderId: '42' },
        }).expect(201);

        const res = await revertTransaction(organizationId, created.body.id)
          .send({ metadata: { reason: 'duplicate charge' } })
          .expect(201);

        expect(res.body.metadata).toEqual({ reason: 'duplicate charge' });
      });

      it('takes an empty object like no body', async () => {
        const { organizationId, id } = await prepare();

        const res = await revertTransaction(organizationId, id).send({}).expect(201);

        expect(res.body.metadata).toEqual({});
      });

      it('can be edited later like the metadata of any transaction', async () => {
        const { organizationId, id } = await prepare();
        const res = await revertTransaction(organizationId, id)
          .send({ metadata: { reason: 'duplicate charge' } })
          .expect(201);

        await request(app.getHttpServer())
          .post(`/ledgers/main/transactions/${res.body.id}/metadata`)
          .set(ORGANIZATION_ID_HEADER, organizationId)
          .send({ reason: 'fraud' })
          .expect(204);

        const reversal = await getTransaction(organizationId, res.body.id).expect(200);
        expect(reversal.body.metadata).toEqual({ reason: 'fraud' });
      });

      it.each([
        ['an unknown field', { metdata: { reason: 'x' } }],
        ['metadata with a number as value', { metadata: { n: 1 } }],
        ['metadata that is a string', { metadata: 'duplicate' }],
      ])('returns 400 VALIDATION for %s, and reverts nothing', async (_name, body) => {
        const { organizationId, id } = await prepare();

        const res = await revertTransaction(organizationId, id).send(body).expect(400);

        expect(res.body.errorCode).toBe('VALIDATION');
        const old = await getTransaction(organizationId, id).expect(200);
        expect(old.body.revertedByTransactionId).toBeNull();
        const list = await listTransactions(organizationId).expect(200);
        expect(list.body.data).toHaveLength(1);
      });

      it('returns 400 METADATA_LIMIT_EXCEEDED for too many keys, and reverts nothing', async () => {
        const { organizationId, id } = await prepare();
        const tooMany = Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`k${i}`, 'v']));

        const res = await revertTransaction(organizationId, id)
          .send({ metadata: tooMany })
          .expect(400);

        expect(res.body.errorCode).toBe('METADATA_LIMIT_EXCEEDED');
        const old = await getTransaction(organizationId, id).expect(200);
        expect(old.body.revertedByTransactionId).toBeNull();
      });

      it('lets a later revert of the revert carry its own metadata', async () => {
        const { organizationId, id } = await prepare();
        const first = await revertTransaction(organizationId, id)
          .send({ metadata: { reason: 'duplicate charge' } })
          .expect(201);

        const second = await revertTransaction(organizationId, first.body.id)
          .send({ metadata: { reason: 'reverted by mistake' } })
          .expect(201);

        expect(second.body.metadata).toEqual({ reason: 'reverted by mistake' });
      });
    });

    describe('Idempotency-Key', () => {
      it('reverts once and answers a repeat with the same body and Location, marked as a replay', async () => {
        const { organizationId, id } = await prepare();

        const first = await revertTransaction(organizationId, id)
          .set('Idempotency-Key', 'key-1')
          .expect(201);
        const second = await revertTransaction(organizationId, id)
          .set('Idempotency-Key', 'key-1')
          .expect(201);

        expect(first.headers['idempotent-replayed']).toBeUndefined();
        expect(second.headers['idempotent-replayed']).toBe('true');
        expect(second.body).toEqual(first.body);
        expect(second.headers.location).toBe(first.headers.location);
        const list = await listTransactions(organizationId).expect(200);
        expect(list.body.data).toHaveLength(2);
      });

      it('answers a replay with the body of the first call, even after the transaction was reverted', async () => {
        const { organizationId, id } = await prepare();
        const first = await revertTransaction(organizationId, id)
          .set('Idempotency-Key', 'key-1')
          .expect(201);
        await revertTransaction(organizationId, first.body.id).expect(201); // reverts the revert

        const replay = await revertTransaction(organizationId, id)
          .set('Idempotency-Key', 'key-1')
          .expect(201);

        expect(replay.headers['idempotent-replayed']).toBe('true');
        expect(replay.body).toEqual(first.body);
        const current = await getTransaction(organizationId, first.body.id).expect(200);
        expect(current.body.revertedByTransactionId).not.toBeNull();
      });

      it('returns 422 IDEMPOTENCY_KEY_REUSED when the key is used for another transaction', async () => {
        const { organizationId, id } = await prepare();
        const other = await createTransaction(organizationId, {
          postings: [posting('world', 'users:3', '5')],
        }).expect(201);
        await revertTransaction(organizationId, id).set('Idempotency-Key', 'key-1').expect(201);

        const res = await revertTransaction(organizationId, other.body.id)
          .set('Idempotency-Key', 'key-1')
          .expect(422);

        expect(res.body.errorCode).toBe('IDEMPOTENCY_KEY_REUSED');
      });

      it('answers a repeat with the metadata of the first call, even after an edit', async () => {
        const { organizationId, id } = await prepare();
        const body = { metadata: { reason: 'duplicate charge' } };
        const first = await revertTransaction(organizationId, id)
          .set('Idempotency-Key', 'key-1')
          .send(body)
          .expect(201);
        await request(app.getHttpServer())
          .post(`/ledgers/main/transactions/${first.body.id}/metadata`)
          .set(ORGANIZATION_ID_HEADER, organizationId)
          .send({ reason: 'edited later', extra: 'added later' })
          .expect(204);

        const second = await revertTransaction(organizationId, id)
          .set('Idempotency-Key', 'key-1')
          .send(body)
          .expect(201);

        expect(second.headers['idempotent-replayed']).toBe('true');
        expect(second.body).toEqual(first.body);
        expect(second.body.metadata).toEqual({ reason: 'duplicate charge' });
      });

      it('returns 422 IDEMPOTENCY_KEY_REUSED when the key is used with other metadata', async () => {
        const { organizationId, id } = await prepare();
        await revertTransaction(organizationId, id)
          .set('Idempotency-Key', 'key-1')
          .send({ metadata: { reason: 'duplicate charge' } })
          .expect(201);

        const res = await revertTransaction(organizationId, id)
          .set('Idempotency-Key', 'key-1')
          .send({ metadata: { reason: 'fraud' } })
          .expect(422);

        expect(res.body.errorCode).toBe('IDEMPOTENCY_KEY_REUSED');
      });

      it('returns 422 IDEMPOTENCY_KEY_REUSED when a key without metadata is repeated with metadata', async () => {
        const { organizationId, id } = await prepare();
        await revertTransaction(organizationId, id).set('Idempotency-Key', 'key-1').expect(201);

        const res = await revertTransaction(organizationId, id)
          .set('Idempotency-Key', 'key-1')
          .send({ metadata: { reason: 'duplicate charge' } })
          .expect(422);

        expect(res.body.errorCode).toBe('IDEMPOTENCY_KEY_REUSED');
      });

      it('returns 400 VALIDATION for a key that is too long', async () => {
        const { organizationId, id } = await prepare();

        const res = await revertTransaction(organizationId, id)
          .set('Idempotency-Key', 'k'.repeat(256))
          .expect(400);

        expect(res.body.errorCode).toBe('VALIDATION');
      });

      it('reverts once for many requests with the same key at the same time', async () => {
        const { organizationId, id } = await prepare();

        const responses = await Promise.all(
          Array.from({ length: 6 }, () =>
            revertTransaction(organizationId, id).set('Idempotency-Key', 'key-1'),
          ),
        );

        expect(responses.map((r) => r.status)).toEqual(Array(6).fill(201));
        expect(new Set(responses.map((r) => r.body.id)).size).toBe(1);
        const list = await listTransactions(organizationId).expect(200);
        expect(list.body.data).toHaveLength(2);
      });
    });
  });

  describe('metadata', () => {
    const metadataUrl = (id: string, ledger = 'main') =>
      `/ledgers/${ledger}/transactions/${id}/metadata`;

    const saveMetadata = (organizationId: string, id: string, body?: object, ledger = 'main') => {
      const req = request(app.getHttpServer())
        .post(metadataUrl(id, ledger))
        .set(ORGANIZATION_ID_HEADER, organizationId);
      return body === undefined ? req : req.send(body);
    };

    const deleteMetadata = (organizationId: string, id: string, key: string, ledger = 'main') =>
      request(app.getHttpServer())
        .delete(`${metadataUrl(id, ledger)}/${encodeURIComponent(key)}`)
        .set(ORGANIZATION_ID_HEADER, organizationId);

    /** Creates a ledger and one transaction with metadata, and returns the ids. */
    const prepare = async (metadata: Record<string, string> = { orderId: '42' }) => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);
      const created = await createTransaction(organizationId, {
        postings: [posting('world', 'users:1', '1000')],
        metadata,
      }).expect(201);
      return { organizationId, id: created.body.id as string };
    };

    it('returns the metadata of a new transaction, in create, get and list', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);

      const created = await createTransaction(organizationId, {
        postings: [posting('world', 'users:1', '1000')],
        metadata: { orderId: '42', channel: 'web' },
      }).expect(201);

      expect(created.body.metadata).toEqual({ orderId: '42', channel: 'web' });
      const got = await getTransaction(organizationId, created.body.id).expect(200);
      expect(got.body.metadata).toEqual({ orderId: '42', channel: 'web' });
      const list = await listTransactions(organizationId).expect(200);
      expect(list.body.data[0].metadata).toEqual({ orderId: '42', channel: 'web' });
    });

    it('returns empty metadata for a transaction that has none', async () => {
      const organizationId = randomUUIDv7();
      await createLedger(organizationId);

      const created = await createTransaction(organizationId, {
        postings: [posting('world', 'users:1', '1000')],
      }).expect(201);

      expect(created.body.metadata).toEqual({});
    });

    it('adds keys and replaces a key that is there with POST, and keeps the others', async () => {
      const { organizationId, id } = await prepare({ a: '1', b: '2' });

      const res = await saveMetadata(organizationId, id, { b: '3', c: '4' }).expect(204);

      expect(res.text).toBe('');
      const got = await getTransaction(organizationId, id).expect(200);
      expect(got.body.metadata).toEqual({ a: '1', b: '3', c: '4' });
    });

    it('does not change the postings with a metadata edit', async () => {
      const { organizationId, id } = await prepare();
      const before = await getTransaction(organizationId, id).expect(200);

      await saveMetadata(organizationId, id, { note: 'late' }).expect(204);

      const after = await getTransaction(organizationId, id).expect(200);
      expect(after.body.postings).toEqual(before.body.postings);
      expect(after.body.postedAt).toBe(before.body.postedAt);
      expect(after.body.createdAt).toBe(before.body.createdAt);
    });

    it('removes a key with DELETE, and a repeat is not an error', async () => {
      const { organizationId, id } = await prepare({ a: '1', b: '2' });

      await deleteMetadata(organizationId, id, 'a').expect(204);
      await deleteMetadata(organizationId, id, 'a').expect(204);
      await deleteMetadata(organizationId, id, 'never-there').expect(204);

      const got = await getTransaction(organizationId, id).expect(200);
      expect(got.body.metadata).toEqual({ b: '2' });
    });

    it('decodes a key with spaces, slashes and non-ASCII letters in the URL', async () => {
      const key = 'team name/größe';
      const { organizationId, id } = await prepare({ [key]: 'x', keep: 'y' });

      await deleteMetadata(organizationId, id, key).expect(204);

      const got = await getTransaction(organizationId, id).expect(200);
      expect(got.body.metadata).toEqual({ keep: 'y' });
    });

    it('works on a reverted transaction, and the revert does not copy the metadata', async () => {
      const { organizationId, id } = await prepare({ orderId: '42' });
      const reversal = await request(app.getHttpServer())
        .post(`/ledgers/main/transactions/${id}/revert`)
        .set(ORGANIZATION_ID_HEADER, organizationId)
        .expect(201);

      await saveMetadata(organizationId, id, { reason: 'customer asked' }).expect(204);

      expect(reversal.body.metadata).toEqual({});
      const got = await getTransaction(organizationId, id).expect(200);
      expect(got.body.metadata).toEqual({ orderId: '42', reason: 'customer asked' });
      expect(got.body.revertedByTransactionId).toBe(reversal.body.id);
    });

    describe('Idempotency-Key', () => {
      it('answers a repeat with the metadata of the first call, even after an edit', async () => {
        const organizationId = randomUUIDv7();
        await createLedger(organizationId);
        const body = {
          postings: [posting('world', 'users:1', '1000')],
          metadata: { orderId: '42' },
        };
        const first = await createTransaction(organizationId, body)
          .set('Idempotency-Key', 'key-1')
          .expect(201);
        await saveMetadata(organizationId, first.body.id, { note: 'added later' }).expect(204);

        const second = await createTransaction(organizationId, body)
          .set('Idempotency-Key', 'key-1')
          .expect(201);

        expect(second.headers['idempotent-replayed']).toBe('true');
        expect(second.body).toEqual(first.body);
        expect(second.body.metadata).toEqual({ orderId: '42' });
      });

      it('returns 422 IDEMPOTENCY_KEY_REUSED when the key is used with other metadata', async () => {
        const organizationId = randomUUIDv7();
        await createLedger(organizationId);
        const postings = [posting('world', 'users:1', '1000')];
        await createTransaction(organizationId, { postings, metadata: { orderId: '42' } })
          .set('Idempotency-Key', 'key-1')
          .expect(201);

        const res = await createTransaction(organizationId, {
          postings,
          metadata: { orderId: '43' },
        })
          .set('Idempotency-Key', 'key-1')
          .expect(422);

        expect(res.body.errorCode).toBe('IDEMPOTENCY_KEY_REUSED');
      });
    });

    describe('errors', () => {
      it('returns 404 TRANSACTION_NOT_FOUND for an id that does not exist', async () => {
        const { organizationId } = await prepare();
        const missing = randomUUIDv7();

        const saved = await saveMetadata(organizationId, missing, { a: '1' }).expect(404);
        const deleted = await deleteMetadata(organizationId, missing, 'a').expect(404);

        expect(saved.body.errorCode).toBe('TRANSACTION_NOT_FOUND');
        expect(deleted.body.errorCode).toBe('TRANSACTION_NOT_FOUND');
      });

      it('returns 404 LEDGER_NOT_FOUND for a ledger that does not exist', async () => {
        const { organizationId, id } = await prepare();

        const res = await saveMetadata(organizationId, id, { a: '1' }, 'missing').expect(404);

        expect(res.body.errorCode).toBe('LEDGER_NOT_FOUND');
      });

      it('returns 404 for the transaction of another organization, and changes nothing', async () => {
        const { organizationId, id } = await prepare({ a: '1' });
        const stranger = randomUUIDv7();
        await createLedger(stranger);

        await saveMetadata(stranger, id, { a: 'changed' }).expect(404);
        await deleteMetadata(stranger, id, 'a').expect(404);

        const got = await getTransaction(organizationId, id).expect(200);
        expect(got.body.metadata).toEqual({ a: '1' });
      });

      it('returns 404 for the transaction of another ledger', async () => {
        const { organizationId, id } = await prepare({ a: '1' });
        await createLedger(organizationId, 'other');

        await saveMetadata(organizationId, id, { a: 'changed' }, 'other').expect(404);

        const got = await getTransaction(organizationId, id).expect(200);
        expect(got.body.metadata).toEqual({ a: '1' });
      });

      it('returns 400 VALIDATION for an id that is not a UUIDv7', async () => {
        const { organizationId } = await prepare();

        const saved = await saveMetadata(organizationId, 'not-an-id', { a: '1' }).expect(400);
        const deleted = await deleteMetadata(organizationId, 'not-an-id', 'a').expect(400);

        expect(saved.body.errorCode).toBe('VALIDATION');
        expect(deleted.body.errorCode).toBe('VALIDATION');
      });

      it.each([
        ['an empty object', {}],
        ['a number as value', { n: 1 }],
        ['an empty key', { '': 'x' }],
      ])('returns 400 VALIDATION for %s', async (_title, body) => {
        const { organizationId, id } = await prepare();

        const res = await saveMetadata(organizationId, id, body).expect(400);

        expect(res.body.errorCode).toBe('VALIDATION');
      });

      it('returns 400 VALIDATION for metadata with a number as value in create, and creates nothing', async () => {
        const organizationId = randomUUIDv7();
        await createLedger(organizationId);

        const res = await createTransaction(organizationId, {
          postings: [posting('world', 'users:1', '1000')],
          metadata: { n: 1 },
        }).expect(400);

        expect(res.body.errorCode).toBe('VALIDATION');
        const list = await listTransactions(organizationId).expect(200);
        expect(list.body.data).toHaveLength(0);
      });

      it('returns 400 METADATA_LIMIT_EXCEEDED for too many keys, in create and in save', async () => {
        const { organizationId, id } = await prepare();
        const tooMany = Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`k${i}`, 'v']));

        const created = await createTransaction(organizationId, {
          postings: [posting('world', 'users:1', '1')],
          metadata: tooMany,
        }).expect(400);
        const saved = await saveMetadata(organizationId, id, tooMany).expect(400);

        expect(created.body.errorCode).toBe('METADATA_LIMIT_EXCEEDED');
        expect(saved.body.errorCode).toBe('METADATA_LIMIT_EXCEEDED');
      });

      it('returns 400 METADATA_LIMIT_EXCEEDED when many small saves would pass the limit together', async () => {
        const full = Object.fromEntries(Array.from({ length: 128 }, (_, i) => [`k${i}`, 'v']));
        const { organizationId, id } = await prepare(full);

        const res = await saveMetadata(organizationId, id, { oneMore: 'x' }).expect(400);

        expect(res.body.errorCode).toBe('METADATA_LIMIT_EXCEEDED');
        const got = await getTransaction(organizationId, id).expect(200);
        expect(Object.keys(got.body.metadata)).toHaveLength(128);
      });

      it('returns 400 INVALID_REQUEST without the organization header', async () => {
        const { id } = await prepare();

        const res = await request(app.getHttpServer())
          .post(metadataUrl(id))
          .send({ a: '1' })
          .expect(400);

        expect(res.body.errorCode).toBe('INVALID_REQUEST');
      });
    });
  });
});
