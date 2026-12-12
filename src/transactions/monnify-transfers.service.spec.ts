import { ServiceUnavailableException } from '@nestjs/common';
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
    process.env.MONNIFY_ENVIRONMENT = 'sandbox';
  });

  afterAll(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in original)) delete process.env[key];
    }
    Object.assign(process.env, original);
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

  it('keeps a transfer pending while Monnify reports merchant OTP authorization is required', async () => {
    prisma.transaction.findFirst.mockResolvedValue({
      id: 'txn-1',
      userId: 'user-1',
      reference: 'zp-mny-reference-123',
      amount: 100,
      status: 'pending',
    });
    monnify.getSingleTransferStatus.mockResolvedValue({
      reference: 'zp-mny-reference-123',
      status: 'PENDING_AUTHORIZATION',
    });
    prisma.transaction.updateMany.mockResolvedValue({ count: 1 });

    await expect(
      service.verify('user-1', 'zp-mny-reference-123'),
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

  it('acknowledges a previously processed duplicate webhook without settling again', async () => {
    prisma.monnifyWebhookEvent.create.mockRejectedValue({ code: 'P2002' });
    prisma.monnifyWebhookEvent.findUnique.mockResolvedValue({
      id: 'event-1',
      status: 'processed',
    });

    await expect(
      service.handleWebhook(
        'SUCCESSFUL_DISBURSEMENT',
        {
          reference: 'zp-mny-reference-123',
          status: 'SUCCESS',
        },
        Buffer.from('{"eventType":"SUCCESSFUL_DISBURSEMENT"}'),
      ),
    ).resolves.toEqual({ success: true, status: 'duplicate' });
    expect(prisma.transaction.findUnique).not.toHaveBeenCalled();
    expect(prisma.wallet.update).not.toHaveBeenCalled();
  });
});
