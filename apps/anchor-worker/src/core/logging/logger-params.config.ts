import type { Params } from 'nestjs-pino';
import { destination } from 'pino';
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
 * The worker's HTTP listener answers probes and scrapes only, so requests are
 * not logged: each one would be noise. Everything else the worker does logs
 * through `Logger` from `@nestjs/common`, which `main.ts` sends to Pino.
 *
 * Lines are written synchronously: on a signal Nest ends the process right after
 * the shutdown hooks, which would drop the lines still in a buffer, such as a
 * signature that was not stored. The worker logs little, so it costs nothing.
 */
export function buildLoggerParams(options: ILoggerParamsOptions): Params {
  return {
    pinoHttp: {
      level: options.level,
      // Replaces pino's default `pid` and `hostname`; the log collector knows the host.
      base: { service: options.serviceName },
      autoLogging: false,
      ...(options.pretty
        ? { transport: { target: 'pino-pretty' } }
        : { stream: destination({ sync: true }) }),
    },
  };
}
