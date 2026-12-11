import { createHash, randomBytes } from 'crypto';
import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ReceiptVerificationService } from './receipt-verification.service';

describe('ReceiptVerificationService', () => {
  const prisma = {
    transaction: { findFirst: jest.fn() },
    transactionReceiptVerification: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
  };
  let service: ReceiptVerificationService;
  const originalBaseUrl = process.env.RECEIPT_VERIFICATION_BASE_URL;
  const originalBackendUrl = process.env.BACKEND_URL;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.RECEIPT_VERIFICATION_BASE_URL = 'https://api.zannypay.example/api/v1';
    service = new ReceiptVerificationService(prisma as any);
  });

  afterAll(() => {
    if (originalBaseUrl === undefined) delete process.env.RECEIPT_VERIFICATION_BASE_URL;
    else process.env.RECEIPT_VERIFICATION_BASE_URL = originalBaseUrl;
    if (originalBackendUrl === undefined) delete process.env.BACKEND_URL;
    else process.env.BACKEND_URL = originalBackendUrl;
  });

  it('issues a high-entropy opaque token only for a transaction owned by the caller', async () => {
    prisma.transaction.findFirst.mockResolvedValue({ id: 'txn-1' });
    prisma.transactionReceiptVerification.create.mockImplementation(async ({ data }) => ({
      id: 'verification-1',
      expiresAt: data.expiresAt,
    }));

    const result = await service.issue('user-1', 'txn-1');
    const createArgs = prisma.transactionReceiptVerification.create.mock.calls[0][0];
    const token = result.verificationUrl.split('/').pop();

    expect(result.id).toBe('verification-1');
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(createArgs.data.tokenHash).toBe(
      createHash('sha256').update(token).digest('hex'),
    );
    expect(createArgs.data.tokenHash).not.toBe(token);
    expect(result.verificationUrl).toContain('/wallet/receipt-verifications/');
  });

  it('does not issue a token for another user transaction', async () => {
    prisma.transaction.findFirst.mockResolvedValue(null);
    await expect(service.issue('user-2', 'txn-1')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.transactionReceiptVerification.create).not.toHaveBeenCalled();
  });

  it('requires a configured HTTPS public API base URL before creating a token', async () => {
    delete process.env.RECEIPT_VERIFICATION_BASE_URL;
    delete process.env.BACKEND_URL;
    prisma.transaction.findFirst.mockResolvedValue({ id: 'txn-1' });
    await expect(service.issue('user-1', 'txn-1')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(prisma.transactionReceiptVerification.create).not.toHaveBeenCalled();
  });

  it('returns only sanitized transaction verification fields and reads current status', async () => {
    const token = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    prisma.transactionReceiptVerification.findUnique.mockResolvedValue({
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: null,
      transaction: {
        reference: 'ZP-REF-123',
        amount: '250.00',
        category: 'external_bank_transfer',
        status: 'reversed',
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        accountNumber: 'must-not-be-selected',
      },
    });

    const result = await service.verify(token);
    expect(prisma.transactionReceiptVerification.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tokenHash } }),
    );
    expect(result).toEqual({
      reference: 'ZP-REF-123',
      amount: 250,
      currency: 'NGN',
      transactionType: 'Bank transfer',
      status: 'reversed',
      createdAt: '2026-12-01T10:00:00.000Z',
      expiresAt: expect.any(String),
    });
    expect(result).not.toHaveProperty('accountNumber');
    expect(result).not.toHaveProperty('userId');
  });

  it('rejects malformed, expired and revoked tokens', async () => {
    await expect(service.verify('short')).rejects.toBeInstanceOf(NotFoundException);

    const token = randomBytes(32).toString('base64url');
    prisma.transactionReceiptVerification.findUnique.mockResolvedValue({
      expiresAt: new Date(Date.now() - 1),
      revokedAt: null,
      transaction: {},
    });
    await expect(service.verify(token)).rejects.toBeInstanceOf(NotFoundException);

    prisma.transactionReceiptVerification.findUnique.mockResolvedValue({
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: new Date(),
      transaction: {},
    });
    await expect(service.verify(token)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('allows the owner to revoke a verification token', async () => {
    prisma.transactionReceiptVerification.findFirst.mockResolvedValue({ id: 'verification-1' });
    prisma.transactionReceiptVerification.update.mockResolvedValue({ id: 'verification-1' });

    await expect(service.revoke('user-1', 'verification-1')).resolves.toEqual({ success: true });
    expect(prisma.transactionReceiptVerification.findFirst).toHaveBeenCalledWith({
      where: { id: 'verification-1', transaction: { userId: 'user-1' }, revokedAt: null },
      select: { id: true },
    });
    expect(prisma.transactionReceiptVerification.update).toHaveBeenCalledWith({
      where: { id: 'verification-1' },
      data: { revokedAt: expect.any(Date) },
    });
  });
});
