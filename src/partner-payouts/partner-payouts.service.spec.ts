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
      partnerBeneficiary: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'beneficiary-1',
          partnerId: 'zannychat-prod-key',
          tokenHash: 'a'.repeat(64),
          bankCode: '058',
          accountLast4: '6789',
          recipientCode: 'RCP_test',
          status: 'active',
        }),
        create: jest.fn(),
      },
      partnerPayout: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }) => Promise.resolve({
          id: 'row-1',
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
        update: jest.fn().mockImplementation(({ data }) => Promise.resolve({
          id: 'row-1',
          externalPayoutId: 'payout-123456',
          amountKobo: BigInt(500000),
          currency: 'NGN',
          reference: 'zc-ref',
          status: data.status || 'pending',
          providerStatus: data.providerStatus,
          providerFeeKobo: data.providerFeeKobo,
          failureCode: data.failureCode,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findFirst: jest.fn(),
      },
    };

    service = new PartnerPayoutsService(prisma);
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        status: true,
        data: { status: 'pending', transfer_code: 'TRF_test', id: 123 },
      }),
    } as Response);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in original)) delete process.env[key];
    }
    Object.assign(process.env, original);
  });

  const payload = {
    payoutId: 'payout-123456',
    idempotencyKey: 'zannychat-payout-123456',
    amountKobo: 500000,
    currency: 'NGN',
    beneficiaryToken: 'b'.repeat(64),
    reason: 'Approved creator withdrawal',
  };

  it('submits an approved platform payout using a partner beneficiary token, never a customer wallet', async () => {
    const result = await service.create(payload);
    expect(result.status).toBe('pending');
    expect(prisma.wallet).toBeUndefined();
    expect(prisma.partnerBeneficiary.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          partnerId: 'zannychat-prod-key',
          status: 'active',
        }),
      }),
    );
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(jest.mocked(global.fetch).mock.calls[0][1]?.body))
      .not.toContain('accountNumber');
  });

  it('rejects a conflicting idempotent replay', async () => {
    prisma.partnerPayout.findUnique.mockResolvedValueOnce({
      id: 'row-1',
      partnerId: 'zannychat-prod-key',
      externalPayoutId: 'payout-123456',
      requestHash: 'different',
    });
    await expect(service.create(payload)).rejects.toBeInstanceOf(ConflictException);
  });

  it('fails closed when the partner feature flag is off', async () => {
    process.env.ZANNYCHAT_PARTNER_API_ENABLED = 'false';
    await expect(service.get('payout-123456'))
      .rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
