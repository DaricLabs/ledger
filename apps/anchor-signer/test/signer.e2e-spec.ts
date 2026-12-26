import { once } from 'node:events';
import { Agent, request as httpsRequest, type RequestOptions, type Server } from 'node:https';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import {
  AlgorithmRegistry,
  checkAnchorSignature,
  encodeSignAnchorRequest,
  MAX_SIGNER_MESSAGE_BYTES,
  parseSignedAnchor,
  PinnedKeyRing,
  SIGN_ANCHOR_PATH,
  type ISignAnchorRequest,
} from '@ledger/anchoring';
import { createLogger } from '../src/core/logging/logger.js';
import { createSignerServer } from '../src/signer-server.js';
import { makeCertificates, makeSignerFiles } from './signer-fixtures.js';

const algorithms = AlgorithmRegistry.standard();

const genesis: ISignAnchorRequest = {
  organizationId: '01930000-0000-7000-8000-000000000001',
  ledgerId: '01930000-0000-7000-8000-000000000002',
  toSeq: 2n,
  root: new Uint8Array(32).fill(7),
  hashAlgorithm: 'sha-256',
  previous: null,
};

interface ICallOptions extends Omit<RequestOptions, 'headers'> {
  headers?: Record<string, string>;
  body?: string;
}

describe('anchor signer (e2e)', () => {
  let files: Awaited<ReturnType<typeof makeSignerFiles>>;
  let server: Server;
  let port: number;
  const logLines: string[] = [];

  beforeAll(async () => {
    files = await makeSignerFiles();
    const logger = createLogger({
      serviceName: 'anchor-signer',
      level: 'info',
      write: (line) => logLines.push(line),
    });
    server = await createSignerServer(files.config, logger);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
    await files.remove();
  });

  function call(options: ICallOptions = {}): Promise<{ status: number; body: string }> {
    const { body = encodeSignAnchorRequest(genesis), headers, ...rest } = options;
    return new Promise((resolve, reject) => {
      const request = httpsRequest(
        {
          host: '127.0.0.1',
          port,
          path: SIGN_ANCHOR_PATH,
          method: 'POST',
          agent: false,
          ...files.client,
          headers: { 'content-type': 'application/json', ...headers },
          ...rest,
        },
        (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => (text += chunk));
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text }));
        },
      );
      request.on('error', reject);
      request.end(body);
    });
  }

  it('signs a chain that the pinned key verifies', async () => {
    const keys = PinnedKeyRing.parse(files.pinnedKeyFile, algorithms);

    const first = parseSignedAnchor((await call()).body);
    const response = await call({
      body: encodeSignAnchorRequest({ ...genesis, toSeq: 5n, previous: first }),
    });
    const second = parseSignedAnchor(response.body);

    expect(response.status).toBe(200);
    expect(checkAnchorSignature(first, keys, algorithms)).toBe('VALID');
    expect(checkAnchorSignature(second, keys, algorithms)).toBe('VALID');
    expect(() => second.header.assertContinues(first.header, algorithms)).not.toThrow();
  });

  it('reads the media type in any case, with parameters', async () => {
    const headers = { 'content-type': 'Application/JSON; charset=utf-8' };

    await expect(call({ headers })).resolves.toMatchObject({ status: 200 });
  });

  it('writes an audit line for a signature, without any secret', async () => {
    logLines.length = 0;

    const anchor = parseSignedAnchor((await call()).body);

    expect(logLines.map((line) => JSON.parse(line) as object)).toContainEqual(
      expect.objectContaining({
        msg: 'anchor signed',
        ledgerId: genesis.ledgerId,
        toSeq: '2',
        digest: Buffer.from(anchor.header.digest(algorithms)).toString('hex'),
      }),
    );
    expect(logLines.join('')).not.toContain('PRIVATE KEY');
  });

  it('refuses to continue a forged previous anchor', async () => {
    const first = parseSignedAnchor((await call()).body);
    const forged = { ...first, signature: new Uint8Array(first.signature.length) };

    const response = await call({
      body: encodeSignAnchorRequest({ ...genesis, toSeq: 5n, previous: forged }),
    });

    expect(response.status).toBe(422);
    expect(JSON.parse(response.body)).toMatchObject({ errorCode: 'PREVIOUS_ANCHOR_REFUSED' });
  });

  it.each<[string, ICallOptions, number]>([
    ['a body that is not a request', { body: '{}' }, 400],
    ['another content type', { headers: { 'content-type': 'text/plain' } }, 415],
    ['another method', { method: 'PUT' }, 405],
    ['another path', { path: '/' }, 404],
    ['a body that is too large', { body: ' '.repeat(MAX_SIGNER_MESSAGE_BYTES + 1) }, 413],
  ])('refuses %s', async (_name, options, status) => {
    await expect(call(options)).resolves.toMatchObject({ status });
  });

  it('serves a client that resumes its TLS session', async () => {
    // A resumed handshake sends no certificate again; the identity must still be known.
    const reused: boolean[] = [];
    const record = (socket: TLSSocket) => reused.push(socket.isSessionReused());
    server.on('secureConnection', record);
    const agent = new Agent({ keepAlive: false });

    const first = await call({ agent });
    const second = await call({ agent });
    agent.destroy();
    server.off('secureConnection', record);

    expect(reused).toEqual([false, true]);
    expect([first.status, second.status]).toEqual([200, 200]);
  });

  it('does not talk to a client without a certificate', async () => {
    await expect(call({ cert: undefined, key: undefined })).rejects.toThrow();
  });

  it('does not talk to a client of another authority', async () => {
    const other = await makeCertificates();
    const cert = await readFile(join(other, 'anchor-worker.crt'));
    const key = await readFile(join(other, 'anchor-worker.key'));

    await rm(other, { recursive: true });

    await expect(call({ cert, key })).rejects.toThrow();
  });

  it('does not accept TLS 1.2', async () => {
    await expect(call({ maxVersion: 'TLSv1.2' })).rejects.toThrow();
  });

  it('refuses a certificate of the right authority with the wrong name', async () => {
    const strict = await createSignerServer(
      { ...files.config, clientName: 'someone-else' },
      createLogger({ serviceName: 'anchor-signer', level: 'silent' }),
    );
    strict.listen(0, '127.0.0.1');
    await once(strict, 'listening');

    const response = await call({ port: (strict.address() as AddressInfo).port });
    strict.closeAllConnections();
    strict.close();

    expect(response.status).toBe(403);
  });
});
