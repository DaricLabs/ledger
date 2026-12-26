import { LOG_LEVELS, type LogLevel } from './log-level.constant.js';

export type LogFields = Readonly<Record<string, unknown>>;

export interface ILogger {
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** Written whatever the level is: an audit trail cannot be switched off by it. */
  audit(message: string, fields?: LogFields): void;
}

/**
 * JSON lines in the shape pino writes, like the other apps. Written here because
 * the process that holds the private key loads no third-party package.
 */
export function createLogger(options: {
  serviceName: string;
  level: LogLevel;
  write?: (line: string) => void;
}): ILogger {
  const { serviceName, level, write = (line) => process.stdout.write(line) } = options;
  const threshold = LOG_LEVELS[level];

  const emit = (at: 'info' | 'warn' | 'error', message: string, fields: LogFields = {}): void => {
    const entry = {
      ...fields,
      level: LOG_LEVELS[at],
      time: Date.now(),
      service: serviceName,
      msg: message,
    };
    write(`${JSON.stringify(entry, serializeError)}\n`);
  };
  const log = (at: 'info' | 'warn' | 'error', message: string, fields?: LogFields): void => {
    if (LOG_LEVELS[at] >= threshold) {
      emit(at, message, fields);
    }
  };

  return {
    info: (message, fields) => log('info', message, fields),
    warn: (message, fields) => log('warn', message, fields),
    error: (message, fields) => log('error', message, fields),
    audit: (message, fields) => emit('info', message, { ...fields, audit: true }),
  };
}

/** `JSON.stringify` writes an `Error` as `{}`. */
function serializeError(_key: string, value: unknown): unknown {
  return value instanceof Error
    ? { type: value.name, message: value.message, stack: value.stack }
    : value;
}
