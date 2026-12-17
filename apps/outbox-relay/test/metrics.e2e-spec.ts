import { Test } from '@nestjs/testing';
import { NodeAdapter } from '@nestjs/platform-node';
import type { NestNodeApplication } from '@nestjs/platform-node';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { OutboxRelayPoller } from '../src/relay/presentation/pollers/outbox-relay.poller.js';

describe('GET /metrics (e2e)', () => {
  let app: NestNodeApplication;

  beforeAll(async () => {
    // The poller would take the leader lock and publish events that other tests are checking.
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

  it('answers in the Prometheus text format', async () => {
    const response = await request(app.getHttpServer()).get('/metrics').expect(200);

    expect(response.headers['content-type']).toMatch(/^text\/plain; version=0\.0\.4/);
  });

  it('exposes the relay metrics, the outbox read from the database, and the Node.js defaults', async () => {
    const { text } = await request(app.getHttpServer()).get('/metrics').expect(200);

    expect(text).toContain('outbox_relay_leader 0'); // the poller is off in this test, so no lock
    expect(text).toContain('outbox_relay_events_published_total 0');
    expect(text).toMatch(/^outbox_relay_poisoned_events \d+$/m); // a real read of the test database
    expect(text).toMatch(/^outbox_relay_oldest_unpublished_event_age_seconds [\d.e+-]+$/m);
    expect(text).toContain('outbox_relay_backlog_read_failures_total 0');
    expect(text).toContain('process_cpu_user_seconds_total');
    expect(text).toContain('nodejs_eventloop_lag_seconds');
  });
});
