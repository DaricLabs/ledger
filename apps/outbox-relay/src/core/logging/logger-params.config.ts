import type { Params } from 'nestjs-pino';
import type { LogLevel } from './log-level.constant.js';

export interface ILoggerParamsOptions {
  /** Added to every log line as `service`. */
  serviceName: string;
  level: LogLevel;
  /** Human-readable output through `pino-pretty` (a dev dependency). Never use in production. */
  pretty: boolean;
}

/**
 * Builds the options for `nestjs-pino`'s `LoggerModule`.
 *
 * The relay's HTTP listener answers probes and scrapes only, so requests are
 * not logged: each one would be noise. Everything else the relay does logs
 * through `Logger` from `@nestjs/common`, which `main.ts` sends to Pino.
 */
export function buildLoggerParams(options: ILoggerParamsOptions): Params {
  return {
    pinoHttp: {
      level: options.level,
      // Replaces pino's default `pid` and `hostname`; the log collector knows the host.
      base: { service: options.serviceName },
      autoLogging: false,
      ...(options.pretty ? { transport: { target: 'pino-pretty' } } : {}),
    },
  };
}
