import { SignerSelfTestError } from '../errors/signer-self-test.error.js';
import type { PinnedKeyRing } from '../keys/pinned-key-ring.js';
import type { AlgorithmRegistry } from './algorithm-registry.js';
import type { ISigner } from './ports/signer.port.js';

// Not a header (those start with `{`), so this signature can never pass as an anchor.
const SELF_TEST_MESSAGE = new TextEncoder().encode('daric.ledger.anchor/self-test');

/**
 * A start-up check for the process that signs: sign for real and verify with
 * the pinned public key. It proves that the runtime supports the algorithm and
 * that the private key is the one readers will expect, before any anchor is
 * made.
 *
 * @throws {SignerSelfTestError}
 */
export async function assertSignerMatchesPinnedKey(
  signer: ISigner,
  keys: PinnedKeyRing,
  algorithms: AlgorithmRegistry,
): Promise<void> {
  const key = keys.find(signer.keyId);
  if (!key) {
    throw new SignerSelfTestError(`Key "${signer.keyId}" is not in the pinned key file`);
  }
  if (key.algorithm !== signer.algorithm) {
    throw new SignerSelfTestError(`Key "${signer.keyId}" is pinned for another algorithm`);
  }
  const signature = await signer.sign(SELF_TEST_MESSAGE);
  const verifier = algorithms.signatureVerifier(key.algorithm);
  if (!verifier.verify(SELF_TEST_MESSAGE, signature, key.publicKey)) {
    throw new SignerSelfTestError(`Key "${signer.keyId}" does not match its pinned public key`);
  }
}
