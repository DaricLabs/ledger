import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { NodeAdapter, type NestNodeApplication } from '@nestjs/platform-node';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import type { Env } from './core/config/env.config.js';

async function bootstrap() {
  // The listener serves probes and metrics only and takes no request body, so no body parser.
  const app = await NestFactory.create<NestNodeApplication>(AppModule, new NodeAdapter(), {
    bufferLogs: true,
    bodyParser: false,
  });

  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();

  const config = app.get<ConfigService<Env, true>>(ConfigService);
  await app.listen(config.get('PORT', { infer: true }));
}
await bootstrap();
