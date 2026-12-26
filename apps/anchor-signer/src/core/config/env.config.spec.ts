import { InvalidConfigError, loadConfig } from './env.config.js';

const required = {
  ANCHOR_SIGNER_KEY_ID: 'anchor-test-1',
  ANCHOR_SIGNER_PRIVATE_KEY_FILE: 'signer.key',
  ANCHOR_PINNED_KEYS_FILE: 'keys.json',
  ANCHOR_SIGNER_TLS_CERT_FILE: 'tls.crt',
  ANCHOR_SIGNER_TLS_KEY_FILE: 'tls.key',
  ANCHOR_SIGNER_TLS_CA_FILE: 'ca.crt',
};

describe('loadConfig', () => {
  it('uses safe defaults', () => {
    expect(loadConfig(required)).toMatchObject({
      host: '127.0.0.1',
      port: 3002,
      clientName: 'anchor-worker',
      shutdownGraceMs: 10_000,
      logLevel: 'info',
    });
  });

  it('names every missing variable at once', () => {
    expect(() => loadConfig({})).toThrow(
      /ANCHOR_SIGNER_KEY_ID is required.*ANCHOR_SIGNER_TLS_CA_FILE is required/,
    );
  });

  it.each([
    ['PORT', '0'],
    ['PORT', '65536'],
    ['PORT', '3e3'],
    ['ANCHOR_SIGNER_SHUTDOWN_GRACE_MS', '-1'],
    ['LOG_LEVEL', 'toString'],
    ['ANCHOR_SIGNER_CLIENT_NAME', ''],
  ])('refuses %s=%j', (name, value) => {
    expect(() => loadConfig({ ...required, [name]: value })).toThrow(InvalidConfigError);
  });
});
