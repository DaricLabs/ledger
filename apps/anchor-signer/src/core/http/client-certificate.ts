import type { X509Certificate } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { TLSSocket } from 'node:tls';

/**
 * The client certificate, if it was made for `name`. The TLS handshake has
 * already proved that our authority signed it; this says which service it is,
 * so that another certificate of the same authority is not enough.
 */
export function clientCertificateFor(
  request: IncomingMessage,
  name: string,
): X509Certificate | undefined {
  const certificate = (request.socket as TLSSocket).getPeerX509Certificate();
  // Only a DNS name in the certificate counts: no common name, no wildcard.
  const matches = certificate?.checkHost(name, { subject: 'never', wildcards: false });
  return matches ? certificate : undefined;
}
