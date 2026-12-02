import { Test, TestingModule } from '@nestjs/testing';
import { TransactionsController } from './transactions.controller';
import { TransactionsService } from './transactions.service';
import { VtpassClient } from './vtpass.client';
import { VtpassPaymentsService } from './vtpass-payments.service';
import { PaystackTransfersService } from './paystack-transfers.service';

describe('TransactionsController', () => {
  let controller: TransactionsController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [TransactionsController],
      providers: [
        {
          provide: TransactionsService,
          useValue: { transferFunds: jest.fn() },
        },
        {
          provide: VtpassClient,
          useValue: {
            getServices: jest.fn(),
            getServiceVariations: jest.fn(),
            verifyCustomer: jest.fn(),
          },
        },
        {
          provide: VtpassPaymentsService,
          useValue: { purchase: jest.fn(), getTransaction: jest.fn() },
        },
        {
          provide: PaystackTransfersService,
          useValue: { transfer: jest.fn(), verify: jest.fn() },
        },
      ],
    }).compile();

    controller = module.get<TransactionsController>(TransactionsController);
  });


  it('reports the normalized VTpass environment and requires every live gate', () => {
    const keys = [
      'VTPASS_ENVIRONMENT',
      'VTPASS_BILL_PAYMENTS_ENABLED',
      'VTPASS_LIVE_PURCHASES_ENABLED',
      'VTPASS_LIVE_VERIFIED',
    ] as const;
    const previous = Object.fromEntries(
      keys.map((key) => [key, process.env[key]]),
    );
    try {
      Object.assign(process.env, {
        VTPASS_ENVIRONMENT: ' LIVE ',
        VTPASS_BILL_PAYMENTS_ENABLED: 'true',
        VTPASS_LIVE_PURCHASES_ENABLED: 'true',
        VTPASS_LIVE_VERIFIED: 'true',
      });
      expect(controller.getBillPaymentStatus()).toEqual({
        enabled: true,
        environment: 'live',
      });

      process.env.VTPASS_LIVE_VERIFIED = 'false';
      expect(controller.getBillPaymentStatus()).toEqual({
        enabled: false,
        environment: 'live',
      });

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

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
