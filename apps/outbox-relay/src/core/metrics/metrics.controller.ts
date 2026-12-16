import { Controller, Get, Header, Inject } from '@nestjs/common';
import { Registry } from '@prometheus-io/client';
import { METRICS_REGISTRY } from './metrics.constant.js';

@Controller('metrics')
export class MetricsController {
  constructor(@Inject(METRICS_REGISTRY) private readonly registry: Registry) {}

  /**
   * What Prometheus scrapes. It shares the port of the health check, which is meant for the
   * cluster network only: do not expose it to the internet.
   */
  @Get()
  @Header('Content-Type', Registry.PROMETHEUS_CONTENT_TYPE)
  scrape(): Promise<string> {
    return this.registry.metrics();
  }
}
