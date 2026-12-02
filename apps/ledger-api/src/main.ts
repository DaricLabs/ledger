import { NestFactory } from '@nestjs/core';
import type { NestNodeApplication } from '@nestjs/platform-node';
import { ConfigService } from '@nestjs/config';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import type { Env } from './core/config/env.config.js';
import { configureNodeApp, createNodeAdapter } from './core/http/node-http.config.js';

async function bootstrap() {
  const app = await NestFactory.create<NestNodeApplication>(AppModule, createNodeAdapter(), {
    bufferLogs: true,
  });
  configureNodeApp(app);

  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();

  const config = app.get<ConfigService<Env, true>>(ConfigService);
  await app.listen(config.get('PORT', { infer: true }));
}
await bootstrap();
