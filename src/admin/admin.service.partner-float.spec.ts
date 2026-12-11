import { BadRequestException, ConflictException } from '@nestjs/common';
import { AdminService } from './admin.service';

describe('AdminService ZannyChat partner float funding', () => {
  const original = { ...process.env };
  let service: AdminService;
  let prisma: any;
  let auditLog: any;
  let ledger: any;
  let tx: any;

  beforeEach(() => {
    auditLog = { record: jest.fn().mockResolvedValue(undefined) };
    ledger = {
      getOrCreateSystemAccount: jest
        .fn()
        .mockImplementation(async (type: string) => ({
          id: type.includes('PARTNER_FLOAT')
            ? 'partner-float'
            : 'admin-adjustment',
        })),
      getAccountBalance: jest.fn().mockResolvedValue(25000),
      postJournal: jest.fn().mockResolvedValue('journal-1'),
    };
    tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      partnerFloatFunding: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({
            id: 'funding-1',
            ...data,
            createdAt: new Date(),
          }),
        ),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    prisma = {
      $transaction: jest.fn((callback) => callback(tx)),
      partnerFloatFunding: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new AdminService(
      prisma,
      auditLog,
      {} as any,
      {} as any,
      {} as any,
      ledger,
    );
  });

  afterAll(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in original)) delete process.env[key];
    }
    Object.assign(process.env, original);
  });

  it('records a verified incoming float funding as a balanced journal and audit event', async () => {
    const result = await service.fundZannyChatPartnerFloat(
      'admin-1',
      {
        amountKobo: 2500000,
        reference: 'BANK-TRANSFER-REF-2026-001',
        reason: 'Verified incoming platform float transfer',
        confirmedReceived: true,
      },
      '127.0.0.1',
    );

    expect(result.success).toBe(true);
    expect(ledger.postJournal).toHaveBeenCalledWith(
      tx,
      [
        { accountId: 'admin-adjustment', direction: 'DEBIT', amount: 25000 },
        { accountId: 'partner-float', direction: 'CREDIT', amount: 25000 },
      ],
      expect.objectContaining({
        memo: expect.stringContaining('BANK-TRANSFER-REF-2026-001'),
      }),
    );
    expect(auditLog.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ZANNYCHAT_PARTNER_FLOAT_FUNDED',
        targetId: 'funding-1',
      }),
    );
  });

  it('requires an explicit independent-funds-received attestation', async () => {
    await expect(
      service.fundZannyChatPartnerFloat('admin-1', {
        amountKobo: 2500000,
        reference: 'BANK-TRANSFER-REF-2026-002',
        reason: 'Funding',
        confirmedReceived: false,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a duplicate external funding reference', async () => {
    tx.partnerFloatFunding.findUnique.mockResolvedValueOnce({ id: 'existing' });
    await expect(
      service.fundZannyChatPartnerFloat('admin-1', {
        amountKobo: 2500000,
        reference: 'BANK-TRANSFER-REF-2026-003',
        reason: 'Funding',
        confirmedReceived: true,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
