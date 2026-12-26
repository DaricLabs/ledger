import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  InvalidPinnedKeysError,
  InvalidSigningKeyError,
  SignerSelfTestError,
} from '@ledger/anchoring';
import { makeSignerFiles } from '../test/signer-fixtures.js';
import { createLogger } from './core/logging/logger.js';
import { generateSigningKey } from './keys/generate-signing-key.js';
import { createSignerServer } from './signer-server.js';
import { SigningKeyNotActiveError } from './signing/domain/errors/signing-key-not-active.error.js';

const logger = createLogger({ serviceName: 'test', level: 'silent' });

describe('createSignerServer', () => {
  let files: Awaited<ReturnType<typeof makeSignerFiles>>;

  beforeAll(async () => {
    files = await makeSignerFiles();
  });

  afterAll(async () => {
    await files.remove();
  });

  async function fileWith(name: string, content: string): Promise<string> {
    const path = join(files.directory, name);
    await writeFile(path, content);
    return path;
  }

  it('starts with a matching key, key file and certificates', async () => {
    await expect(createSignerServer(files.config, logger)).resolves.toBeDefined();
  });

  it('does not start with a private key that is not the pinned one', async () => {
    const other = await generateSigningKey('anchor-test-1', '2026-01-01T00:00:00.000000Z');
    const privateKeyFile = await fileWith('other.key', other.privateKeyPem);

    await expect(createSignerServer({ ...files.config, privateKeyFile }, logger)).rejects.toThrow(
      SignerSelfTestError,
    );
  });

  it('does not start with a key id that is not pinned', async () => {
    await expect(
      createSignerServer({ ...files.config, keyId: 'anchor-test-9' }, logger),
    ).rejects.toThrow(SignerSelfTestError);
  });

  it('does not start with a revoked key', async () => {
    const pinnedKeysFile = await fileWith(
      'revoked.json',
      files.pinnedKeyFile.replace(
        '"revokedAt": null',
        '"revokedAt": "2026-02-01T00:00:00.000000Z"',
      ),
    );

    await expect(createSignerServer({ ...files.config, pinnedKeysFile }, logger)).rejects.toThrow(
      SigningKeyNotActiveError,
    );
  });

  it('does not start before the key is valid', async () => {
    await expect(
      createSignerServer(files.config, logger, () => new Date('2025-12-31T23:59:59Z')),
    ).rejects.toThrow(SigningKeyNotActiveError);
  });

  it('does not start with a damaged key file', async () => {
    const pinnedKeysFile = await fileWith('damaged.json', '{');

    await expect(createSignerServer({ ...files.config, pinnedKeysFile }, logger)).rejects.toThrow(
      InvalidPinnedKeysError,
    );
  });

  it('does not start with a damaged private key', async () => {
    const privateKeyFile = await fileWith('damaged.key', 'nope');

    await expect(createSignerServer({ ...files.config, privateKeyFile }, logger)).rejects.toThrow(
      InvalidSigningKeyError,
    );
  });
});
