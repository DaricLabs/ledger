import { Module } from '@nestjs/common';
import { Registry, collectDefaultMetrics } from '@prometheus-io/client';
import { METRICS_REGISTRY } from './metrics.constant.js';
import { MetricsController } from './metrics.controller.js';

@Module({
  controllers: [MetricsController],
  providers: [
    {
      provide: METRICS_REGISTRY,
      // The registry of this app only (not the library's global one), so two apps in one
      // process, like in tests, never share or clash on metric names.
      useFactory: (): Registry => {
        const registry = new Registry();
        // Memory, CPU, event loop lag, garbage collection and the like, for every Node.js app.
        collectDefaultMetrics({ register: registry });
        return registry;
      },
    },
  ],
  exports: [METRICS_REGISTRY],
})
export class MetricsModule {}
