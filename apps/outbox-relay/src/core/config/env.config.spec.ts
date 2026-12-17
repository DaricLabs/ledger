import { LOG_LEVELS } from '../logging/log-level.constant.js';
import { envSchema } from './env.config.js';

const databaseUrl = 'postgres://ledger_relay:secret-pass@localhost:5432/ledger';

describe('envSchema', () => {
  it('accepts a valid environment and uses the defaults', () => {
    const env = envSchema.parse({ LEDGER_RELAY_DATABASE_URL: databaseUrl });

    expect(env).toEqual({
      PORT: 3001,
      LEDGER_RELAY_DATABASE_URL: databaseUrl,
      RELAY_POLL_INTERVAL_MS: 1000,
      RELAY_BATCH_SIZE: 100,
      RELAY_PUBLISH_TIMEOUT_MS: 30_000,
      RELAY_RETRY_BASE_DELAY_MS: 1_000,
      RELAY_RETRY_MAX_DELAY_MS: 30_000,
      RELAY_SHUTDOWN_GRACE_MS: 10_000,
      RELAY_LEADER_HEARTBEAT_MS: 5_000,
      RELAY_LEADER_RETRY_MS: 5_000,
      RELAY_RETENTION_DAYS: 7,
      RELAY_PRUNE_INTERVAL_MS: 60_000,
      KAFKA_BROKERS: ['localhost:9092'],
      KAFKA_CLIENT_ID: 'ledger-outbox-relay',
      KAFKA_TOPIC: 'ledger.events',
      KAFKA_MAX_BATCH_BYTES: 786_432,
      LOG_LEVEL: 'info',
      LOG_PRETTY: false,
    });
  });

  it('accepts the postgresql:// scheme', () => {
    const url = 'postgresql://ledger_relay:secret-pass@localhost:5432/ledger';

    expect(envSchema.safeParse({ LEDGER_RELAY_DATABASE_URL: url }).success).toBe(true);
  });

  it('turns the PORT string into a number', () => {
    const env = envSchema.parse({ LEDGER_RELAY_DATABASE_URL: databaseUrl, PORT: '8080' });

    expect(env.PORT).toBe(8080);
  });

  it('turns the relay number strings into numbers', () => {
    const env = envSchema.parse({
      LEDGER_RELAY_DATABASE_URL: databaseUrl,
      RELAY_POLL_INTERVAL_MS: '250',
      RELAY_BATCH_SIZE: '500',
      RELAY_PUBLISH_TIMEOUT_MS: '5000',
      RELAY_SHUTDOWN_GRACE_MS: '2000',
    });

    expect(env.RELAY_POLL_INTERVAL_MS).toBe(250);
    expect(env.RELAY_BATCH_SIZE).toBe(500);
    expect(env.RELAY_PUBLISH_TIMEOUT_MS).toBe(5000);
    expect(env.RELAY_SHUTDOWN_GRACE_MS).toBe(2000);
  });

  it.each([
    ['RELAY_POLL_INTERVAL_MS', '9'],
    ['RELAY_POLL_INTERVAL_MS', '60001'],
    ['RELAY_POLL_INTERVAL_MS', '1.5'],
    ['RELAY_BATCH_SIZE', '0'],
    ['RELAY_BATCH_SIZE', '1001'],
    ['RELAY_BATCH_SIZE', 'many'],
    ['RELAY_PUBLISH_TIMEOUT_MS', '999'],
    ['RELAY_PUBLISH_TIMEOUT_MS', '300001'],
    ['RELAY_RETRY_BASE_DELAY_MS', '9'],
    ['RELAY_RETRY_BASE_DELAY_MS', '3600001'],
    ['RELAY_RETRY_MAX_DELAY_MS', '9'],
    ['RELAY_RETRY_MAX_DELAY_MS', '3600001'],
    ['RELAY_SHUTDOWN_GRACE_MS', '99'],
    ['RELAY_SHUTDOWN_GRACE_MS', '120001'],
    ['RELAY_LEADER_HEARTBEAT_MS', '99'],
    ['RELAY_LEADER_HEARTBEAT_MS', '60001'],
    ['RELAY_LEADER_RETRY_MS', '99'],
    ['RELAY_LEADER_RETRY_MS', '300001'],
    ['RELAY_RETENTION_DAYS', '-1'],
    ['RELAY_RETENTION_DAYS', '3651'],
    ['RELAY_RETENTION_DAYS', '1.5'],
    ['RELAY_PRUNE_INTERVAL_MS', '999'],
    ['RELAY_PRUNE_INTERVAL_MS', '86400001'],
  ])('rejects %s=%s', (name, value) => {
    const result = envSchema.safeParse({ LEDGER_RELAY_DATABASE_URL: databaseUrl, [name]: value });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual([name]);
  });

  it('turns the leader and pruning number strings into numbers', () => {
    const env = envSchema.parse({
      LEDGER_RELAY_DATABASE_URL: databaseUrl,
      RELAY_LEADER_HEARTBEAT_MS: '1000',
      RELAY_LEADER_RETRY_MS: '2000',
      RELAY_RETENTION_DAYS: '0',
      RELAY_PRUNE_INTERVAL_MS: '5000',
    });

    expect(env.RELAY_LEADER_HEARTBEAT_MS).toBe(1_000);
    expect(env.RELAY_LEADER_RETRY_MS).toBe(2_000);
    expect(env.RELAY_RETENTION_DAYS).toBe(0); // zero is allowed: delete at once
    expect(env.RELAY_PRUNE_INTERVAL_MS).toBe(5_000);
  });

  it('turns the retry delay strings into numbers', () => {
    const env = envSchema.parse({
      LEDGER_RELAY_DATABASE_URL: databaseUrl,
      RELAY_RETRY_BASE_DELAY_MS: '500',
      RELAY_RETRY_MAX_DELAY_MS: '5000',
    });

    expect(env.RELAY_RETRY_BASE_DELAY_MS).toBe(500);
    expect(env.RELAY_RETRY_MAX_DELAY_MS).toBe(5_000);
  });

  it('accepts a base delay equal to the max delay', () => {
    const result = envSchema.safeParse({
      LEDGER_RELAY_DATABASE_URL: databaseUrl,
      RELAY_RETRY_BASE_DELAY_MS: '2000',
      RELAY_RETRY_MAX_DELAY_MS: '2000',
    });

    expect(result.success).toBe(true);
  });

  it('rejects a base delay above the max delay', () => {
    const result = envSchema.safeParse({
      LEDGER_RELAY_DATABASE_URL: databaseUrl,
      RELAY_RETRY_BASE_DELAY_MS: '5000',
      RELAY_RETRY_MAX_DELAY_MS: '1000',
    });

    expect(result.success).toBe(false);
  });

  it('turns KAFKA_MAX_BATCH_BYTES into a number', () => {
    const env = envSchema.parse({
      LEDGER_RELAY_DATABASE_URL: databaseUrl,
      KAFKA_MAX_BATCH_BYTES: '500000',
    });

    expect(env.KAFKA_MAX_BATCH_BYTES).toBe(500_000);
  });

  it.each([
    ['KAFKA_MAX_BATCH_BYTES', '1023'],
    ['KAFKA_MAX_BATCH_BYTES', '104857601'],
    ['KAFKA_MAX_BATCH_BYTES', '1.5'],
    ['KAFKA_MAX_BATCH_BYTES', 'big'],
  ])('rejects %s=%s', (name, value) => {
    const result = envSchema.safeParse({ LEDGER_RELAY_DATABASE_URL: databaseUrl, [name]: value });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual([name]);
  });

  it('splits KAFKA_BROKERS into a list and ignores spaces and empty items', () => {
    const env = envSchema.parse({
      LEDGER_RELAY_DATABASE_URL: databaseUrl,
      KAFKA_BROKERS: ' kafka-1:9092, kafka-2:9092 ,',
    });

    expect(env.KAFKA_BROKERS).toEqual(['kafka-1:9092', 'kafka-2:9092']);
  });

  it.each([
    ['KAFKA_BROKERS', ''],
    ['KAFKA_BROKERS', 'kafka'],
    ['KAFKA_BROKERS', 'kafka:9092,other'],
    ['KAFKA_BROKERS', 'kafka:port'],
    ['KAFKA_CLIENT_ID', 'two words'],
    ['KAFKA_CLIENT_ID', ''],
    ['KAFKA_TOPIC', ''],
    ['KAFKA_TOPIC', 'has space'],
    ['KAFKA_TOPIC', 'a/b'],
    ['KAFKA_TOPIC', '..'],
    ['KAFKA_TOPIC', 'a'.repeat(250)],
  ])('rejects %s=%j', (name, value) => {
    const result = envSchema.safeParse({ LEDGER_RELAY_DATABASE_URL: databaseUrl, [name]: value });

    expect(result.success).toBe(false);
    // The path of a broker list issue ends with the index of the bad broker, so only its start is checked.
    expect(result.error?.issues[0]?.path[0]).toBe(name);
  });

  it('rejects a missing LEDGER_RELAY_DATABASE_URL', () => {
    const result = envSchema.safeParse({});

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['LEDGER_RELAY_DATABASE_URL']);
  });

  it('rejects a URL that is not a Postgres URL', () => {
    const url = 'http://ledger_relay:secret-pass@localhost:5432/ledger';

    expect(envSchema.safeParse({ LEDGER_RELAY_DATABASE_URL: url }).success).toBe(false);
  });

  it('rejects a text that is not a URL, with one issue only', () => {
    const result = envSchema.safeParse({ LEDGER_RELAY_DATABASE_URL: 'not a url' });

    expect(result.error?.issues).toHaveLength(1);
  });

  it.each([
    ['ledger_runtime', 'postgres://ledger_runtime:secret-pass@localhost:5432/ledger'],
    ['ledger_migrator', 'postgres://ledger_migrator:secret-pass@localhost:5432/ledger'],
    ['postgres', 'postgres://postgres:secret-pass@localhost:5432/ledger'],
    ['no user', 'postgres://localhost:5432/ledger'],
  ])('rejects a URL with the wrong role (%s)', (_name, url) => {
    const result = envSchema.safeParse({ LEDGER_RELAY_DATABASE_URL: url });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe('must connect as the ledger_relay role');
  });

  it.each([
    '?user=ledger_runtime',
    '?user=ledger_relay',
    '?user=ledger_runtime&password=other-pass',
  ])('rejects a user in the query string (%s)', (query) => {
    const url = `postgres://ledger_relay:secret-pass@localhost:5432/ledger${query}`;
    const result = envSchema.safeParse({ LEDGER_RELAY_DATABASE_URL: url });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe('must not set the user in the query string');
    expect(JSON.stringify(result.error?.issues)).not.toContain('other-pass');
  });

  it('accepts other query parameters', () => {
    const url = `${databaseUrl}?sslmode=require&application_name=relay`;

    expect(envSchema.safeParse({ LEDGER_RELAY_DATABASE_URL: url }).success).toBe(true);
  });

  it('never puts the password in the error message', () => {
    const url = 'postgres://ledger_runtime:secret-pass@localhost:5432/ledger';
    const result = envSchema.safeParse({ LEDGER_RELAY_DATABASE_URL: url });

    expect(JSON.stringify(result.error?.issues)).not.toContain('secret-pass');
  });

  it.each(['0', '65536', '3001.5', 'abc', ''])('rejects PORT=%j', (port) => {
    const result = envSchema.safeParse({ LEDGER_RELAY_DATABASE_URL: databaseUrl, PORT: port });

    expect(result.success).toBe(false);
  });

  describe('LOG_LEVEL', () => {
    it.each(LOG_LEVELS)('accepts %s', (level) => {
      const env = envSchema.parse({ LEDGER_RELAY_DATABASE_URL: databaseUrl, LOG_LEVEL: level });

      expect(env.LOG_LEVEL).toBe(level);
    });

    it.each(['verbose', 'INFO', ''])('rejects %j', (level) => {
      const result = envSchema.safeParse({
        LEDGER_RELAY_DATABASE_URL: databaseUrl,
        LOG_LEVEL: level,
      });

      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(['LOG_LEVEL']);
    });
  });

  describe('LOG_PRETTY', () => {
    it.each([
      ['true', true],
      ['false', false],
    ])('turns %j into %s', (text, expected) => {
      const env = envSchema.parse({ LEDGER_RELAY_DATABASE_URL: databaseUrl, LOG_PRETTY: text });

      expect(env.LOG_PRETTY).toBe(expected);
    });

    it.each(['1', 'yes', 'TRUE', ''])('rejects %j', (text) => {
      const result = envSchema.safeParse({
        LEDGER_RELAY_DATABASE_URL: databaseUrl,
        LOG_PRETTY: text,
      });

      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(['LOG_PRETTY']);
    });
  });
});
