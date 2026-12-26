import { once } from 'node:events';
import { readFile, rm } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { makeCertificates } from '../../../test/signer-fixtures.js';
import { createShutdown } from './create-shutdown.js';

// Without the cut, these connections outlive the test timeout.
describe('createShutdown', () => {
  let tls: string;
  let cert: Buffer;
  let key: Buffer;
  let ca: Buffer;

  beforeAll(async () => {
    tls = await makeCertificates();
    [cert, key, ca] = await Promise.all(
      ['anchor-signer.crt', 'anchor-signer.key', 'ca.crt'].map((name) => readFile(join(tls, name))),
    );
  });

  afterAll(async () => {
    await rm(tls, { recursive: true });
  });

  async function start(
    graceMs: number,
  ): Promise<{ server: Server; shutdown: () => void; port: number }> {
    const server = createServer({ cert, key });
    const shutdown = createShutdown(server, graceMs);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { server, shutdown, port: (server.address() as AddressInfo).port };
  }

  it('cuts a connection that never finishes the TLS handshake', async () => {
    const { server, shutdown, port } = await start(100);
    const accepted = once(server, 'connection');
    const client = connect(port, '127.0.0.1').on('error', () => {});
    await accepted;

    shutdown();

    await once(server, 'close');
    client.destroy();
  });

  it('cuts a request that never finishes', async () => {
    const { server, shutdown, port } = await start(100);
    const received = once(server, 'request');
    const client = request({ host: '127.0.0.1', port, ca, method: 'POST', agent: false });
    client.on('error', () => {});
    client.write('half a body');
    await received;

    shutdown();

    await once(server, 'close');
  });

  it('does not wait for the grace period when nothing is open', async () => {
    const { server, shutdown } = await start(60_000);

    shutdown();

    await once(server, 'close');
  });
});
