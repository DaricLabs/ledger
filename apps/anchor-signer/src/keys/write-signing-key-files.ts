import { open, rm } from 'node:fs/promises';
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

  const created: string[] = [];
  // `wx` fails on an existing file, so a path is noted only when this call made it.
  const createFile = async (path: string, content: string, mode?: number): Promise<void> => {
    const file = await open(path, 'wx', mode);
    created.push(path);
    try {
      await file.writeFile(content);
    } finally {
      await file.close();
    }
  };

  try {
    await createFile(privateKeyFile, privateKeyPem, 0o600);
    await createFile(pinnedKeysFile, pinnedKeyFile);
  } catch (error) {
    // Also a half-written file. Made just now and never used, so safe to remove;
    // a failed removal must not hide the error that matters.
    await Promise.allSettled(created.map((path) => rm(path)));
    throw error;
  }
}
