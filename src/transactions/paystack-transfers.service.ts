import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { LedgerAccountType, LedgerDirection } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { LedgerService } from '../ledger/ledger.service';
import { TransferDto } from './dto/transfer.dto';
import { getRecentlyVerifiedBankAccount } from './bank-account-resolution-cache';
import {
  cachePaystackRecipient,
  getCachedPaystackRecipient,
} from './paystack-recipient-cache';

type PaystackTransferStatus =
  | 'pending'
  | 'otp'
  | 'success'
  | 'failed'
  | 'reversed'
  | 'abandoned'
  | 'blocked'
  | 'rejected';

const PAYSTACK_STARTER_BUSINESS_PAYOUT_MESSAGE =
  'Your Paystack business account is on the Starter plan, which does not permit third-party bank payouts. Upgrade the Paystack business account with Paystack and complete any required verification. ZannyPay cannot override this provider restriction. Check your transaction history and wallet balance before trying again.';

function getPaystackPayoutEligibilityMessage(providerMessage: unknown) {
  const message =
    typeof providerMessage === 'string' ? providerMessage.trim() : '';
  if (
    /starter business/i.test(message) &&
    /third[ -]?party payouts?/i.test(message)
  ) {
    return PAYSTACK_STARTER_BUSINESS_PAYOUT_MESSAGE;
  }
  return null;
}

const TERMINAL_TRANSFER_FAILURES: PaystackTransferStatus[] = [
  'failed',
  'reversed',
  'abandoned',
  'blocked',
  'rejected',
];

@Injectable()
export class PaystackTransfersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
  ) {}

  private enabled() {
    if (process.env.PAYSTACK_TRANSFERS_ENABLED !== 'true') {
      throw new ServiceUnavailableException(
        'External bank transfers are not enabled yet. Please use ZannyPay transfers or try again later.',
      );
    }
    const secretKey = process.env.PAYSTACK_SECRET_KEY;
    if (!secretKey) {
      throw new ServiceUnavailableException(
        'Bank payouts are not configured. Please try again later.',
      );
    }
    if (secretKey.startsWith('sk_test_')) {
      return;
    }
    if (!secretKey.startsWith('sk_live_')) {
      throw new ServiceUnavailableException(
        'Paystack secret key must be a valid test or live secret key.',
      );
    }
    // Live payouts require an explicit production-only release gate in
    // addition to the general transfer flag. These remain false by default.
    if (
      process.env.NODE_ENV !== 'production' ||
      process.env.PAYSTACK_LIVE_TRANSFERS_ENABLED !== 'true' ||
      process.env.PAYSTACK_LIVE_VERIFIED !== 'true'
    ) {
      throw new ServiceUnavailableException(
        'Live bank payouts are disabled. Production mode, PAYSTACK_LIVE_TRANSFERS_ENABLED and PAYSTACK_LIVE_VERIFIED are all required.',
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
    },
    userId: string,
    amount: number,
    accountNumber: string,
    bankCode: string,
  ) {
    if (
      existing.userId !== userId ||
      existing.category !== 'external_bank_transfer' ||
      Number(existing.amount) !== amount ||
      existing.recipientAccount !== accountNumber ||
      existing.subtitle !== `${bankCode} ••••${accountNumber.slice(-4)}`
    ) {
      throw new BadRequestException(
        'This transfer key is already associated with another request.',
      );
    }
  }

  private headers() {
    return {
      Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
      'Content-Type': 'application/json',
    };
  }

  private async paystack(path: string, init?: RequestInit) {
    let response: Response;
    let payload: any;
    try {
      response = await fetch(`https://api.paystack.co${path}`, {
        ...init,
        headers: { ...this.headers(), ...(init?.headers || {}) },
        redirect: 'error',
        signal: init?.signal || AbortSignal.timeout(15000),
      });
      payload = await response.json();
    } catch {
      // A timeout after POST /transfer is ambiguous. The caller must retain
      // the pending reference and verify it; it must never submit a new payout.
      throw new ServiceUnavailableException(
        'Paystack could not be reached. The transfer status will remain pending while it is checked.',
      );
    }
    return { response, payload };
  }

  private async recordInitiationRejection(
    transactionId: string,
    httpStatus: number,
    providerMessage: string,
    transferCodePresent: boolean,
  ) {
    // Persist only an allowlisted diagnostic classification. Never store the
    // provider response body, account details, credentials, or OTP material.
    const errorCategory =
      /starter business/i.test(providerMessage) &&
      /third[ -]?party payouts?/i.test(providerMessage)
        ? 'starter_business_restriction'
        : 'provider_rejected';

    try {
      await this.prisma.auditLog.create({
        data: {
          actorType: 'SYSTEM',
          action: 'PAYSTACK_TRANSFER_INITIATION_REJECTED',
          targetType: 'Transaction',
          targetId: transactionId,
          metadata: {
            provider: 'paystack',
            outcome: 'synchronous_rejection',
            httpStatus,
            errorCategory,
            transferCodePresent,
          },
        },
      });
    } catch (error) {
      // Diagnostics must never prevent a definitive rejection from being
      // settled/refunded or change the customer-visible transfer outcome.
      console.error(
        '[PaystackTransfer] Failed to record initiation rejection:',
        transactionId,
        error,
      );
    }
  }

  private async settle(
    reference: string,
    status: PaystackTransferStatus,
    providerData?: {
      amount?: number;
      currency?: string;
      transfer_code?: string;
      fee_charged?: number;
      transfer_id?: number | string;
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

        // Terminal provider states must be bound to the exact transfer
        // amount and currency. Missing fields are not evidence of a payout.
        // pending/otp may legitimately omit amount/currency in some Paystack
        // responses, but success/failed/reversed must fail closed.
        if (['success', ...TERMINAL_TRANSFER_FAILURES].includes(status)) {
          if (
            !providerData ||
            providerData.currency !== 'NGN' ||
            !Number.isSafeInteger(providerData.amount) ||
            providerData.amount !== Math.round(Number(txn.amount) * 100)
          ) {
            return { success: false, status: 'provider_amount_mismatch' };
          }
          if (
            !Number.isSafeInteger(providerData.fee_charged) ||
            Number(providerData.fee_charged) < 0
          ) {
            return { success: false, status: 'provider_fee_missing' };
          }
        }

        if (
          txn.status === 'completed' &&
          !TERMINAL_TRANSFER_FAILURES.includes(status)
        ) {
          return { success: true, status: 'completed', alreadyProcessed: true };
        }
        // Once Paystack has confirmed success, only an explicit reversal may
        // return customer funds. A stale/contradictory failed, abandoned,
        // blocked or rejected event must never refund an already-paid transfer.
        if (txn.status === 'completed' && status !== 'reversed') {
          return { success: false, status: 'unexpected_provider_transition' };
        }
        if (txn.status === 'failed') {
          return {
            success: TERMINAL_TRANSFER_FAILURES.includes(status),
            status: 'failed',
            alreadyProcessed: true,
          };
        }
        if (txn.status !== 'pending' && txn.status !== 'completed') {
          return { success: false, status: txn.status };
        }

        if (status === 'pending' || status === 'otp') {
          await tx.transaction.updateMany({
            where: { id: txn.id, status: 'pending' },
            data: {
              providerStatus: status,
              providerLastCheckedAt: new Date(),
              ...(providerData?.transfer_code
                ? { providerTransactionId: providerData.transfer_code }
                : {}),
              ...(providerData?.transfer_id != null
                ? { providerTransferId: String(providerData.transfer_id) }
                : {}),
            },
          });
          return { success: true, status };
        }

        if (status === 'success') {
          const updated = await tx.transaction.updateMany({
            where: { id: txn.id, status: 'pending' },
            data: {
              status: 'completed',
              providerStatus: 'success',
              providerFee: Number(providerData?.fee_charged || 0) / 100,
              providerLastCheckedAt: new Date(),
              ...(providerData?.transfer_code
                ? { providerTransactionId: providerData.transfer_code }
                : {}),
              ...(providerData?.transfer_id != null
                ? { providerTransferId: String(providerData.transfer_id) }
                : {}),
            },
          });
          if (updated.count !== 1) {
            return { success: false, status: 'already_settled' };
          }
          const payoutClearing = await this.ledger.getOrCreateSystemAccount(
            LedgerAccountType.SYSTEM_EXTERNAL_PAYOUT_CLEARING,
            tx,
          );
          const paystackClearing = await this.ledger.getOrCreateSystemAccount(
            LedgerAccountType.SYSTEM_PAYSTACK_CLEARING,
            tx,
          );
          const feeAmount = Number(providerData?.fee_charged || 0) / 100;
          const journalLines = [
            {
              accountId: payoutClearing.id,
              direction: LedgerDirection.DEBIT,
              amount: Number(txn.amount),
            },
            ...(feeAmount > 0
              ? [
                  {
                    accountId: (
                      await this.ledger.getOrCreateSystemAccount(
                        LedgerAccountType.SYSTEM_PROCESSOR_FEE_EXPENSE,
                        tx,
                      )
                    ).id,
                    direction: LedgerDirection.DEBIT,
                    amount: feeAmount,
                  },
                ]
              : []),
            {
              accountId: paystackClearing.id,
              direction: LedgerDirection.CREDIT,
              amount: Number(txn.amount) + feeAmount,
            },
          ];
          await this.ledger.postJournal(tx, journalLines, {
            transactionId: txn.id,
            memo: 'Paystack payout and provider fee confirmed — reduce payout float',
          });
          return { success: true, status: 'completed' };
        }

        // A definitive failed/reversed provider result returns the reserved
        // customer funds exactly once and mirrors the original journal.
        const claimed = await tx.transaction.updateMany({
          where: { id: txn.id, status: { in: ['pending', 'completed'] } },
          data: {
            status: 'failed',
            providerStatus: status,
            providerFee: Number(providerData?.fee_charged || 0) / 100,
            providerLastCheckedAt: new Date(),
            ...(providerData?.transfer_code
              ? { providerTransactionId: providerData.transfer_code }
              : {}),
            ...(providerData?.transfer_id != null
              ? { providerTransferId: String(providerData.transfer_id) }
              : {}),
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
            reversalReason: `Paystack transfer ${status}`,
          },
        });
        // reverseJournal inverts both the initial wallet reservation and the
        // payout-float settlement (when already completed), restoring the
        // customer's wallet and the Paystack clearing asset in one journal.
        await this.ledger.reverseJournal(
          tx,
          txn.id,
          reversal.id,
          `Paystack bank transfer ${status} — wallet refund`,
        );
        // The principal is returned on reversal. Keep the actual provider fee
        // as a platform expense unless Paystack separately refunds it.
        const retainedFee =
          Number(
            providerData?.fee_charged ?? Number(txn.providerFee || 0) * 100,
          ) / 100;
        if (retainedFee > 0) {
          const feeExpense = await this.ledger.getOrCreateSystemAccount(
            LedgerAccountType.SYSTEM_PROCESSOR_FEE_EXPENSE,
            tx,
          );
          const paystackClearing = await this.ledger.getOrCreateSystemAccount(
            LedgerAccountType.SYSTEM_PAYSTACK_CLEARING,
            tx,
          );
          await this.ledger.postJournal(
            tx,
            [
              {
                accountId: feeExpense.id,
                direction: LedgerDirection.DEBIT,
                amount: retainedFee,
              },
              {
                accountId: paystackClearing.id,
                direction: LedgerDirection.CREDIT,
                amount: retainedFee,
              },
            ],
            {
              transactionId: reversal.id,
              memo: 'Retain Paystack provider fee after transfer reversal',
            },
          );
        }
        return { success: true, status: 'failed', refunded: true };
      },
      {
        // Reversals perform several sequential writes. Keep the refund,
        // reversal row and ledger inversion atomic while allowing for
        // database/pool latency.
        maxWait: 10000,
        timeout: 30000,
      },
    );
  }

  async transfer(userId: string, dto: TransferDto) {
    this.enabled();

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
        'A unique idempotency key is required for bank transfers. Please update the app and try again.',
      );
    }

    if (idempotencyKey) {
      const existing = await this.prisma.transaction.findUnique({
        where: { idempotencyKey: idempotencyKey },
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
    if (Number(sender.wallet.balance) < amount) {
      throw new BadRequestException('Insufficient funds.');
    }

    // Resolve the account again server-side; client-supplied names are never
    // trusted as the payout destination identity.
    // The mobile pre-confirmation step already resolved this exact account
    // through our authenticated backend. Reuse that provider-verified result
    // for up to 60 seconds; if it is absent or expired, resolve again here.
    // This removes one sequential Paystack round trip without trusting a
    // client-supplied recipient name or weakening server-side verification.
    // Set PAYSTACK_BANK_RESOLUTION_CACHE_ENABLED=false to force a fresh
    // Paystack account-resolution request for every transfer. This is a
    // diagnostic escape hatch; all provider response and account-match checks
    // below remain mandatory. The cache stays enabled by default.
    const bankResolutionCacheEnabled =
      process.env.PAYSTACK_BANK_RESOLUTION_CACHE_ENABLED !== 'false';
    let resolvedName = bankResolutionCacheEnabled
      ? getRecentlyVerifiedBankAccount(accountNumber, bankCode)
      : null;
    if (!resolvedName) {
      const resolve = await this.paystack(
        `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
      );
      resolvedName = String(
        resolve.payload?.data?.account_name || '',
      ).trim();
      if (!resolve.response.ok || !resolve.payload?.status || !resolvedName) {
        throw new BadRequestException(
          resolve.payload?.message ||
            'We could not verify this account at the selected bank.',
        );
      }
      const resolvedAccount = String(
        resolve.payload.data.account_number || accountNumber,
      );
      if (resolvedAccount !== accountNumber) {
        throw new BadRequestException(
          'The verified account number does not match the entered account number.',
        );
      }
    }

    // Account verification above is still performed for this request. Reuse
    // only a recipient created for this exact bank/account/verified-name tuple.
    // This removes a sequential Paystack round trip for recently used payees
    // without trusting client-supplied names or weakening destination checks.
    let recipientCode = getCachedPaystackRecipient(
      bankCode,
      accountNumber,
      resolvedName,
    );
    if (!recipientCode) {
      const recipient = await this.paystack('/transferrecipient', {
        method: 'POST',
        body: JSON.stringify({
          type: 'nuban',
          name: resolvedName,
          account_number: accountNumber,
          bank_code: bankCode,
          currency: 'NGN',
        }),
      });
      const createdRecipientCode = recipient.payload?.data?.recipient_code;
      const recipientMessage = String(recipient.payload?.message || '');
      const recipientEligibilityMessage =
        getPaystackPayoutEligibilityMessage(recipientMessage);
      if (recipientEligibilityMessage) {
        // Paystack rejects this before ZannyPay reserves wallet funds. Return a
        // definitive 403 so clients do not retain an ambiguous payout attempt.
        throw new ForbiddenException(recipientEligibilityMessage);
      }
      if (
        !recipient.response.ok ||
        !recipient.payload?.status ||
        typeof createdRecipientCode !== 'string'
      ) {
        throw new ServiceUnavailableException(
          recipientMessage || 'Paystack could not prepare this bank recipient.',
        );
      }
      recipientCode = createdRecipientCode;
      cachePaystackRecipient(
        bankCode,
        accountNumber,
        resolvedName,
        recipientCode,
      );
    }

    const reference = `zp-${randomUUID()}`;
    let txn;
    try {
      txn = await this.prisma.$transaction(
        async (tx) => {
          // Serialize payout reservations with Server Approval policy checks for
          // this customer. The transaction-scoped advisory lock is released on
          // commit/rollback and prevents a new payout slipping past a concurrent
          // velocity/daily-limit evaluation.
          if (typeof tx.$queryRaw === 'function') {
            await tx.$queryRaw`WITH lock_result AS MATERIALIZED (SELECT pg_advisory_xact_lock(hashtext(${userId}))) SELECT 1 AS locked FROM lock_result`;
          }
          const freshSender = await tx.user.findUnique({
            where: { id: userId },
            include: { wallet: true },
          });
          if (!freshSender)
            throw new NotFoundException('Sender account not found.');
          if (freshSender.isFrozen) {
            throw new ForbiddenException(
              'Your account is currently restricted. Please contact support.',
            );
          }
          // The PIN was bcrypt-verified before the external Paystack calls.
          // Re-read its hash here to reject a concurrent PIN change without
          // running expensive bcrypt work inside the interactive transaction.
          if (freshSender.pin !== sender.pin) {
            throw new UnauthorizedException(
              'Your PIN changed during this request. Please try again.',
            );
          }

          const debit = await tx.wallet.updateMany({
            where: { userId, balance: { gte: amount } },
            data: { balance: { decrement: amount } },
          });
          if (debit.count !== 1)
            throw new BadRequestException('Insufficient funds.');

          const transaction = await tx.transaction.create({
            data: {
              userId,
              type: 'debit',
              category: 'external_bank_transfer',
              title: `Bank transfer to ${resolvedName}`,
              subtitle: `${bankCode} ••••${accountNumber.slice(-4)}`,
              amount,
              bank: dto.bank || null,
              recipientAccount: accountNumber,
              status: 'pending',
              reference,
              ...(idempotencyKey ? { idempotencyKey: idempotencyKey } : {}),
              providerStatus: 'initiating',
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
              memo: `External bank transfer to ${resolvedName}`,
            },
          );
          return transaction;
        },
        {
          // Keep the atomic wallet/transaction/ledger write resilient to brief
          // database latency while keeping the callback strictly database-only.
          maxWait: 10000,
          timeout: 15000,
        },
      );
    } catch (error: any) {
      if (error?.code === 'P2002' && idempotencyKey) {
        const existing = await this.prisma.transaction.findUnique({
          where: { idempotencyKey: idempotencyKey },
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
      }
      throw error;
    }

    let initiated;
    try {
      initiated = await this.paystack('/transfer', {
        method: 'POST',
        body: JSON.stringify({
          source: 'balance',
          amount: amountInKobo,
          recipient: recipientCode,
          reference,
          currency: 'NGN',
          reason: String(
            dto.note || `ZannyPay transfer to ${resolvedName}`,
          ).slice(0, 100),
        }),
      });
    } catch {
      // Do not refund or retry an ambiguous POST. A status check/webhook must
      // establish whether Paystack accepted the instruction.
      return {
        success: false,
        status: 'pending',
        transactionId: txn.id,
        reference,
        recipientName: resolvedName,
        message: 'Your transfer is being confirmed. Do not submit it again.',
      };
    }

    if (!initiated.response.ok || !initiated.payload?.status) {
      // A 5xx/429 response can still hide an accepted provider instruction.
      // Preserve the debit as pending until verify/webhook gives a final answer.
      if (
        initiated.response.status >= 500 ||
        initiated.response.status === 429
      ) {
        return {
          success: false,
          status: 'pending',
          transactionId: txn.id,
          reference,
          recipientName: resolvedName,
          message:
            'Paystack is still confirming this transfer. Do not submit it again.',
        };
      }
      // A definitive provider-side rejection is logged with an allowlisted
      // classification before the local reservation is refunded. This is a
      // synchronous response (not an ambiguous timeout/5xx/429).
      const providerMessage = String(initiated.payload?.message || '');
      const eligibilityMessage =
        getPaystackPayoutEligibilityMessage(providerMessage);
      await this.recordInitiationRejection(
        txn.id,
        initiated.response.status,
        providerMessage,
        Boolean(initiated.payload?.data?.transfer_code),
      );
      // Refund against the exact locally-created amount and NGN currency.
      // No provider transfer was accepted, so no transfer-processing fee
      // was incurred.
      await this.settle(reference, 'failed', {
        amount: amountInKobo,
        currency: 'NGN',
        fee_charged: 0,
      });
      if (eligibilityMessage) {
        throw new ForbiddenException(eligibilityMessage);
      }
      throw new BadRequestException(
        providerMessage || 'Paystack rejected this transfer instruction.',
      );
    }

    const providerStatus = String(
      initiated.payload?.data?.status || 'pending',
    ) as PaystackTransferStatus;
    const transferCode = initiated.payload?.data?.transfer_code;
    const acceptedStatus: PaystackTransferStatus = [
      'success',
      'failed',
      'reversed',
      'abandoned',
      'blocked',
      'rejected',
      'otp',
    ].includes(providerStatus)
      ? providerStatus
      : 'pending';
    let terminalData: {
      amount?: number;
      currency?: string;
      transfer_code?: string;
      fee_charged?: number;
      transfer_id?: number | string;
    } = {
      ...(Number.isSafeInteger(initiated.payload?.data?.amount)
        ? { amount: initiated.payload.data.amount }
        : {}),
      ...(initiated.payload?.data?.currency
        ? { currency: initiated.payload.data.currency }
        : {}),
      ...(transferCode ? { transfer_code: String(transferCode) } : {}),
      ...(Number.isSafeInteger(initiated.payload?.data?.id)
        ? { transfer_id: initiated.payload.data.id }
        : {}),
      ...(Number.isSafeInteger(initiated.payload?.data?.fee_charged)
        ? { fee_charged: initiated.payload.data.fee_charged }
        : {}),
    };
    if (
      ['success', ...TERMINAL_TRANSFER_FAILURES].includes(acceptedStatus) &&
      !Number.isSafeInteger(terminalData.fee_charged)
    ) {
      const verified = await this.fetchVerifiedTerminalData(
        reference,
        acceptedStatus,
        transferCode ? String(transferCode) : undefined,
      );
      if (!verified) {
        return {
          success: false,
          status: 'pending',
          transactionId: txn.id,
          reference,
          recipientName: resolvedName,
          message:
            'Paystack is confirming the final transfer and fee details. Do not submit it again.',
        };
      }
      terminalData = verified;
    }
    const settled = await this.settle(reference, acceptedStatus, terminalData);
    return {
      success: settled.status === 'completed',
      status: settled.status,
      transactionId: txn.id,
      reference,
      recipientName: resolvedName,
      message:
        acceptedStatus === 'otp'
          ? 'The payout is awaiting Paystack business-owner authorization.'
          : settled.status === 'pending'
            ? 'Your transfer is being processed. Do not submit it again.'
            : undefined,
    };
  }

  private async fetchVerifiedTerminalData(
    reference: string,
    expectedStatus: PaystackTransferStatus,
    transferCode?: string,
  ) {
    const result = await this.paystack(
      `/transfer/verify/${encodeURIComponent(reference)}`,
    );
    const data = result.payload?.data || {};
    if (
      !result.response.ok ||
      !result.payload?.status ||
      data.reference !== reference ||
      data.status !== expectedStatus ||
      !Number.isSafeInteger(data.amount) ||
      data.currency !== 'NGN' ||
      !Number.isSafeInteger(data.fee_charged) ||
      data.fee_charged < 0
    ) {
      return null;
    }
    return {
      amount: data.amount,
      currency: data.currency,
      fee_charged: data.fee_charged,
      ...(Number.isSafeInteger(data.id) ? { transfer_id: data.id } : {}),
      ...(data.transfer_code || transferCode
        ? { transfer_code: data.transfer_code || transferCode }
        : {}),
    };
  }

  async handleWebhook(
    event: string,
    data: {
      reference?: string;
      amount?: number;
      currency?: string;
      transfer_code?: string;
    },
  ) {
    if (!data?.reference)
      return { success: false, status: 'missing_reference' };
    const eventStatus: Record<string, PaystackTransferStatus> = {
      'transfer.success': 'success',
      'transfer.failed': 'failed',
      'transfer.reversed': 'reversed',
      'transfer.abandoned': 'abandoned',
      'transfer.blocked': 'blocked',
      'transfer.rejected': 'rejected',
      'transfer.otp': 'otp',
    };
    const status = eventStatus[event];
    if (!status) return { success: true, status: 'ignored' };
    if (['success', ...TERMINAL_TRANSFER_FAILURES].includes(status)) {
      // Paystack's documented transfer webhook payload omits fee_charged.
      // Fetch the authoritative transfer object before posting the terminal
      // journal so the business balance movement includes the real fee.
      const verified = await this.fetchVerifiedTerminalData(
        data.reference,
        status,
        data.transfer_code,
      );
      if (!verified) {
        return { success: false, status: 'provider_details_unavailable' };
      }
      return this.settle(data.reference, status, verified);
    }
    return this.settle(data.reference, status, data);
  }

  async finalizeBusinessOtp(reference: string, otp: string, adminId: string) {
    this.enabled();
    if (!/^\d{4,8}$/.test(otp)) {
      throw new BadRequestException(
        'Enter the valid Paystack business approval code.',
      );
    }

    const txn = await this.prisma.transaction.findFirst({
      where: { reference, category: 'external_bank_transfer' },
    });
    if (!txn) throw new NotFoundException('Bank transfer not found.');
    if (txn.status !== 'pending' || txn.providerStatus !== 'otp') {
      throw new BadRequestException(
        'This transfer is not awaiting business-owner approval. Check its latest status before taking action.',
      );
    }
    if (!txn.providerTransactionId) {
      throw new BadRequestException(
        'The Paystack transfer code is missing. The transfer cannot be approved safely.',
      );
    }

    const before = await this.paystack(
      `/transfer/verify/${encodeURIComponent(reference)}`,
    );
    const beforeData = before.payload?.data || {};
    if (
      !before.response.ok ||
      !before.payload?.status ||
      beforeData.reference !== reference ||
      beforeData.transfer_code !== txn.providerTransactionId ||
      beforeData.status !== 'otp'
    ) {
      return {
        success: false,
        status: 'pending',
        message:
          'Paystack approval status could not be confirmed. No approval was submitted.',
      };
    }

    // OTP is sent only to Paystack and is never persisted, returned, or logged.
    const finalized = await this.paystack('/transfer/finalize_transfer', {
      method: 'POST',
      body: JSON.stringify({
        transfer_code: txn.providerTransactionId,
        otp,
      }),
    });
    if (!finalized.response.ok || !finalized.payload?.status) {
      // A failed response may be an invalid OTP or a transport/provider issue.
      // Keep the customer reservation pending; never refund or retry automatically.
      throw new BadRequestException(
        'Paystack did not accept the business approval code. Check the transfer status before trying again.',
      );
    }

    const after = await this.paystack(
      `/transfer/verify/${encodeURIComponent(reference)}`,
    );
    const data = after.payload?.data || {};
    if (
      !after.response.ok ||
      !after.payload?.status ||
      data.reference !== reference ||
      data.transfer_code !== txn.providerTransactionId
    ) {
      return {
        success: false,
        status: 'pending',
        message:
          'Approval was submitted, but Paystack has not confirmed the final status. Do not resubmit the payout.',
      };
    }

    const status = String(data.status || 'pending') as PaystackTransferStatus;
    const normalized: PaystackTransferStatus = [
      'success',
      'failed',
      'reversed',
      'abandoned',
      'blocked',
      'rejected',
      'otp',
    ].includes(status)
      ? status
      : 'pending';

    if (['success', ...TERMINAL_TRANSFER_FAILURES].includes(normalized)) {
      const verified = await this.fetchVerifiedTerminalData(
        reference,
        normalized,
        txn.providerTransactionId,
      );
      if (!verified) {
        return {
          success: false,
          status: 'pending',
          message:
            'Paystack is confirming the transfer and provider fee. Do not resubmit.',
        };
      }
      return this.settle(reference, normalized, verified);
    }

    const result = await this.settle(reference, normalized, {
      transfer_code: txn.providerTransactionId,
      ...(Number.isSafeInteger(data.id) ? { transfer_id: data.id } : {}),
    });
    return {
      ...result,
      approvedBy: adminId,
    };
  }

  async verifyByIdempotencyKey(userId: string, key: string) {
    if (!key || key.length < 8 || key.length > 128) {
      throw new BadRequestException('Invalid transfer recovery key.');
    }
    const txn = await this.prisma.transaction.findFirst({
      where: {
        userId,
        idempotencyKey: key,
        category: 'external_bank_transfer',
      },
      select: { reference: true, status: true, providerStatus: true },
    });
    if (!txn) {
      return {
        success: false,
        status: 'not_found',
        verificationPending: true,
        message:
          'No transfer record is available yet. Keep the same transfer details and recovery key; do not create a new payout.',
      };
    }
    if (!txn.reference) {
      return {
        success: false,
        status: txn.status === 'failed' ? 'failed' : 'pending',
        verificationPending: true,
      };
    }
    return this.verify(userId, txn.reference);
  }

  async verify(userId: string, reference: string) {
    if (!process.env.PAYSTACK_SECRET_KEY) {
      throw new ServiceUnavailableException(
        'Paystack transfer verification is not configured.',
      );
    }
    const txn = await this.prisma.transaction.findFirst({
      where: { reference, userId, category: 'external_bank_transfer' },
    });
    if (!txn) throw new NotFoundException('Bank transfer not found.');
    if (txn.status === 'failed') return { success: false, status: 'failed' };

    // Continue verifying completed payouts as well: a later Paystack reversal
    // may arrive after the original success webhook was missed. settle() only
    // refunds a completed payout for a verified explicit "reversed" status.
    const result = await this.paystack(
      `/transfer/verify/${encodeURIComponent(reference)}`,
    );
    if (!result.response.ok || !result.payload?.status) {
      return {
        success: txn.status === 'completed',
        status:
          txn.status === 'completed'
            ? 'completed'
            : txn.providerStatus || 'pending',
        verificationPending: true,
      };
    }
    const data = result.payload.data || {};
    if (data.reference !== reference) {
      return { success: false, status: 'provider_reference_mismatch' };
    }
    const status = String(data.status || 'pending') as PaystackTransferStatus;
    const normalized: PaystackTransferStatus = [
      'success',
      'failed',
      'reversed',
      'abandoned',
      'blocked',
      'rejected',
      'otp',
    ].includes(status)
      ? status
      : 'pending';

    let providerData = {
      amount: data.amount,
      currency: data.currency,
      ...(data.transfer_code ? { transfer_code: data.transfer_code } : {}),
      ...(Number.isSafeInteger(data.fee_charged)
        ? { fee_charged: data.fee_charged }
        : {}),
      ...(Number.isSafeInteger(data.id) ? { transfer_id: data.id } : {}),
    };

    if (
      ['success', ...TERMINAL_TRANSFER_FAILURES].includes(normalized) &&
      (!Number.isSafeInteger(providerData.amount) ||
        providerData.amount !== Math.round(Number(txn.amount) * 100) ||
        providerData.currency !== 'NGN' ||
        !Number.isSafeInteger(providerData.fee_charged) ||
        Number(providerData.fee_charged) < 0)
    ) {
      const verified = await this.fetchVerifiedTerminalData(
        reference,
        normalized,
        data.transfer_code || txn.providerTransactionId || undefined,
      );
      if (!verified) {
        // Preserve the last confirmed state if Paystack cannot yet provide
        // all terminal amount/currency/fee fields. Never infer a reversal.
        return {
          success: txn.status === 'completed',
          status: txn.status === 'completed' ? 'completed' : 'pending',
          verificationPending: true,
        };
      }
      providerData = verified;
    }

    const settled = await this.settle(reference, normalized, providerData);
    return {
      success: settled.status === 'completed',
      status: settled.status,
      ...(settled.status === 'provider_fee_missing' ||
      settled.status === 'provider_amount_mismatch'
        ? { verificationPending: true }
        : {}),
    };
  }

  /**
   * Paystack Server Approval callback. This endpoint is intentionally fail-closed:
   * approval is possible only for a locally-created pending NGN payout whose
   * high-entropy reference, amount and source exactly match Paystack's callback.
   * A separate explicit feature flag and maximum amount are required.
   */
  async approveServerTransfer(payload: Record<string, unknown>) {
    if (process.env.PAYSTACK_SERVER_APPROVAL_ENABLED !== 'true') {
      return { approved: false, reason: 'server_approval_disabled' };
    }
    const reference =
      typeof payload.reference === 'string' ? payload.reference : '';
    const amount = payload.amount;
    if (
      !/^zp-[0-9a-f-]{36}$/i.test(reference) ||
      !Number.isSafeInteger(amount) ||
      Number(amount) <= 0 ||
      payload.currency !== 'NGN' ||
      payload.source !== 'balance'
    ) {
      return { approved: false, reason: 'invalid_transfer_payload' };
    }

    const maxAmountKobo = Number(
      process.env.PAYSTACK_SERVER_APPROVAL_MAX_AMOUNT_KOBO,
    );
    if (
      !Number.isSafeInteger(maxAmountKobo) ||
      maxAmountKobo <= 0 ||
      Number(amount) > maxAmountKobo
    ) {
      return { approved: false, reason: 'amount_outside_automatic_policy' };
    }

    // Resolve the customer ID first, then re-read every approval-critical field
    // under the same lock used by payout reservations. This avoids approving
    // from stale status/fraud/freeze data while a callback waits for the lock.
    const candidate = await this.prisma.transaction.findFirst({
      where: { reference, category: 'external_bank_transfer', type: 'debit' },
      select: { id: true, userId: true },
    });
    if (!candidate) {
      return { approved: false, reason: 'local_transfer_mismatch' };
    }

    return this.prisma.$transaction(async (tx) => {
      // These locks are mandatory: if the database cannot acquire them,
      // the transaction throws and the callback fails closed.
      await tx.$queryRaw`WITH lock_result AS MATERIALIZED (SELECT pg_advisory_xact_lock(hashtext(${candidate.userId}))) SELECT 1 AS locked FROM lock_result`;
      // Also lock the actual rows that carry the fraud/freeze controls.
      // The advisory lock coordinates payout reservations, but admin flag
      // and freeze actions do not take that advisory lock. FOR UPDATE makes
      // those updates wait until this approval decision commits or rolls back.
      await tx.$queryRaw`SELECT "id" FROM "Transaction" WHERE "id" = ${candidate.id} FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${candidate.userId} FOR UPDATE`;

      const txn = await tx.transaction.findFirst({
        where: {
          id: candidate.id,
          reference,
          category: 'external_bank_transfer',
          type: 'debit',
        },
        select: {
          id: true,
          userId: true,
          amount: true,
          status: true,
          providerStatus: true,
          flagged: true,
        },
      });
      if (
        !txn ||
        txn.userId !== candidate.userId ||
        txn.status !== 'pending' ||
        !['initiating', 'pending'].includes(String(txn.providerStatus)) ||
        txn.flagged ||
        Math.round(Number(txn.amount) * 100) !== Number(amount)
      ) {
        return { approved: false, reason: 'local_transfer_mismatch' };
      }

      const user = await tx.user.findUnique({
        where: { id: txn.userId },
        select: { isFrozen: true },
      });
      if (!user || user.isFrozen) {
        return { approved: false, reason: 'customer_restricted' };
      }

      const now = new Date();
      const dayStartUtc = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
      );
      const [recentCount, daily] = await Promise.all([
        tx.transaction.count({
          where: {
            userId: txn.userId,
            category: 'external_bank_transfer',
            type: 'debit',
            createdAt: { gte: new Date(now.getTime() - 10 * 60 * 1000) },
          },
        }),
        tx.transaction.aggregate({
          where: {
            userId: txn.userId,
            category: 'external_bank_transfer',
            type: 'debit',
            createdAt: { gte: dayStartUtc },
            status: { in: ['pending', 'completed'] },
          },
          _sum: { amount: true },
        }),
      ]);
      const maxDailyNgn = Number(
        process.env.PAYSTACK_SERVER_APPROVAL_MAX_DAILY_NGN,
      );
      const maxTenMinuteCount = Number(
        process.env.PAYSTACK_SERVER_APPROVAL_MAX_10M_COUNT,
      );
      if (
        !Number.isSafeInteger(maxDailyNgn) ||
        maxDailyNgn <= 0 ||
        !Number.isSafeInteger(maxTenMinuteCount) ||
        maxTenMinuteCount <= 0 ||
        recentCount > maxTenMinuteCount ||
        Number(daily._sum.amount || 0) > maxDailyNgn
      ) {
        return { approved: false, reason: 'velocity_or_daily_limit' };
      }

      await tx.auditLog.create({
        data: {
          actorType: 'SYSTEM',
          action: 'PAYSTACK_SERVER_TRANSFER_APPROVED',
          targetType: 'Transaction',
          targetId: txn.id,
          metadata: {
            reference,
            amountKobo: Number(amount),
            currency: 'NGN',
            policy: 'server_approval_v1',
            maxAmountKobo,
            maxDailyNgn,
            maxTenMinuteCount,
          },
        },
      });
      return { approved: true };
    });
  }
}
