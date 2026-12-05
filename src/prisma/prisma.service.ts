import { Injectable, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

const POOLER_DEFAULTS = {
  connection_limit: { env: 'PRISMA_CONNECTION_LIMIT', fallback: '5' },
  pool_timeout: { env: 'PRISMA_POOL_TIMEOUT', fallback: '20' },
  connect_timeout: { env: 'PRISMA_CONNECT_TIMEOUT', fallback: '30' },
} as const;

/**
 * Keep the application-side pool small when using Supabase's shared
 * transaction pooler. Direct/session URLs are left untouched.
 */
export function configurePrismaDatabaseUrl(
  databaseUrl: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!databaseUrl) return databaseUrl;

  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    // Leave malformed values for Prisma to report with its normal validation.
    return databaseUrl;
  }

  if (url.port !== '6543') return databaseUrl;

  // Supavisor transaction mode does not support Prisma's prepared statements.
  url.searchParams.set('pgbouncer', 'true');

  for (const [parameter, setting] of Object.entries(POOLER_DEFAULTS)) {
    const configured = env[setting.env];
    const parsed = configured === undefined || configured === ''
      ? Number.NaN
      : Number(configured);

    if (Number.isSafeInteger(parsed) && parsed > 0) {
      url.searchParams.set(parameter, String(parsed));
    } else if (!url.searchParams.has(parameter)) {
      // Invalid or absent overrides must not suppress the safe default.
      url.searchParams.set(parameter, setting.fallback);
    }
  }

  return url.toString();
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit {
  constructor() {
    const databaseUrl = configurePrismaDatabaseUrl(process.env.DATABASE_URL);
    super(
      databaseUrl
        ? { datasources: { db: { url: databaseUrl } } }
        : undefined,
    );
  }

  async onModuleInit() {
    await this.$connect();
  }
}
