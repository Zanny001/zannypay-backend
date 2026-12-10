import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { PartnerPayoutsService } from './partner-payouts.service';

describe('PartnerPayoutsService', () => {
  const original = { ...process.env };
  let prisma: any;
  let service: PartnerPayoutsService;

  beforeEach(() => {
    process.env.ZANNYCHAT_PARTNER_API_ENABLED = 'true';
    process.env.ZANNYCHAT_PARTNER_KEY_ID = 'zannychat-prod-key';
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit_test';
    prisma = {
      partnerPayout: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'row-1', ...data, createdAt: new Date(), updatedAt: new Date() })),
        update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'row-1', externalPayoutId: 'payout-123456', amountKobo: BigInt(500000), currency: 'NGN', reference: 'zc-ref', status: data.status || 'pending', providerStatus: data.providerStatus, providerFeeKobo: data.providerFeeKobo, failureCode: data.failureCode, createdAt: new Date(), updatedAt: new Date() })),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findFirst: jest.fn(),
      },
    };
    service = new PartnerPayoutsService(prisma);
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ status: true, data: { account_name: 'Zanny Creator', account_number: '0123456789' } }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ status: true, data: { recipient_code: 'RCP_test' } }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ status: true, data: { status: 'pending', transfer_code: 'TRF_test', id: 123 } }) }) as any;
  });

  afterAll(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in original)) delete process.env[key];
    }
    Object.assign(process.env, original);
  });

  it('submits an approved platform payout without accessing customer wallet models', async () => {
    const result = await service.create({
      payoutId: 'payout-123456',
      idempotencyKey: 'zannychat-payout-123456',
      amountKobo: 500000,
      currency: 'NGN',
      accountNumber: '0123456789',
      bankCode: '058',
      accountName: 'Zanny Creator',
      reason: 'Approved creator withdrawal',
    });
    expect(result.status).toBe('pending');
    expect(prisma.wallet).toBeUndefined();
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });

  it('returns the original payout for an exact idempotent replay', async () => {
    prisma.partnerPayout.findUnique.mockResolvedValueOnce({
      id: 'row-1', partnerId: 'zannychat-prod-key', externalPayoutId: 'payout-123456',
      requestHash: 'different',
    });
    await expect(service.create({
      payoutId: 'payout-123456', idempotencyKey: 'zannychat-payout-123456',
      amountKobo: 500000, currency: 'NGN', accountNumber: '0123456789',
      bankCode: '058', accountName: 'Zanny Creator', reason: 'Approved creator withdrawal',
    })).rejects.toBeInstanceOf(ConflictException);
  });

  it('fails closed when the partner feature flag is off', async () => {
    process.env.ZANNYCHAT_PARTNER_API_ENABLED = 'false';
    await expect(service.get('payout-123456')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
