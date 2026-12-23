import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AlgorithmRegistry } from '../crypto/algorithm-registry.js';
import { InvalidPinnedKeysError } from '../errors/invalid-pinned-keys.error.js';
import { UnsupportedAlgorithmError } from '../errors/unsupported-algorithm.error.js';
import {
  generateEd25519Key,
  generateMlDsaKey,
  keyEntry,
  keyFile,
} from '../testing/test-algorithms.js';
import { PinnedKeyRing } from './pinned-key-ring.js';

const algorithms = AlgorithmRegistry.standard();
const key = generateMlDsaKey('anchor-test-1');
const ed25519 = generateEd25519Key('anchor-test-2');

describe('PinnedKeyRing', () => {
  it('loads a key file from disk', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pinned-keys-'));
    const path = join(directory, 'keys.json');
    await writeFile(path, keyFile(keyEntry(key)));

    const keys = await PinnedKeyRing.load(path, algorithms);
    await rm(directory, { recursive: true });

    expect(keys.find('anchor-test-1')?.publicKey).toBe(key.publicKey);
    expect(keys.find('unknown')).toBeUndefined();
  });

  it.each<[string, string]>([
    ['text that is not JSON', '{'],
    ['another file version', JSON.stringify({ version: 2, keys: [keyEntry(key)] })],
    ['no keys', keyFile()],
    ['a key listed twice', keyFile(keyEntry(key), keyEntry(key))],
    ['an unknown member', keyFile(keyEntry(key, { revokedat: null }))],
    ['a missing member', keyFile(keyEntry(key, { revokedAt: undefined }))],
    ['a private key', keyFile(keyEntry(key, { publicKey: key.privateKey }))],
    [
      'a private key after a public key',
      keyFile(keyEntry(key, { publicKey: key.publicKey + key.privateKey })),
    ],
    ['two public keys', keyFile(keyEntry(key, { publicKey: key.publicKey + key.publicKey }))],
    ['text before the key', keyFile(keyEntry(key, { publicKey: `x\n${key.publicKey}` }))],
    ['a key of another type', keyFile(keyEntry(key, { publicKey: ed25519.publicKey }))],
    [
      'a validity that ends first',
      keyFile(keyEntry(key, { validUntil: '2025-01-01T00:00:00.000000Z' })),
    ],
    ['a revocation that is not a time', keyFile(keyEntry(key, { revokedAt: true }))],
  ])('refuses %s', (_name, text) => {
    expect(() => PinnedKeyRing.parse(text, algorithms)).toThrow(InvalidPinnedKeysError);
  });

  it('refuses an algorithm it does not know', () => {
    expect(() => PinnedKeyRing.parse(keyFile(keyEntry(ed25519)), algorithms)).toThrow(
      UnsupportedAlgorithmError,
    );
  });
});
