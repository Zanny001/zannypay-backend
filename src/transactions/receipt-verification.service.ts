import {
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';

const TOKEN_TTL_DAYS = 90;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const TRANSACTION_LABELS: Record<string, string> = {
  transfer: 'ZannyPay transfer',
  external_bank_transfer: 'Bank transfer',
  bill_payment: 'Bill payment',
  airtime: 'Airtime top-up',
  data: 'Data bundle',
  funding: 'Wallet funding',
  invoices: 'Invoice payment',
  savings: 'Savings',
};

const PUBLIC_STATUSES = new Set([
  'completed',
  'pending',
  'failed',
  'reversed',
  'refunded',
]);

@Injectable()
export class ReceiptVerificationService {
  constructor(private readonly prisma: PrismaService) {}

  private hashToken(token: string): string {
    return createHash('sha256').update(token, 'utf8').digest('hex');
  }

  private getVerificationBaseUrl(): string {
    const configured = String(
      process.env.RECEIPT_VERIFICATION_BASE_URL || process.env.BACKEND_URL || '',
    ).trim();
    if (!configured) {
      throw new ServiceUnavailableException(
        'Receipt verification is not configured yet.',
      );
    }

    let parsed: URL;
    try {
      parsed = new URL(configured);
    } catch {
      throw new ServiceUnavailableException(
        'Receipt verification URL is not configured correctly.',
      );
    }

    const localHost = ['localhost', '127.0.0.1'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(localHost && parsed.protocol === 'http:')) {
      throw new ServiceUnavailableException(
        'Receipt verification requires a secure HTTPS base URL.',
      );
    }
    const path = parsed.pathname.replace(/\/+$/, '');
    const apiPath = path.endsWith('/api/v1') ? path : `${path}/api/v1`;
    return `${parsed.origin}${apiPath}`;
  }

  async issue(userId: string, transactionId: string) {
    if (!transactionId || typeof transactionId !== 'string') {
      throw new NotFoundException('Transaction not found.');
    }

    const transaction = await this.prisma.transaction.findFirst({
      where: { id: transactionId, userId },
      select: { id: true },
    });
    if (!transaction) throw new NotFoundException('Transaction not found.');

    const baseUrl = this.getVerificationBaseUrl();
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(
      Date.now() + TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
    );

    const record = await this.prisma.transactionReceiptVerification.create({
      data: {
        transactionId: transaction.id,
        tokenHash: this.hashToken(token),
        expiresAt,
      },
      select: { id: true, expiresAt: true },
    });

    const verificationUrl =
      `${baseUrl}/wallet/receipt-verifications#${token}`;

    return {
      id: record.id,
      verificationUrl,
      expiresAt: record.expiresAt.toISOString(),
    };
  }

  async verify(token: string) {
    if (!TOKEN_PATTERN.test(String(token || ''))) {
      throw new NotFoundException('This receipt verification link is invalid or expired.');
    }

    const record = await this.prisma.transactionReceiptVerification.findUnique({
      where: { tokenHash: this.hashToken(token) },
      include: {
        transaction: {
          select: {
            reference: true,
            amount: true,
            category: true,
            status: true,
            createdAt: true,
          },
        },
      },
    });

    if (
      !record ||
      record.revokedAt ||
      record.expiresAt.getTime() <= Date.now()
    ) {
      throw new NotFoundException('This receipt verification link is invalid or expired.');
    }

    const transaction = record.transaction;
    const rawStatus = String(transaction.status || 'pending').toLowerCase();
    const status = PUBLIC_STATUSES.has(rawStatus) ? rawStatus : 'pending';
    const category = String(transaction.category || '').toLowerCase();

    return {
      reference: transaction.reference,
      amount: Number(transaction.amount),
      currency: 'NGN',
      transactionType: TRANSACTION_LABELS[category] || 'ZannyPay transaction',
      status,
      createdAt: transaction.createdAt.toISOString(),
      expiresAt: record.expiresAt.toISOString(),
    };
  }

  async revoke(userId: string, verificationId: string) {
    const record = await this.prisma.transactionReceiptVerification.findFirst({
      where: {
        id: verificationId,
        transaction: { userId },
        revokedAt: null,
      },
      select: { id: true },
    });
    if (!record) throw new NotFoundException('Receipt verification link not found.');

    await this.prisma.transactionReceiptVerification.update({
      where: { id: record.id },
      data: { revokedAt: new Date() },
    });
    return { success: true };
  }
}
