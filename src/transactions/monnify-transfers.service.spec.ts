import { ServiceUnavailableException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { createHash } from 'crypto';
import { MonnifyDefinitiveRejectionException } from './monnify.client';
import { MonnifyTransfersService } from './monnify-transfers.service';

describe('MonnifyTransfersService', () => {
  const original = { ...process.env };
  const prisma = {
    transaction: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
    },
    user: { findUnique: jest.fn() },
    wallet: { update: jest.fn() },
    monnifyWebhookEvent: {
      create: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    $transaction: jest.fn(),
  };
  const ledger = {
    getOrCreateCustomerAccount: jest.fn(),
    getOrCreateSystemAccount: jest.fn(),
    postJournal: jest.fn(),
    reverseJournal: jest.fn(),
  };
  const monnify = {
    resolveBankAccount: jest.fn(),
    initiateSingleTransfer: jest.fn(),
    getSingleTransferStatus: jest.fn(),
    authorizeSingleTransfer: jest.fn(),
    resendSingleTransferOtp: jest.fn(),
  };
  let service: MonnifyTransfersService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new MonnifyTransfersService(
      prisma as any,
      ledger as any,
      monnify as any,
    );
    delete process.env.MONNIFY_TRANSFER_ROUTING_ENABLED;
    delete process.env.MONNIFY_DISBURSEMENTS_ENABLED;
    delete process.env.MONNIFY_AUTOMATED_DISBURSEMENTS_READY;
    delete process.env.MONNIFY_SOURCE_ACCOUNT_NUMBER;
    process.env.MONNIFY_ENVIRONMENT = 'sandbox';
  });

  afterAll(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in original)) delete process.env[key];
    }
    Object.assign(process.env, original);
  });

  it('authorizes only a pending Monnify reference and reconciles the same transfer', async () => {
    const reference = 'zp-mny-123e4567-e89b-12d3-a456-426614174000';
    prisma.transaction.findFirst.mockResolvedValue({
      userId: 'user-1',
      status: 'pending',
      providerStatus: 'PENDING_AUTHORIZATION',
    });
    monnify.authorizeSingleTransfer.mockResolvedValue({});
    const verify = jest.spyOn(service, 'verify').mockResolvedValue({ success: false, status: 'pending' });

    const result = await service.authorizePendingTransfer(reference, '123456');

    expect(monnify.authorizeSingleTransfer).toHaveBeenCalledWith(
      reference,
      '123456',
    );
    expect(verify).toHaveBeenCalledWith('user-1', reference);
    expect(result).toEqual({ success: false, status: 'pending' });
  });

  it('refuses merchant OTP authorization when the transfer is not awaiting authorization', async () => {
    prisma.transaction.findFirst.mockResolvedValue({
      userId: 'user-1',
      status: 'pending',
      providerStatus: 'IN_PROGRESS',
    });

    await expect(
      service.authorizePendingTransfer(
        'zp-mny-123e4567-e89b-12d3-a456-426614174000',
        '123456',
      ),
    ).rejects.toThrow('not awaiting merchant authorization');
    expect(monnify.authorizeSingleTransfer).not.toHaveBeenCalled();
  });

  it('keeps Monnify routing disabled unless all automated payout gates are enabled', async () => {
    await expect(
      service.transfer('user-1', {
        recipientAccount: '0123456789',
        bank: 'Access Bank',
        bankCode: '044',
        amount: 100,
        pin: '1234',
        idempotencyKey: 'monnify-test-key',
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.transaction.findUnique).not.toHaveBeenCalled();
    expect(monnify.resolveBankAccount).not.toHaveBeenCalled();
  });

  it('does not route payouts when merchant MFA readiness is unconfirmed', async () => {
    process.env.MONNIFY_TRANSFER_ROUTING_ENABLED = 'true';
    process.env.MONNIFY_DISBURSEMENTS_ENABLED = 'true';
    process.env.MONNIFY_AUTOMATED_DISBURSEMENTS_READY = 'false';
    await expect(
      service.transfer('user-1', {
        recipientAccount: '0123456789',
        bank: 'Access Bank',
        bankCode: '044',
        amount: 100,
        pin: '1234',
        idempotencyKey: 'monnify-test-key',
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.transaction.findUnique).not.toHaveBeenCalled();
  });

  it('refunds a reservation only after Monnify definitively rejects the initiation', async () => {
    process.env.MONNIFY_TRANSFER_ROUTING_ENABLED = 'true';
    process.env.MONNIFY_DISBURSEMENTS_ENABLED = 'true';
    process.env.MONNIFY_AUTOMATED_DISBURSEMENTS_READY = 'true';
    process.env.MONNIFY_SOURCE_ACCOUNT_NUMBER = '9999999999';
    const pin = await bcrypt.hash('1234', 4);
    const sender = {
      id: 'user-1',
      isFrozen: false,
      pin,
      wallet: { balance: 1000 },
    };
    prisma.transaction.findUnique.mockResolvedValue(null);
    prisma.user.findUnique.mockResolvedValue(sender);
    monnify.resolveBankAccount.mockResolvedValue({
      accountNumber: '0123456789',
      accountName: 'Test Recipient',
      bankCode: '058',
      bankName: 'Test Bank',
    });
    const tx = {
      $queryRaw: jest.fn(),
      user: { findUnique: jest.fn().mockResolvedValue(sender) },
      wallet: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      transaction: { create: jest.fn().mockResolvedValue({ id: 'txn-1' }) },
    };
    prisma.$transaction.mockImplementation(
      (callback: (client: any) => unknown) => Promise.resolve(callback(tx)),
    );
    ledger.getOrCreateCustomerAccount.mockResolvedValue({
      id: 'wallet-ledger',
    });
    ledger.getOrCreateSystemAccount.mockResolvedValue({
      id: 'payout-clearing',
    });
    ledger.postJournal.mockResolvedValue('journal-1');
    monnify.initiateSingleTransfer.mockRejectedValue(
      new MonnifyDefinitiveRejectionException('rejected'),
    );
    const settle = jest
      .spyOn(service as any, 'settle')
      .mockResolvedValue({ success: true, status: 'failed', refunded: true });

    const result = await service.transfer('user-1', {
      recipientAccount: '0123456789',
      bank: 'Test Bank',
      bankCode: '058',
      amount: 100,
      pin: '1234',
      idempotencyKey: 'monnify-definitive-reject',
    });

    expect(result).toMatchObject({ status: 'failed', refunded: true });
    expect(settle).toHaveBeenCalledWith(
      expect.stringMatching(/^zp-mny-/),
      'FAILED',
      { amount: 100, currency: 'NGN', fee: 0 },
    );
  });

  it('keeps the reservation pending after an ambiguous initiation failure', async () => {
    process.env.MONNIFY_TRANSFER_ROUTING_ENABLED = 'true';
    process.env.MONNIFY_DISBURSEMENTS_ENABLED = 'true';
    process.env.MONNIFY_AUTOMATED_DISBURSEMENTS_READY = 'true';
    process.env.MONNIFY_SOURCE_ACCOUNT_NUMBER = '9999999999';
    const pin = await bcrypt.hash('1234', 4);
    const sender = {
      id: 'user-1',
      isFrozen: false,
      pin,
      wallet: { balance: 1000 },
    };
    prisma.transaction.findUnique.mockResolvedValue(null);
    prisma.user.findUnique.mockResolvedValue(sender);
    monnify.resolveBankAccount.mockResolvedValue({
      accountNumber: '0123456789',
      accountName: 'Test Recipient',
      bankCode: '058',
      bankName: 'Test Bank',
    });
    const tx = {
      $queryRaw: jest.fn(),
      user: { findUnique: jest.fn().mockResolvedValue(sender) },
      wallet: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      transaction: { create: jest.fn().mockResolvedValue({ id: 'txn-2' }) },
    };
    prisma.$transaction.mockImplementation(
      (callback: (client: any) => unknown) => Promise.resolve(callback(tx)),
    );
    ledger.getOrCreateCustomerAccount.mockResolvedValue({
      id: 'wallet-ledger',
    });
    ledger.getOrCreateSystemAccount.mockResolvedValue({
      id: 'payout-clearing',
    });
    ledger.postJournal.mockResolvedValue('journal-1');
    monnify.initiateSingleTransfer.mockRejectedValue(
      new ServiceUnavailableException('network timeout'),
    );
    const settle = jest.spyOn(service as any, 'settle');

    const result = await service.transfer('user-1', {
      recipientAccount: '0123456789',
      bank: 'Test Bank',
      bankCode: '058',
      amount: 100,
      pin: '1234',
      idempotencyKey: 'monnify-ambiguous-failure',
    });

    expect(result).toMatchObject({ status: 'pending' });
    expect(settle).not.toHaveBeenCalled();
  });

  it('resends merchant OTP only for an OTP email dispatch failure and verifies the same reference', async () => {
    const reference = 'zp-mny-123e4567-e89b-12d3-a456-426614174000';
    prisma.transaction.findFirst.mockResolvedValue({
      userId: 'user-1',
      status: 'pending',
      providerStatus: 'OTP_EMAIL_DISPATCH_FAILED',
    });
    monnify.resendSingleTransferOtp.mockResolvedValue({});
    const verify = jest.spyOn(service, 'verify').mockResolvedValue({ success: false, status: 'pending_authorization' });

    await expect(service.resendPendingTransferOtp(reference)).resolves.toEqual({
      success: false,
      status: 'pending_authorization',
    });
    expect(monnify.resendSingleTransferOtp).toHaveBeenCalledWith(reference);
    expect(verify).toHaveBeenCalledWith('user-1', reference);
  });

  it('refuses OTP resend when Monnify has not reported an email dispatch failure', async () => {
    prisma.transaction.findFirst.mockResolvedValue({
      userId: 'user-1',
      status: 'pending',
      providerStatus: 'PENDING_AUTHORIZATION',
    });
    await expect(
      service.resendPendingTransferOtp('zp-mny-123e4567-e89b-12d3-a456-426614174000'),
    ).rejects.toThrow('available only when Monnify reports OTP email dispatch failure');
    expect(monnify.resendSingleTransferOtp).not.toHaveBeenCalled();
  });

  it('keeps a transfer pending while Monnify reports merchant OTP authorization is required', async () => {
    prisma.transaction.findFirst.mockResolvedValue({
      id: 'txn-1',
      userId: 'user-1',
      reference: 'zp-mny-123e4567-e89b-12d3-a456-426614174000',
      amount: 100,
      status: 'pending',
    });
    monnify.getSingleTransferStatus.mockResolvedValue({
      reference: 'zp-mny-123e4567-e89b-12d3-a456-426614174000',
      status: 'PENDING_AUTHORIZATION',
    });
    prisma.transaction.updateMany.mockResolvedValue({ count: 1 });

    await expect(
      service.verify('user-1', 'zp-mny-123e4567-e89b-12d3-a456-426614174000'),
    ).resolves.toEqual({
      success: false,
      status: 'pending_authorization',
    });
    expect(prisma.transaction.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          providerStatus: 'PENDING_AUTHORIZATION',
        }),
      }),
    );
    expect(prisma.wallet.update).not.toHaveBeenCalled();
  });

  it('settles a successful payout only after amount, currency and fee validation', async () => {
    const transaction = {
      id: 'txn-success',
      userId: 'user-1',
      reference: 'zp-mny-123e4567-e89b-12d3-a456-426614174000',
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
    prisma.$transaction.mockImplementation(
      (callback: (client: any) => unknown) => Promise.resolve(callback(tx)),
    );
    ledger.getOrCreateSystemAccount
      .mockResolvedValueOnce({ id: 'payout-clearing' })
      .mockResolvedValueOnce({ id: 'monnify-clearing' })
      .mockResolvedValueOnce({ id: 'fee-expense' });
    ledger.postJournal.mockResolvedValue('settlement-journal');

    await expect(
      (service as any).settle(transaction.reference, 'SUCCESS', {
        amount: 100,
        currency: 'NGN',
        fee: 10,
        transactionReference: 'MONNIFY-TRX-1',
      }),
    ).resolves.toEqual({ success: true, status: 'completed' });

    expect(ledger.postJournal).toHaveBeenCalledWith(
      tx,
      [
        {
          accountId: 'payout-clearing',
          direction: 'DEBIT',
          amount: 100,
        },
        {
          accountId: 'fee-expense',
          direction: 'DEBIT',
          amount: 10,
        },
        {
          accountId: 'monnify-clearing',
          direction: 'CREDIT',
          amount: 110,
        },
      ],
      expect.objectContaining({ transactionId: 'txn-success' }),
    );
  });

  it('refunds a definitive failed payout through the wallet and inverse ledger journal', async () => {
    const transaction = {
      id: 'txn-failed',
      userId: 'user-1',
      reference: 'zp-mny-123e4567-e89b-12d3-a456-426614174000',
      category: 'external_bank_transfer',
      type: 'debit',
      status: 'pending',
      amount: 100,
    };
    const tx = {
      transaction: {
        findUnique: jest.fn().mockResolvedValue(transaction),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({ id: 'txn-reversal' }),
      },
      wallet: { update: jest.fn() },
    };
    prisma.$transaction.mockImplementation(
      (callback: (client: any) => unknown) => Promise.resolve(callback(tx)),
    );

    await expect(
      (service as any).settle(transaction.reference, 'FAILED', {
        amount: 100,
        currency: 'NGN',
        fee: 0,
      }),
    ).resolves.toMatchObject({
      success: true,
      status: 'failed',
      refunded: true,
    });

    expect(tx.wallet.update).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      data: { balance: { increment: 100 } },
    });
    expect(ledger.reverseJournal).toHaveBeenCalledWith(
      tx,
      'txn-failed',
      'txn-reversal',
      expect.stringContaining('wallet refund'),
    );
  });

  it('ignores unsupported webhook event types without writing an event record', async () => {
    await expect(
      service.handleWebhook(
        'SUCCESSFUL_TRANSACTION',
        { reference: 'collection-reference', status: 'SUCCESS' },
        Buffer.from('{}'),
      ),
    ).resolves.toEqual({ success: false, status: 'unsupported_event' });
    expect(prisma.monnifyWebhookEvent.create).not.toHaveBeenCalled();
  });

  it('acknowledges an identical processed webhook without settling again', async () => {
    const rawBody = Buffer.from('{"eventType":"SUCCESSFUL_DISBURSEMENT"}');
    const payloadHash = createHash('sha256').update(rawBody).digest('hex');
    prisma.monnifyWebhookEvent.create.mockRejectedValue({ code: 'P2002' });
    prisma.monnifyWebhookEvent.findUnique.mockResolvedValue({
      id: 'event-1',
      status: 'processed',
      payloadHash,
    });

    await expect(
      service.handleWebhook(
        'SUCCESSFUL_DISBURSEMENT',
        {
          reference: 'zp-mny-123e4567-e89b-12d3-a456-426614174000',
          status: 'SUCCESS',
        },
        rawBody,
      ),
    ).resolves.toEqual({ success: true, status: 'duplicate' });
    expect(prisma.transaction.findUnique).not.toHaveBeenCalled();
    expect(prisma.wallet.update).not.toHaveBeenCalled();
  });

  it('rejects a repeated webhook identity when its signed payload has changed', async () => {
    const rawBody = Buffer.from('{"eventType":"SUCCESSFUL_DISBURSEMENT","amount":999}');
    prisma.monnifyWebhookEvent.create.mockRejectedValue({ code: 'P2002' });
    prisma.monnifyWebhookEvent.findUnique.mockResolvedValue({
      id: 'event-1',
      status: 'processed',
      payloadHash: 'original-payload-hash',
    });

    await expect(
      service.handleWebhook(
        'SUCCESSFUL_DISBURSEMENT',
        {
          reference: 'zp-mny-123e4567-e89b-12d3-a456-426614174000',
          status: 'SUCCESS',
        },
        rawBody,
      ),
    ).resolves.toEqual({ success: false, status: 'payload_conflict' });
    expect(prisma.transaction.findUnique).not.toHaveBeenCalled();
    expect(prisma.wallet.update).not.toHaveBeenCalled();
  });
});
