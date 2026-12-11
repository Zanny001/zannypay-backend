import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PaystackTransfersService } from './paystack-transfers.service';
import { PrismaService } from '../prisma/prisma.service';
import { LedgerService } from '../ledger/ledger.service';
import { clearPaystackRecipientCacheForTests } from './paystack-recipient-cache';
import * as bankAccountResolutionCache from './bank-account-resolution-cache';
jest.mock('bcrypt', () => ({ compare: jest.fn() }));
import * as bcrypt from 'bcrypt';

describe('PaystackTransfersService', () => {
  const originalFlag = process.env.PAYSTACK_TRANSFERS_ENABLED;
  const originalSecret = process.env.PAYSTACK_SECRET_KEY;
  const originalLiveFlag = process.env.PAYSTACK_LIVE_TRANSFERS_ENABLED;
  const originalLiveVerified = process.env.PAYSTACK_LIVE_VERIFIED;
  const originalNodeEnv = process.env.NODE_ENV;
  let prisma: any;
  let ledger: any;
  let service: PaystackTransfersService;

  beforeEach(() => {
    clearPaystackRecipientCacheForTests();
    jest.mocked(bcrypt.compare).mockReset();
    prisma = {
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'audit-1' }) },
      $transaction: jest.fn(async (callback) =>
        callback({
          transaction: {
            findUnique: jest.fn(),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            create: jest.fn().mockResolvedValue({ id: 'reversal-1' }),
          },
          wallet: { update: jest.fn() },
        }),
      ),
    };
    ledger = {
      getOrCreateSystemAccount: jest
        .fn()
        .mockResolvedValue({ id: 'system-account' }),
      getOrCreateCustomerAccount: jest
        .fn()
        .mockResolvedValue({ id: 'wallet-account' }),
      reverseJournal: jest.fn(),
      postJournal: jest.fn(),
    };
    service = new PaystackTransfersService(
      prisma as PrismaService,
      ledger as LedgerService,
    );
  });

  it('rejects a concurrent idempotency-key replay with a different destination or amount', () => {
    const existing = {
      userId: 'user-1',
      category: 'external_bank_transfer',
      amount: 100,
      recipientAccount: '0123456789',
      subtitle: '058 ••••6789',
    };

    expect(() =>
      (service as any).assertReplayMatches(
        existing,
        'user-1',
        100,
        '0987654321',
        '058',
      ),
    ).toThrow(BadRequestException);
    expect(() =>
      (service as any).assertReplayMatches(
        existing,
        'user-1',
        200,
        '0123456789',
        '058',
      ),
    ).toThrow(BadRequestException);
    expect(() =>
      (service as any).assertReplayMatches(
        existing,
        'user-1',
        100,
        '0123456789',
        '058',
      ),
    ).not.toThrow();
  });

  it('recovers a payout by its user-scoped idempotency key and verifies the provider reference', async () => {
    prisma.transaction = {
      findFirst: jest.fn().mockResolvedValue({
        reference: 'zp-recovery-reference',
        status: 'pending',
        providerStatus: 'pending',
      }),
    };
    const verify = jest
      .spyOn(service, 'verify')
      .mockResolvedValue({ success: false, status: 'pending' });

    await expect(
      service.verifyByIdempotencyKey('customer-1', 'recovery-key-123'),
    ).resolves.toEqual({ success: false, status: 'pending' });

    expect(prisma.transaction.findFirst).toHaveBeenCalledWith({
      where: {
        userId: 'customer-1',
        idempotencyKey: 'recovery-key-123',
        category: 'external_bank_transfer',
      },
      select: { reference: true, status: true, providerStatus: true },
    });
    expect(verify).toHaveBeenCalledWith('customer-1', 'zp-recovery-reference');
  });

  it('keeps an unrecorded payout recovery key unresolved without creating a new payout', async () => {
    prisma.transaction = {
      findFirst: jest.fn().mockResolvedValue(null),
    };

    await expect(
      service.verifyByIdempotencyKey('customer-1', 'recovery-key-123'),
    ).resolves.toMatchObject({
      success: false,
      status: 'not_found',
      verificationPending: true,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects malformed payout recovery keys', async () => {
    await expect(
      service.verifyByIdempotencyKey('customer-1', 'x'),
    ).rejects.toThrow(BadRequestException);
  });

  afterAll(() => {
    if (originalFlag === undefined)
      delete process.env.PAYSTACK_TRANSFERS_ENABLED;
    else process.env.PAYSTACK_TRANSFERS_ENABLED = originalFlag;
    if (originalSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = originalSecret;
    if (originalLiveFlag === undefined)
      delete process.env.PAYSTACK_LIVE_TRANSFERS_ENABLED;
    else process.env.PAYSTACK_LIVE_TRANSFERS_ENABLED = originalLiveFlag;
    if (originalLiveVerified === undefined)
      delete process.env.PAYSTACK_LIVE_VERIFIED;
    else process.env.PAYSTACK_LIVE_VERIFIED = originalLiveVerified;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  it('looks up a pending payout by the authenticated user idempotency key', async () => {
    prisma.transaction = { findFirst: jest.fn().mockResolvedValue(null) };
    const result = await service.verifyByIdempotencyKey(
      'user-1',
      'recover-key-123',
    );
    expect(prisma.transaction.findFirst).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        idempotencyKey: 'recover-key-123',
        category: 'external_bank_transfer',
      },
      select: { reference: true, status: true, providerStatus: true },
    });
    expect(result).toMatchObject({
      success: false,
      status: 'not_found',
      verificationPending: true,
    });
  });

  it('rejects malformed payout recovery keys before querying storage', async () => {
    prisma.transaction = { findFirst: jest.fn() };
    await expect(
      service.verifyByIdempotencyKey('user-1', 'short'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.transaction.findFirst).not.toHaveBeenCalled();
  });

  it('verifies the provider reference found for the same customer recovery key', async () => {
    prisma.transaction = {
      findFirst: jest.fn().mockResolvedValue({
        reference: 'zp-recovered-reference',
        status: 'pending',
        providerStatus: 'pending',
      }),
    };
    const verify = jest
      .spyOn(service, 'verify')
      .mockResolvedValue({ success: true, status: 'pending' });

    await expect(
      service.verifyByIdempotencyKey('user-1', 'recover-key-123'),
    ).resolves.toMatchObject({ status: 'pending' });

    expect(verify).toHaveBeenCalledWith('user-1', 'zp-recovered-reference');
  });

  it('rejects malformed payout idempotency keys before touching Paystack or wallet state', async () => {
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_only';
    await expect(
      service.transfer('user-1', {
        recipientAccount: '0123456789',
        bank: 'Test Bank',
        bankCode: '058',
        amount: 1000,
        pin: '1234',
        idempotencyKey: 'invalid key with spaces',
      } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('keeps payouts disabled unless the explicit feature flag is enabled', async () => {
    delete process.env.PAYSTACK_TRANSFERS_ENABLED;
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_only';
    await expect(
      service.transfer('user-1', {
        recipientAccount: '0123456789',
        bank: 'Test Bank',
        bankCode: '058',
        amount: 1000,
        pin: '1234',
        idempotencyKey: 'test-key-123',
      } as any),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses live Paystack credentials unless both live release gates are enabled', () => {
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_live_not-for-tests';
    process.env.NODE_ENV = 'production';
    delete process.env.PAYSTACK_LIVE_TRANSFERS_ENABLED;
    delete process.env.PAYSTACK_LIVE_VERIFIED;
    expect(() => (service as any).enabled()).toThrow(
      'PAYSTACK_LIVE_TRANSFERS_ENABLED and PAYSTACK_LIVE_VERIFIED are all required',
    );

    process.env.PAYSTACK_LIVE_TRANSFERS_ENABLED = 'true';
    expect(() => (service as any).enabled()).toThrow(
      'PAYSTACK_LIVE_TRANSFERS_ENABLED and PAYSTACK_LIVE_VERIFIED are all required',
    );
  });

  it('allows live credentials only in production with every explicit payout gate enabled', () => {
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_live_test-only-placeholder';
    process.env.NODE_ENV = 'production';
    process.env.PAYSTACK_LIVE_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_LIVE_VERIFIED = 'true';
    expect(() => (service as any).enabled()).not.toThrow();
  });

  it('refuses live payout credentials outside production even when the gates are set', () => {
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_live_test-only-placeholder';
    process.env.NODE_ENV = 'test';
    process.env.PAYSTACK_LIVE_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_LIVE_VERIFIED = 'true';
    expect(() => (service as any).enabled()).toThrow(
      'PAYSTACK_LIVE_TRANSFERS_ENABLED and PAYSTACK_LIVE_VERIFIED are all required',
    );
  });

  it('accepts test-mode credentials when the payout feature flag is explicitly enabled', () => {
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_only';
    expect(() => (service as any).enabled()).not.toThrow();
  });

  it('treats Paystack Starter business third-party payout restrictions as definitive before debiting funds', async () => {
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_only';

    const sender = {
      pin: 'verified-pin-hash',
      isFrozen: false,
      wallet: { balance: 5000 },
    };
    const tx = {
      user: { findUnique: jest.fn().mockResolvedValue(sender) },
      wallet: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      transaction: { create: jest.fn() },
    };
    prisma.user = { findUnique: jest.fn().mockResolvedValue(sender) };
    prisma.transaction = { findUnique: jest.fn().mockResolvedValue(null) };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));
    jest.mocked(bcrypt.compare).mockResolvedValue(true);

    const originalFetch = global.fetch;
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: true,
          data: {
            account_name: 'Test Recipient',
            account_number: '0123456789',
            bank_name: 'Test Bank',
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({
          status: false,
          message:
            'You cannot initiate third party payouts as a starter business',
        }),
      });
    global.fetch = fetchMock as any;

    try {
      const error = await service
        .transfer('user-1', {
          recipientAccount: '0123456789',
          bank: 'Test Bank',
          bankCode: '058',
          amount: 1000,
          pin: '1234',
          idempotencyKey: 'starter-business-payout-123',
        } as any)
        .catch((caught) => caught);

      expect(error).toBeInstanceOf(ForbiddenException);
      expect(error.message).toContain(
        'Your Paystack business account is on the Starter plan',
      );
      expect(error.message).not.toContain('No wallet funds were reserved');
      expect(tx.wallet.updateMany).not.toHaveBeenCalled();
      expect(tx.transaction.create).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('records a redacted provider rejection and refunds a reserved transfer without changing OTP handling', async () => {
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_only';

    const sender = {
      pin: 'verified-pin-hash',
      isFrozen: false,
      wallet: { balance: 5000 },
    };
    const transaction = {
      id: 'txn-provider-rejected',
      userId: 'user-1',
      category: 'external_bank_transfer',
      type: 'debit',
      status: 'pending',
      amount: 1000,
    };
    const tx = {
      user: { findUnique: jest.fn().mockResolvedValue(sender) },
      wallet: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn(),
      },
      transaction: {
        create: jest.fn().mockResolvedValue(transaction),
        findUnique: jest.fn().mockResolvedValue(transaction),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma.user = { findUnique: jest.fn().mockResolvedValue(sender) };
    prisma.transaction = { findUnique: jest.fn().mockResolvedValue(null) };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));
    jest.mocked(bcrypt.compare).mockResolvedValue(true);

    const originalFetch = global.fetch;
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: true,
          data: {
            account_name: 'Test Recipient',
            account_number: '0123456789',
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: true,
          data: { recipient_code: 'RCP_test' },
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({
          status: false,
          message: 'Paystack rejected this transfer instruction',
          data: { sensitive: 'must-not-be-logged' },
        }),
      });
    global.fetch = fetchMock as any;

    try {
      await expect(
        service.transfer('user-1', {
          recipientAccount: '0123456789',
          bank: 'Test Bank',
          bankCode: '058',
          amount: 1000,
          pin: '1234',
          idempotencyKey: 'provider-rejection-key-123',
        } as any),
      ).rejects.toThrow('Paystack rejected this transfer instruction');

      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: {
          actorType: 'SYSTEM',
          action: 'PAYSTACK_TRANSFER_INITIATION_REJECTED',
          targetType: 'Transaction',
          targetId: 'txn-provider-rejected',
          metadata: {
            provider: 'paystack',
            outcome: 'synchronous_rejection',
            httpStatus: 400,
            errorCategory: 'provider_rejected',
            transferCodePresent: false,
          },
        },
      });
      expect(tx.wallet.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.wallet.update).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
        data: { balance: { increment: 1000 } },
      });
      expect(ledger.reverseJournal).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(prisma.auditLog.create.mock.calls)).not.toContain(
        'must-not-be-logged',
      );
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('bypasses a populated verified-account cache when the diagnostic flag is false', async () => {
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_only';
    process.env.PAYSTACK_BANK_RESOLUTION_CACHE_ENABLED = 'false';

    const cachedName = jest.spyOn(
      bankAccountResolutionCache,
      'getRecentlyVerifiedBankAccount',
    ).mockReturnValue('Cached Recipient Name');
    const sender = {
      pin: 'verified-pin-hash',
      isFrozen: false,
      wallet: { balance: 5000 },
    };
    const transaction = {
      id: 'txn-cache-bypass',
      userId: 'user-1',
      category: 'external_bank_transfer',
      type: 'debit',
      status: 'pending',
      amount: 1000,
    };
    const tx = {
      user: { findUnique: jest.fn().mockResolvedValue(sender) },
      wallet: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      transaction: {
        create: jest.fn().mockResolvedValue(transaction),
        findUnique: jest.fn().mockResolvedValue(transaction),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma.user = { findUnique: jest.fn().mockResolvedValue(sender) };
    prisma.transaction = { findUnique: jest.fn().mockResolvedValue(null) };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));
    jest.mocked(bcrypt.compare).mockResolvedValue(true);

    const originalFetch = global.fetch;
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: true,
          data: {
            account_name: 'Fresh Provider Name',
            account_number: '0123456789',
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ status: true, data: { recipient_code: 'RCP_fresh' } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ status: true, data: { status: 'pending' } }),
      });
    global.fetch = fetchMock as any;

    try {
      const result = await service.transfer('user-1', {
        recipientAccount: '0123456789',
        bank: 'Test Bank',
        bankCode: '058',
        amount: 1000,
        pin: '1234',
        idempotencyKey: 'cache-bypass-test-123',
      } as any);

      expect(result).toMatchObject({ status: 'pending' });
      expect(cachedName).toHaveBeenCalledWith('0123456789', '058');
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[0][0]).toContain('/bank/resolve?');
      expect(fetchMock.mock.calls[1][0]).toContain('/transferrecipient');
      expect(fetchMock.mock.calls[1][1]?.body).toContain('Fresh Provider Name');
      expect(fetchMock.mock.calls[2][0]).toContain('/transfer');
    } finally {
      cachedName.mockRestore();
      global.fetch = originalFetch;
      delete process.env.PAYSTACK_BANK_RESOLUTION_CACHE_ENABLED;
    }
  });

  it('verifies the PIN outside the payout transaction and uses bounded transaction options', async () => {
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_only';

    const sender = {
      pin: 'verified-pin-hash',
      isFrozen: false,
      wallet: { balance: 5000 },
    };
    const transaction = {
      id: 'txn-payout',
      userId: 'user-1',
      category: 'external_bank_transfer',
      type: 'debit',
      status: 'pending',
      amount: 1000,
    };
    const tx = {
      user: { findUnique: jest.fn().mockResolvedValue(sender) },
      wallet: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      transaction: {
        create: jest.fn().mockResolvedValue(transaction),
        findUnique: jest.fn().mockResolvedValue(transaction),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma.user = { findUnique: jest.fn().mockResolvedValue(sender) };
    prisma.transaction = { findUnique: jest.fn().mockResolvedValue(null) };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));
    const compare = jest.mocked(bcrypt.compare);
    compare.mockResolvedValue(true);
    const originalFetch = global.fetch;
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: true,
          data: {
            account_name: 'Test Recipient',
            account_number: '0123456789',
            bank_name: 'Test Bank',
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: true,
          data: { recipient_code: 'RCP_test' },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: true, data: { status: 'pending' } }),
      });
    global.fetch = fetchMock as any;

    try {
      const result = await service.transfer('user-1', {
        recipientAccount: '0123456789',
        bank: 'Test Bank',
        bankCode: '058',
        amount: 1000,
        pin: '1234',
        idempotencyKey: 'payout-test-key-123',
      });

      expect(result).toMatchObject({
        status: 'pending',
        transactionId: 'txn-payout',
      });
      expect(compare).toHaveBeenCalledTimes(1);
      expect(tx.wallet.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.transaction.create).toHaveBeenCalledTimes(1);
      expect(ledger.postJournal).toHaveBeenCalledTimes(1);
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        maxWait: 10000,
        timeout: 15000,
      });
      expect(fetchMock.mock.calls[2][0]).toContain('/transfer');
      for (const call of fetchMock.mock.calls) {
        expect(call[1]).toEqual(expect.objectContaining({ redirect: 'error' }));
      }
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('rejects a PIN changed during Paystack recipient preparation before reserving funds', async () => {
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_only';

    const sender = {
      pin: 'original-pin-hash',
      isFrozen: false,
      wallet: { balance: 5000 },
    };
    const freshSender = { ...sender, pin: 'new-pin-hash' };
    const tx = {
      user: { findUnique: jest.fn().mockResolvedValue(freshSender) },
      wallet: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      transaction: { create: jest.fn() },
    };
    prisma.user = { findUnique: jest.fn().mockResolvedValue(sender) };
    prisma.transaction = { findUnique: jest.fn().mockResolvedValue(null) };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));

    const compare = jest.mocked(bcrypt.compare);
    compare.mockResolvedValue(true);
    const originalFetch = global.fetch;
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: true,
          data: {
            account_name: 'Test Recipient',
            account_number: '0123456789',
            bank_name: 'Test Bank',
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: true,
          data: { recipient_code: 'RCP_test' },
        }),
      });
    global.fetch = fetchMock as any;

    try {
      await expect(
        service.transfer('user-1', {
          recipientAccount: '0123456789',
          bank: 'Test Bank',
          bankCode: '058',
          amount: 1000,
          pin: '1234',
          idempotencyKey: 'payout-test-key-456',
        } as any),
      ).rejects.toThrow('Your PIN changed during this request');
      expect(compare).toHaveBeenCalledTimes(1);
      expect(tx.wallet.updateMany).not.toHaveBeenCalled();
      expect(tx.transaction.create).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('finalizes business-owner OTP only for an OTP-pending transfer and rechecks provider status', async () => {
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_only';
    const transaction = {
      id: 'txn-otp',
      userId: 'customer-1',
      category: 'external_bank_transfer',
      type: 'debit',
      status: 'pending',
      providerStatus: 'otp',
      providerTransactionId: 'TRF_otp123',
      amount: 100,
    };
    prisma.transaction = {
      findFirst: jest.fn().mockResolvedValue(transaction),
    };
    const tx = {
      transaction: {
        findUnique: jest.fn().mockResolvedValue(transaction),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));
    const originalFetch = global.fetch;
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: true,
          data: {
            reference: 'zp-otp-reference',
            transfer_code: 'TRF_otp123',
            status: 'otp',
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: true,
          message: 'Transfer has been queued',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: true,
          data: {
            reference: 'zp-otp-reference',
            transfer_code: 'TRF_otp123',
            id: 860703114,
            status: 'pending',
          },
        }),
      });
    global.fetch = fetchMock as any;

    try {
      const result = await service.finalizeBusinessOtp(
        'zp-otp-reference',
        '123456',
        'admin-1',
      );

      expect(result).toEqual({
        success: true,
        status: 'pending',
        approvedBy: 'admin-1',
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[1][0]).toContain(
        '/transfer/finalize_transfer',
      );
      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
        transfer_code: 'TRF_otp123',
        otp: '123456',
      });
      expect(tx.transaction.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            providerStatus: 'pending',
            providerTransferId: '860703114',
          }),
        }),
      );
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('rejects malformed business OTP before contacting Paystack', async () => {
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_only';
    const originalFetch = global.fetch;
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;
    try {
      await expect(
        service.finalizeBusinessOtp('zp-reference', '12ab', 'admin-1'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('persists the numeric Paystack transfer ID while a payout is pending', async () => {
    const tx = {
      transaction: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'txn-pending-id',
          userId: 'user-pending',
          category: 'external_bank_transfer',
          type: 'debit',
          status: 'pending',
          amount: 100,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));

    const result = await (service as any).settle('zp-pending-id', 'pending', {
      transfer_code: 'TRF_test123',
      transfer_id: 860703114,
    });

    expect(result).toEqual({ success: true, status: 'pending' });
    expect(tx.transaction.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'txn-pending-id', status: 'pending' },
        data: expect.objectContaining({
          providerTransactionId: 'TRF_test123',
          providerTransferId: '860703114',
        }),
      }),
    );
  });

  it('settles a confirmed payout once and posts the payout-float journal', async () => {
    const transaction = {
      id: 'txn-1',
      userId: 'user-1',
      category: 'external_bank_transfer',
      type: 'debit',
      status: 'pending',
      amount: 100,
    };
    const tx = {
      transaction: {
        findUnique: jest.fn().mockResolvedValue(transaction),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));

    const result = await (service as any).settle('zp-reference', 'success', {
      amount: 10000,
      currency: 'NGN',
      fee_charged: 250,
    });

    expect(result).toEqual({ success: true, status: 'completed' });
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      maxWait: 10000,
      timeout: 30000,
    });
    expect(tx.transaction.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'txn-1', status: 'pending' },
        data: expect.objectContaining({
          status: 'completed',
          providerStatus: 'success',
          providerFee: 2.5,
        }),
      }),
    );
    expect(ledger.postJournal).toHaveBeenCalledTimes(1);
    const postedLines = ledger.postJournal.mock.calls[0][1];
    expect(postedLines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ direction: 'DEBIT', amount: 2.5 }),
        expect.objectContaining({ direction: 'CREDIT', amount: 102.5 }),
      ]),
    );
  });

  it('refunds a definitively failed payout and reverses its ledger journal', async () => {
    const transaction = {
      id: 'txn-2',
      userId: 'user-2',
      category: 'external_bank_transfer',
      type: 'debit',
      status: 'pending',
      amount: 250,
    };
    const tx = {
      transaction: {
        findUnique: jest.fn().mockResolvedValue(transaction),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({ id: 'reversal-2' }),
      },
      wallet: { update: jest.fn() },
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));

    const result = await (service as any).settle('zp-failed', 'failed', {
      amount: 25000,
      currency: 'NGN',
      fee_charged: 0,
    });

    expect(result).toEqual({ success: true, status: 'failed', refunded: true });
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      maxWait: 10000,
      timeout: 30000,
    });
    expect(tx.wallet.update).toHaveBeenCalledWith({
      where: { userId: 'user-2' },
      data: { balance: { increment: 250 } },
    });
    expect(ledger.reverseJournal).toHaveBeenCalledWith(
      tx,
      'txn-2',
      'reversal-2',
      expect.stringContaining('wallet refund'),
    );
  });

  it('retains the provider fee when a previously completed payout is reversed', async () => {
    const tx = {
      transaction: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'txn-reversed',
          userId: 'user-reversed',
          category: 'external_bank_transfer',
          type: 'debit',
          status: 'completed',
          amount: 100,
          providerFee: 2.5,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({ id: 'reversal-fee-1' }),
      },
      wallet: { update: jest.fn() },
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));

    const result = await (service as any).settle('zp-reversed', 'reversed', {
      amount: 10000,
      currency: 'NGN',
      fee_charged: 250,
    });

    expect(result).toEqual({ success: true, status: 'failed', refunded: true });
    expect(ledger.reverseJournal).toHaveBeenCalledWith(
      tx,
      'txn-reversed',
      'reversal-fee-1',
      expect.stringContaining('wallet refund'),
    );
    expect(ledger.postJournal).toHaveBeenCalledWith(
      tx,
      expect.arrayContaining([
        expect.objectContaining({ direction: 'DEBIT', amount: 2.5 }),
        expect.objectContaining({ direction: 'CREDIT', amount: 2.5 }),
      ]),
      expect.objectContaining({
        transactionId: 'reversal-fee-1',
        memo: expect.stringContaining('Retain Paystack provider fee'),
      }),
    );
  });

  it.each(['abandoned', 'blocked', 'rejected'] as const)(
    'refunds a conclusive %s payout status',
    async (status) => {
      const tx = {
        transaction: {
          findUnique: jest.fn().mockResolvedValue({
            id: `txn-${status}`,
            userId: 'user-terminal',
            category: 'external_bank_transfer',
            type: 'debit',
            status: 'pending',
            amount: 75,
          }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          create: jest.fn().mockResolvedValue({ id: `reversal-${status}` }),
        },
        wallet: { update: jest.fn() },
      };
      prisma.$transaction.mockImplementation(async (callback) => callback(tx));

      const result = await (service as any).settle(`zp-${status}`, status, {
        amount: 7500,
        currency: 'NGN',
        fee_charged: 0,
      });

      expect(result).toEqual({
        success: true,
        status: 'failed',
        refunded: true,
      });
      expect(tx.wallet.update).toHaveBeenCalledWith({
        where: { userId: 'user-terminal' },
        data: { balance: { increment: 75 } },
      });
    },
  );

  it.each(['failed', 'abandoned', 'blocked', 'rejected'] as const)(
    'does not refund an already completed payout for a stale %s event',
    async (status) => {
      const tx = {
        transaction: {
          findUnique: jest.fn().mockResolvedValue({
            id: `txn-completed-${status}`,
            userId: 'user-completed',
            category: 'external_bank_transfer',
            type: 'debit',
            status: 'completed',
            amount: 80,
          }),
          updateMany: jest.fn(),
        },
        wallet: { update: jest.fn() },
      };
      prisma.$transaction.mockImplementation(async (callback) => callback(tx));

      const result = await (service as any).settle(
        `zp-completed-${status}`,
        status,
        { amount: 8000, currency: 'NGN', fee_charged: 0 },
      );

      expect(result).toEqual({
        success: false,
        status: 'unexpected_provider_transition',
      });
      expect(tx.transaction.updateMany).not.toHaveBeenCalled();
      expect(tx.wallet.update).not.toHaveBeenCalled();
      expect(ledger.reverseJournal).not.toHaveBeenCalled();
    },
  );

  it('does not apply a duplicate success webhook to an already completed payout', async () => {
    const tx = {
      transaction: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'txn-3',
          userId: 'user-3',
          category: 'external_bank_transfer',
          type: 'debit',
          status: 'completed',
          amount: 80,
        }),
        updateMany: jest.fn(),
      },
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));

    const result = await (service as any).settle('zp-completed', 'success', {
      amount: 8000,
      currency: 'NGN',
      fee_charged: 0,
    });

    expect(result).toEqual({
      success: true,
      status: 'completed',
      alreadyProcessed: true,
    });
    expect(tx.transaction.updateMany).not.toHaveBeenCalled();
    expect(ledger.postJournal).not.toHaveBeenCalled();
  });

  it('rejects a provider amount mismatch without changing wallet state', async () => {
    const tx = {
      transaction: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'txn-4',
          userId: 'user-4',
          category: 'external_bank_transfer',
          type: 'debit',
          status: 'pending',
          amount: 80,
        }),
        updateMany: jest.fn(),
      },
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));

    const result = await (service as any).settle('zp-mismatch', 'success', {
      amount: 8001,
      currency: 'NGN',
    });

    expect(result).toEqual({
      success: false,
      status: 'provider_amount_mismatch',
    });
    expect(tx.transaction.updateMany).not.toHaveBeenCalled();
    expect(ledger.postJournal).not.toHaveBeenCalled();
  });

  it.each([
    ['missing amount', { currency: 'NGN' }],
    ['missing currency', { amount: 8000 }],
    ['missing provider data', undefined],
    ['missing provider fee', { amount: 8000, currency: 'NGN' }],
  ])(
    'fails closed for terminal payout status with %s',
    async (_label, providerData) => {
      const tx = {
        transaction: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'txn-missing-provider-fields',
            userId: 'user-5',
            category: 'external_bank_transfer',
            type: 'debit',
            status: 'pending',
            amount: 80,
          }),
          updateMany: jest.fn(),
        },
      };
      prisma.$transaction.mockImplementation(async (callback) => callback(tx));

      const result = await (service as any).settle(
        'zp-missing-provider-fields',
        'success',
        providerData,
      );

      expect(result).toEqual({
        success: false,
        status:
          _label === 'missing provider fee'
            ? 'provider_fee_missing'
            : 'provider_amount_mismatch',
      });
      expect(tx.transaction.updateMany).not.toHaveBeenCalled();
      expect(ledger.postJournal).not.toHaveBeenCalled();
      expect(tx.wallet?.update).toBeUndefined();
    },
  );

  it('detects a later Paystack reversal when verifying an already completed payout', async () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_only';
    const transaction = {
      id: 'txn-late-reversal',
      userId: 'user-late-reversal',
      category: 'external_bank_transfer',
      type: 'debit',
      status: 'completed',
      amount: 100,
      providerFee: 2.5,
    };
    prisma.transaction = {
      findFirst: jest.fn().mockResolvedValue(transaction),
    };
    const tx = {
      transaction: {
        findUnique: jest.fn().mockResolvedValue(transaction),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({ id: 'reversal-late' }),
      },
      wallet: { update: jest.fn() },
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        status: true,
        data: {
          reference: 'zp-late-reversal',
          status: 'reversed',
          amount: 10000,
          currency: 'NGN',
          fee_charged: 250,
          transfer_code: 'TRF_late',
          id: 860703115,
        },
      }),
    } as any);

    try {
      const result = await service.verify(
        'user-late-reversal',
        'zp-late-reversal',
      );

      expect(result).toEqual({ success: false, status: 'failed' });
      expect(tx.transaction.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'txn-late-reversal',
            status: { in: ['pending', 'completed'] },
          },
          data: expect.objectContaining({
            status: 'failed',
            providerStatus: 'reversed',
          }),
        }),
      );
      expect(tx.wallet.update).toHaveBeenCalledWith({
        where: { userId: 'user-late-reversal' },
        data: { balance: { increment: 100 } },
      });
      expect(ledger.reverseJournal).toHaveBeenCalledWith(
        tx,
        'txn-late-reversal',
        'reversal-late',
        expect.stringContaining('wallet refund'),
      );
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('re-fetches authoritative terminal details when verification omits amount, currency and fee', async () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_only';
    const transaction = {
      id: 'txn-reversal-fee-lookup',
      userId: 'user-reversal-fee-lookup',
      category: 'external_bank_transfer',
      type: 'debit',
      status: 'completed',
      amount: 100,
      providerFee: 2.5,
    };
    prisma.transaction = {
      findFirst: jest.fn().mockResolvedValue(transaction),
    };
    const tx = {
      transaction: {
        findUnique: jest.fn().mockResolvedValue(transaction),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({ id: 'reversal-fee-lookup' }),
      },
      wallet: { update: jest.fn() },
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));
    const originalFetch = global.fetch;
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: true,
          data: {
            reference: 'zp-reversal-fee-lookup',
            status: 'reversed',
            transfer_code: 'TRF_fee_lookup',
            id: 860703116,
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: true,
          data: {
            reference: 'zp-reversal-fee-lookup',
            status: 'reversed',
            amount: 10000,
            currency: 'NGN',
            fee_charged: 250,
            transfer_code: 'TRF_fee_lookup',
            id: 860703116,
          },
        }),
      });
    global.fetch = fetchMock as any;

    try {
      const result = await service.verify(
        'user-reversal-fee-lookup',
        'zp-reversal-fee-lookup',
      );

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result).toEqual({ success: false, status: 'failed' });
      expect(ledger.reverseJournal).toHaveBeenCalledTimes(1);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('preserves a completed payout when a later reversal cannot be verified with amount, currency and fee', async () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_only';
    const transaction = {
      id: 'txn-unverified-reversal',
      userId: 'user-unverified-reversal',
      category: 'external_bank_transfer',
      type: 'debit',
      status: 'completed',
      amount: 100,
      providerFee: 2.5,
    };
    prisma.transaction = {
      findFirst: jest.fn().mockResolvedValue(transaction),
    };
    const tx = {
      transaction: {
        findUnique: jest.fn().mockResolvedValue(transaction),
        updateMany: jest.fn(),
      },
      wallet: { update: jest.fn() },
    };
    prisma.$transaction.mockImplementation(async (callback) => callback(tx));
    const originalFetch = global.fetch;
    const unverified = {
      ok: true,
      json: async () => ({
        status: true,
        data: {
          reference: 'zp-unverified-reversal',
          status: 'reversed',
          amount: 10000,
          currency: 'NGN',
          transfer_code: 'TRF_unverified',
          id: 860703117,
        },
      }),
    };
    global.fetch = jest.fn().mockResolvedValue(unverified) as any;

    try {
      const result = await service.verify(
        'user-unverified-reversal',
        'zp-unverified-reversal',
      );

      expect(result).toEqual({
        success: true,
        status: 'completed',
        verificationPending: true,
      });
      expect(tx.transaction.updateMany).not.toHaveBeenCalled();
      expect(tx.wallet.update).not.toHaveBeenCalled();
      expect(ledger.reverseJournal).not.toHaveBeenCalled();
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('fails closed when Paystack server approval is disabled', async () => {
    delete process.env.PAYSTACK_SERVER_APPROVAL_ENABLED;
    await expect(
      service.approveServerTransfer({
        reference: 'zp-123e4567-e89b-12d3-a456-426614174000',
        amount: 10000,
        currency: 'NGN',
        source: 'balance',
      }),
    ).resolves.toEqual({ approved: false, reason: 'server_approval_disabled' });
  });

  describe('Paystack server approval policy', () => {
    const env = {
      enabled: process.env.PAYSTACK_SERVER_APPROVAL_ENABLED,
      amount: process.env.PAYSTACK_SERVER_APPROVAL_MAX_AMOUNT_KOBO,
      daily: process.env.PAYSTACK_SERVER_APPROVAL_MAX_DAILY_NGN,
      count: process.env.PAYSTACK_SERVER_APPROVAL_MAX_10M_COUNT,
    };

    beforeEach(() => {
      process.env.PAYSTACK_SERVER_APPROVAL_ENABLED = 'true';
      process.env.PAYSTACK_SERVER_APPROVAL_MAX_AMOUNT_KOBO = '5000000';
      process.env.PAYSTACK_SERVER_APPROVAL_MAX_DAILY_NGN = '100000';
      process.env.PAYSTACK_SERVER_APPROVAL_MAX_10M_COUNT = '5';
      prisma.transaction = {
        findFirst: jest.fn().mockResolvedValue({
          id: 'txn-1',
          userId: 'user-1',
          amount: 100,
          status: 'pending',
          providerStatus: 'initiating',
          flagged: false,
        }),
        count: jest.fn().mockResolvedValue(1),
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 100 } }),
      };
      prisma.user = {
        findUnique: jest.fn().mockResolvedValue({ isFrozen: false }),
      };
      prisma.auditLog = {
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
      };
      prisma.advisoryLockQuery = jest.fn().mockResolvedValue([]);
      prisma.$transaction = jest.fn(async (callback) =>
        callback({
          $queryRaw: prisma.advisoryLockQuery,
          transaction: prisma.transaction,
          user: prisma.user,
          auditLog: prisma.auditLog,
        }),
      );
    });

    afterAll(() => {
      if (env.enabled === undefined)
        delete process.env.PAYSTACK_SERVER_APPROVAL_ENABLED;
      else process.env.PAYSTACK_SERVER_APPROVAL_ENABLED = env.enabled;
      if (env.amount === undefined)
        delete process.env.PAYSTACK_SERVER_APPROVAL_MAX_AMOUNT_KOBO;
      else process.env.PAYSTACK_SERVER_APPROVAL_MAX_AMOUNT_KOBO = env.amount;
      if (env.daily === undefined)
        delete process.env.PAYSTACK_SERVER_APPROVAL_MAX_DAILY_NGN;
      else process.env.PAYSTACK_SERVER_APPROVAL_MAX_DAILY_NGN = env.daily;
      if (env.count === undefined)
        delete process.env.PAYSTACK_SERVER_APPROVAL_MAX_10M_COUNT;
      else process.env.PAYSTACK_SERVER_APPROVAL_MAX_10M_COUNT = env.count;
    });

    const request = {
      reference: 'zp-123e4567-e89b-12d3-a456-426614174000',
      amount: 10000,
      currency: 'NGN',
      source: 'balance',
    };

    it('approves an exact pending payout within every configured limit', async () => {
      await expect(service.approveServerTransfer(request)).resolves.toEqual({
        approved: true,
      });
      expect(prisma.transaction.findFirst).toHaveBeenCalled();
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.advisoryLockQuery).toHaveBeenCalledTimes(3);
      expect(prisma.advisoryLockQuery.mock.calls[0][0].join('')).toContain(
        'pg_advisory_xact_lock',
      );
      expect(prisma.advisoryLockQuery.mock.calls[0][0].join('')).toContain(
        'MATERIALIZED',
      );
      expect(prisma.advisoryLockQuery.mock.calls[1][0].join('')).toContain(
        'FOR UPDATE',
      );
      expect(prisma.advisoryLockQuery.mock.calls[2][0].join('')).toContain(
        'FOR UPDATE',
      );
      expect(prisma.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        select: { isFrozen: true },
      });
      expect(prisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            actorType: 'SYSTEM',
            action: 'PAYSTACK_SERVER_TRANSFER_APPROVED',
            targetId: 'txn-1',
          }),
        }),
      );
    });

    it('revalidates payout status after acquiring the customer lock', async () => {
      prisma.transaction.findFirst
        .mockResolvedValueOnce({ id: 'txn-1', userId: 'user-1' })
        .mockResolvedValueOnce({
          id: 'txn-1',
          userId: 'user-1',
          amount: 100,
          status: 'completed',
          providerStatus: 'success',
          flagged: false,
        });
      await expect(service.approveServerTransfer(request)).resolves.toEqual({
        approved: false,
        reason: 'local_transfer_mismatch',
      });
      expect(prisma.transaction.findFirst).toHaveBeenCalledTimes(2);
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('rejects when the rolling ten-minute transfer count exceeds policy', async () => {
      prisma.transaction.count.mockResolvedValueOnce(6);
      await expect(service.approveServerTransfer(request)).resolves.toEqual({
        approved: false,
        reason: 'velocity_or_daily_limit',
      });
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('rejects when the UTC-day pending and completed payout total exceeds policy', async () => {
      prisma.transaction.aggregate.mockResolvedValueOnce({
        _sum: { amount: 100001 },
      });
      await expect(service.approveServerTransfer(request)).resolves.toEqual({
        approved: false,
        reason: 'velocity_or_daily_limit',
      });
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    it('rejects when the local reference and amount do not match', async () => {
      prisma.transaction.findFirst
        .mockResolvedValueOnce({ id: 'txn-1', userId: 'user-1' })
        .mockResolvedValueOnce({
          id: 'txn-1',
          userId: 'user-1',
          amount: 101,
          status: 'pending',
          providerStatus: 'initiating',
          flagged: false,
        });
      await expect(service.approveServerTransfer(request)).resolves.toEqual({
        approved: false,
        reason: 'local_transfer_mismatch',
      });
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });

    it('rejects frozen customers and flagged transfers', async () => {
      prisma.user.findUnique.mockResolvedValueOnce({ isFrozen: true });
      await expect(service.approveServerTransfer(request)).resolves.toEqual({
        approved: false,
        reason: 'customer_restricted',
      });
      prisma.user.findUnique.mockResolvedValueOnce({ isFrozen: false });
      prisma.transaction.findFirst
        .mockResolvedValueOnce({ id: 'txn-1', userId: 'user-1' })
        .mockResolvedValueOnce({
          id: 'txn-1',
          userId: 'user-1',
          amount: 100,
          status: 'pending',
          providerStatus: 'initiating',
          flagged: true,
        });
      await expect(service.approveServerTransfer(request)).resolves.toEqual({
        approved: false,
        reason: 'local_transfer_mismatch',
      });
    });
  });
});
