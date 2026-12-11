import { BadRequestException, ConflictException } from '@nestjs/common';
import { LedgerAccountType } from '@prisma/client';
import { PartnerPayoutsService } from './partner-payouts.service';

describe('PartnerPayoutsService', () => {
  const original = { ...process.env };
  let prisma: any;
  let ledger: any;
  let service: PartnerPayoutsService;
  let tx: any;
  let payoutRow: any;

  const payload = {
    payoutId: 'payout-123456',
    idempotencyKey: 'zannychat-payout-123456',
    amountKobo: 500000,
    currency: 'NGN',
    beneficiaryToken: 'b'.repeat(64),
    reason: 'Approved creator withdrawal',
  };

  beforeEach(() => {
    process.env.ZANNYCHAT_PARTNER_API_ENABLED = 'true';
    process.env.ZANNYCHAT_PARTNER_KEY_ID = 'zannychat-prod-key';
    process.env.ZANNYCHAT_PARTNER_PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.ZANNYCHAT_PARTNER_PAYSTACK_SECRET_KEY = 'sk_test_unit_test';

    payoutRow = {
      id: 'row-1',
      partnerId: 'zannychat-prod-key',
      externalPayoutId: 'payout-123456',
      amountKobo: BigInt(500000),
      currency: 'NGN',
      reference: 'zc-ref',
      status: 'pending',
      providerStatus: 'pending',
      reservationJournalId: 'journal-reserve',
      settlementJournalId: null,
      feeJournalId: null,
      reversalJournalId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      partnerPayout: {
        findUnique: jest.fn().mockResolvedValue(payoutRow),
        update: jest
          .fn()
          .mockImplementation(({ data }) =>
            Promise.resolve({ ...payoutRow, ...data }),
          ),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      ledgerEntry: {
        aggregate: jest.fn().mockImplementation(({ where }) =>
          Promise.resolve({
            _sum: { amount: where.direction === 'CREDIT' ? 10000 : 0 },
          }),
        ),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };

    prisma = {
      $transaction: jest.fn((callback) => callback(tx)),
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
      },
      partnerPayout: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValue(payoutRow),
        create: jest
          .fn()
          .mockResolvedValue({ ...payoutRow, status: 'initiating' }),
        update: jest
          .fn()
          .mockImplementation(({ data }) =>
            Promise.resolve({ ...payoutRow, ...data }),
          ),
        findFirst: jest.fn().mockResolvedValue(payoutRow),
      },
      wallet: undefined,
    };

    ledger = {
      getOrCreateSystemAccount: jest
        .fn()
        .mockImplementation(async (type: LedgerAccountType) => ({
          id:
            type === LedgerAccountType.SYSTEM_ZANNYCHAT_PARTNER_FLOAT
              ? 'partner-float'
              : type === LedgerAccountType.SYSTEM_EXTERNAL_PAYOUT_CLEARING
                ? 'external-payout-clearing'
                : type === LedgerAccountType.SYSTEM_PAYSTACK_CLEARING
                  ? 'paystack-clearing'
                  : type === LedgerAccountType.SYSTEM_PROCESSOR_FEE_EXPENSE
                    ? 'processor-fee-expense'
                    : 'admin-adjustment',
        })),
      postJournal: jest.fn().mockResolvedValue('journal-reserve'),
    };

    service = new PartnerPayoutsService(prisma, ledger);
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

  it('reserves prefunded platform float before submitting a payout, without touching customer wallets', async () => {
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
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(ledger.postJournal).toHaveBeenCalledWith(
      tx,
      [
        { accountId: 'partner-float', direction: 'DEBIT', amount: 5000 },
        {
          accountId: 'external-payout-clearing',
          direction: 'CREDIT',
          amount: 5000,
        },
      ],
      expect.objectContaining({
        memo: expect.stringContaining('payout-123456'),
      }),
    );
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a payout before provider submission when the prefunded float is insufficient', async () => {
    tx.ledgerEntry.aggregate.mockImplementation(async ({ where }) => ({
      _sum: { amount: where.direction === 'CREDIT' ? 0 : 0 },
    }));
    await expect(service.create(payload)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(global.fetch).not.toHaveBeenCalled();
    expect(prisma.partnerPayout.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'failed',
          failureCode: 'partner_float_insufficient',
        }),
      }),
    );
  });

  it('posts payout settlement and processor fee as separate balanced journals', async () => {
    tx.partnerPayout.findUnique.mockResolvedValueOnce({
      ...payoutRow,
      status: 'pending',
      reservationJournalId: 'journal-reserve',
    });
    const result = await (service as any).settlePartnerPayout(
      'row-1',
      'success',
      {
        fee_charged: 2500,
        transfer_code: 'TRF_test',
        id: 123,
      },
    );
    expect(result).toEqual({ success: true, status: 'completed' });
    expect(ledger.postJournal).toHaveBeenCalledTimes(2);
    expect(ledger.postJournal).toHaveBeenNthCalledWith(
      1,
      tx,
      [
        {
          accountId: 'external-payout-clearing',
          direction: 'DEBIT',
          amount: 5000,
        },
        { accountId: 'paystack-clearing', direction: 'CREDIT', amount: 5000 },
      ],
      expect.objectContaining({
        memo: expect.stringContaining('Settle ZannyChat creator payout'),
      }),
    );
    expect(ledger.postJournal).toHaveBeenNthCalledWith(
      2,
      tx,
      [
        { accountId: 'processor-fee-expense', direction: 'DEBIT', amount: 25 },
        { accountId: 'paystack-clearing', direction: 'CREDIT', amount: 25 },
      ],
      expect.objectContaining({
        memo: expect.stringContaining('Paystack fee'),
      }),
    );
  });

  it('reverses payout principal journals on a provider reversal but leaves the fee journal untouched', async () => {
    tx.partnerPayout.findUnique.mockResolvedValueOnce({
      ...payoutRow,
      status: 'completed',
      reservationJournalId: 'journal-reserve',
      settlementJournalId: 'journal-settlement',
      feeJournalId: 'journal-fee',
    });
    tx.ledgerEntry.findMany.mockResolvedValueOnce([
      {
        ledgerAccountId: 'external-payout-clearing',
        direction: 'DEBIT',
        amount: 5000,
        journalId: 'journal-settlement',
      },
      {
        ledgerAccountId: 'paystack-clearing',
        direction: 'CREDIT',
        amount: 5000,
        journalId: 'journal-settlement',
      },
      {
        ledgerAccountId: 'partner-float',
        direction: 'DEBIT',
        amount: 5000,
        journalId: 'journal-reserve',
      },
      {
        ledgerAccountId: 'external-payout-clearing',
        direction: 'CREDIT',
        amount: 5000,
        journalId: 'journal-reserve',
      },
    ]);
    const result = await (service as any).settlePartnerPayout(
      'row-1',
      'reversed',
      {
        fee_charged: 2500,
        transfer_code: 'TRF_test',
        id: 123,
      },
    );
    expect(result).toEqual({ success: true, status: 'failed' });
    expect(tx.ledgerEntry.findMany).toHaveBeenCalledWith({
      where: { journalId: { in: ['journal-settlement', 'journal-reserve'] } },
    });
    expect(ledger.postJournal).toHaveBeenCalledTimes(1);
  });

  it('rejects a conflicting idempotent replay', async () => {
    prisma.partnerPayout.findUnique.mockReset().mockResolvedValueOnce({
      id: 'row-1',
      partnerId: 'zannychat-prod-key',
      externalPayoutId: 'payout-123456',
      requestHash: 'different',
    });
    await expect(service.create(payload)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.partnerBeneficiary.findFirst).not.toHaveBeenCalled();
  });

  it('keeps read-only payout status available when new payout creation is disabled', async () => {
    process.env.ZANNYCHAT_PARTNER_API_ENABLED = 'false';
    const result = await service.get('payout-123456');
    expect(result.status).toBe('pending');
  });
});
