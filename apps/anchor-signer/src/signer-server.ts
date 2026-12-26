import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:https';
import {
  AlgorithmRegistry,
  assertSignerMatchesPinnedKey,
  MlDsa65Signer,
  PinnedKeyRing,
  toUtcTimestamp,
} from '@ledger/anchoring';
import type { ISignerConfig } from './core/config/env.config.js';
import type { ILogger } from './core/logging/logger.js';
import { SignAnchorUseCase } from './signing/application/use-cases/sign-anchor.use-case.js';
import { assertKeyMaySign } from './signing/domain/policies/assert-key-may-sign.policy.js';
import { createSigningHandler } from './signing/presentation/http/signing.handler.js';

/**
 * Loads the keys and certificates, proves that the signing key works, and
 * returns a server that is not listening yet. Anything wrong stops the start.
 *
 * Files are read once: a new key file (rotation, revocation) needs a restart.
 */
export async function createSignerServer(
  config: ISignerConfig,
  logger: ILogger,
  now: () => Date = () => new Date(),
): Promise<Server> {
  const algorithms = AlgorithmRegistry.standard();
  const keys = await PinnedKeyRing.load(config.pinnedKeysFile, algorithms);
  const signer = MlDsa65Signer.fromPem(config.keyId, await readFile(config.privateKeyFile, 'utf8'));
  await assertSignerMatchesPinnedKey(signer, keys, algorithms);
  assertKeyMaySign(keys, signer.keyId, toUtcTimestamp(now()));

  const [cert, key, ca] = await Promise.all(
    [config.tlsCertFile, config.tlsKeyFile, config.tlsCaFile].map((path) => readFile(path)),
  );
  const server = createServer(
    {
      cert,
      key,
      // Replaces the public authorities: only certificates of this one are accepted.
      ca,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.3',
      // One small request from one client: anything slow or large is wrong.
      handshakeTimeout: 10_000,
      headersTimeout: 5_000,
      requestTimeout: 10_000,
      connectionsCheckingInterval: 1_000,
    },
    createSigningHandler({
      signAnchor: new SignAnchorUseCase(signer, keys, algorithms, now),
      algorithms,
      clientName: config.clientName,
      logger,
    }),
  );
  server.maxConnections = 100;
  server.on('tlsClientError', (error: NodeJS.ErrnoException, socket) => {
    logger.warn('TLS handshake refused', {
      code: error.code,
      remoteAddress: socket.remoteAddress,
    });
  });
  return server;
}
