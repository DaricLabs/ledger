import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import {
  encodeSignedAnchor,
  parseSignAnchorRequest,
  SHA_256,
  SIGN_ANCHOR_PATH,
  type ISignAnchorRequest,
} from '@ledger/anchoring';
import { makeDevCerts } from '../../../../test/support/dev-certs.js';
import { makeKey, signAsAsked } from '../../../../test/support/signing.js';
import { SignerRefusedError } from '../../domain/errors/signer-refused.error.js';
import { SignerUnavailableError } from '../../domain/errors/signer-unavailable.error.js';
import { HttpsAnchorSigner, type ISignerClientOptions } from './https-anchor-signer.adapter.js';

const key = makeKey();
const request: ISignAnchorRequest = {
  organizationId: '01930000-0000-7000-8000-000000000001',
  ledgerId: '01930000-0000-7000-8000-000000000002',
  toSeq: 3n,
  root: new Uint8Array(32).fill(7),
  hashAlgorithm: SHA_256,
  previous: null,
};

type Handler = (incoming: IncomingMessage, outgoing: ServerResponse) => unknown;

const reply = (outgoing: ServerResponse, status: number, body: string) =>
  outgoing.writeHead(status, { 'content-type': 'application/json' }).end(body);

const sign: Handler = async (incoming, outgoing) => {
  const asked = parseSignAnchorRequest(await text(incoming));
  reply(outgoing, 200, encodeSignedAnchor(await signAsAsked(key, asked)));
};

describe('HttpsAnchorSigner', () => {
  let directory: string;
  let certs: ReturnType<typeof makeDevCerts>;
  let server: Server;
  let url: string;
  let handle: Handler;
  let connections = 0;
  const clients: HttpsAnchorSigner[] = [];
  const signal = new AbortController().signal;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'anchor-worker-tls-'));
    certs = makeDevCerts(join(directory, 'tls'));
    server = createServer(
      {
        cert: certs.signerCert,
        key: certs.signerKey,
        ca: certs.ca,
        requestCert: true,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.3',
      },
      (incoming, outgoing) => void handle(incoming, outgoing),
    );
    server.on('secureConnection', () => connections++);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    clients.splice(0).forEach((client) => client.onApplicationShutdown());
    server.closeAllConnections();
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });

  function client(options: Partial<ISignerClientOptions> = {}): HttpsAnchorSigner {
    const signer = new HttpsAnchorSigner({
      url,
      cert: certs.workerCert,
      key: certs.workerKey,
      ca: certs.ca,
      timeoutMs: 5_000,
      maxConnections: 2,
      ...options,
    });
    clients.push(signer);
    return signer;
  }

  it('sends the request and reads the signed anchor, over one kept connection', async () => {
    const paths: (string | undefined)[] = [];
    handle = (incoming, outgoing) => {
      paths.push(incoming.url);
      return sign(incoming, outgoing);
    };
    const signer = client();
    const before = connections;

    const first = await signer.sign(request, signal);
    await signer.sign(request, signal);

    expect(first.header.toSeq).toBe(3n);
    expect(first.header.root).toEqual(request.root);
    expect(paths).toEqual([SIGN_ANCHOR_PATH, SIGN_ANCHOR_PATH]);
    expect(connections - before).toBe(1);
  });

  it('reports a refusal of the request', async () => {
    handle = (_incoming, outgoing) =>
      reply(outgoing, 422, '{"errorCode":"PREVIOUS_ANCHOR_REFUSED","errorMessage":"revoked"}');

    await expect(client().sign(request, signal)).rejects.toThrow(SignerRefusedError);
    await expect(client().sign(request, signal)).rejects.toMatchObject({
      signerCode: 'PREVIOUS_ANCHOR_REFUSED',
    });
  });

  it.each([
    [503, '{"errorCode":"SIGNING_KEY_NOT_ACTIVE","errorMessage":"expired"}', '503'],
    [403, '{"errorCode":"CLIENT_NOT_ALLOWED","errorMessage":"no"}', '403 CLIENT_NOT_ALLOWED'],
    [502, '<html>bad gateway</html>', '502 UNKNOWN'],
    [200, '{"header": null}', 'cannot be read'],
    [200, 'x'.repeat(200_000), 'No answer'],
  ])('calls a %i answer %s a signer that is not working', async (status, body, message) => {
    handle = (_incoming, outgoing) => reply(outgoing, status, body);

    const run = client().sign(request, signal);

    await expect(run).rejects.toThrow(SignerUnavailableError);
    await expect(run).rejects.toThrow(message);
  });

  it('gives up after the timeout', async () => {
    handle = () => {};

    await expect(client({ timeoutMs: 100 }).sign(request, signal)).rejects.toThrow('timeout');
  });

  it('gives up when it is aborted', async () => {
    const abort = new AbortController();
    handle = () => abort.abort(new Error('the worker is stopping'));

    await expect(client().sign(request, abort.signal)).rejects.toThrow('the worker is stopping');
  });

  it('does not talk to a server that another authority certified', async () => {
    const other = makeDevCerts(join(directory, 'other'));
    handle = sign;

    await expect(client({ ca: other.ca }).sign(request, signal)).rejects.toThrow(
      SignerUnavailableError,
    );
  });

  it('reports a signer that is not there', async () => {
    await expect(client({ url: 'https://127.0.0.1:1' }).sign(request, signal)).rejects.toThrow(
      'No answer from the signer',
    );
  });
});
