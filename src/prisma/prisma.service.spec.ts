import { Test, TestingModule } from '@nestjs/testing';
import {
  configurePrismaDatabaseUrl,
  PrismaService,
} from './prisma.service';

describe('PrismaService', () => {
  let service: PrismaService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PrismaService],
    }).compile();

    service = module.get<PrismaService>(PrismaService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

describe('configurePrismaDatabaseUrl', () => {
  it('adds bounded Prisma pool settings for the Supabase transaction pooler', () => {
    const result = configurePrismaDatabaseUrl(
      'postgresql://postgres.project:secret@aws-1-eu-central-1.pooler.supabase.com:6543/postgres?sslmode=require',
      {},
    );

    const parsed = new URL(result!);
    expect(parsed.searchParams.get('pgbouncer')).toBe('true');
    expect(parsed.searchParams.get('connection_limit')).toBe('5');
    expect(parsed.searchParams.get('pool_timeout')).toBe('20');
    expect(parsed.searchParams.get('connect_timeout')).toBe('30');
    expect(parsed.searchParams.get('sslmode')).toBe('require');
  });

  it('leaves direct and session-mode database URLs unchanged', () => {
    const direct =
      'postgresql://postgres:secret@db.project.supabase.co:5432/postgres';
    const session =
      'postgresql://postgres.project:secret@aws-1-eu-central-1.pooler.supabase.com:5432/postgres';

    expect(configurePrismaDatabaseUrl(direct, {})).toBe(direct);
    expect(configurePrismaDatabaseUrl(session, {})).toBe(session);
  });

  it('respects valid explicit pool settings without changing unrelated URL options', () => {
    const result = configurePrismaDatabaseUrl(
      'postgresql://postgres.project:secret@aws-1-eu-central-1.pooler.supabase.com:6543/postgres?connection_limit=2&application_name=zannypay',
      {
        PRISMA_CONNECTION_LIMIT: '3',
        PRISMA_POOL_TIMEOUT: '25',
        PRISMA_CONNECT_TIMEOUT: '40',
      },
    );

    const parsed = new URL(result!);
    expect(parsed.searchParams.get('connection_limit')).toBe('3');
    expect(parsed.searchParams.get('pool_timeout')).toBe('25');
    expect(parsed.searchParams.get('connect_timeout')).toBe('40');
    expect(parsed.searchParams.get('application_name')).toBe('zannypay');
  });

  it('ignores invalid pool overrides and retains safe defaults', () => {
    const result = configurePrismaDatabaseUrl(
      'postgresql://postgres.project:secret@aws-1-eu-central-1.pooler.supabase.com:6543/postgres',
      {
        PRISMA_CONNECTION_LIMIT: '0',
        PRISMA_POOL_TIMEOUT: 'not-a-number',
      },
    );

    const parsed = new URL(result!);
    expect(parsed.searchParams.get('connection_limit')).toBe('5');
    expect(parsed.searchParams.get('pool_timeout')).toBe('20');
    expect(parsed.searchParams.get('connect_timeout')).toBe('30');
  });
});
