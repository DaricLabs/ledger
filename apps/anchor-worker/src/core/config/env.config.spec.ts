import { envSchema } from './env.config.js';

const required = {
  LEDGER_ANCHOR_DATABASE_URL: 'postgres://ledger_anchor:secret@localhost:5432/ledger',
  ANCHOR_SIGNER_URL: 'https://localhost:3002',
  ANCHOR_WORKER_TLS_CERT_FILE: 'tls/anchor-worker.crt',
  ANCHOR_WORKER_TLS_KEY_FILE: 'tls/anchor-worker.key',
  ANCHOR_WORKER_TLS_CA_FILE: 'tls/ca.crt',
  ANCHOR_PINNED_KEYS_FILE: 'pinned-keys.json',
};

describe('envSchema', () => {
  it('fills in the defaults', () => {
    expect(envSchema.parse(required)).toMatchObject({
      PORT: 3003,
      ANCHOR_BATCH_SIZE: 1_000,
      ANCHOR_MAX_DELAY_MS: 10_000,
      ANCHOR_CONCURRENCY: 4,
      LOG_PRETTY: false,
    });
  });

  it.each(Object.keys(required))('requires %s', (name) => {
    expect(envSchema.safeParse({ ...required, [name]: undefined }).success).toBe(false);
  });

  it.each([
    ['another role', 'postgres://ledger_runtime:secret@localhost/ledger'],
    ['a user in the query string', 'postgres://ledger_anchor:s@localhost/ledger?user=postgres'],
    ['another protocol', 'mysql://ledger_anchor:secret@localhost/ledger'],
  ])('refuses a database URL with %s, without repeating it', (_name, url) => {
    const result = envSchema.safeParse({ ...required, LEDGER_ANCHOR_DATABASE_URL: url });

    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).not.toContain('secret');
  });

  it.each([
    'http://localhost:3002',
    'https://localhost:3002/v1',
    'https://localhost:3002?a=1',
    'https://user:password@localhost:3002',
    'not a url',
  ])('refuses the signer URL %s', (url) => {
    expect(envSchema.safeParse({ ...required, ANCHOR_SIGNER_URL: url }).success).toBe(false);
  });

  it('refuses a first retry delay above the longest one', () => {
    const env = {
      ...required,
      ANCHOR_RETRY_BASE_DELAY_MS: '2000',
      ANCHOR_RETRY_MAX_DELAY_MS: '1000',
    };

    expect(envSchema.safeParse(env).success).toBe(false);
  });
});
