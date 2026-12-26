import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeSigningKeyFiles } from './write-signing-key-files.js';

describe('writeSigningKeyFiles', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keygen-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true });
  });

  const options = () => ({
    keyId: 'anchor-test-1',
    validFrom: '2026-01-01T00:00:00.000000Z',
    privateKeyFile: join(directory, 'signer.key'),
    pinnedKeysFile: join(directory, 'pinned-keys.json'),
  });

  it('writes a private key that only its owner can read, and the key file', async () => {
    await writeSigningKeyFiles(options());

    expect((await stat(options().privateKeyFile)).mode & 0o777).toBe(0o600);
    expect(await readFile(options().pinnedKeysFile, 'utf8')).toContain('anchor-test-1');
  });

  it('never overwrites a private key', async () => {
    await writeFile(options().privateKeyFile, 'precious');

    await expect(writeSigningKeyFiles(options())).rejects.toThrow('EEXIST');
    expect(await readFile(options().privateKeyFile, 'utf8')).toBe('precious');
  });

  it('never overwrites a key file, and leaves no orphan private key', async () => {
    await writeFile(options().pinnedKeysFile, 'precious');

    await expect(writeSigningKeyFiles(options())).rejects.toThrow('EEXIST');
    expect(await readFile(options().pinnedKeysFile, 'utf8')).toBe('precious');
    await expect(stat(options().privateKeyFile)).rejects.toThrow('ENOENT');
  });
});
