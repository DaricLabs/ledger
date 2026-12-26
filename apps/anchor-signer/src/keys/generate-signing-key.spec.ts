import { InvalidPinnedKeysError } from '@ledger/anchoring';
import { generateSigningKey } from './generate-signing-key.js';

const VALID_FROM = '2026-01-01T00:00:00.000000Z';

describe('generateSigningKey', () => {
  it('makes a private key and a key file that holds only the public half', async () => {
    const { privateKeyPem, pinnedKeyFile } = await generateSigningKey('anchor-test-1', VALID_FROM);

    expect(privateKeyPem).toContain('BEGIN PRIVATE KEY');
    expect(pinnedKeyFile).not.toContain('PRIVATE');
    expect(JSON.parse(pinnedKeyFile)).toMatchObject({
      version: 1,
      keys: [{ keyId: 'anchor-test-1', validFrom: VALID_FROM, revokedAt: null }],
    });
  });

  it('refuses a bad key id', async () => {
    await expect(generateSigningKey('../key', VALID_FROM)).rejects.toThrow(/key ?id/i);
  });

  it('refuses a bad time', async () => {
    await expect(generateSigningKey('anchor-test-1', '2026-01-01')).rejects.toThrow(
      InvalidPinnedKeysError,
    );
  });
});
