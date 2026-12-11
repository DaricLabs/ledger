import { Inject, Module } from '@nestjs/common';
import type { OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.config.js';
import { KAFKA_PRODUCER } from './kafka.constant.js';
import { createKafkaProducer, type KafkaProducer } from './kafka-producer.config.js';

@Module({
  providers: [
    {
      provide: KAFKA_PRODUCER,
      inject: [ConfigService],
      // One producer for the whole process. It is lazy: no connection opens here, so the app
      // starts even when the broker is down, and the relay logs the failure and tries again.
      useFactory: (config: ConfigService<Env, true>): KafkaProducer =>
        createKafkaProducer({
          brokers: config.get('KAFKA_BROKERS', { infer: true }),
          clientId: config.get('KAFKA_CLIENT_ID', { infer: true }),
        }),
    },
  ],
  exports: [KAFKA_PRODUCER],
})
export class KafkaModule implements OnApplicationShutdown {
  constructor(@Inject(KAFKA_PRODUCER) private readonly producer: KafkaProducer) {}

  /**
   * Runs after the relay has stopped (its `beforeApplicationShutdown` hook comes first),
   * so no send is still going on.
   */
  async onApplicationShutdown(): Promise<void> {
    await this.producer.close();
  }
}
