import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { MailerService } from '@nestjs-modules/mailer';
import { TransactionsService } from './transactions.service';
import { PrismaService } from '../prisma/prisma.service';
import { FraudService } from '../fraud/fraud.service';
import { NotificationsService } from '../notifications/notifications.service';
import { BeneficiariesService } from '../beneficiaries/beneficiaries.service';
import { LedgerService } from '../ledger/ledger.service';
import { AnalyticsService } from '../analytics/analytics.service';

jest.mock('bcrypt', () => ({ compare: jest.fn().mockResolvedValue(true) }));

describe('TransactionsService', () => {
  let service: TransactionsService;
  let prismaMock: Record<string, any>;

  beforeEach(async () => {
    prismaMock = {};
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TransactionsService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: MailerService, useValue: { sendMail: jest.fn() } },
        { provide: FraudService, useValue: { evaluateTransaction: jest.fn() } },
        { provide: NotificationsService, useValue: { create: jest.fn() } },
        {
          provide: BeneficiariesService,
          useValue: { recordPaymentIfSaved: jest.fn() },
        },
        {
          provide: LedgerService,
          useValue: {
            getOrCreateCustomerAccount: jest.fn(),
            getOrCreateSystemAccount: jest.fn(),
            postJournal: jest.fn(),
          },
        },
        { provide: AnalyticsService, useValue: { track: jest.fn() } },
      ],
    }).compile();

    service = module.get<TransactionsService>(TransactionsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
  it('records non-success Paystack verification without crediting or failing the funding intent', async () => {
    const originalSecret = process.env.PAYSTACK_SECRET_KEY;
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit_test_only';
    prismaMock.transaction = {
      findUnique: jest.fn().mockResolvedValue({
        id: 'funding-1',
        category: 'funding',
        type: 'credit',
        status: 'pending',
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        status: true,
        data: {
          id: 12345,
          reference: 'FND-test-1',
          status: 'pending',
          amount: 250000,
          currency: 'NGN',
        },
      }),
    } as Response);

    try {
      const result = await service.reconcilePendingFunding('FND-test-1');

      expect(result).toEqual({ success: false, status: 'pending' });
      expect(prismaMock.transaction.updateMany).toHaveBeenCalledWith({
        where: { id: 'funding-1', status: 'pending' },
        data: {
          providerStatus: 'pending',
          providerTransactionId: '12345',
          providerLastCheckedAt: expect.any(Date),
        },
      });
      expect(prismaMock.$transaction).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
      if (originalSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY;
      else process.env.PAYSTACK_SECRET_KEY = originalSecret;
    }
  });

  it('does not update a funding intent when Paystack returns a different reference', async () => {
    const originalSecret = process.env.PAYSTACK_SECRET_KEY;
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit_test_only';
    prismaMock.transaction = {
      findUnique: jest.fn().mockResolvedValue({
        id: 'funding-2',
        category: 'funding',
        type: 'credit',
        status: 'pending',
      }),
      updateMany: jest.fn(),
    };
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        status: true,
        data: {
          id: 67890,
          reference: 'some-other-reference',
          status: 'success',
          amount: 250000,
          currency: 'NGN',
        },
      }),
    } as Response);

    try {
      const result = await service.reconcilePendingFunding('FND-test-2');

      expect(result).toEqual({
        success: false,
        status: 'provider_reference_mismatch',
      });
      expect(prismaMock.transaction.updateMany).toHaveBeenCalledWith({
        where: { id: 'funding-2', status: 'pending' },
        data: {
          providerStatus: 'reference_mismatch',
          providerLastCheckedAt: expect.any(Date),
        },
      });
    } finally {
      fetchSpy.mockRestore();
      if (originalSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY;
      else process.env.PAYSTACK_SECRET_KEY = originalSecret;
    }
  });


  it('rejects bill payments before any database or wallet mutation without a biller adapter', async () => {
    await expect(service.payBill('user-1', {} as any)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('rejects airtime and data purchases before any database or wallet mutation without a provider', async () => {
    await expect(
      service.buyAirtime('user-1', {} as any),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('rejects external bank transfers before any database or wallet mutation', async () => {
    await expect(
      service.transferFunds('user-1', {
        recipientAccount: '0123456789',
        amount: 1000,
        pin: '1234',
        bank: 'GTBank',
        bankCode: '058',
      } as any),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('returns a definitive not-found response when an internal recipient does not exist', async () => {
    const tx = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'sender-1',
          name: 'Sender',
          email: 'sender@example.test',
          accountNumber: '1000000001',
          phone: '08000000001',
          businessAccountNumber: null,
          isFrozen: false,
          pin: 'hashed-pin',
          wallet: { balance: 1000 },
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      wallet: {
        updateMany: jest.fn(),
        update: jest.fn(),
      },
    };
    prismaMock.transaction = {
      findFirst: jest.fn().mockResolvedValue(null),
    };
    prismaMock.$transaction = jest.fn(
      async (callback: (client: typeof tx) => unknown) => callback(tx),
    );
    try {
      await expect(
        service.transferFunds('sender-1', {
          recipientAccount: '9999999999',
          amount: 100,
          pin: '1234',
          bank: 'ZannyPay',
          idempotencyKey: 'internal-transfer-not-found-test',
        } as any),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(tx.user.findMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.$transaction).toHaveBeenCalledWith(
        expect.any(Function),
        { maxWait: 10_000, timeout: 15_000 },
      );
      expect(tx.wallet.updateMany).not.toHaveBeenCalled();
      expect(tx.wallet.update).not.toHaveBeenCalled();
    } finally {
      jest.clearAllMocks();
    }
  });

  it('rejects a self-transfer when the sender phone is entered in an equivalent Nigerian format', async () => {
    const sender = {
      id: 'sender-1',
      name: 'Sender',
      email: 'sender@example.test',
      accountNumber: '1000000001',
      phone: '+2348012345678',
      businessAccountNumber: null,
      isFrozen: false,
      pin: 'hashed-pin',
      wallet: { balance: 1000 },
    };
    const tx = {
      user: {
        findUnique: jest.fn().mockResolvedValue(sender),
        findMany: jest.fn().mockResolvedValue([sender]),
      },
      wallet: {
        updateMany: jest.fn(),
        update: jest.fn(),
      },
    };
    prismaMock.transaction = { findFirst: jest.fn().mockResolvedValue(null) };
    prismaMock.$transaction = jest.fn(
      async (callback: (client: typeof tx) => unknown) => callback(tx),
    );

    await expect(
      service.transferFunds('sender-1', {
        recipientAccount: '08012345678',
        amount: 100,
        pin: '1234',
        bank: 'ZannyPay',
        idempotencyKey: 'internal-transfer-self-format-test',
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(tx.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { accountNumber: '08012345678' },
            {
              phone: {
                in: expect.arrayContaining([
                  '08012345678',
                  '2348012345678',
                  '+2348012345678',
                ]),
              },
            },
            { businessAccountNumber: '08012345678' },
          ],
        },
        take: 2,
      }),
    );
    expect(tx.wallet.updateMany).not.toHaveBeenCalled();
    expect(tx.wallet.update).not.toHaveBeenCalled();
  });

  it('rejects malformed bank account numbers before contacting Paystack', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    await expect(
      service.resolvePaystackBankAccount('12345', '057'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('logs redacted diagnostics when Paystack rejects bank account resolution', async () => {
    const originalSecret = process.env.PAYSTACK_SECRET_KEY;
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit_test_only';
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        status: false,
        message: 'Could not resolve account',
        data: null,
      }),
    } as Response);

    try {
      await expect(
        service.resolvePaystackBankAccount('0123456789', '057'),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const diagnostic = JSON.parse(String(warnSpy.mock.calls[0][0]));
      expect(diagnostic).toEqual({
        event: 'paystack_bank_account_resolution_rejected',
        provider: 'paystack',
        httpStatus: 400,
        providerStatus: false,
        errorCategory: 'account_not_resolved',
        accountNamePresent: false,
        accountNumberMatched: true,
      });
      expect(JSON.stringify(diagnostic)).not.toContain('0123456789');
      expect(JSON.stringify(diagnostic)).not.toContain('057');
    } finally {
      fetchSpy.mockRestore();
      warnSpy.mockRestore();
      if (originalSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY;
      else process.env.PAYSTACK_SECRET_KEY = originalSecret;
    }
  });

  it('rejects an empty or whitespace-only Paystack account name', async () => {
    const originalSecret = process.env.PAYSTACK_SECRET_KEY;
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit_test_only';
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        status: true,
        data: {
          account_number: '0123456789',
          account_name: '   ',
          bank_name: 'Zenith Bank',
        },
      }),
    } as Response);
    try {
      await expect(
        service.resolvePaystackBankAccount('0123456789', '057'),
      ).rejects.toBeInstanceOf(BadRequestException);
    } finally {
      fetchSpy.mockRestore();
      if (originalSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY;
      else process.env.PAYSTACK_SECRET_KEY = originalSecret;
    }
  });

  it('rejects a provider response for a different account number', async () => {
    const originalSecret = process.env.PAYSTACK_SECRET_KEY;
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit_test_only';
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        status: true,
        data: {
          account_number: '0123456788',
          account_name: 'Example Recipient',
          bank_name: 'Zenith Bank',
        },
      }),
    } as Response);
    try {
      await expect(
        service.resolvePaystackBankAccount('0123456789', '057'),
      ).rejects.toBeInstanceOf(BadRequestException);
    } finally {
      fetchSpy.mockRestore();
      if (originalSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY;
      else process.env.PAYSTACK_SECRET_KEY = originalSecret;
    }
  });

  it('returns the verified account name supplied by Paystack', async () => {
    const originalSecret = process.env.PAYSTACK_SECRET_KEY;
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit_test_only';
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        status: true,
        data: {
          account_number: '0123456789',
          account_name: 'Example Recipient',
          bank_name: 'Zenith Bank',
        },
      }),
    } as Response);

    try {
      const result = await service.resolvePaystackBankAccount(
        '0123456789',
        '057',
      );
      expect(result.accountName).toBe('Example Recipient');
      expect(result.bankName).toBe('Zenith Bank');
      expect(result.verified).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
      if (originalSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY;
      else process.env.PAYSTACK_SECRET_KEY = originalSecret;
    }
  });
});
