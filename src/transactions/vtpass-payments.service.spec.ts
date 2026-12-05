import {
  ServiceUnavailableException,
  BadRequestException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { createHmac } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { LedgerService } from '../ledger/ledger.service';
import { VtpassClient } from './vtpass.client';
import { VtpassPaymentsService } from './vtpass-payments.service';

describe('VtpassPaymentsService', () => {
  const originalScheduledJobs = process.env.ENABLE_DEV_SCHEDULED_JOBS;
  let service: VtpassPaymentsService;
  let vtpass: {
    getServices: jest.Mock;
    getServiceVariations: jest.Mock;
    verifyCustomer: jest.Mock;
    assertPurchaseConfigured: jest.Mock;
    createRequestId: jest.Mock;
    purchase: jest.Mock;
    requery: jest.Mock;
  };
  let prisma: any;
  let ledger: any;

  beforeEach(() => {
    process.env.ENABLE_DEV_SCHEDULED_JOBS = 'true';
    vtpass = {
      getServices: jest.fn(),
      getServiceVariations: jest.fn(),
      verifyCustomer: jest.fn(),
      assertPurchaseConfigured: jest.fn(),
      createRequestId: jest.fn(),
      purchase: jest.fn(),
      requery: jest.fn(),
    };
    prisma = {};
    ledger = { reverseJournal: jest.fn() };
    service = new VtpassPaymentsService(
      prisma as PrismaService,
      ledger as LedgerService,
      vtpass as unknown as VtpassClient,
    );
  });

  it('returns complete, customer-safe VTpass receipt metadata', () => {
    const createdAt = new Date('2026-12-04T10:00:00.000Z');
    const checkedAt = new Date('2026-12-04T10:01:00.000Z');
    const receipt = (service as any).receipt({
      id: 'txn-1',
      status: 'completed',
      category: 'data',
      reference: 'VTP-REQ-1',
      providerRequestId: 'REQ-1',
      providerStatus: 'delivered',
      amount: '1500.00',
      title: 'MTN 1GB Data',
      providerServiceId: 'mtn',
      providerIdentifier: 'data',
      providerVariationCode: 'SM-AWOOF',
      customerIdentifier: '••••1234',
      providerTransactionId: 'provider-123',
      purchasedCode: null,
      providerLastCheckedAt: checkedAt,
      createdAt,
    });

    expect(receipt).toMatchObject({
      success: true,
      transactionId: 'txn-1',
      reference: 'VTP-REQ-1',
      requestId: 'REQ-1',
      providerRequestId: 'REQ-1',
      status: 'completed',
      category: 'data',
      providerStatus: 'delivered',
      amount: 1500,
      product: 'MTN 1GB Data',
      serviceProvider: 'mtn',
      serviceId: 'mtn',
      serviceIdentifier: 'data',
      variationCode: 'SM-AWOOF',
      customer: '••••1234',
      providerTransactionId: 'provider-123',
      providerLastCheckedAt: checkedAt,
      createdAt,
    });
    expect(receipt).not.toHaveProperty('customerIdentifierHash');
  });

  it('classifies delivered transactions as completed', () => {
    expect(
      (service as any).responseState({
        code: '000',
        content: { transactions: { status: 'delivered' } },
      }),
    ).toBe('completed');
  });

  it.each(['016', '040', '091'])(
    'classifies definitive provider failure code %s as failed',
    (code) => {
      expect((service as any).responseState({ code })).toBe('failed');
    },
  );

  it.each([
    { code: '099' },
    { code: '000', content: { transactions: { status: 'pending' } } },
    { code: '000', content: { transactions: { status: 'failed' } } },
    { code: '000', content: { transactions: { status: 'reversed' } } },
    { code: '083' },
    { code: '014' },
  ])('keeps uncertain provider responses pending: %o', (payload) => {
    expect((service as any).responseState(payload)).toBe('pending');
  });

  it('accepts documented VTpass merchant verification success shapes only', async () => {
    const dto = {
      serviceID: 'ikeja-electric',
      billersCode: '1111111111111',
      customerType: 'prepaid',
    };

    // Product-specific VTpass guides return 000 with verified customer data.
    vtpass.verifyCustomer.mockResolvedValueOnce({
      code: '000',
      content: {
        Customer_Name: 'Sandbox Customer',
        MeterNumber: dto.billersCode,
      },
    });
    await expect(
      (service as any).verifyRequiredCustomer(dto),
    ).resolves.toBeUndefined();

    // The general response-code reference also documents 020.
    vtpass.verifyCustomer.mockResolvedValueOnce({ code: '020' });
    await expect(
      (service as any).verifyRequiredCustomer(dto),
    ).resolves.toBeUndefined();

    // An explicit wrong-biller flag must also override the generic 020 success code.
    vtpass.verifyCustomer.mockResolvedValueOnce({
      code: '020',
      content: { WrongBillersCode: true },
    });
    await expect(
      (service as any).verifyRequiredCustomer(dto),
    ).rejects.toBeInstanceOf(BadRequestException);

    // A bare 000 response is not sufficient evidence of identity.
    vtpass.verifyCustomer.mockResolvedValueOnce({
      code: '000',
      content: { message: 'OK' },
    });
    await expect(
      (service as any).verifyRequiredCustomer(dto),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Nor is a 000 response with an explicit wrong-biller flag.
    vtpass.verifyCustomer.mockResolvedValueOnce({
      code: '000',
      content: {
        Customer_Name: 'Unexpected Customer',
        WrongBillersCode: true,
      },
    });
    await expect(
      (service as any).verifyRequiredCustomer(dto),
    ).rejects.toBeInstanceOf(BadRequestException);

    vtpass.verifyCustomer.mockResolvedValueOnce({ code: '030' });
    await expect(
      (service as any).verifyRequiredCustomer(dto),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('uses provider catalogue price rather than a client-supplied price', async () => {
    vtpass.getServices.mockResolvedValue({
      content: [
        {
          serviceID: 'test-service',
          name: 'Test Service',
          minimum: '100',
          maximum: '10000',
          product_type: 'fix',
        },
      ],
    });
    vtpass.getServiceVariations.mockResolvedValue({
      content: {
        variations: [
          {
            variation_code: 'monthly-1',
            variation_amount: '2500.00',
            fixedPrice: 'Yes',
            name: 'Monthly plan',
          },
        ],
      },
    });
    await expect(
      (service as any).resolveProductPrice(
        'data',
        'test-service',
        'monthly-1',
        2500,
      ),
    ).resolves.toEqual({ amount: 2500, productName: 'Monthly plan' });
    await expect(
      (service as any).resolveProductPrice(
        'data',
        'test-service',
        'monthly-1',
        2000,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects duplicate variation codes instead of choosing an arbitrary price', async () => {
    vtpass.getServices.mockResolvedValue({
      content: [
        {
          serviceID: 'glo-data',
          name: 'GLO Data',
          minimum: '1',
          maximum: '1000000',
          product_type: 'fix',
        },
      ],
    });
    vtpass.getServiceVariations.mockResolvedValue({
      content: {
        variations: [
          {
            variation_code: 'duplicate-code',
            variation_amount: '75000',
            fixedPrice: 'Yes',
          },
          {
            variation_code: 'duplicate-code',
            variation_amount: '100000',
            fixedPrice: 'Yes',
          },
        ],
      },
    });
    await expect(
      (service as any).resolveProductPrice(
        'data',
        'glo-data',
        'duplicate-code',
        75000,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts flexible amounts only within provider-published minimum and maximum', async () => {
    vtpass.getServices.mockResolvedValue({
      content: [
        {
          serviceID: 'mtn',
          name: 'MTN Airtime',
          minimum: '50',
          maximum: '50000',
          product_type: 'fix',
        },
      ],
    });
    await expect(
      (service as any).resolveProductPrice('airtime', 'mtn', undefined, 500),
    ).resolves.toEqual({ amount: 500, productName: 'MTN Airtime' });
    await expect(
      (service as any).resolveProductPrice('airtime', 'mtn', undefined, 25),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('requires a variation for electricity and subscription products', async () => {
    vtpass.getServices.mockResolvedValue({
      content: [
        {
          serviceID: 'ikeja-electric',
          name: 'Ikeja Electric',
          minimum: '100',
          maximum: '100000',
          product_type: 'fix',
        },
      ],
    });
    await expect(
      (service as any).resolveProductPrice(
        'electricity',
        'ikeja-electric',
        undefined,
        1000,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects services that are not in the selected provider catalogue', async () => {
    vtpass.getServices.mockResolvedValue({ content: [] });
    await expect(
      (service as any).resolveProductPrice(
        'data',
        'unknown-service',
        undefined,
        500,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('keeps pending provider responses pending without refunding the wallet', async () => {
    prisma.transaction = {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    await (service as any).applyProviderOutcome('txn-1', {
      code: '099',
      content: { transactions: { status: 'pending' } },
    });
    expect(prisma.transaction.updateMany).toHaveBeenCalledWith({
      where: { id: 'txn-1', status: 'pending' },
      data: expect.objectContaining({
        providerStatus: 'pending',
        providerLastCheckedAt: expect.any(Date),
      }),
    });
    expect(prisma.wallet).toBeUndefined();
  });

  it('reverses wallet and ledger exactly once for a definitive failure', async () => {
    const tx = {
      transaction: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'txn-1',
          userId: 'user-1',
          amount: 500,
          status: 'pending',
          reference: 'VTP-REQ1',
          providerRequestId: 'REQ1',
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({ id: 'reversal-1' }),
      },
      wallet: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    prisma.$transaction = jest.fn(async (callback: any) => callback(tx));

    await (service as any).applyProviderOutcome('txn-1', { code: '016' });

    expect(tx.transaction.findUnique).toHaveBeenCalledWith({
      where: { id: 'txn-1' },
      select: {
        id: true,
        userId: true,
        amount: true,
        status: true,
        reference: true,
        providerRequestId: true,
      },
    });
    expect(tx.wallet.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      data: { balance: { increment: 500 } },
    });
    expect(ledger.reverseJournal).toHaveBeenCalledWith(
      tx,
      'txn-1',
      'reversal-1',
      expect.stringContaining('VTpass confirmed failure'),
    );
  });

  it('does not create a second reversal when the transaction is no longer pending', async () => {
    const tx = {
      transaction: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'txn-1', status: 'completed' }),
        updateMany: jest.fn(),
        create: jest.fn(),
      },
      wallet: { updateMany: jest.fn() },
    };
    prisma.$transaction = jest.fn(async (callback: any) => callback(tx));

    await (service as any).applyProviderOutcome('txn-1', { code: '091' });

    expect(tx.transaction.updateMany).not.toHaveBeenCalled();
    expect(tx.wallet.updateMany).not.toHaveBeenCalled();
    expect(tx.transaction.create).not.toHaveBeenCalled();
  });

  it('atomically reserves wallet funds and ledger entries before a confirmed purchase', async () => {
    const previousFlags = {
      enabled: process.env.VTPASS_BILL_PAYMENTS_ENABLED,
      verified: process.env.VTPASS_LIVE_VERIFIED,
      liveEnabled: process.env.VTPASS_LIVE_PURCHASES_ENABLED,
      environment: process.env.VTPASS_ENVIRONMENT,
      jwt: process.env.JWT_SECRET,
    };
    process.env.VTPASS_ENVIRONMENT = 'live';
    process.env.VTPASS_BILL_PAYMENTS_ENABLED = 'true';
    process.env.VTPASS_LIVE_PURCHASES_ENABLED = 'true';
    process.env.VTPASS_LIVE_VERIFIED = 'true';
    process.env.JWT_SECRET = 'test-jwt-secret-for-hmac';
    const pinHash = await bcrypt.hash('1234', 4);

    vtpass.assertPurchaseConfigured.mockReturnValue(undefined);
    vtpass.getServices.mockResolvedValue({
      content: [
        {
          serviceID: 'mtn',
          name: 'MTN Airtime',
          minimum: '50',
          maximum: '50000',
          product_type: 'fix',
        },
      ],
    });
    vtpass.createRequestId.mockReturnValue('202611241930ABCDEF1234');
    vtpass.purchase.mockResolvedValue({
      code: '000',
      content: {
        transactions: { status: 'delivered', transactionId: 'provider-123' },
      },
      purchased_code: '',
    });

    const created = {
      id: 'txn-1',
      userId: 'user-1',
      amount: 500,
      status: 'pending',
      reference: 'VTP-202611241930ABCDEF1234',
      providerRequestId: '202611241930ABCDEF1234',
      providerServiceId: 'mtn',
      providerVariationCode: null,
      customerIdentifier: '••••1111',
      customerIdentifierHash: expect.any(String),
      title: 'MTN Airtime',
      createdAt: new Date(),
    };
    const tx = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-1',
          isFrozen: false,
          pin: pinHash,
          phone: '08011111111',
        }),
      },
      wallet: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      transaction: { create: jest.fn().mockResolvedValue(created) },
    };
    prisma.transaction = {
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue({
        ...created,
        status: 'completed',
        providerStatus: 'delivered',
        providerTransactionId: 'provider-123',
      }),
    };
    prisma.$transaction = jest.fn(async (callback: any) => callback(tx));
    ledger.getOrCreateCustomerAccount = jest
      .fn()
      .mockResolvedValue({ id: 'wallet-ledger' });
    ledger.getOrCreateSystemAccount = jest
      .fn()
      .mockResolvedValue({ id: 'biller-clearing' });
    ledger.postJournal = jest.fn().mockResolvedValue(undefined);

    try {
      const result = await service.purchase('user-1', {
        identifier: 'airtime',
        serviceID: 'mtn',
        billersCode: '08011111111',
        amount: 500,
        phone: '08011111111',
        pin: '1234',
        idempotencyKey: 'bill-attempt-0000001',
      });

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.wallet.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', balance: { gte: 500 } },
        data: { balance: { decrement: 500 } },
      });
      expect(ledger.postJournal).toHaveBeenCalledWith(
        tx,
        [
          { accountId: 'wallet-ledger', direction: 'DEBIT', amount: 500 },
          { accountId: 'biller-clearing', direction: 'CREDIT', amount: 500 },
        ],
        expect.objectContaining({ transactionId: 'txn-1' }),
      );
      expect(vtpass.purchase).toHaveBeenCalledTimes(1);
      expect(result.status).toBe('completed');
    } finally {
      if (previousFlags.enabled === undefined)
        delete process.env.VTPASS_BILL_PAYMENTS_ENABLED;
      else process.env.VTPASS_BILL_PAYMENTS_ENABLED = previousFlags.enabled;
      if (previousFlags.verified === undefined)
        delete process.env.VTPASS_LIVE_VERIFIED;
      else process.env.VTPASS_LIVE_VERIFIED = previousFlags.verified;
      if (previousFlags.liveEnabled === undefined)
        delete process.env.VTPASS_LIVE_PURCHASES_ENABLED;
      else
        process.env.VTPASS_LIVE_PURCHASES_ENABLED = previousFlags.liveEnabled;
      if (previousFlags.environment === undefined)
        delete process.env.VTPASS_ENVIRONMENT;
      else process.env.VTPASS_ENVIRONMENT = previousFlags.environment;
      if (previousFlags.jwt === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousFlags.jwt;
    }
  });

  it('refreshes a pending customer receipt by requerying the original provider request', async () => {
    const pending = {
      id: 'txn-1',
      userId: 'user-1',
      providerRequestId: 'REQ1',
      providerLastCheckedAt: null,
      status: 'pending',
      amount: 500,
      reference: 'VTP-REQ1',
      title: 'MTN Airtime',
      customerIdentifier: '••••1111',
      createdAt: new Date(),
    };
    prisma.transaction = {
      findFirst: jest.fn().mockResolvedValue(pending),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue({
        ...pending,
        status: 'completed',
        providerStatus: 'delivered',
        providerTransactionId: 'provider-123',
      }),
    };
    vtpass.requery.mockResolvedValue({
      code: '000',
      content: {
        transactions: { status: 'delivered', transactionId: 'provider-123' },
      },
    });

    const receipt = await service.getTransaction('user-1', 'txn-1');

    expect(prisma.transaction.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'txn-1',
        userId: 'user-1',
        providerRequestId: { not: null },
      },
    });
    expect(vtpass.requery).toHaveBeenCalledWith('REQ1');
    expect(vtpass.purchase).not.toHaveBeenCalled();
    expect(prisma.transaction.updateMany).toHaveBeenCalledWith({
      where: { id: 'txn-1', status: 'pending' },
      data: expect.objectContaining({
        status: 'completed',
        providerStatus: 'delivered',
        providerTransactionId: 'provider-123',
      }),
    });
    expect(receipt).toEqual(
      expect.objectContaining({
        success: true,
        transactionId: 'txn-1',
        status: 'completed',
        providerTransactionId: 'provider-123',
      }),
    );
  });

  it('keeps a pending receipt pending when provider requery is unavailable', async () => {
    const pending = {
      id: 'txn-2',
      userId: 'user-1',
      providerRequestId: 'REQ2',
      providerLastCheckedAt: null,
      status: 'pending',
      amount: 750,
      reference: 'VTP-REQ2',
      title: 'Electricity',
      customerIdentifier: '••••2222',
      createdAt: new Date(),
    };
    prisma.transaction = {
      findFirst: jest.fn().mockResolvedValue(pending),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue({
        ...pending,
        providerStatus: 'requery_unavailable',
        providerLastCheckedAt: new Date(),
      }),
    };
    vtpass.requery.mockRejectedValue(new Error('provider unavailable'));

    const receipt = await service.getTransaction('user-1', 'txn-2');

    expect(vtpass.requery).toHaveBeenCalledWith('REQ2');
    expect(vtpass.purchase).not.toHaveBeenCalled();
    expect(prisma.transaction.updateMany).toHaveBeenCalledWith({
      where: { id: 'txn-2', status: 'pending' },
      data: {
        providerStatus: 'requery_unavailable',
        providerLastCheckedAt: expect.any(Date),
      },
    });
    expect(receipt).toEqual(
      expect.objectContaining({
        success: false,
        transactionId: 'txn-2',
        status: 'pending',
      }),
    );
  });

  it("does not expose another user's VTpass receipt or requery its provider request", async () => {
    prisma.transaction = {
      findFirst: jest.fn().mockResolvedValue(null),
    };

    await expect(
      service.getTransaction('user-2', 'txn-owned-by-user-1'),
    ).rejects.toMatchObject({ message: 'Bill transaction not found.' });

    expect(prisma.transaction.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'txn-owned-by-user-1',
        userId: 'user-2',
        providerRequestId: { not: null },
      },
    });
    expect(vtpass.requery).not.toHaveBeenCalled();
    expect(vtpass.purchase).not.toHaveBeenCalled();
  });

  it('reconciles pending bills using only fields independent of Paystack migrations', async () => {
    prisma.transaction = {
      findMany: jest
        .fn()
        .mockResolvedValue([{ id: 'txn-1', providerRequestId: 'REQ1' }]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    vtpass.requery.mockResolvedValue({
      code: '099',
      content: { transactions: { status: 'pending' } },
    });

    await service.reconcilePending();

    expect(prisma.transaction.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: { id: true, providerRequestId: true },
      }),
    );
    expect(vtpass.requery).toHaveBeenCalledWith('REQ1');
    expect(prisma.transaction.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'txn-1', status: 'pending' },
      }),
    );
  });

  it('delegates sandbox purchase eligibility to the environment-aware VTpass client gate', async () => {
    const previousEnvironment = process.env.VTPASS_ENVIRONMENT;
    process.env.VTPASS_ENVIRONMENT = 'sandbox';
    vtpass.assertPurchaseConfigured.mockImplementation(() => {
      throw new ServiceUnavailableException('VTpass purchases are disabled.');
    });
    try {
      await expect(
        service.purchase('user-1', {} as any),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(vtpass.assertPurchaseConfigured).toHaveBeenCalledTimes(1);
      expect(vtpass.purchase).not.toHaveBeenCalled();
    } finally {
      if (previousEnvironment === undefined)
        delete process.env.VTPASS_ENVIRONMENT;
      else process.env.VTPASS_ENVIRONMENT = previousEnvironment;
    }
  });

  it('binds VTpass idempotency to customer type and contact phone', async () => {
    const previousSecret = process.env.JWT_SECRET;
    const secret = 'test-vtpass-idempotency-secret';
    process.env.JWT_SECRET = secret;
    const dto = {
      identifier: 'electricity',
      serviceID: 'ikeja-electric',
      billersCode: '1234567890',
      amount: 500,
      phone: '08011111111',
      customerType: 'prepaid',
      pin: '1234',
      idempotencyKey: 'electricity-attempt-000001',
    };
    const fingerprint = JSON.stringify({
      identifier: dto.identifier,
      serviceID: dto.serviceID,
      variationCode: null,
      billersCode: dto.billersCode,
      amount: Number(dto.amount),
      phone: dto.phone,
      customerType: dto.customerType,
    });
    const existing = {
      id: 'txn-existing',
      userId: 'user-1',
      reference: 'VTP-EXISTING',
      status: 'pending',
      amount: 500,
      title: 'Ikeja Electric',
      providerIdentifier: dto.identifier,
      providerServiceId: dto.serviceID,
      providerVariationCode: null,
      customerIdentifier: '••••7890',
      customerIdentifierHash: createHmac('sha256', secret)
        .update(fingerprint)
        .digest('hex'),
      providerRequestId: 'REQ-EXISTING',
    };
    prisma.transaction = {
      findFirst: jest.fn().mockResolvedValue(existing),
    };

    try {
      const replay = await service.purchase('user-1', dto);
      expect(replay).toMatchObject({
        transactionId: 'txn-existing',
        status: 'pending',
      });

      await expect(
        service.purchase('user-1', { ...dto, phone: '08022222222' }),
      ).rejects.toThrow(
        'This idempotency key was already used for a different bill purchase.',
      );

      await expect(
        service.purchase('user-1', { ...dto, customerType: 'postpaid' }),
      ).rejects.toThrow(
        'This idempotency key was already used for a different bill purchase.',
      );

      expect(vtpass.purchase).not.toHaveBeenCalled();
    } finally {
      if (previousSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousSecret;
    }
  });

  it('recovers a pending bill transaction by the original idempotency key', async () => {
    const checkedAt = new Date();
    const pending = {
      id: 'txn-recovered',
      userId: 'user-1',
      providerRequestId: 'REQ-RECOVERED',
      providerLastCheckedAt: checkedAt,
      status: 'pending',
      amount: 500,
      reference: 'VTP-REQ-RECOVERED',
      title: 'Ikeja Electric',
      customerIdentifier: '••••7890',
      createdAt: new Date(),
    };
    prisma.transaction = {
      findFirst: jest
        .fn()
        .mockResolvedValueOnce({ id: 'txn-recovered' })
        .mockResolvedValueOnce(pending),
      findUnique: jest.fn().mockResolvedValue(pending),
    };

    const receipt = await service.getTransactionByIdempotencyKey(
      'user-1',
      'electricity-attempt-000001',
    );

    expect(prisma.transaction.findFirst).toHaveBeenNthCalledWith(1, {
      where: {
        userId: 'user-1',
        idempotencyKey: 'user-1:electricity-attempt-000001',
        providerRequestId: { not: null },
      },
      select: { id: true },
    });
    expect(receipt).toMatchObject({
      transactionId: 'txn-recovered',
      status: 'pending',
      providerRequestId: 'REQ-RECOVERED',
    });
    expect(vtpass.purchase).not.toHaveBeenCalled();
  });

  it('rejects malformed or unknown bill idempotency references', async () => {
    prisma.transaction = {
      findFirst: jest.fn().mockResolvedValue(null),
    };

    await expect(
      service.getTransactionByIdempotencyKey('user-1', 'bad'),
    ).rejects.toThrow('Invalid bill purchase reference.');
    await expect(
      service.getTransactionByIdempotencyKey(
        'user-1',
        'electricity-attempt-000001',
      ),
    ).rejects.toThrow('Bill transaction not found.');
  });

  afterAll(() => {
    if (originalScheduledJobs === undefined)
      delete process.env.ENABLE_DEV_SCHEDULED_JOBS;
    else process.env.ENABLE_DEV_SCHEDULED_JOBS = originalScheduledJobs;
  });
});
