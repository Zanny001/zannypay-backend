import { PaystackBalanceReconciliationService } from './paystack-balance-reconciliation.service';
import { PrismaService } from '../prisma/prisma.service';

describe('PaystackBalanceReconciliationService', () => {
  const originalTransfers = process.env.PAYSTACK_TRANSFERS_ENABLED;
  const originalReconciliation =
    process.env.PAYSTACK_BALANCE_RECONCILIATION_ENABLED;
  const originalSecret = process.env.PAYSTACK_SECRET_KEY;
  const originalFundingReconciliation =
    process.env.PAYSTACK_FUNDING_RECONCILIATION_ENABLED;
  const originalScheduledJobs = process.env.ENABLE_DEV_SCHEDULED_JOBS;
  const originalFetch = global.fetch;
  let prisma: any;
  let service: PaystackBalanceReconciliationService;
  let transactions: { reconcilePendingFunding: jest.Mock };

  beforeEach(() => {
    process.env.ENABLE_DEV_SCHEDULED_JOBS = 'true';
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_BALANCE_RECONCILIATION_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_fixture';
    process.env.PAYSTACK_FUNDING_RECONCILIATION_ENABLED = 'false';
    transactions = { reconcilePendingFunding: jest.fn() };
    prisma = {
      transaction: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 'txn-1', providerTransferId: '860703114' },
          ]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      paystackBalanceLedgerEntry: {
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    service = new PaystackBalanceReconciliationService(
      prisma as PrismaService,
      transactions as any,
    );
  });

  afterAll(() => {
    global.fetch = originalFetch;
    if (originalTransfers === undefined)
      delete process.env.PAYSTACK_TRANSFERS_ENABLED;
    else process.env.PAYSTACK_TRANSFERS_ENABLED = originalTransfers;
    if (originalReconciliation === undefined)
      delete process.env.PAYSTACK_BALANCE_RECONCILIATION_ENABLED;
    else
      process.env.PAYSTACK_BALANCE_RECONCILIATION_ENABLED =
        originalReconciliation;
    if (originalSecret === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = originalSecret;
    if (originalFundingReconciliation === undefined)
      delete process.env.PAYSTACK_FUNDING_RECONCILIATION_ENABLED;
    else
      process.env.PAYSTACK_FUNDING_RECONCILIATION_ENABLED =
        originalFundingReconciliation;
    if (originalScheduledJobs === undefined)
      delete process.env.ENABLE_DEV_SCHEDULED_JOBS;
    else process.env.ENABLE_DEV_SCHEDULED_JOBS = originalScheduledJobs;
  });

  it('rechecks bounded stale funding references only when the dedicated flag is enabled', async () => {
    process.env.PAYSTACK_FUNDING_RECONCILIATION_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_live_fixture';
    prisma.transaction.findMany.mockResolvedValue([
      { reference: 'FND-old-1' },
      { reference: 'FND-old-2' },
    ]);
    transactions.reconcilePendingFunding.mockResolvedValue({
      success: false,
      status: 'pending',
    });

    await service.reconcilePendingFundingTransactions();

    expect(prisma.transaction.findMany).toHaveBeenCalledWith({
      where: {
        category: 'funding',
        type: 'credit',
        status: 'pending',
        createdAt: { lt: expect.any(Date) },
        OR: [
          { providerLastCheckedAt: null },
          { providerLastCheckedAt: { lt: expect.any(Date) } },
        ],
      },
      select: { reference: true },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
    expect(transactions.reconcilePendingFunding).toHaveBeenNthCalledWith(
      1,
      'FND-old-1',
    );
    expect(transactions.reconcilePendingFunding).toHaveBeenNthCalledWith(
      2,
      'FND-old-2',
    );
  });

  it('backs off provider verification errors without failing or crediting pending funding', async () => {
    process.env.PAYSTACK_FUNDING_RECONCILIATION_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_live_fixture';
    prisma.transaction.findMany.mockResolvedValue([
      { reference: 'FND-provider-timeout' },
    ]);
    transactions.reconcilePendingFunding.mockRejectedValue(
      new Error('Paystack request timed out'),
    );

    await service.reconcilePendingFundingTransactions();

    expect(prisma.transaction.updateMany).toHaveBeenCalledWith({
      where: {
        reference: 'FND-provider-timeout',
        category: 'funding',
        type: 'credit',
        status: 'pending',
      },
      data: {
        providerStatus: 'verification_error',
        providerLastCheckedAt: expect.any(Date),
      },
    });
  });

  it('does not query funding references when the dedicated flag is disabled', async () => {
    process.env.PAYSTACK_FUNDING_RECONCILIATION_ENABLED = 'false';

    await service.reconcilePendingFundingTransactions();

    expect(prisma.transaction.findMany).not.toHaveBeenCalled();
    expect(transactions.reconcilePendingFunding).not.toHaveBeenCalled();
  });

  it('does not recheck funding references with a test-mode Paystack secret', async () => {
    process.env.PAYSTACK_FUNDING_RECONCILIATION_ENABLED = 'true';
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_fixture';

    await service.reconcilePendingFundingTransactions();

    expect(prisma.transaction.findMany).not.toHaveBeenCalled();
    expect(transactions.reconcilePendingFunding).not.toHaveBeenCalled();
  });

  it('matches transfer principal, transfer fee and stamp duty while leaving unrelated balance movements for review', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        status: true,
        data: [
          {
            id: 149411613,
            currency: 'NGN',
            difference: -50000,
            balance: 2078224968,
            reason: 'Bank transfer',
            model_responsible: 'Transfer',
            model_row: 860703114,
            createdAt: '2026-11-28T07:00:00.000Z',
          },
          {
            id: 149411614,
            currency: 'NGN',
            difference: -5000,
            balance: 2078219968,
            reason: 'Stamp duty',
            model_responsible: 'StampDuty',
            model_row: 860703114,
            createdAt: '2026-11-28T07:00:01.000Z',
          },
          {
            id: 149411615,
            currency: 'NGN',
            difference: -2500,
            balance: 2078217468,
            reason: 'Transfer fee',
            model_responsible: 'TransferFee',
            model_row: 860703114,
            createdAt: '2026-11-28T07:00:02.000Z',
          },
          {
            id: 149411616,
            currency: 'NGN',
            difference: 10000,
            balance: 2078227468,
            reason: 'Wallet top-up',
            model_responsible: 'Transaction',
            model_row: 1073891448,
            createdAt: '2026-11-28T07:00:03.000Z',
          },
        ],
        meta: { page: 1, pageCount: 1, perPage: 100, total: 2, skipped: 0 },
      }),
    } as any);

    await service.reconcileRecentBalanceLedger();

    expect(prisma.transaction.findMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { providerTransferId: { in: ['860703114'] } },
          {
            providerTransactionId: { in: ['1073891448'] },
            category: 'funding',
            type: 'credit',
          },
        ],
      },
      select: {
        id: true,
        providerTransferId: true,
        providerTransactionId: true,
      },
    });
    const rows =
      prisma.paystackBalanceLedgerEntry.createMany.mock.calls[0][0].data;
    expect(rows[0]).toEqual(
      expect.objectContaining({
        providerEntryId: '149411613',
        modelRow: '860703114',
        differenceKobo: BigInt(-50000),
        matchedTransactionId: 'txn-1',
        reconciliationStatus: 'matched_transfer',
      }),
    );
    expect(rows[1]).toEqual(
      expect.objectContaining({
        providerEntryId: '149411614',
        matchedTransactionId: 'txn-1',
        reconciliationStatus: 'matched_stamp_duty',
        reason: 'Stamp duty',
      }),
    );
    expect(rows[2]).toEqual(
      expect.objectContaining({
        providerEntryId: '149411615',
        matchedTransactionId: 'txn-1',
        reconciliationStatus: 'matched_transfer_fee',
        reason: 'Transfer fee',
      }),
    );
    expect(rows[3]).toEqual(
      expect.objectContaining({
        providerEntryId: '149411616',
        matchedTransactionId: null,
        reconciliationStatus: 'unmatched',
        reason: 'Wallet top-up',
      }),
    );
    expect(prisma.paystackBalanceLedgerEntry.createMany).toHaveBeenCalledWith({
      data: expect.any(Array),
      skipDuplicates: true,
    });
    expect(prisma.paystackBalanceLedgerEntry.updateMany).toHaveBeenCalledWith({
      where: { providerEntryId: '149411613' },
      data: {
        matchedTransactionId: 'txn-1',
        reconciliationStatus: 'matched_transfer',
      },
    });
    expect(prisma.paystackBalanceLedgerEntry.updateMany).toHaveBeenCalledWith({
      where: { providerEntryId: '149411614' },
      data: {
        matchedTransactionId: 'txn-1',
        reconciliationStatus: 'matched_stamp_duty',
      },
    });
    expect(prisma.paystackBalanceLedgerEntry.updateMany).toHaveBeenCalledWith({
      where: { providerEntryId: '149411615' },
      data: {
        matchedTransactionId: 'txn-1',
        reconciliationStatus: 'matched_transfer_fee',
      },
    });
  });

  it('matches Paystack wallet-top-up ledger rows to verified local funding transactions', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        status: true,
        data: [
          {
            id: 149411617,
            currency: 'NGN',
            difference: 1000000,
            balance: 2078228468,
            reason: 'Wallet top-up',
            model_responsible: 'Transaction',
            model_row: 6837735014,
            createdAt: '2026-12-07T13:35:36.000Z',
          },
        ],
        meta: { page: 1, pageCount: 1, perPage: 100, total: 1, skipped: 0 },
      }),
    } as any);
    prisma.transaction.findMany.mockResolvedValue([
      {
        id: 'funding-1',
        providerTransferId: null,
        providerTransactionId: '6837735014',
      },
    ]);

    await service.reconcileRecentBalanceLedger();

    expect(prisma.transaction.findMany).toHaveBeenCalledWith({
      where: {
        OR: [
          {
            providerTransactionId: { in: ['6837735014'] },
            category: 'funding',
            type: 'credit',
          },
        ],
      },
      select: {
        id: true,
        providerTransferId: true,
        providerTransactionId: true,
      },
    });
    const rows =
      prisma.paystackBalanceLedgerEntry.createMany.mock.calls[0][0].data;
    expect(rows[0]).toEqual(
      expect.objectContaining({
        providerEntryId: '149411617',
        modelRow: '6837735014',
        matchedTransactionId: 'funding-1',
        reconciliationStatus: 'matched_funding',
      }),
    );
    expect(prisma.paystackBalanceLedgerEntry.updateMany).toHaveBeenCalledWith({
      where: { providerEntryId: '149411617' },
      data: {
        matchedTransactionId: 'funding-1',
        reconciliationStatus: 'matched_funding',
      },
    });
  });

  it('continues reconciliation when new payouts are disabled', async () => {
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'false';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        status: true,
        data: [],
        meta: { page: 1, pageCount: 0, perPage: 100, total: 0, skipped: 0 },
      }),
    } as any);

    await service.reconcileRecentBalanceLedger();

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('does not call Paystack when reconciliation is disabled', async () => {
    process.env.PAYSTACK_BALANCE_RECONCILIATION_ENABLED = 'false';
    global.fetch = jest.fn();
    await service.reconcileRecentBalanceLedger();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(prisma.paystackBalanceLedgerEntry.createMany).not.toHaveBeenCalled();
  });

  it('fails closed on malformed provider ledger data', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        status: true,
        data: [
          {
            id: 'not-a-number',
            currency: 'NGN',
            difference: -1,
            balance: 10,
            createdAt: '2026-11-28T07:00:00.000Z',
          },
        ],
        meta: { page: 1, pageCount: 1 },
      }),
    } as any);
    await expect(service.reconcileRecentBalanceLedger()).rejects.toThrow(
      'Paystack balance ledger contains a malformed entry.',
    );
    expect(prisma.paystackBalanceLedgerEntry.createMany).not.toHaveBeenCalled();
  });
});
