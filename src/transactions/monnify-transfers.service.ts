import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { LedgerAccountType, LedgerDirection } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import { Cron } from '@nestjs/schedule';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { LedgerService } from '../ledger/ledger.service';
import { TransferDto } from './dto/transfer.dto';
import {
  MonnifyClient,
  MonnifyDefinitiveRejectionException,
} from './monnify.client';
import { shouldRunScheduledJobs } from '../common/scheduled-jobs.util';

type MonnifyPayoutStatus =
  | 'PENDING'
  | 'PENDING_AUTHORIZATION'
  | 'AWAITING_PROCESSING'
  | 'IN_PROGRESS'
  | 'OTP_EMAIL_DISPATCH_FAILED'
  | 'SUCCESS'
  | 'COMPLETED'
  | 'FAILED'
  | 'REVERSED'
  | 'EXPIRED';

function parseProviderFee(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

const PENDING = [
  'PENDING',
  'PENDING_AUTHORIZATION',
  'AWAITING_PROCESSING',
  'IN_PROGRESS',
  'OTP_EMAIL_DISPATCH_FAILED',
];

@Injectable()
export class MonnifyTransfersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly monnify: MonnifyClient,
  ) {}

  private assertRoutingEnabled() {
    if (
      process.env.MONNIFY_TRANSFER_ROUTING_ENABLED !== 'true' ||
      process.env.MONNIFY_DISBURSEMENTS_ENABLED !== 'true' ||
      process.env.MONNIFY_AUTOMATED_DISBURSEMENTS_READY !== 'true'
    ) {
      throw new ServiceUnavailableException(
        'Monnify bank transfers are not enabled or automated payout readiness is not confirmed.',
      );
    }
    if (
      !/^\d{10}$/.test(process.env.MONNIFY_SOURCE_ACCOUNT_NUMBER?.trim() || '')
    ) {
      throw new ServiceUnavailableException(
        'Monnify disbursement source account is not configured.',
      );
    }
    if (
      (process.env.MONNIFY_ENVIRONMENT || 'sandbox').trim().toLowerCase() ===
        'live' &&
      (process.env.NODE_ENV !== 'production' ||
        process.env.MONNIFY_LIVE_DISBURSEMENTS_ENABLED !== 'true' ||
        process.env.MONNIFY_LIVE_VERIFIED !== 'true')
    ) {
      throw new ServiceUnavailableException(
        'Live Monnify transfers have not passed the production release checks.',
      );
    }
  }

  private assertReplayMatches(
    existing: {
      userId: string;
      category: string;
      amount: unknown;
      recipientAccount: string | null;
      subtitle: string;
      reference: string;
    },
    userId: string,
    amount: number,
    accountNumber: string,
    bankCode: string,
  ) {
    if (
      existing.userId !== userId ||
      existing.category !== 'external_bank_transfer' ||
      !existing.reference.startsWith('zp-mny-') ||
      Number(existing.amount) !== amount ||
      existing.recipientAccount !== accountNumber ||
      existing.subtitle !== `${bankCode} ••••${accountNumber.slice(-4)}`
    ) {
      throw new BadRequestException(
        'This transfer key is already associated with another request.',
      );
    }
  }

  async transfer(userId: string, dto: TransferDto) {
    this.assertRoutingEnabled();
    const accountNumber = String(dto.recipientAccount || '').trim();
    const bankCode = String(dto.bankCode || '').trim();
    const amount = Number(dto.amount);
    const amountInKobo = Math.round(amount * 100);
    const idempotencyKey = String(dto.idempotencyKey || '').trim();

    if (!/^\d{10}$/.test(accountNumber)) {
      throw new BadRequestException(
        'Enter a valid 10-digit bank account number.',
      );
    }
    if (!/^\d{2,8}$/.test(bankCode)) {
      throw new BadRequestException('Select a valid destination bank.');
    }
    if (
      !Number.isFinite(amount) ||
      amount < 1 ||
      amount > 10000000 ||
      !Number.isSafeInteger(amountInKobo) ||
      Math.abs(amountInKobo / 100 - amount) > 0.000001
    ) {
      throw new BadRequestException(
        'Enter a valid transfer amount with up to two decimal places.',
      );
    }
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
      throw new BadRequestException(
        'A unique idempotency key is required for bank transfers.',
      );
    }

    const existing = await this.prisma.transaction.findUnique({
      where: { idempotencyKey },
    });
    if (existing) {
      this.assertReplayMatches(
        existing,
        userId,
        amount,
        accountNumber,
        bankCode,
      );
      return {
        success: existing.status === 'completed',
        status: existing.status,
        transactionId: existing.id,
        reference: existing.reference,
        replayed: true,
      };
    }

    const sender = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { wallet: true },
    });
    if (!sender) throw new NotFoundException('Sender account not found.');
    if (sender.isFrozen) {
      throw new ForbiddenException(
        'Your account is currently restricted. Please contact support.',
      );
    }
    if (!(await bcrypt.compare(dto.pin, sender.pin))) {
      throw new UnauthorizedException('Incorrect PIN.');
    }
    if (!sender.wallet || Number(sender.wallet.balance) < amount) {
      throw new BadRequestException('Insufficient funds.');
    }

    // Always resolve the destination through Monnify. Client-supplied names
    // are ignored; the provider-verified account name is sent to disbursement.
    const resolved = await this.monnify.resolveBankAccount(
      accountNumber,
      bankCode,
    );
    if (
      resolved.accountNumber !== accountNumber ||
      resolved.bankCode !== bankCode ||
      typeof resolved.accountName !== 'string' ||
      !resolved.accountName.trim()
    ) {
      throw new BadRequestException(
        'We could not verify this account at the selected bank.',
      );
    }

    const reference = `zp-mny-${randomUUID()}`;
    let txn;
    try {
      txn = await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`WITH lock_result AS MATERIALIZED (SELECT pg_advisory_xact_lock(hashtext(${userId}))) SELECT 1 AS locked FROM lock_result`;
          const freshSender = await tx.user.findUnique({
            where: { id: userId },
            include: { wallet: true },
          });
          if (!freshSender) {
            throw new NotFoundException('Sender account not found.');
          }
          if (freshSender.isFrozen) {
            throw new ForbiddenException(
              'Your account is currently restricted. Please contact support.',
            );
          }
          if (freshSender.pin !== sender.pin) {
            throw new UnauthorizedException(
              'Your PIN changed during this request. Please try again.',
            );
          }
          const debit = await tx.wallet.updateMany({
            where: { userId, balance: { gte: amount } },
            data: { balance: { decrement: amount } },
          });
          if (debit.count !== 1) {
            throw new BadRequestException('Insufficient funds.');
          }
          const transaction = await tx.transaction.create({
            data: {
              userId,
              type: 'debit',
              category: 'external_bank_transfer',
              title: `Bank transfer to ${resolved.accountName.trim()}`,
              subtitle: `${bankCode} ••••${accountNumber.slice(-4)}`,
              amount,
              bank: resolved.bankName || dto.bank || null,
              recipientAccount: accountNumber,
              status: 'pending',
              reference,
              idempotencyKey,
              providerStatus: 'monnify_initiating',
            },
          });
          const walletAccount = await this.ledger.getOrCreateCustomerAccount(
            LedgerAccountType.CUSTOMER_WALLET,
            userId,
            tx,
          );
          const payoutClearing = await this.ledger.getOrCreateSystemAccount(
            LedgerAccountType.SYSTEM_EXTERNAL_PAYOUT_CLEARING,
            tx,
          );
          await this.ledger.postJournal(
            tx,
            [
              {
                accountId: walletAccount.id,
                direction: LedgerDirection.DEBIT,
                amount,
              },
              {
                accountId: payoutClearing.id,
                direction: LedgerDirection.CREDIT,
                amount,
              },
            ],
            {
              transactionId: transaction.id,
              memo: `Monnify bank transfer to ${resolved.accountName.trim()}`,
            },
          );
          return transaction;
        },
        { maxWait: 10000, timeout: 15000 },
      );
    } catch (error: any) {
      if (error?.code === 'P2002') {
        const replay = await this.prisma.transaction.findUnique({
          where: { idempotencyKey },
        });
        if (replay) {
          this.assertReplayMatches(
            replay,
            userId,
            amount,
            accountNumber,
            bankCode,
          );
          return {
            success: replay.status === 'completed',
            status: replay.status,
            transactionId: replay.id,
            reference: replay.reference,
            replayed: true,
          };
        }
      }
      throw error;
    }

    // A timeout or non-definitive provider response must never release the
    // wallet reservation. Reconciliation/webhook will establish the outcome.
    try {
      const initiated = await this.monnify.initiateSingleTransfer({
        amount,
        reference,
        narration: String(dto.note || 'ZannyPay bank transfer').slice(0, 80),
        destinationBankCode: bankCode,
        destinationAccountNumber: accountNumber,
        destinationAccountName: resolved.accountName.trim(),
      });
      const providerReference = initiated?.reference;
      const providerStatus =
        typeof initiated?.status === 'string'
          ? initiated.status.toUpperCase()
          : 'PENDING';
      if (providerReference !== reference) {
        return {
          success: false,
          status: 'pending',
          transactionId: txn.id,
          reference,
          message: 'Your transfer is being confirmed. Do not submit it again.',
        };
      }
      await this.prisma.transaction.updateMany({
        where: { id: txn.id, status: 'pending' },
        data: {
          providerStatus: providerStatus.slice(0, 40),
          providerTransactionId:
            typeof initiated?.transactionReference === 'string'
              ? initiated.transactionReference
              : undefined,
          providerLastCheckedAt: new Date(),
        },
      });
    } catch (error) {
      if (error instanceof MonnifyDefinitiveRejectionException) {
        // Monnify explicitly rejected the instruction before accepting it.
        // This is the only initiation error that permits an immediate refund.
        const refunded = await this.settle(reference, 'FAILED', {
          amount,
          currency: 'NGN',
          fee: 0,
        });
        return {
          success: false,
          status: 'failed',
          transactionId: txn.id,
          reference,
          refunded: refunded.status === 'failed',
          message:
            'Monnify could not accept this transfer. The reserved funds have been returned.',
        };
      }
      // A timeout, 5xx, 429 or unreadable response may follow an accepted
      // provider instruction. Keep the same reference and reservation.
    }

    return {
      success: false,
      status: 'pending',
      transactionId: txn.id,
      reference,
      recipientName: resolved.accountName.trim(),
      message:
        'Your transfer is being confirmed. Do not submit it again while the status is pending.',
    };
  }

  private async settle(
    reference: string,
    status: 'SUCCESS' | 'FAILED' | 'REVERSED',
    providerData: {
      amount: number;
      currency: string;
      fee: number;
      transactionReference?: string;
    },
  ) {
    return this.prisma.$transaction(
      async (tx) => {
        const txn = await tx.transaction.findUnique({ where: { reference } });
        if (
          !txn ||
          txn.category !== 'external_bank_transfer' ||
          txn.type !== 'debit'
        ) {
          return { success: false, status: 'not_found' };
        }
        if (
          providerData.currency !== 'NGN' ||
          !Number.isFinite(providerData.amount) ||
          Math.abs(providerData.amount - Number(txn.amount)) > 0.001 ||
          !Number.isFinite(providerData.fee) ||
          providerData.fee < 0
        ) {
          return { success: false, status: 'provider_amount_mismatch' };
        }
        if (txn.status === 'failed') {
          return { success: true, status: 'failed', alreadyProcessed: true };
        }
        if (txn.status === 'completed' && status !== 'REVERSED') {
          return { success: true, status: 'completed', alreadyProcessed: true };
        }
        if (txn.status !== 'pending' && txn.status !== 'completed') {
          return { success: false, status: txn.status };
        }
        if (status === 'SUCCESS') {
          const claimed = await tx.transaction.updateMany({
            where: { id: txn.id, status: 'pending' },
            data: {
              status: 'completed',
              providerStatus: 'SUCCESS',
              providerFee: providerData.fee,
              providerLastCheckedAt: new Date(),
              providerTransactionId: providerData.transactionReference,
            },
          });
          if (claimed.count !== 1) {
            return { success: false, status: 'already_settled' };
          }
          const payoutClearing = await this.ledger.getOrCreateSystemAccount(
            LedgerAccountType.SYSTEM_EXTERNAL_PAYOUT_CLEARING,
            tx,
          );
          const monnifyClearing = await this.ledger.getOrCreateSystemAccount(
            LedgerAccountType.SYSTEM_MONNIFY_CLEARING,
            tx,
          );
          const lines = [
            {
              accountId: payoutClearing.id,
              direction: LedgerDirection.DEBIT,
              amount: Number(txn.amount),
            },
            ...(providerData.fee > 0
              ? [
                  {
                    accountId: (
                      await this.ledger.getOrCreateSystemAccount(
                        LedgerAccountType.SYSTEM_PROCESSOR_FEE_EXPENSE,
                        tx,
                      )
                    ).id,
                    direction: LedgerDirection.DEBIT,
                    amount: providerData.fee,
                  },
                ]
              : []),
            {
              accountId: monnifyClearing.id,
              direction: LedgerDirection.CREDIT,
              amount: Number(txn.amount) + providerData.fee,
            },
          ];
          await this.ledger.postJournal(tx, lines, {
            transactionId: txn.id,
            memo: 'Monnify payout and provider fee confirmed',
          });
          return { success: true, status: 'completed' };
        }

        const claimed = await tx.transaction.updateMany({
          where: { id: txn.id, status: { in: ['pending', 'completed'] } },
          data: {
            status: 'failed',
            providerStatus: status,
            providerFee: providerData.fee,
            providerLastCheckedAt: new Date(),
            providerTransactionId: providerData.transactionReference,
          },
        });
        if (claimed.count !== 1) {
          return { success: false, status: 'already_settled' };
        }
        await tx.wallet.update({
          where: { userId: txn.userId },
          data: { balance: { increment: txn.amount } },
        });
        const reversal = await tx.transaction.create({
          data: {
            userId: txn.userId,
            type: 'credit',
            category: 'transfer_reversal',
            title: 'Bank transfer reversal',
            subtitle: `Reversal for ${reference}`,
            amount: txn.amount,
            status: 'completed',
            reference: `REV-${randomUUID()}`,
            reversedTransactionId: txn.id,
            reversalReason: `Monnify transfer ${status}`,
          },
        });
        await this.ledger.reverseJournal(
          tx,
          txn.id,
          reversal.id,
          `Monnify bank transfer ${status} — wallet refund`,
        );
        // If the provider retained a fee, record it separately after the
        // principal reversal. The provider fee is never deducted from the
        // customer's refunded principal.
        if (providerData.fee > 0) {
          const feeExpense = await this.ledger.getOrCreateSystemAccount(
            LedgerAccountType.SYSTEM_PROCESSOR_FEE_EXPENSE,
            tx,
          );
          const monnifyClearing = await this.ledger.getOrCreateSystemAccount(
            LedgerAccountType.SYSTEM_MONNIFY_CLEARING,
            tx,
          );
          await this.ledger.postJournal(
            tx,
            [
              {
                accountId: feeExpense.id,
                direction: LedgerDirection.DEBIT,
                amount: providerData.fee,
              },
              {
                accountId: monnifyClearing.id,
                direction: LedgerDirection.CREDIT,
                amount: providerData.fee,
              },
            ],
            {
              transactionId: reversal.id,
              memo: 'Monnify provider fee retained after payout reversal',
            },
          );
        }
        return { success: true, status: 'failed', refunded: true };
      },
      { maxWait: 10000, timeout: 30000 },
    );
  }

  private normalizeStatus(value: unknown): MonnifyPayoutStatus | 'UNKNOWN' {
    const status = typeof value === 'string' ? value.toUpperCase() : '';
    if (
      [
        'PENDING',
        'PENDING_AUTHORIZATION',
        'AWAITING_PROCESSING',
        'IN_PROGRESS',
        'OTP_EMAIL_DISPATCH_FAILED',
        'SUCCESS',
        'COMPLETED',
        'FAILED',
        'REVERSED',
        'EXPIRED',
      ].includes(status)
    ) {
      return status as MonnifyPayoutStatus;
    }
    return 'UNKNOWN';
  }

  // Merchant OTP is submitted only through the protected admin route.
  // Never persist or log the code; bind it to an existing pending Monnify reference.
  async authorizePendingTransfer(reference: string, authorizationCode: string) {
    if (!/^zp-mny-[0-9a-f-]{36}$/i.test(reference)) {
      throw new BadRequestException('Monnify transfer reference is invalid.');
    }
    const txn = await this.prisma.transaction.findFirst({
      where: {
        reference,
        category: 'external_bank_transfer',
        type: 'debit',
      },
    });
    if (!txn) throw new NotFoundException('Monnify transfer not found.');
    if (txn.status !== 'pending') {
      return {
        success: txn.status === 'completed',
        status: txn.status,
        alreadyProcessed: true,
      };
    }
    const providerStatus = String(txn.providerStatus || '').toUpperCase();
    if (
      providerStatus !== 'PENDING_AUTHORIZATION'
    ) {
      throw new BadRequestException(
        'This Monnify transfer is not awaiting merchant authorization. Check its status before retrying.',
      );
    }

    // An authorization request can time out after Monnify accepts it. In that
    // case, query the same provider reference; never create another payout or
    // release the wallet reservation based on an ambiguous response.
    try {
      await this.monnify.authorizeSingleTransfer(reference, authorizationCode);
    } catch {
      // The status lookup below is authoritative and also handles invalid OTPs.
    }
    return this.verify(txn.userId, reference);
  }

  // Monnify requires a separate resend request when its merchant email OTP
  // dispatch fails. This can only target the same pending transfer reference.
  async resendPendingTransferOtp(reference: string) {
    if (!/^zp-mny-[0-9a-f-]{36}$/i.test(reference)) {
      throw new BadRequestException('Monnify transfer reference is invalid.');
    }
    const txn = await this.prisma.transaction.findFirst({
      where: {
        reference,
        category: 'external_bank_transfer',
        type: 'debit',
      },
    });
    if (!txn) throw new NotFoundException('Monnify transfer not found.');
    if (txn.status !== 'pending') {
      return {
        success: txn.status === 'completed',
        status: txn.status,
        alreadyProcessed: true,
      };
    }
    if (String(txn.providerStatus || '').toUpperCase() !== 'OTP_EMAIL_DISPATCH_FAILED') {
      throw new BadRequestException(
        'A merchant OTP resend is available only when Monnify reports OTP email dispatch failure.',
      );
    }

    try {
      await this.monnify.resendSingleTransferOtp(reference);
    } catch {
      // A resend timeout is ambiguous; verify the same reference and do not
      // initiate a new payout or release the reserved wallet balance.
    }
    return this.verify(txn.userId, reference);
  }

  async verify(userId: string, reference: string) {
    const txn = await this.prisma.transaction.findFirst({
      where: { reference, userId, category: 'external_bank_transfer' },
    });
    if (!txn) throw new NotFoundException('Bank transfer not found.');
    if (txn.status === 'failed') return { success: false, status: 'failed' };
    try {
      const data = await this.monnify.getSingleTransferStatus(reference);
      if (data.reference !== reference) {
        return { success: false, status: 'provider_reference_mismatch' };
      }
      const status = this.normalizeStatus(data.status);
      if (PENDING.includes(status)) {
        await this.prisma.transaction.updateMany({
          where: { id: txn.id, status: 'pending' },
          data: {
            providerStatus: status,
            providerLastCheckedAt: new Date(),
            ...(typeof data.transactionReference === 'string'
              ? { providerTransactionId: data.transactionReference }
              : {}),
          },
        });
        return {
          success: txn.status === 'completed',
          status:
            txn.status === 'completed' ? 'completed' : status.toLowerCase(),
        };
      }
      if (
        !['SUCCESS', 'COMPLETED', 'FAILED', 'REVERSED', 'EXPIRED'].includes(
          status,
        )
      ) {
        await this.prisma.transaction.updateMany({
          where: { id: txn.id, status: 'pending' },
          data: {
            providerStatus: 'monnify_verification_unknown',
            providerLastCheckedAt: new Date(),
          },
        });
        return {
          success: txn.status === 'completed',
          status: txn.status === 'completed' ? 'completed' : 'pending',
          verificationPending: true,
        };
      }
      const settled = await this.settle(
        reference,
        status === 'SUCCESS' || status === 'COMPLETED'
          ? 'SUCCESS'
          : status === 'REVERSED'
            ? 'REVERSED'
            : 'FAILED',
        {
          amount: Number(data.amount),
          currency: typeof data.currency === 'string' ? data.currency : '',
          fee: parseProviderFee(data.fee ?? data.totalFee),
          ...(typeof data.transactionReference === 'string'
            ? { transactionReference: data.transactionReference }
            : {}),
        },
      );
      return {
        success: settled.status === 'completed',
        status: settled.status,
        ...(settled.status === 'provider_amount_mismatch'
          ? { verificationPending: true }
          : {}),
      };
    } catch {
      await this.prisma.transaction.updateMany({
        where: { id: txn.id, status: 'pending' },
        data: {
          providerStatus: 'monnify_verification_error',
          providerLastCheckedAt: new Date(),
        },
      });
      return {
        success: txn.status === 'completed',
        status: txn.status === 'completed' ? 'completed' : 'pending',
        verificationPending: true,
      };
    }
  }

  // Reconcile only Monnify-owned pending references. The provider status
  // endpoint is authoritative; a timeout never releases a reservation.
  @Cron('0 */5 * * * *')
  async reconcilePendingTransfers() {
    if (
      !shouldRunScheduledJobs() ||
      !process.env.MONNIFY_API_KEY ||
      !process.env.MONNIFY_SECRET_KEY
    ) {
      return;
    }
    const checkedBefore = new Date(Date.now() - 5 * 60 * 1000);
    const pending = await this.prisma.transaction.findMany({
      where: {
        category: 'external_bank_transfer',
        type: 'debit',
        status: 'pending',
        AND: [
          {
            OR: [
              { providerLastCheckedAt: null },
              { providerLastCheckedAt: { lt: checkedBefore } },
            ],
          },
        ],
        OR: [
          { providerStatus: { startsWith: 'monnify_' } },
          {
            providerStatus: {
              in: [
                'PENDING',
                'PENDING_AUTHORIZATION',
                'AWAITING_PROCESSING',
                'IN_PROGRESS',
                'OTP_EMAIL_DISPATCH_FAILED',
              ],
            },
          },
        ],
      },
      select: { reference: true, userId: true },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
    for (const transaction of pending) {
      try {
        await this.verify(transaction.userId, transaction.reference);
      } catch {
        // Keep pending and let the next scheduled pass retry. Never refund
        // based on a provider lookup failure or an ambiguous network outcome.
      }
    }
  }

  async verifyByIdempotencyKey(userId: string, key: string) {
    const txn = await this.prisma.transaction.findFirst({
      where: {
        userId,
        idempotencyKey: key,
        category: 'external_bank_transfer',
        reference: { startsWith: 'zp-mny-' },
      },
    });
    if (!txn) throw new NotFoundException('Bank transfer not found.');
    return this.verify(userId, txn.reference);
  }

  async handleWebhook(
    eventType: string,
    eventData: Record<string, unknown>,
    rawBody: Buffer,
  ) {
    const reference =
      typeof eventData.reference === 'string' ? eventData.reference : '';
    const status = this.normalizeStatus(eventData.status);
    if (
      !/^zp-mny-[0-9a-f-]{36}$/i.test(reference) ||
      ![
        'SUCCESSFUL_DISBURSEMENT',
        'FAILED_DISBURSEMENT',
        'REVERSED_DISBURSEMENT',
      ].includes(eventType)
    ) {
      return { success: false, status: 'unsupported_event' };
    }
    const eventStatus =
      typeof eventData.status === 'string' ? eventData.status : '';
    const eventKey = `${eventType}:${reference}:${eventStatus}`;
    const payloadHash = createHash('sha256').update(rawBody).digest('hex');
    let event;
    try {
      event = await this.prisma.monnifyWebhookEvent.create({
        data: {
          eventKey,
          eventType,
          reference,
          payloadHash,
          status: 'received',
        },
      });
    } catch (error: any) {
      if (error?.code !== 'P2002') throw error;
      event = await this.prisma.monnifyWebhookEvent.findUnique({
        where: { eventKey },
      });
      if (!event) throw error;
      if (event.payloadHash !== payloadHash) {
        // The same provider event identity must never be accepted with a
        // different signed payload. Keep the original event record intact
        // and force investigation instead of silently acknowledging it.
        return { success: false, status: 'payload_conflict' };
      }
      if (event.status === 'processed') {
        return { success: true, status: 'duplicate' };
      }
    }
    const terminalStatus =
      eventType === 'SUCCESSFUL_DISBURSEMENT'
        ? 'SUCCESS'
        : eventType === 'REVERSED_DISBURSEMENT'
          ? 'REVERSED'
          : 'FAILED';
    if (
      status !== terminalStatus &&
      !(terminalStatus === 'SUCCESS' && status === 'COMPLETED') &&
      !(terminalStatus === 'FAILED' && status === 'EXPIRED')
    ) {
      return { success: false, status: 'event_status_mismatch' };
    }
    const settled = await this.settle(reference, terminalStatus, {
      amount: Number(eventData.amount),
      currency:
        typeof eventData.currency === 'string' ? eventData.currency : '',
      fee: parseProviderFee(eventData.fee),
      ...(typeof eventData.transactionReference === 'string'
        ? { transactionReference: eventData.transactionReference }
        : {}),
    });
    if (
      settled.status !== 'completed' &&
      settled.status !== 'failed' &&
      settled.status !== 'duplicate'
    ) {
      return settled;
    }
    await this.prisma.monnifyWebhookEvent.update({
      where: { id: event.id },
      data: { status: 'processed', processedAt: new Date() },
    });
    return settled;
  }
}
