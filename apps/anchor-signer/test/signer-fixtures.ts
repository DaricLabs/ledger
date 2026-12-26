import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ISignerConfig } from '../src/core/config/env.config.js';
import { generateSigningKey } from '../src/keys/generate-signing-key.js';

const DEV_CERTS = fileURLToPath(new URL('../scripts/dev-certs.sh', import.meta.url));

/** A certificate authority with one server and one client certificate. */
export async function makeCertificates(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'signer-tls-'));
  execFileSync('sh', [DEV_CERTS, directory], { stdio: 'pipe' });
  return directory;
}

/** Keys and certificates on disk, and the configuration that points at them. */
export async function makeSignerFiles() {
  const directory = await mkdtemp(join(tmpdir(), 'signer-keys-'));
  const tls = await makeCertificates();
  const { privateKeyPem, pinnedKeyFile } = await generateSigningKey(
    'anchor-test-1',
    '2026-01-01T00:00:00.000000Z',
  );
  const privateKeyFile = join(directory, 'signer.key');
  const pinnedKeysFile = join(directory, 'pinned-keys.json');
  await writeFile(privateKeyFile, privateKeyPem, { mode: 0o600 });
  await writeFile(pinnedKeysFile, pinnedKeyFile);

  const config: ISignerConfig = {
    host: '127.0.0.1',
    port: 0,
    keyId: 'anchor-test-1',
    privateKeyFile,
    pinnedKeysFile,
    tlsCertFile: join(tls, 'anchor-signer.crt'),
    tlsKeyFile: join(tls, 'anchor-signer.key'),
    tlsCaFile: join(tls, 'ca.crt'),
    clientName: 'anchor-worker',
    shutdownGraceMs: 1_000,
    logLevel: 'info',
  };
  const read = (name: string) => readFile(join(tls, name));
  const client = {
    ca: await read('ca.crt'),
    cert: await read('anchor-worker.crt'),
    key: await read('anchor-worker.key'),
  };
  const remove = async () => {
    await Promise.all([directory, tls].map((path) => rm(path, { recursive: true, force: true })));
  };
  return { config, client, directory, privateKeyPem, pinnedKeyFile, remove };
}
