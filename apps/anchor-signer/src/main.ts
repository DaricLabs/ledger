import { once } from 'node:events';
import { loadConfig } from './core/config/env.config.js';
import { createLogger } from './core/logging/logger.js';
import { createSignerServer } from './signer-server.js';

const SERVICE_NAME = 'anchor-signer';

async function bootstrap(): Promise<void> {
  const config = loadConfig(process.env);
  const logger = createLogger({ serviceName: SERVICE_NAME, level: config.logLevel });
  const server = await createSignerServer(config, logger);

  server.listen(config.port, config.host);
  await once(server, 'listening');
  logger.info('signer listening', { host: config.host, port: config.port, keyId: config.keyId });

  // Stop taking connections and let the requests in progress finish. When the
  // last one is done nothing keeps the process alive, and it exits by itself.
  const shutdown = (signal: NodeJS.Signals): void => {
    logger.info('shutting down', { signal });
    server.close();
    setTimeout(() => server.closeAllConnections(), config.shutdownGraceMs).unref();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

try {
  await bootstrap();
} catch (error) {
  createLogger({ serviceName: SERVICE_NAME, level: 'info' }).error('signer failed to start', {
    error,
  });
  process.exitCode = 1;
}
