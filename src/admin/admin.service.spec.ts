import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { AdminService } from './admin.service';

describe('AdminService external bank payout reversal safety', () => {
  it.each(['pending', 'completed'])(
    'blocks generic admin reversal when provider payout is %s',
    async (status) => {
      const wallet = { findUnique: jest.fn() };
      const prisma = {
        $transaction: jest.fn(async (callback) =>
          callback({
            transaction: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'external-payout-1',
                userId: 'customer-1',
                category: 'external_bank_transfer',
                type: 'debit',
                amount: 500,
                status,
              }),
            },
            wallet,
          }),
        ),
      };
      const service = Object.create(AdminService.prototype) as AdminService;
      Object.assign(service, { prisma });

      await expect(
        service.reverseTransaction(
          'admin-1',
          'external-payout-1',
          'Manual refund request',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(wallet.findUnique).not.toHaveBeenCalled();
    },
  );
});

describe('AdminService manual reversal state safety', () => {
  it.each(['pending', 'failed', 'reversed'])(
    'refuses to reverse a %s transaction before touching the wallet',
    async (status) => {
      const updateMany = jest.fn();
      const wallet = { findUnique: jest.fn() };
      const prisma = {
        $transaction: jest.fn(async (callback) =>
          callback({
            transaction: {
              findUnique: jest.fn().mockResolvedValue({
                id: 'txn-1',
                userId: 'customer-1',
                category: 'wallet_transfer',
                type: 'debit',
                amount: 500,
                title: 'Transfer',
                status,
              }),
              updateMany,
            },
            wallet,
          }),
        ),
      };
      const service = Object.create(AdminService.prototype) as AdminService;
      Object.assign(service, { prisma });

      await expect(
        service.reverseTransaction('admin-1', 'txn-1', 'Correction'),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(updateMany).not.toHaveBeenCalled();
      expect(wallet.findUnique).not.toHaveBeenCalled();
    },
  );

  it('refuses to reverse a completed credit when available balance is insufficient', async () => {
    const transactionUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const walletUpdateMany = jest.fn().mockResolvedValue({ count: 0 });
    const prisma = {
      $transaction: jest.fn(async (callback) =>
        callback({
          transaction: {
            findUnique: jest.fn().mockResolvedValue({
              id: 'txn-credit-1',
              userId: 'customer-1',
              category: 'funding',
              type: 'credit',
              amount: 500,
              title: 'Wallet funding',
              status: 'completed',
            }),
            updateMany: transactionUpdateMany,
          },
          wallet: {
            findUnique: jest.fn().mockResolvedValue({ balance: 100 }),
            updateMany: walletUpdateMany,
          },
        }),
      ),
    };
    const service = Object.create(AdminService.prototype) as AdminService;
    Object.assign(service, { prisma });

    await expect(
      service.reverseTransaction('admin-1', 'txn-credit-1', 'Chargeback'),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(walletUpdateMany).toHaveBeenCalledWith({
      where: { userId: 'customer-1', balance: { gte: 500 } },
      data: { balance: { decrement: 500 } },
    });
  });

  it('aborts when another admin has already claimed the completed transaction', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });
    const wallet = { findUnique: jest.fn() };
    const prisma = {
      $transaction: jest.fn(async (callback) =>
        callback({
          transaction: {
            findUnique: jest.fn().mockResolvedValue({
              id: 'txn-2',
              userId: 'customer-1',
              category: 'wallet_transfer',
              type: 'debit',
              amount: 500,
              title: 'Transfer',
              status: 'completed',
            }),
            updateMany,
          },
          wallet,
        }),
      ),
    };
    const service = Object.create(AdminService.prototype) as AdminService;
    Object.assign(service, { prisma });

    await expect(
      service.reverseTransaction('admin-1', 'txn-2', 'Correction'),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'txn-2', status: 'completed' },
      data: { status: 'reversed', reversalReason: 'Correction' },
    });
    expect(wallet.findUnique).not.toHaveBeenCalled();
  });
});

describe('AdminService transaction data minimization', () => {
  it('masks customer and recipient identifiers and omits internal hashes from search results', async () => {
    const transaction = {
      id: 'txn-1',
      reference: 'ZP-REF-1',
      recipientAccount: '0123456789',
      customerIdentifier: '123456789012',
      customerIdentifierHash: 'internal-hmac-secret',
      purchasedCode: 'REDEEMABLE-ELECTRICITY-TOKEN',
      user: {
        id: 'user-1',
        name: 'Test Customer',
        accountNumber: '9876543210',
        phone: '+2348012345678',
      },
    };
    const prisma = {
      transaction: {
        findMany: jest.fn().mockResolvedValue([transaction]),
        count: jest.fn().mockResolvedValue(1),
      },
    };
    const service = Object.create(AdminService.prototype) as AdminService;
    Object.assign(service, { prisma });

    const result = await service.searchTransactions({});

    expect(result.transactions[0].recipientAccount).toBe('••••••6789');
    expect(result.transactions[0].customerIdentifier).toBe('••••••••9012');
    expect(result.transactions[0].user.accountNumber).toBe('••••••3210');
    expect(result.transactions[0].user.phone).toBe('•••••••••5678');
    expect(result.transactions[0]).not.toHaveProperty('customerIdentifierHash');
    expect(result.transactions[0]).not.toHaveProperty('purchasedCode');
    expect(JSON.stringify(result)).not.toContain('internal-hmac-secret');
    expect(JSON.stringify(result)).not.toContain(
      'REDEEMABLE-ELECTRICITY-TOKEN',
    );
    expect(JSON.stringify(result)).not.toContain('0123456789');
  });

  it('masks identifiers and removes customer email from transaction detail responses', async () => {
    const transaction = {
      id: 'txn-2',
      reference: 'ZP-REF-2',
      recipientAccount: '123456789012',
      customerIdentifier: '123456789012',
      customerIdentifierHash: 'another-internal-hmac',
      purchasedCode: 'ANOTHER-REDEEMABLE-TOKEN',
      user: {
        id: 'user-2',
        name: 'Another Customer',
        accountNumber: '1234567890',
        phone: '08012345678',
        email: 'customer@example.test',
      },
    };
    const prisma = {
      transaction: {
        findUnique: jest.fn().mockResolvedValue(transaction),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    const service = Object.create(AdminService.prototype) as AdminService;
    Object.assign(service, { prisma });

    const result = await service.getTransactionDetail('txn-2');

    expect(result.transaction.recipientAccount).toBe('••••••••9012');
    expect(result.transaction.customerIdentifier).toBe('••••••••9012');
    expect(result.transaction.user.accountNumber).toBe('••••••7890');
    expect(result.transaction.user.phone).toBe('•••••••5678');
    expect(result.transaction.user).not.toHaveProperty('email');
    expect(result.transaction).not.toHaveProperty('customerIdentifierHash');
    expect(result.transaction).not.toHaveProperty('purchasedCode');
    expect(JSON.stringify(result)).not.toContain('another-internal-hmac');
    expect(JSON.stringify(result)).not.toContain('ANOTHER-REDEEMABLE-TOKEN');
  });
});

describe('AdminService transaction search filters', () => {
  it('applies server-side search, date range and bounded pagination', async () => {
    const prisma = {
      transaction: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    const service = Object.create(AdminService.prototype) as AdminService;
    Object.assign(service, { prisma });

    const result = await service.searchTransactions({
      search: 'ZP-REF',
      dateFrom: '2026-12-01',
      dateTo: '2026-12-02',
      page: 2,
      pageSize: 500,
      sortOrder: 'asc',
    });

    const query = prisma.transaction.findMany.mock.calls[0][0];
    expect(query.skip).toBe(100);
    expect(query.take).toBe(100);
    expect(query.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
    expect(query.where.OR).toEqual(
      expect.arrayContaining([
        { reference: { contains: 'ZP-REF', mode: 'insensitive' } },
        { recipientAccount: { contains: 'ZP-REF' } },
      ]),
    );
    expect(query.where.createdAt.gte).toEqual(
      new Date('2026-12-01T00:00:00.000+01:00'),
    );
    expect(query.where.createdAt.lte).toEqual(
      new Date('2026-12-02T23:59:59.999+01:00'),
    );
    expect(result).toMatchObject({ total: 0, page: 2, pageSize: 100 });
  });

  it('rejects invalid or reversed transaction date ranges', async () => {
    const prisma = {
      transaction: {
        findMany: jest.fn(),
        count: jest.fn(),
      },
    };
    const service = Object.create(AdminService.prototype) as AdminService;
    Object.assign(service, { prisma });

    await expect(
      service.searchTransactions({ dateFrom: 'not-a-date' }),
    ).rejects.toThrow('Invalid transaction start date.');
    await expect(
      service.searchTransactions({
        dateFrom: '2026-12-03',
        dateTo: '2026-12-01',
      }),
    ).rejects.toThrow('Transaction start date must not be after the end date.');
    expect(prisma.transaction.findMany).not.toHaveBeenCalled();
  });
});

describe('AdminService dispute data minimization', () => {
  it('masks customer identifiers in dispute listings', async () => {
    const prisma = {
      dispute: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'dispute-1',
            user: {
              name: 'Dispute Customer',
              accountNumber: '1234567890',
              phone: '08012345678',
            },
          },
        ]),
      },
    };
    const service = Object.create(AdminService.prototype) as AdminService;
    Object.assign(service, { prisma });

    const result = await service.listDisputes();

    expect(result[0].user.accountNumber).toBe('••••••7890');
    expect(result[0].user.phone).toBe('•••••••5678');
    expect(JSON.stringify(result)).not.toContain('1234567890');
    expect(JSON.stringify(result)).not.toContain('08012345678');
  });
});
describe('AdminService user detail privacy', () => {
  it('masks user identifiers and sanitizes nested transaction history', async () => {
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-detail-1',
          name: 'Detail Customer',
          accountNumber: '9876543210',
          phone: '08012345678',
          pin: 'private-pin-hash',
          bvnEncrypted: 'encrypted-bvn',
          ninEncrypted: 'encrypted-nin',
          kycRevealFailedAttempts: 0,
          kycRevealLockedUntil: null,
          transactions: [
            {
              id: 'txn-detail-1',
              recipientAccount: '0123456789',
              customerIdentifierHash: 'private-request-hmac',
              purchasedCode: 'SECRET-REDEEMABLE-CODE',
            },
          ],
        }),
      },
    };
    const service = Object.create(AdminService.prototype) as AdminService;
    Object.assign(service, { prisma });

    const result = await service.getUserDetail('user-detail-1');

    expect(result.accountNumber).toBe('••••••3210');
    expect(result.phone).toBe('•••••••5678');
    expect(result.transactions[0].recipientAccount).toBe('••••••6789');
    expect(result.transactions[0]).not.toHaveProperty('customerIdentifierHash');
    expect(result.transactions[0]).not.toHaveProperty('purchasedCode');
    expect(result).not.toHaveProperty('pin');
    expect(JSON.stringify(result)).not.toContain('SECRET-REDEEMABLE-CODE');
    expect(JSON.stringify(result)).not.toContain('private-request-hmac');
  });
});

describe('AdminService user search privacy', () => {
  it('masks account numbers and phone numbers in user search results', async () => {
    const prisma = {
      user: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'user-search-1',
            name: 'Search Customer',
            email: 'customer@example.test',
            accountNumber: '1234567890',
            phone: '08012345678',
          },
        ]),
        count: jest.fn().mockResolvedValue(1),
      },
    };
    const service = Object.create(AdminService.prototype) as AdminService;
    Object.assign(service, { prisma });

    const result = await service.searchUsers('1234567890');

    expect(result.users[0].accountNumber).toBe('••••••7890');
    expect(result.users[0].phone).toBe('•••••••5678');
    expect(JSON.stringify(result)).not.toContain('1234567890');
    expect(JSON.stringify(result)).not.toContain('08012345678');
  });
});

describe('AdminService KYC approval safety', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  function buildService(screeningResult: { isMatch: boolean }) {
    const user = {
      id: 'kyc-user-1',
      name: 'Test Customer',
      dateOfBirth: null,
      nationality: 'NG',
      kycStatus: 'pending',
    };
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(user),
        update: jest.fn().mockResolvedValue({
          id: user.id,
          kycStatus: 'approved',
          kycTier: 2,
        }),
      },
    };
    const sanctionsScreening = {
      providerName: 'mock',
      screenAndRecord: jest.fn().mockResolvedValue(screeningResult),
    };
    const service = Object.create(AdminService.prototype) as AdminService;
    Object.assign(service, {
      prisma,
      sanctionsScreening,
      auditLog: { record: jest.fn() },
      notifications: { create: jest.fn() },
      analyticsService: { track: jest.fn() },
    });
    return { service, prisma, sanctionsScreening };
  }

  it('refuses production KYC approval while only mock sanctions screening is configured', async () => {
    process.env.NODE_ENV = 'production';
    const { service, prisma, sanctionsScreening } = buildService({ isMatch: false });

    await expect(
      service.decideKyc('admin-1', 'kyc-user-1', 'approve'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(sanctionsScreening.screenAndRecord).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('blocks approval when screening reports a possible match', async () => {
    process.env.NODE_ENV = 'test';
    const { service, prisma } = buildService({ isMatch: true });

    await expect(
      service.decideKyc('admin-1', 'kyc-user-1', 'approve'),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});
