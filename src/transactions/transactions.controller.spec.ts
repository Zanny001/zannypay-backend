import { Test, TestingModule } from '@nestjs/testing';
import { TransactionsController } from './transactions.controller';
import { TransactionsService } from './transactions.service';
import { VtpassClient } from './vtpass.client';
import { VtpassPaymentsService } from './vtpass-payments.service';
import { PaystackTransfersService } from './paystack-transfers.service';
import { MonnifyClient } from './monnify.client';
import { MonnifyTransfersService } from './monnify-transfers.service';
import { ReceiptVerificationService } from './receipt-verification.service';

describe('TransactionsController', () => {
  let controller: TransactionsController;
  let vtpassClient: VtpassClient;
  let transactionsServiceMock: { transferFunds: jest.Mock };
  let paystackTransfersMock: { transfer: jest.Mock; verify: jest.Mock };
  let monnifyTransfersMock: {
    transfer: jest.Mock;
    verify: jest.Mock;
    verifyByIdempotencyKey: jest.Mock;
  };
  let receiptVerificationMock: {
    issue: jest.Mock;
    verify: jest.Mock;
    revoke: jest.Mock;
  };

  beforeEach(async () => {
    transactionsServiceMock = {
      transferFunds: jest
        .fn()
        .mockResolvedValue({ success: true, isInternal: true }),
    };
    paystackTransfersMock = {
      transfer: jest.fn().mockResolvedValue({ success: true }),
      verify: jest.fn(),
    };
    monnifyTransfersMock = {
      transfer: jest.fn().mockResolvedValue({ success: true }),
      verify: jest.fn(),
      verifyByIdempotencyKey: jest.fn(),
    };
    receiptVerificationMock = {
      issue: jest.fn(),
      verify: jest.fn(),
      revoke: jest.fn(),
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [TransactionsController],
      providers: [
        {
          provide: TransactionsService,
          useValue: transactionsServiceMock,
        },
        {
          provide: VtpassClient,
          useClass: VtpassClient,
        },
        {
          provide: VtpassPaymentsService,
          useValue: { purchase: jest.fn(), getTransaction: jest.fn() },
        },
        {
          provide: PaystackTransfersService,
          useValue: paystackTransfersMock,
        },
        {
          provide: MonnifyClient,
          useValue: { listBanks: jest.fn(), resolveBankAccount: jest.fn() },
        },
        {
          provide: MonnifyTransfersService,
          useValue: monnifyTransfersMock,
        },
        {
          provide: ReceiptVerificationService,
          useValue: receiptVerificationMock,
        },
      ],
    }).compile();

    controller = module.get<TransactionsController>(TransactionsController);
    vtpassClient = module.get<VtpassClient>(VtpassClient);
  });

  it('reports the normalized VTpass environment and delegates purchase readiness', () => {
    const keys = [
      'NODE_ENV',
      'VTPASS_ENVIRONMENT',
      'VTPASS_BILL_PAYMENTS_ENABLED',
      'VTPASS_LIVE_PURCHASES_ENABLED',
      'VTPASS_LIVE_VERIFIED',
      'VTPASS_LIVE_API_KEY',
      'VTPASS_LIVE_SECRET_KEY',
      'VTPASS_LIVE_BASE_URL',
    ] as const;
    const previous = Object.fromEntries(
      keys.map((key) => [key, process.env[key]]),
    );
    try {
      Object.assign(process.env, {
        NODE_ENV: 'production',
        VTPASS_ENVIRONMENT: ' LIVE ',
        VTPASS_BILL_PAYMENTS_ENABLED: 'true',
        VTPASS_LIVE_PURCHASES_ENABLED: 'true',
        VTPASS_LIVE_VERIFIED: 'true',
        VTPASS_LIVE_API_KEY: 'test-live-api-key',
        VTPASS_LIVE_SECRET_KEY: 'test-live-secret-key',
        VTPASS_LIVE_BASE_URL: 'https://vtpass.com/api',
      });
      jest.spyOn(vtpassClient, 'isPurchaseEnabled').mockReturnValueOnce(true);
      expect(controller.getBillPaymentStatus()).toEqual({
        enabled: true,
        environment: 'live',
      });

      jest.spyOn(vtpassClient, 'isPurchaseEnabled').mockReturnValueOnce(false);
      process.env.VTPASS_LIVE_VERIFIED = 'false';
      expect(controller.getBillPaymentStatus()).toEqual({
        enabled: false,
        environment: 'live',
      });

      jest.spyOn(vtpassClient, 'isPurchaseEnabled').mockReturnValueOnce(false);
      process.env.VTPASS_ENVIRONMENT = ' SANDBOX ';
      expect(controller.getBillPaymentStatus()).toEqual({
        enabled: false,
        environment: 'sandbox',
      });
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });

  it('keeps ZannyPay-to-ZannyPay transfers on the existing customer wallet service', async () => {
    const req = { user: { sub: 'sender-user-id' } };
    const dto = {
      recipientAccount: 'ZP-RECIPIENT-001',
      bank: 'ZannyPay',
      amount: 2500,
      pin: '1234',
      idempotencyKey: 'internal-transfer-test',
    };
    await controller.transferFunds(req, dto);
    expect(transactionsServiceMock.transferFunds).toHaveBeenCalledWith(
      'sender-user-id',
      dto,
    );
    expect(paystackTransfersMock.transfer).not.toHaveBeenCalled();
  });

  it('keeps external bank transfers on the existing Paystack customer payout service', async () => {
    const req = { user: { sub: 'sender-user-id' } };
    const dto = {
      recipientAccount: '0123456789',
      bank: 'Access Bank',
      bankCode: '044',
      amount: 2500,
      pin: '1234',
      idempotencyKey: 'external-transfer-test',
    };
    await controller.transferFunds(req, dto);
    expect(paystackTransfersMock.transfer).toHaveBeenCalledWith(
      'sender-user-id',
      dto,
    );
    expect(transactionsServiceMock.transferFunds).not.toHaveBeenCalled();
  });

  it('routes external bank transfers to Monnify only behind its explicit routing flag', async () => {
    const previous = process.env.MONNIFY_TRANSFER_ROUTING_ENABLED;
    const req = { user: { sub: 'sender-user-id' } };
    const dto = {
      recipientAccount: '0123456789',
      bank: 'Access Bank',
      bankCode: '044',
      amount: 2500,
      pin: '1234',
      idempotencyKey: 'monnify-routing-test',
    };
    try {
      process.env.MONNIFY_TRANSFER_ROUTING_ENABLED = 'true';
      await controller.transferFunds(req, dto);
      expect(monnifyTransfersMock.transfer).toHaveBeenCalledWith(
        'sender-user-id',
        dto,
      );
      expect(paystackTransfersMock.transfer).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) {
        delete process.env.MONNIFY_TRANSFER_ROUTING_ENABLED;
      } else {
        process.env.MONNIFY_TRANSFER_ROUTING_ENABLED = previous;
      }
    }
  });

  it('issues receipt verification only through the owner-scoped service', async () => {
    const req = { user: { sub: 'receipt-owner' } };
    receiptVerificationMock.issue.mockResolvedValue({ id: 'verification-1' });

    await expect(
      controller.createReceiptVerification(req, 'txn-1'),
    ).resolves.toEqual({
      id: 'verification-1',
    });
    expect(receiptVerificationMock.issue).toHaveBeenCalledWith(
      'receipt-owner',
      'txn-1',
    );
  });

  it('verifies public receipt tokens through the sanitizing service', async () => {
    receiptVerificationMock.verify.mockResolvedValue({
      status: 'completed',
      amount: 100,
    });

    await expect(
      controller.verifyReceiptToken('opaque-token'),
    ).resolves.toEqual({
      status: 'completed',
      amount: 100,
    });
    expect(receiptVerificationMock.verify).toHaveBeenCalledWith('opaque-token');
  });

  it('serves a no-store verification page that keeps the token in the URL fragment', async () => {
    const response = {
      set: jest.fn().mockReturnThis(),
      status: jest.fn().mockReturnThis(),
      type: jest.fn().mockReturnThis(),
      send: jest.fn().mockReturnValue('sent'),
    };

    await controller.receiptVerificationPage(response as any);

    const html = response.send.mock.calls[0][0] as string;
    expect(html).toContain('window.location.hash');
    expect(html).toContain('window.history.replaceState');
    expect(html).toContain("fetch(window.location.pathname + '/verify'");
    expect(response.set).toHaveBeenCalledWith(
      expect.objectContaining({
        'Cache-Control': 'no-store, max-age=0',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
      }),
    );
  });

  it('revokes a receipt verification token only for the owner', async () => {
    const req = { user: { sub: 'receipt-owner' } };
    receiptVerificationMock.revoke.mockResolvedValue({ success: true });

    await expect(
      controller.revokeReceiptVerification(req, 'verification-1'),
    ).resolves.toEqual({
      success: true,
    });
    expect(receiptVerificationMock.revoke).toHaveBeenCalledWith(
      'receipt-owner',
      'verification-1',
    );
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
