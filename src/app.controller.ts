import {
  Controller,
  Get,
  ServiceUnavailableException,
  Version,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { AppService } from './app.service';
import { PrismaService } from './prisma/prisma.service';

@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    private readonly prisma: PrismaService,
  ) {}

  // Keep the root response outside URI versioning so platform probes that
  // request / (including HEAD requests) do not become unmatched API faults.
  @Version(VERSION_NEUTRAL)
  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  // Exempted from the global 20-req/60s throttle — uptime monitors and
  // platform health checks (Render's included) typically ping far more
  // often than that, and a healthy service shouldn't report itself as
  // down just because it's being watched closely.
  @Get('health')
  @SkipThrottle()
  async health() {
    try {
      // A trivial query is the actual check — a service that's "up" but
      // can't reach its database isn't meaningfully healthy for anything
      // this app does.
      await this.prisma.$queryRaw`SELECT 1`;
      return {
        status: 'ok',
        database: 'connected',
        timestamp: new Date().toISOString(),
      };
    } catch {
      throw new ServiceUnavailableException({
        status: 'error',
        database: 'unreachable',
      });
    }
  }
}
