import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The script of the signer that makes the certificates of the mutual TLS link. */
const script = fileURLToPath(
  new URL('../../../anchor-signer/scripts/dev-certs.sh', import.meta.url),
);

/** Makes a new certificate authority and both certificates in `directory`. Needs `openssl`. */
export function makeDevCerts(directory: string) {
  execFileSync('sh', [script, directory], { stdio: 'ignore' });
  const file = (name: string) => join(directory, name);
  return {
    caFile: file('ca.crt'),
    signerCertFile: file('anchor-signer.crt'),
    signerKeyFile: file('anchor-signer.key'),
    workerCertFile: file('anchor-worker.crt'),
    workerKeyFile: file('anchor-worker.key'),
    ca: readFileSync(file('ca.crt')),
    signerCert: readFileSync(file('anchor-signer.crt')),
    signerKey: readFileSync(file('anchor-signer.key')),
    workerCert: readFileSync(file('anchor-worker.crt')),
    workerKey: readFileSync(file('anchor-worker.key')),
  };
}
