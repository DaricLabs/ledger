import { LOG_LEVELS, type LogLevel } from '../logging/log-level.constant.js';

export interface ISignerConfig {
  readonly host: string;
  readonly port: number;
  readonly keyId: string;
  /** The key is read from a file, not from a variable: variables leak into dumps and listings. */
  readonly privateKeyFile: string;
  readonly pinnedKeysFile: string;
  readonly tlsCertFile: string;
  readonly tlsKeyFile: string;
  /** The authority that signed the client certificates. Use one made for this link only. */
  readonly tlsCaFile: string;
  /** DNS name in the certificate of the only client that may ask for signatures. */
  readonly clientName: string;
  readonly shutdownGraceMs: number;
  readonly logLevel: LogLevel;
}

export class InvalidConfigError extends Error {
  override readonly name = 'InvalidConfigError';
}

/**
 * Checks the environment once at start-up and reports every problem together.
 * The messages name variables and never repeat their values.
 *
 * @throws {InvalidConfigError}
 */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): ISignerConfig {
  const problems: string[] = [];

  const text = (name: string, fallback?: string): string => {
    const value = env[name] ?? fallback;
    if (value === undefined || value.trim() === '') {
      problems.push(`${name} is required`);
      return '';
    }
    return value;
  };
  const integer = (name: string, fallback: number, min: number, max: number): number => {
    const value = env[name];
    if (value === undefined) {
      return fallback;
    }
    if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
      problems.push(`${name} must be an integer from ${min} to ${max}`);
    }
    return Number(value);
  };
  const logLevel = text('LOG_LEVEL', 'info');
  if (logLevel !== '' && !Object.hasOwn(LOG_LEVELS, logLevel)) {
    problems.push(`LOG_LEVEL must be one of: ${Object.keys(LOG_LEVELS).join(', ')}`);
  }

  const config: ISignerConfig = {
    // Not `HOST`: some shells set that to the machine name.
    host: text('ANCHOR_SIGNER_HOST', '127.0.0.1'),
    port: integer('PORT', 3002, 1, 65_535),
    keyId: text('ANCHOR_SIGNER_KEY_ID'),
    privateKeyFile: text('ANCHOR_SIGNER_PRIVATE_KEY_FILE'),
    pinnedKeysFile: text('ANCHOR_PINNED_KEYS_FILE'),
    tlsCertFile: text('ANCHOR_SIGNER_TLS_CERT_FILE'),
    tlsKeyFile: text('ANCHOR_SIGNER_TLS_KEY_FILE'),
    tlsCaFile: text('ANCHOR_SIGNER_TLS_CA_FILE'),
    clientName: text('ANCHOR_SIGNER_CLIENT_NAME', 'anchor-worker'),
    shutdownGraceMs: integer('ANCHOR_SIGNER_SHUTDOWN_GRACE_MS', 10_000, 100, 120_000),
    logLevel: logLevel as LogLevel,
  };

  if (problems.length > 0) {
    throw new InvalidConfigError(`Invalid environment: ${problems.join('; ')}`);
  }
  return config;
}
