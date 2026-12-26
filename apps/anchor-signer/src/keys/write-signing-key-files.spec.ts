import { open, rm } from 'node:fs/promises';
import { writeSigningKeyFiles } from './write-signing-key-files.js';

// A disk that fills up half-way cannot be made with real files.
vi.mock('node:fs/promises', () => ({ open: vi.fn(), rm: vi.fn(() => Promise.resolve()) }));

const options = {
  keyId: 'anchor-test-1',
  validFrom: '2026-01-01T00:00:00.000000Z',
  privateKeyFile: 'signer.key',
  pinnedKeysFile: 'pinned-keys.json',
};

/** Both files can be created; writing the content of `failing` breaks. */
function failWritesTo(failing: string): void {
  vi.mocked(open).mockImplementation((path) =>
    Promise.resolve({
      writeFile: () => (path === failing ? Promise.reject(new Error('ENOSPC')) : Promise.resolve()),
      close: () => Promise.resolve(),
    } as unknown as Awaited<ReturnType<typeof open>>),
  );
}

describe('writeSigningKeyFiles, when a write fails', () => {
  beforeEach(() => {
    vi.mocked(rm).mockClear();
  });

  it.each([
    ['the half-written private key', options.privateKeyFile, [options.privateKeyFile]],
    [
      'the private key and the half-written key file',
      options.pinnedKeysFile,
      [options.privateKeyFile, options.pinnedKeysFile],
    ],
  ])('removes %s', async (_name, failing, removed) => {
    failWritesTo(failing);

    await expect(writeSigningKeyFiles(options)).rejects.toThrow('ENOSPC');
    expect(vi.mocked(rm).mock.calls.map(([path]) => path)).toEqual(removed);
  });
});
