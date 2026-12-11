import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { AdminIpAllowlistGuard } from './admin-ip-allowlist.guard';
import { PrismaService } from '../prisma/prisma.service';

describe('AdminIpAllowlistGuard', () => {
  const originalEnforce = process.env.ADMIN_IP_ALLOWLIST_ENFORCE;
  const originalAllowlist = process.env.ADMIN_IP_ALLOWLIST;
  const prisma = {
    adminIpAllowlistEntry: {
      findMany: jest.fn(),
    },
  } as unknown as PrismaService;
  const guard = new AdminIpAllowlistGuard(prisma);

  const contextFor = (ip: string, requestId = 'request-123') =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ ip, requestId }),
      }),
    }) as ExecutionContext;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ADMIN_IP_ALLOWLIST_ENFORCE = 'true';
    delete process.env.ADMIN_IP_ALLOWLIST;
    (prisma.adminIpAllowlistEntry.findMany as jest.Mock).mockResolvedValue([]);
  });

  afterAll(() => {
    if (originalEnforce === undefined) {
      delete process.env.ADMIN_IP_ALLOWLIST_ENFORCE;
    } else {
      process.env.ADMIN_IP_ALLOWLIST_ENFORCE = originalEnforce;
    }
    if (originalAllowlist === undefined) {
      delete process.env.ADMIN_IP_ALLOWLIST;
    } else {
      process.env.ADMIN_IP_ALLOWLIST = originalAllowlist;
    }
  });

  it('allows requests when enforcement is disabled without querying the database', async () => {
    process.env.ADMIN_IP_ALLOWLIST_ENFORCE = 'false';

    await expect(guard.canActivate(contextFor('203.0.113.10'))).resolves.toBe(
      true,
    );
    expect(prisma.adminIpAllowlistEntry.findMany).not.toHaveBeenCalled();
  });

  it('allows an IP listed in the environment allowlist', async () => {
    process.env.ADMIN_IP_ALLOWLIST = '203.0.113.10, 198.51.100.0/24';

    await expect(guard.canActivate(contextFor('203.0.113.10'))).resolves.toBe(
      true,
    );
  });

  it('allows an IP listed in the database allowlist', async () => {
    (prisma.adminIpAllowlistEntry.findMany as jest.Mock).mockResolvedValue([
      { cidr: '203.0.113.10' },
    ]);

    await expect(guard.canActivate(contextFor('203.0.113.10'))).resolves.toBe(
      true,
    );
  });

  it('fails closed when enforcement is on but no entries exist', async () => {
    await expect(guard.canActivate(contextFor('203.0.113.10'))).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('blocks an IP outside the configured allowlist', async () => {
    process.env.ADMIN_IP_ALLOWLIST = '198.51.100.10';

    await expect(guard.canActivate(contextFor('203.0.113.10'))).rejects.toThrow(
      ForbiddenException,
    );
  });
});
