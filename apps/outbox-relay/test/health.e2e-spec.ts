import { Test } from '@nestjs/testing';
import { NodeAdapter } from '@nestjs/platform-node';
import type { NestNodeApplication } from '@nestjs/platform-node';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { OutboxRelayPoller } from '../src/relay/presentation/pollers/outbox-relay.poller.js';

describe('GET /health (e2e)', () => {
  let app: NestNodeApplication;

  beforeAll(async () => {
    // The poller would publish and mark the events that other tests on this database are checking.
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(OutboxRelayPoller)
      .useValue({})
      .compile();
    app = moduleRef.createNestApplication<NestNodeApplication>(new NodeAdapter(), {
      bodyParser: false,
    });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns 200 and { status: "ok" }', async () => {
    await request(app.getHttpServer()).get('/health').expect(200).expect({ status: 'ok' });
  });
});
