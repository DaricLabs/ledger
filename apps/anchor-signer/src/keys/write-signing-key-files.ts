import { rm, writeFile } from 'node:fs/promises';
import { generateSigningKey } from './generate-signing-key.js';

export interface ISigningKeyFiles {
  readonly keyId: string;
  readonly validFrom: string;
  readonly privateKeyFile: string;
  readonly pinnedKeysFile: string;
}

/**
 * Makes a key and writes both files, or neither. An existing file is never
 * overwritten: a lost private key cannot be made again, and a lost public key
 * makes its anchors unverifiable.
 */
export async function writeSigningKeyFiles(options: ISigningKeyFiles): Promise<void> {
  const { keyId, validFrom, privateKeyFile, pinnedKeysFile } = options;
  const { privateKeyPem, pinnedKeyFile } = await generateSigningKey(keyId, validFrom);

  await writeFile(privateKeyFile, privateKeyPem, { mode: 0o600, flag: 'wx' });
  try {
    await writeFile(pinnedKeysFile, pinnedKeyFile, { flag: 'wx' });
  } catch (error) {
    await rm(privateKeyFile); // made just now and never used
    throw error;
  }
}
