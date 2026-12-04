import { buildLoggerParams } from './logger-params.config.js';
import type { ILoggerParamsOptions } from './logger-params.config.js';

// `Params['pinoHttp']` is a union of shapes; the builder always returns the plain options object.
function pinoHttpOf(options: ILoggerParamsOptions) {
  return buildLoggerParams(options).pinoHttp as Record<string, unknown>;
}

describe('buildLoggerParams', () => {
  it('sets the level and names the service on every line', () => {
    const pinoHttp = pinoHttpOf({ serviceName: 'outbox-relay', level: 'warn', pretty: false });

    expect(pinoHttp.level).toBe('warn');
    expect(pinoHttp.base).toEqual({ service: 'outbox-relay' });
  });

  it('does not log requests', () => {
    const pinoHttp = pinoHttpOf({ serviceName: 'outbox-relay', level: 'info', pretty: false });

    expect(pinoHttp.autoLogging).toBe(false);
  });

  it('uses pino-pretty only when asked', () => {
    const plain = pinoHttpOf({ serviceName: 'outbox-relay', level: 'info', pretty: false });
    const pretty = pinoHttpOf({ serviceName: 'outbox-relay', level: 'info', pretty: true });

    expect(plain).not.toHaveProperty('transport');
    expect(pretty.transport).toEqual({ target: 'pino-pretty' });
  });
});
