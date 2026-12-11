import { Test, TestingModule } from '@nestjs/testing';
import { TransactionsController } from './transactions.controller';
import { TransactionsService } from './transactions.service';
import { VtpassClient } from './vtpass.client';
import { VtpassPaymentsService } from './vtpass-payments.service';
import { PaystackTransfersService } from './paystack-transfers.service';
import { ReceiptVerificationService } from './receipt-verification.service';

describe('TransactionsController', () => {
  let controller: TransactionsController;
  let vtpassClient: VtpassClient;
  let transactionsServiceMock: { transferFunds: jest.Mock };
  let paystackTransfersMock: { transfer: jest.Mock; verify: jest.Mock };

  beforeEach(async () => {
    transactionsServiceMock = { transferFunds: jest.fn().mockResolvedValue({ success: true, isInternal: true }) };
    paystackTransfersMock = { transfer: jest.fn().mockResolvedValue({ success: true }), verify: jest.fn() };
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
          provide: ReceiptVerificationService,
          useValue: { issue: jest.fn(), verify: jest.fn(), revoke: jest.fn() },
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
    expect(transactionsServiceMock.transferFunds).toHaveBeenCalledWith('sender-user-id', dto);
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
    expect(paystackTransfersMock.transfer).toHaveBeenCalledWith('sender-user-id', dto);
    expect(transactionsServiceMock.transferFunds).not.toHaveBeenCalled();
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
