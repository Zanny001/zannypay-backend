import { BadRequestException } from '@nestjs/common';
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


describe('AdminService transaction data minimization', () => {
  it('masks customer and recipient identifiers and omits internal hashes from search results', async () => {
    const transaction = {
      id: 'txn-1',
      reference: 'ZP-REF-1',
      recipientAccount: '0123456789',
      customerIdentifierHash: 'internal-hmac-secret',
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
    expect(result.transactions[0].user.accountNumber).toBe('••••••3210');
    expect(result.transactions[0].user.phone).toBe('•••••••••5678');
    expect(result.transactions[0]).not.toHaveProperty('customerIdentifierHash');
    expect(JSON.stringify(result)).not.toContain('internal-hmac-secret');
    expect(JSON.stringify(result)).not.toContain('0123456789');
  });

  it('masks identifiers and removes customer email from transaction detail responses', async () => {
    const transaction = {
      id: 'txn-2',
      reference: 'ZP-REF-2',
      recipientAccount: '123456789012',
      customerIdentifierHash: 'another-internal-hmac',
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
    expect(result.transaction.user.accountNumber).toBe('••••••7890');
    expect(result.transaction.user.phone).toBe('•••••••5678');
    expect(result.transaction.user).not.toHaveProperty('email');
    expect(result.transaction).not.toHaveProperty('customerIdentifierHash');
    expect(JSON.stringify(result)).not.toContain('another-internal-hmac');
  });
});
