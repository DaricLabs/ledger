import { Controller, Get } from '@nestjs/common';

@Controller('health')
export class HealthController {
  /**
   * Liveness check: answers "is the process running?".
   * It does not touch the database or the signer on purpose, so an outage of
   * either does not make an orchestrator restart a healthy process.
   */
  @Get()
  check(): { status: 'ok' } {
    return { status: 'ok' };
  }
}
