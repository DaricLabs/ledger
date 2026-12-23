import { InvalidSigningKeyError } from '../errors/invalid-signing-key.error.js';
import { SignerSelfTestError } from '../errors/signer-self-test.error.js';
import {
  generateEd25519Key,
  generateMlDsaKey,
  keyEntry,
  keyRing,
  testAlgorithms,
} from '../testing/test-algorithms.js';
import { MlDsa65Signer } from './adapters/ml-dsa-65-signer.adapter.js';
import { assertSignerMatchesPinnedKey } from './assert-signer-matches-pinned-key.js';

const algorithms = testAlgorithms();
const key = generateMlDsaKey('anchor-test-1');

describe('assertSignerMatchesPinnedKey', () => {
  it('passes when the private key belongs to the pinned public key', async () => {
    await expect(
      assertSignerMatchesPinnedKey(key.signer, keyRing(keyEntry(key)), algorithms),
    ).resolves.toBeUndefined();
  });

  it.each([
    ['another key pair under the same id', generateMlDsaKey('anchor-test-1')],
    ['no key with that id', generateMlDsaKey('anchor-test-2')],
    ['another algorithm under that id', generateEd25519Key('anchor-test-1')],
  ])('fails for %s', async (_name, pinned) => {
    await expect(
      assertSignerMatchesPinnedKey(key.signer, keyRing(keyEntry(pinned)), algorithms),
    ).rejects.toThrow(SignerSelfTestError);
  });
});

describe('MlDsa65Signer', () => {
  it.each([
    ['text that is not a key', 'nope'],
    ['a public key', key.publicKey],
    ['a key of another type', generateEd25519Key('x').privateKey],
  ])('refuses %s', (_name, pem) => {
    expect(() => MlDsa65Signer.fromPem('anchor-test-1', pem)).toThrow(InvalidSigningKeyError);
  });

  it('does not expose the private key when serialized', () => {
    expect(JSON.parse(JSON.stringify(key.signer))).toEqual({
      keyId: 'anchor-test-1',
      algorithm: 'ml-dsa-65',
    });
  });
});
