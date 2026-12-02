import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { LoggerModule } from 'nestjs-pino';
import { ErrorsModule } from '../errors/errors.module.js';
import { configureNodeApp, createNodeAdapter, MAX_ROUTE_PARAM_LENGTH } from './node-http.config.js';

@Controller()
class ProbeController {
  @Post('echo')
  echo(@Body() body: Record<string, unknown>) {
    return {
      keys: Object.keys(body),
      plainPrototype: Object.getPrototypeOf(body) === Object.prototype,
      nested: body['nested'],
    };
  }

  @Get('param/:value')
  param(@Param('value') value: string) {
    return { length: value.length };
  }
}

describe('Node HTTP adapter settings (real Nest app)', () => {
  let app: NestNodeApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [LoggerModule.forRoot({ pinoHttp: { level: 'silent' } }), ErrorsModule],
      controllers: [ProbeController],
    }).compile();
    app = moduleRef.createNestApplication<NestNodeApplication>(createNodeAdapter());
    configureNodeApp(app);
    app.useLogger(false);
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterAll(async () => {
    await app.close();
  });

  const postJson = (body: string) =>
    fetch(`${baseUrl}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });

  describe('JSON body', () => {
    it('drops a "__proto__" key and keeps the other keys', async () => {
      const res = await postJson('{"__proto__":{"admin":true},"env":"prod"}');

      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ keys: ['env'], plainPrototype: true });
    });

    it('drops a nested "__proto__" key', async () => {
      const res = await postJson('{"nested":{"__proto__":"x","a":"1"}}');

      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ nested: { a: '1' } });
    });

    it('drops a "constructor.prototype" key and keeps the other keys', async () => {
      const res = await postJson('{"constructor":{"prototype":{"admin":true}},"env":"prod"}');

      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ keys: ['env'], plainPrototype: true });
    });

    it('never pollutes Object.prototype', async () => {
      await postJson('{"__proto__":{"polluted":true}}');

      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    });

    it('refuses a body above the 100 kb limit with 413 INVALID_REQUEST', async () => {
      const res = await postJson(JSON.stringify({ text: 'x'.repeat(101 * 1024) }));

      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({ errorCode: 'INVALID_REQUEST' });
    });
  });

  describe('route parameter length', () => {
    it('accepts a parameter of exactly the limit', async () => {
      const res = await fetch(`${baseUrl}/param/${'a'.repeat(MAX_ROUTE_PARAM_LENGTH)}`);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ length: MAX_ROUTE_PARAM_LENGTH });
    });

    it('answers 414 for a parameter above the limit, before any handler runs', async () => {
      const res = await fetch(`${baseUrl}/param/${'a'.repeat(MAX_ROUTE_PARAM_LENGTH + 1)}`);

      expect(res.status).toBe(414);
    });
  });
});
