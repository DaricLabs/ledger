/**
 * Makes a signing key: the private key, readable by its owner only, and a
 * pinned key file with its public half. See the README for the usage.
 */
import { parseArgs } from 'node:util';
import { toUtcTimestamp } from '@ledger/anchoring';
import { writeSigningKeyFiles } from './keys/write-signing-key-files.js';

const { values } = parseArgs({
  options: {
    'key-id': { type: 'string' },
    'private-key-out': { type: 'string' },
    'pinned-keys-out': { type: 'string' },
    'valid-from': { type: 'string' },
  },
});
const keyId = values['key-id'];
const privateKeyFile = values['private-key-out'];
const pinnedKeysFile = values['pinned-keys-out'];

if (!keyId || !privateKeyFile || !pinnedKeysFile) {
  console.error(
    'Usage: keygen --key-id <id> --private-key-out <path> --pinned-keys-out <path> [--valid-from <utc-time>]',
  );
  process.exitCode = 1;
} else {
  const validFrom = values['valid-from'] ?? toUtcTimestamp(new Date());
  await writeSigningKeyFiles({ keyId, validFrom, privateKeyFile, pinnedKeysFile });
  console.log(`Wrote ${privateKeyFile} and ${pinnedKeysFile}`);
}
