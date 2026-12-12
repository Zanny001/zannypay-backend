import {
  Injectable,
  BadRequestException,
  UnauthorizedException,
  NotFoundException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { MailerService } from '@nestjs-modules/mailer';
import { TransferDto } from './dto/transfer.dto';
import { FundDto } from './dto/fund.dto';
import { BillDto } from './dto/bill.dto';
import { AirtimeDto } from './dto/airtime.dto';
import { FraudService } from '../fraud/fraud.service';
import { NotificationsService } from '../notifications/notifications.service';
import { BeneficiariesService } from '../beneficiaries/beneficiaries.service';
import { LedgerService } from '../ledger/ledger.service';
import { LedgerAccountType, LedgerDirection } from '@prisma/client';
import {
  AnalyticsService,
  ANALYTICS_EVENTS,
} from '../analytics/analytics.service';
import { formatNaira } from '../common/format-currency.util';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { phoneLookupCandidates } from '../common/phone-number.util';
import { rememberVerifiedBankAccount } from './bank-account-resolution-cache';

@Injectable()
export class TransactionsService {
  private bankDirectoryCache: {
    banks: Array<{ name: string; code: string; logoUrl?: string }>;
    refreshedAt: string;
    expiresAt: number;
  } | null = null;
  private bankNetworkProbeCache: {
    status: 'operational' | 'degraded' | 'unavailable';
    latencyMs: number | null;
    checkedAt: string;
    expiresAt: number;
    message: string;
  } | null = null;
  // No production biller or airtime/data adapter is wired in this release.
  // Keep these paths disabled until a provider can confirm fulfilment.
  private hasBillerProvider(): boolean {
    return false;
  }

  private hasAirtimeProvider(): boolean {
    return false;
  }

  // Reward points → naira conversion for bill/airtime purchases. Kept as a
  // single constant here rather than DB-configurable for now — it's a
  // conservative, low-stakes rate (a maximally engaged daily-check-in user
  // earns on the order of a few hundred naira of redeemable value per
  // year), not a funded cash-payout program like referrals or a business
  // commission scheme would be. Mirrored on the mobile client for display;
  // this constant is what actually governs the money.
  static readonly POINTS_PER_NAIRA = 10;

  constructor(
    private prisma: PrismaService,
    private mailerService: MailerService,
    private fraudService: FraudService,
    private notifications: NotificationsService,
    private beneficiariesService: BeneficiariesService,
    private ledgerService: LedgerService,
    private analyticsService: AnalyticsService,
  ) {}

  // Shared by payBill and buyAirtime. Validates a redemption request
  // against both the user's real point balance and the purchase amount,
  // and returns how much of the purchase should actually be charged to
  // the wallet. Throws rather than silently clamping — a client asking to
  // redeem more than it should is either a bug or stale UI state, and
  // either way deserves a clear error, not quietly-wrong behavior.
  private resolvePointsRedemption(
    user: { rewardPoints: number },
    amount: number,
    pointsToRedeem?: number,
  ) {
    const points = pointsToRedeem || 0;
    if (points === 0) return { walletCharge: amount, pointsToRedeem: 0 };

    if (points % TransactionsService.POINTS_PER_NAIRA !== 0) {
      throw new BadRequestException(
        `pointsToRedeem must be a multiple of ${TransactionsService.POINTS_PER_NAIRA}.`,
      );
    }
    if (points > user.rewardPoints) {
      throw new BadRequestException('You do not have enough reward points.');
    }

    const pointsValueInNaira = points / TransactionsService.POINTS_PER_NAIRA;
    if (pointsValueInNaira > amount) {
      throw new BadRequestException(
        'Cannot redeem more points than the purchase is worth.',
      );
    }

    return {
      walletCharge: amount - pointsValueInNaira,
      pointsToRedeem: points,
    };
  }

  // Runs the automated fraud/velocity rules against a just-created
  // transaction, after the DB transaction that created it has committed.
  // This is intentionally called outside of any `$transaction(...)` block:
  // the fraud engine's own queries read committed data on the main
  // connection pool, and its work (several extra SELECTs, possibly an
  // email) must never hold open the interactive transaction that just
  // moved a customer's money. It never throws back into the caller —
  // FraudService.evaluateTransaction already catches its own errors — so a
  // fraud-engine problem can never turn into a failed transfer/bill/airtime
  // purchase for the customer.
  private async runFraudCheck(record: {
    id: string;
    userId: string;
    type: string;
    category: string;
    amount: any;
    recipientAccount?: string | null;
    createdAt: Date;
  }) {
    await this.fraudService.evaluateTransaction({
      id: record.id,
      userId: record.userId,
      type: record.type,
      category: record.category,
      amount: Number(record.amount),
      recipientAccount: record.recipientAccount,
      createdAt: record.createdAt,
    });
  }

  // Isolate post-commit work from the financial result. A failure here is
  // recorded for operators, but never changes a committed transaction into
  // an apparent client-side failure.
  private async runPostCommitTask(
    task: string,
    action: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await action();
    } catch (error) {
      const errorName = error instanceof Error ? error.name : 'UnknownError';
      const stackTrace =
        error instanceof Error && error.stack
          ? error.stack.split('\n').slice(1).join('\n').slice(0, 4000)
          : '';
      console.error(
        JSON.stringify({
          event: 'post_commit_task_fault',
          task,
          errorName,
          stackTrace,
          timestamp: new Date().toISOString(),
        }),
      );
    }
  }

  // Idempotency check: if the caller already sent this exact key before
  // (a network retry, or the mobile app's offline-sync queue replaying a
  // queued request), return the transaction that request already created
  // instead of processing the money movement a second time. Belongs to
  // the SAME user only — one user's key can never short-circuit into
  // returning a different user's transaction.
  private async findExistingByIdempotencyKey(
    userId: string,
    idempotencyKey?: string,
  ) {
    if (!idempotencyKey) return null;
    return this.prisma.transaction.findFirst({
      where: { userId, idempotencyKey },
    });
  }

  // The unique constraint on idempotencyKey is the real safety net for the
  // race where two requests with the same key arrive concurrently and both
  // pass the pre-check above before either has committed. Whichever loses
  // the race gets a Prisma P2002 unique-violation on create — caught here
  // and turned into "return what the winner created" instead of a 500.
  private async recoverFromDuplicateIdempotencyKey(
    userId: string,
    idempotencyKey: string,
    expected?: { amount: number; recipientAccount: string },
  ) {
    const existing = await this.prisma.transaction.findFirst({
      where: { userId, idempotencyKey },
    });
    // Transfer replays must match their financial details. Bill and airtime
    // purchase recovery use this helper without transfer-specific fields.
    if (
      existing &&
      expected &&
      (existing.type !== 'debit' ||
        existing.category !== 'transfer' ||
        Number(existing.amount) !== Number(expected.amount) ||
        existing.recipientAccount !== expected.recipientAccount)
    ) {
      throw new BadRequestException(
        'This transfer request key was already used for different details. Check your transaction history before trying again.',
      );
    }
    if (existing) return existing;
    throw new BadRequestException(
      'Duplicate request could not be reconciled. Please try again.',
    );
  }

  async transferFunds(userId: string, transferDto: TransferDto) {
    const { recipientAccount, amount, pin, bank, note, idempotencyKey } =
      transferDto;

    // Never allow an explicitly selected external bank to fall through to
    // the internal ZannyPay account lookup. The production main branch does
    // not yet have a verified outgoing payout adapter.
    if (bank && bank !== 'ZannyPay') {
      throw new ServiceUnavailableException(
        'External bank transfers are temporarily unavailable until a verified payout provider is connected.',
      );
    }

    const existing = await this.findExistingByIdempotencyKey(
      userId,
      idempotencyKey,
    );
    if (existing) {
      if (
        existing.type !== 'debit' ||
        existing.category !== 'transfer' ||
        Number(existing.amount) !== Number(amount) ||
        existing.recipientAccount !== recipientAccount
      ) {
        throw new BadRequestException(
          'This transfer request key was already used for different details. Start a new transfer only after checking your transaction history.',
        );
      }
      return { success: true, transactionId: existing.id, replayed: true };
    }

    let result;
    try {
      result = await this.prisma.$transaction(
        async (tx) => {
          const sender = await tx.user.findUnique({
            where: { id: userId },
            include: { wallet: true },
          });
          if (!sender) throw new NotFoundException('Sender account not found.');
          if (sender.isFrozen)
            throw new ForbiddenException(
              'Your account is currently restricted. Please contact support.',
            );

          const isPinValid = await bcrypt.compare(pin, sender.pin);
          if (!isPinValid) throw new UnauthorizedException('Incorrect PIN.');

          if (
            sender.accountNumber === recipientAccount ||
            sender.phone === recipientAccount ||
            sender.businessAccountNumber === recipientAccount
          ) {
            throw new BadRequestException('Cannot transfer to yourself.');
          }
          if (Number(sender.wallet.balance) < amount)
            throw new BadRequestException('Insufficient funds.');

          // The recipient identifier can be their personal ZannyPay account
          // number, their registered phone number, or (new) their ZannyPay
          // Business account number if they've activated one — all three
          // resolve to the same underlying user and wallet.
          const recipients = await tx.user.findMany({
            where: {
              OR: [
                { accountNumber: recipientAccount },
                { phone: { in: phoneLookupCandidates(recipientAccount) } },
                { businessAccountNumber: recipientAccount },
              ],
            },
            include: { wallet: true },
            take: 2,
          });

          if (recipients.length > 1) {
            // Do not transfer to an arbitrary account if legacy phone formats
            // make the identifier ambiguous. Account numbers are unique.
            throw new BadRequestException(
              'That phone number matches multiple ZannyPay accounts. Use the recipient account number instead.',
            );
          }

          const recipient = recipients[0];
          if (recipient?.id === sender.id) {
            throw new BadRequestException('Cannot transfer to yourself.');
          }

          if (recipient) {
            // --- INTERNAL TRANSFER ---
            // Enforce sufficient funds in the UPDATE predicate itself;
            // the earlier balance read is only a friendly pre-check and cannot
            // prevent two concurrent transfers from spending the same funds.
            const debit = await tx.wallet.updateMany({
              where: { userId: sender.id, balance: { gte: amount } },
              data: { balance: { decrement: amount } },
            });
            if (debit.count !== 1) {
              throw new BadRequestException('Insufficient funds.');
            }
            await tx.wallet.update({
              where: { userId: recipient.id },
              data: { balance: { increment: amount } },
            });

            const senderTx = await tx.transaction.create({
              data: {
                userId: sender.id,
                type: 'debit',
                category: 'transfer',
                title: `Transfer to ${recipient.name}`,
                subtitle: note || recipientAccount,
                amount,
                status: 'completed',
                reference: `TXN-${Date.now()}-D`,
                recipientAccount,
                idempotencyKey,
              },
            });

            await tx.transaction.create({
              data: {
                userId: recipient.id,
                type: 'credit',
                category: 'transfer',
                title: `Transfer from ${sender.name}`,
                subtitle: note || sender.accountNumber,
                amount,
                status: 'completed',
                reference: `TXN-${Date.now()}-C`,
                recipientAccount: sender.accountNumber,
                receivedVia:
                  recipient.businessAccountNumber &&
                  recipient.businessAccountNumber === recipientAccount
                    ? 'business'
                    : 'personal',
              },
            });

            // Double-entry: sender's wallet account is debited, recipient's
            // wallet account is credited, both real customer accounts — the
            // simplest possible journal shape, and linked to senderTx (the
            // transaction a reversal would actually target) rather than the
            // recipient's separate credit-side Transaction row.
            const senderWalletAccount =
              await this.ledgerService.getOrCreateCustomerAccount(
                LedgerAccountType.CUSTOMER_WALLET,
                sender.id,
                tx,
              );
            const recipientWalletAccount =
              await this.ledgerService.getOrCreateCustomerAccount(
                LedgerAccountType.CUSTOMER_WALLET,
                recipient.id,
                tx,
              );
            await this.ledgerService.postJournal(
              tx,
              [
                {
                  accountId: senderWalletAccount.id,
                  direction: LedgerDirection.DEBIT,
                  amount,
                },
                {
                  accountId: recipientWalletAccount.id,
                  direction: LedgerDirection.CREDIT,
                  amount,
                },
              ],
              {
                transactionId: senderTx.id,
                memo: `Internal transfer to ${recipient.name}`,
              },
            );

            return {
              success: true,
              transactionId: senderTx.id,
              senderTx,
              isInternal: true,
              recipientId: recipient.id,
              recipientName: recipient.name,
              senderName: sender.name,
              senderEmail: sender.email,
              recipientEmail: recipient.email,
              senderReference: senderTx.reference,
            };
          } else {
            // This method handles internal ZannyPay transfers only. A missing
            // recipient is a definitive lookup failure, not an unavailable
            // external payout provider. Keep it a 404 so clients can correct
            // the account details without treating the request as ambiguous.
            throw new NotFoundException(
              'No ZannyPay recipient was found with that account number or phone number.',
            );
          }
        },
        {
          // Supabase's transaction pooler can add latency across the many
          // sequential wallet, transaction, and ledger writes in this atomic
          // transfer. Prisma's 5s default can expire before the sender record
          // is created, leaving the request with P2028 despite using `tx`
          // consistently. Keep a bounded wait and a 15s execution window.
          maxWait: 10_000,
          timeout: 15_000,
        },
      );
    } catch (error) {
      if (error.code === 'P2002' && idempotencyKey) {
        const recovered = await this.recoverFromDuplicateIdempotencyKey(
          userId,
          idempotencyKey,
          { amount, recipientAccount },
        );
        return { success: true, transactionId: recovered.id, replayed: true };
      }
      throw error;
    }

    // The money movement is already committed. All follow-up work is
    // best-effort and isolated so a failed email/push/analytics call can
    // never make the client believe the transfer failed and retry it.
    // Email delivery is also post-commit: never hold a database transaction
    // open while waiting on SMTP, and never let mail failure change a committed
    // wallet transfer into a client-visible failure.
    if (result.isInternal) {
      await this.runPostCommitTask('transfer_sender_email', () =>
        this.mailerService.sendMail({
          to: result.senderEmail,
          subject: 'Debit Alert: ZannyPay Transfer',
          html: `<div style="font-family:sans-serif; padding: 20px;"><h2>Transfer Successful</h2><p>You sent <strong>NGN ${amount}</strong> to ${result.recipientName} (${recipientAccount}).</p><p>Note: ${note || 'None'}</p><p>Reference: ${result.senderReference}</p></div>`,
        }),
      );
      await this.runPostCommitTask('transfer_recipient_email', () =>
        this.mailerService.sendMail({
          to: result.recipientEmail,
          subject: 'Credit Alert: ZannyPay Transfer',
          html: `<div style="font-family:sans-serif; padding: 20px;"><h2>Funds Received!</h2><p>You received <strong>NGN ${amount}</strong> from ${result.senderName}.</p><p>Note: ${note || 'None'}</p></div>`,
        }),
      );
    }

    await this.runPostCommitTask('transfer_fraud_check', () =>
      this.runFraudCheck(result.senderTx),
    );
    await this.runPostCommitTask('transfer_sender_notification', () =>
      this.notifications.create(
        userId,
        'transfer_sent',
        'Money sent',
        `You sent ${formatNaira(amount)} to ${result.recipientName}.`,
        { transactionId: result.transactionId, amount },
      ),
    );
    if (result.isInternal && result.recipientId) {
      await this.runPostCommitTask('transfer_recipient_notification', () =>
        this.notifications.create(
          result.recipientId,
          'transfer_received',
          'Money received',
          `You received ${formatNaira(amount)} from ${result.senderName}.`,
          { transactionId: result.transactionId, amount },
        ),
      );
    }
    await this.runPostCommitTask('transfer_beneficiary_bookkeeping', () =>
      this.beneficiariesService.recordPaymentIfSaved(userId, recipientAccount),
    );
    await this.runPostCommitTask('transfer_analytics', () =>
      this.analyticsService.track(ANALYTICS_EVENTS.TRANSFER_COMPLETED, {
        userId,
        properties: { amount, isInternal: result.isInternal },
      }),
    );

    return { success: true, transactionId: result.transactionId };
  }

  private paystackAuthHeaders() {
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) {
      throw new ServiceUnavailableException(
        'Bank account verification is not configured.',
      );
    }
    return { Authorization: `Bearer ${secret}` };
  }

  async listPaystackBanks() {
    const now = Date.now();
    const cached = this.bankDirectoryCache;
    if (cached && cached.expiresAt > now) {
      return {
        banks: cached.banks,
        source: 'paystack',
        stale: false,
        refreshedAt: cached.refreshedAt,
      };
    }

    try {
      const directoryEntries: any[] = [];
      // Paystack paginates its bank directory. Read additional pages only
      // when the preceding page is full, with a strict cap to avoid an
      // unbounded provider request loop.
      for (let page = 1; page <= 5; page += 1) {
        const response = await fetch(
          `https://api.paystack.co/bank?currency=NGN&perPage=100&page=${page}`,
          {
            headers: this.paystackAuthHeaders(),
            signal: AbortSignal.timeout(5000),
          },
        );
        const payload = await response.json();
        if (!response.ok || !payload?.status || !Array.isArray(payload.data)) {
          throw new Error('Bank directory response was invalid.');
        }
        directoryEntries.push(...payload.data);
        if (payload.data.length < 100) break;
      }
      const banks = directoryEntries
        .filter((bank: any) => bank?.active && bank?.code && bank?.name)
        .map((bank: any) => ({
          name: String(bank.name).trim(),
          code: String(bank.code).trim(),
          ...(typeof bank.logo_url === 'string' && /^https:\/\//i.test(bank.logo_url)
            ? { logoUrl: bank.logo_url }
            : {}),
        }))
        .filter((bank: { name: string; code: string }) => bank.name && bank.code);
      if (!banks.length) throw new Error('Bank directory returned no active banks.');

      const refreshedAt = new Date().toISOString();
      this.bankDirectoryCache = {
        banks,
        refreshedAt,
        expiresAt: now + 5 * 60 * 1000,
      };
      return { banks, source: 'paystack', stale: false, refreshedAt };
    } catch {
      // A short stale-if-error window keeps the picker usable during a brief
      // provider outage. The separate network-health endpoint still reports
      // the live probe result, so cached directory data is never shown as
      // proof that the provider is currently online.
      if (cached && now - Date.parse(cached.refreshedAt) <= 30 * 60 * 1000) {
        return {
          banks: cached.banks,
          source: 'paystack',
          stale: true,
          refreshedAt: cached.refreshedAt,
        };
      }
      throw new ServiceUnavailableException(
        'The bank directory is temporarily unavailable. Please try again.',
      );
    }
  }

  async getPaystackBankNetworkStatus() {
    const now = Date.now();
    if (this.bankNetworkProbeCache && this.bankNetworkProbeCache.expiresAt > now) {
      const { expiresAt: _expiresAt, ...cached } = this.bankNetworkProbeCache;
      return cached;
    }

    const checkedAt = new Date().toISOString();
    const startedAt = Date.now();
    let result: {
      status: 'operational' | 'degraded' | 'unavailable';
      latencyMs: number | null;
      checkedAt: string;
      expiresAt: number;
      message: string;
    };
    if (!process.env.PAYSTACK_SECRET_KEY) {
      result = {
        status: 'unavailable',
        latencyMs: null,
        checkedAt,
        expiresAt: now + 30_000,
        message: 'Bank provider credentials are not configured.',
      };
    } else {
      try {
        const response = await fetch(
          'https://api.paystack.co/bank?currency=NGN&perPage=1&page=1',
          {
            headers: this.paystackAuthHeaders(),
            signal: AbortSignal.timeout(5000),
          },
        );
        const payload = await response.json();
        const latencyMs = Date.now() - startedAt;
        const healthy = response.ok && payload?.status === true && Array.isArray(payload.data);
        result = {
          status: healthy ? (latencyMs > 2000 ? 'degraded' : 'operational') : 'unavailable',
          latencyMs,
          checkedAt,
          expiresAt: now + 30_000,
          message: healthy
            ? 'Paystack bank directory endpoint responded successfully. This checks provider connectivity, not each bank’s core network.'
            : 'Paystack bank directory endpoint did not return a healthy response.',
        };
      } catch {
        result = {
          status: 'unavailable',
          latencyMs: Date.now() - startedAt,
          checkedAt,
          expiresAt: now + 30_000,
          message: 'Paystack bank directory endpoint could not be reached.',
        };
      }
    }
    this.bankNetworkProbeCache = result;
    const { expiresAt: _expiresAt, ...publicResult } = result;
    return publicResult;
  }

  async resolvePaystackBankAccount(accountNumber: string, bankCode: string) {
    const account = String(accountNumber || '').trim();
    const code = String(bankCode || '').trim();
    if (!/^\d{10}$/.test(account)) {
      throw new BadRequestException(
        'Enter a valid 10-digit bank account number.',
      );
    }
    if (!/^\d{2,8}$/.test(code)) {
      throw new BadRequestException('Select a valid destination bank.');
    }

    let response: Response;
    let payload: any;
    try {
      const url = new URL('https://api.paystack.co/bank/resolve');
      url.searchParams.set('account_number', account);
      url.searchParams.set('bank_code', code);
      response = await fetch(url.toString(), {
        headers: this.paystackAuthHeaders(),
        signal: AbortSignal.timeout(10_000),
      });
      payload = await response.json();
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }
      throw new ServiceUnavailableException(
        'Could not verify this bank account right now. Please try again.',
      );
    }

    const accountName =
      typeof payload?.data?.account_name === 'string'
        ? payload.data.account_name.trim()
        : '';
    const returnedAccountNumber = String(
      payload?.data?.account_number || account,
    ).trim();
    if (
      !response.ok ||
      !payload?.status ||
      !accountName ||
      returnedAccountNumber !== account
    ) {
      let errorCategory = 'provider_rejected';
      const providerMessage = String(payload?.message || '');
      if (response.status === 401 || response.status === 403) {
        errorCategory = 'provider_auth_or_permission';
      } else if (response.status === 429 || response.status >= 500) {
        errorCategory = 'provider_unavailable';
      } else if (/bank code|unsupported bank|invalid bank/i.test(providerMessage)) {
        errorCategory = 'bank_code_rejected';
      } else if (/account|recipient/i.test(providerMessage)) {
        errorCategory = 'account_not_resolved';
      } else if (returnedAccountNumber !== account) {
        errorCategory = 'account_number_mismatch';
      } else if (!accountName) {
        errorCategory = 'account_name_missing';
      }

      // Keep diagnostics useful without recording account numbers, bank codes,
      // recipient names, credentials, or the raw provider response.
      console.warn(
        JSON.stringify({
          event: 'paystack_bank_account_resolution_rejected',
          provider: 'paystack',
          httpStatus: response.status,
          providerStatus: payload?.status === true,
          errorCategory,
          accountNamePresent: Boolean(accountName),
          accountNumberMatched: returnedAccountNumber === account,
        }),
      );
      throw new BadRequestException({
        message:
          payload?.message ||
          'We could not verify this account at the selected bank.',
        diagnosticCode: 'PAYSTACK_BANK_ACCOUNT_RESOLUTION_REJECTED',
        providerHttpStatus: response.status,
        providerErrorCategory: errorCategory,
      });
    }

    rememberVerifiedBankAccount(returnedAccountNumber, code, accountName);
    return {
      accountNumber: returnedAccountNumber,
      accountName,
      bankCode: code,
      bankName: String(payload.data.bank_name || '').trim(),
      verified: true,
    };
  }

  async fundWallet(userId: string, fundDto: FundDto) {
    const amount = Number(fundDto.amount);
    const amountInKobo = Math.round(amount * 100);
    if (
      !Number.isFinite(amount) ||
      amount < 100 ||
      amount > 10000000 ||
      !Number.isSafeInteger(amountInKobo) ||
      Math.abs(amountInKobo / 100 - amount) > 0.000001
    ) {
      throw new BadRequestException(
        'Enter a valid funding amount with up to two decimal places.',
      );
    }

    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) {
      throw new ServiceUnavailableException(
        'Wallet funding is temporarily unavailable because Paystack is not configured.',
      );
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found.');
    if (user.isFrozen) {
      throw new ForbiddenException(
        'Your account is currently restricted. Please contact support.',
      );
    }

    const idempotencyKey = fundDto.idempotencyKey;
    if (idempotencyKey) {
      const existing = await this.prisma.transaction.findUnique({
        where: { idempotencyKey },
      });
      if (existing) {
        if (
          existing.userId !== userId ||
          existing.category !== 'funding' ||
          existing.type !== 'credit' ||
          Number(existing.amount) !== amount
        ) {
          throw new BadRequestException(
            'This payment attempt key is already associated with another request.',
          );
        }
        if (existing.status === 'completed') {
          return {
            success: true,
            status: 'completed',
            reference: existing.reference,
            amount: Number(existing.amount),
            replayed: true,
          };
        }
        if (existing.status === 'pending') {
          return {
            success: false,
            status: 'pending',
            reference: existing.reference,
            amount: Number(existing.amount),
            message:
              'This payment attempt is already being processed. Check its status before starting another payment.',
            replayed: true,
          };
        }
        throw new BadRequestException(
          'This payment attempt has already failed. Start a new funding attempt.',
        );
      }
    }

    // Persist the pending transaction before contacting Paystack so that a
    // fast webhook can always find its reference.
    const reference = `FND-${randomUUID()}`;
    let txn;
    try {
      txn = await this.prisma.transaction.create({
        data: {
          userId,
          type: 'credit',
          category: 'funding',
          title: 'Wallet Top-up',
          subtitle: 'Paystack Checkout',
          amount,
          status: 'pending',
          reference,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        },
      });
    } catch (error) {
      // Concurrent retries can race the unique idempotencyKey constraint.
      if (error?.code === 'P2002' && idempotencyKey) {
        const existing = await this.prisma.transaction.findUnique({
          where: { idempotencyKey },
        });
        if (
          existing &&
          existing.userId === userId &&
          existing.category === 'funding' &&
          Number(existing.amount) === amount
        ) {
          return {
            success: existing.status === 'completed',
            status: existing.status,
            reference: existing.reference,
            amount: Number(existing.amount),
            replayed: true,
          };
        }
      }
      throw error;
    }

    const backendUrl = (
      process.env.BACKEND_URL || 'https://zannypay-backend.onrender.com'
    ).replace(/\/+$/, '');
    const callbackUrl = `${backendUrl}/api/v1/wallet/payment-success`;

    let paystackResponse: Response;
    let resData: any;
    try {
      paystackResponse = await fetch(
        'https://api.paystack.co/transaction/initialize',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secret}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            email: user.email,
            amount: amountInKobo,
            currency: 'NGN',
            reference,
            callback_url: callbackUrl,
          }),
          signal: AbortSignal.timeout(15000),
        },
      );
      resData = await paystackResponse.json();
    } catch {
      // The provider may have accepted the request even though our response
      // timed out. Preserve the reference and never create a second charge.
      return {
        success: false,
        status: 'pending',
        reference,
        amount,
        message:
          'Payment setup is taking longer than expected. Check this reference before trying again.',
      };
    }

    if (
      !paystackResponse.ok ||
      !resData?.status ||
      !resData?.data?.authorization_url
    ) {
      await this.prisma.transaction.updateMany({
        where: { id: txn.id, status: 'pending' },
        data: { status: 'failed' },
      });
      throw new BadRequestException(
        resData?.message || 'Paystack could not initialize this payment.',
      );
    }

    return {
      success: true,
      status: 'initialized',
      amount,
      transactionId: txn.id,
      authorizationUrl: resData.data.authorization_url,
      reference,
    };
  }

  private assertLegacyPurchaseDisabled(): never {
    throw new ServiceUnavailableException(
      'This legacy purchase route is disabled. Use the verified VTpass purchase flow.',
    );
  }

  async payBill(userId: string, billDto: BillDto) {
    this.assertLegacyPurchaseDisabled();
    if (!this.hasBillerProvider()) {
      throw new ServiceUnavailableException(
        'Bill payments are temporarily unavailable until a verified biller provider is connected.',
      );
    }
    const {
      billerName,
      category,
      amount,
      reference,
      pin,
      idempotencyKey,
      pointsToRedeem,
    } = billDto as any;

    const existing = await this.findExistingByIdempotencyKey(
      userId,
      idempotencyKey,
    );
    if (existing)
      return { success: true, transactionId: existing.id, replayed: true };

    let result;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({
          where: { id: userId },
          include: { wallet: true },
        });
        if (!user) throw new NotFoundException('User not found.');
        if (user.isFrozen)
          throw new ForbiddenException(
            'Your account is currently restricted. Please contact support.',
          );

        const isPinValid = await bcrypt.compare(pin, user.pin);
        if (!isPinValid) throw new UnauthorizedException('Incorrect PIN.');

        const { walletCharge, pointsToRedeem: redeemed } =
          this.resolvePointsRedemption(user, amount, pointsToRedeem);
        if (Number(user.wallet.balance) < walletCharge)
          throw new BadRequestException('Insufficient funds.');

        await tx.wallet.update({
          where: { userId: user.id },
          data: { balance: { decrement: walletCharge } },
        });
        if (redeemed > 0) {
          await tx.user.update({
            where: { id: user.id },
            data: { rewardPoints: { decrement: redeemed } },
          });
        }

        const txn = await tx.transaction.create({
          data: {
            userId: user.id,
            type: 'debit',
            category: category || 'Bill Payment',
            title: billerName,
            subtitle: reference ? `Ref: ${reference}` : 'Bill Payment',
            amount,
            status: 'completed',
            reference: `BILL-${Date.now()}`,
            idempotencyKey,
            pointsRedeemed: redeemed,
          },
        });

        // Ledger amount is walletCharge, not the full bill amount — any
        // portion covered by redeemed reward points never actually moved
        // through the wallet (rewardPoints is a separate loyalty balance on
        // User, not part of this money ledger), so only the real cash
        // movement gets a journal. A bill paid entirely by points has
        // walletCharge === 0 and posts nothing — postJournal rejects a
        // zero-amount line on purpose, and a journal with no real money
        // movement isn't one.
        if (walletCharge > 0) {
          const walletAccountBill =
            await this.ledgerService.getOrCreateCustomerAccount(
              LedgerAccountType.CUSTOMER_WALLET,
              user.id,
              tx,
            );
          const billerClearingAccount =
            await this.ledgerService.getOrCreateSystemAccount(
              LedgerAccountType.SYSTEM_BILLER_CLEARING,
              tx,
            );
          await this.ledgerService.postJournal(
            tx,
            [
              {
                accountId: walletAccountBill.id,
                direction: LedgerDirection.DEBIT,
                amount: walletCharge,
              },
              {
                accountId: billerClearingAccount.id,
                direction: LedgerDirection.CREDIT,
                amount: walletCharge,
              },
            ],
            { transactionId: txn.id, memo: `Bill payment: ${billerName}` },
          );
        }

        this.mailerService
          .sendMail({
            to: user.email,
            subject: `Bill Payment Receipt: ${billerName} 🧾`,
            html: `<div style="font-family:sans-serif; padding: 20px;"><h2>Payment Successful</h2><p>You paid <strong>NGN ${amount}</strong> for ${billerName}.</p><p>Reference: ${txn.reference}</p></div>`,
          })
          .catch(console.error);

        return { success: true, transactionId: txn.id, txn };
      });
    } catch (error) {
      if (error.code === 'P2002' && idempotencyKey) {
        const recovered = await this.recoverFromDuplicateIdempotencyKey(
          userId,
          idempotencyKey,
        );
        return { success: true, transactionId: recovered.id, replayed: true };
      }
      throw error;
    }

    await this.runFraudCheck(result.txn);
    await this.notifications.create(
      userId,
      'bill_paid',
      'Bill payment successful',
      `You paid ${formatNaira(amount)} for ${billerName}.`,
      { transactionId: result.transactionId, amount },
    );
    await this.analyticsService.track(ANALYTICS_EVENTS.BILL_PAYMENT_COMPLETED, {
      userId,
      properties: { amount, category },
    });
    return { success: true, transactionId: result.transactionId };
  }

  async buyAirtime(userId: string, airtimeDto: AirtimeDto) {
    this.assertLegacyPurchaseDisabled();
    if (!this.hasAirtimeProvider()) {
      throw new ServiceUnavailableException(
        'Airtime and data purchases are temporarily unavailable until a verified provider is connected.',
      );
    }
    const {
      phone,
      amount,
      provider,
      pin,
      type,
      idempotencyKey,
      pointsToRedeem,
    } = airtimeDto;
    const isData = type === 'data';

    const existing = await this.findExistingByIdempotencyKey(
      userId,
      idempotencyKey,
    );
    if (existing)
      return { success: true, transactionId: existing.id, replayed: true };

    let result;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({
          where: { id: userId },
          include: { wallet: true },
        });
        if (!user) throw new NotFoundException('User not found.');
        if (user.isFrozen)
          throw new ForbiddenException(
            'Your account is currently restricted. Please contact support.',
          );

        // This was previously missing — every other money-movement endpoint
        // (transfer, bills) verifies the transaction PIN before debiting the
        // wallet, but airtime purchases did not.
        const isPinValid = await bcrypt.compare(pin, user.pin);
        if (!isPinValid) throw new UnauthorizedException('Incorrect PIN.');

        const { walletCharge, pointsToRedeem: redeemed } =
          this.resolvePointsRedemption(user, amount, pointsToRedeem);
        if (Number(user.wallet.balance) < walletCharge)
          throw new BadRequestException('Insufficient funds.');

        // 1. Deduct user balance
        await tx.wallet.update({
          where: { userId: user.id },
          data: { balance: { decrement: walletCharge } },
        });
        if (redeemed > 0) {
          await tx.user.update({
            where: { id: user.id },
            data: { rewardPoints: { decrement: redeemed } },
          });
        }

        // 2. TODO: Call VTPass / Reloadly API here.
        // If the API call fails, throw an error to trigger a rollback of the deduction!

        // 3. Record transaction — `type` from the DTO was previously read but
        // never used, so every purchase (data or airtime) was mislabeled as
        // "Airtime" in the receipt/history. Now it reflects what was bought.
        const txn = await tx.transaction.create({
          data: {
            userId: user.id,
            type: 'debit',
            category: isData ? 'data' : 'airtime',
            title: `${provider.toUpperCase()} ${isData ? 'Data' : 'Airtime'}`,
            subtitle: phone,
            amount,
            status: 'completed',
            reference: `AIR-${Date.now()}`,
            idempotencyKey,
            pointsRedeemed: redeemed,
          },
        });

        // Same walletCharge-not-amount reasoning as payBill above.
        if (walletCharge > 0) {
          const walletAccountAirtime =
            await this.ledgerService.getOrCreateCustomerAccount(
              LedgerAccountType.CUSTOMER_WALLET,
              user.id,
              tx,
            );
          const billerClearingAccountAirtime =
            await this.ledgerService.getOrCreateSystemAccount(
              LedgerAccountType.SYSTEM_BILLER_CLEARING,
              tx,
            );
          await this.ledgerService.postJournal(
            tx,
            [
              {
                accountId: walletAccountAirtime.id,
                direction: LedgerDirection.DEBIT,
                amount: walletCharge,
              },
              {
                accountId: billerClearingAccountAirtime.id,
                direction: LedgerDirection.CREDIT,
                amount: walletCharge,
              },
            ],
            {
              transactionId: txn.id,
              memo: `${provider.toUpperCase()} ${isData ? 'data' : 'airtime'} purchase`,
            },
          );
        }

        return { success: true, transactionId: txn.id, txn };
      });
    } catch (error) {
      if (error.code === 'P2002' && idempotencyKey) {
        const recovered = await this.recoverFromDuplicateIdempotencyKey(
          userId,
          idempotencyKey,
        );
        return { success: true, transactionId: recovered.id, replayed: true };
      }
      throw error;
    }

    await this.runFraudCheck(result.txn);
    await this.notifications.create(
      userId,
      'airtime_purchased',
      isData ? 'Data purchase successful' : 'Airtime purchase successful',
      `You bought ${formatNaira(amount)} of ${provider.toUpperCase()} ${isData ? 'data' : 'airtime'} for ${phone}.`,
      { transactionId: result.transactionId, amount },
    );
    await this.analyticsService.track(
      ANALYTICS_EVENTS.AIRTIME_PURCHASE_COMPLETED,
      { userId, properties: { amount, provider, isData } },
    );
    return { success: true, transactionId: result.transactionId };
  }
  // whichever one fires first completes the transaction; the other is a
  // no-op thanks to the status check, so a payment is never credited twice.
  private async completeFundingTransaction(
    reference: string,
    providerData?: {
      amount: number;
      currency: string;
      providerTransactionId?: string | number;
      providerStatus?: string;
    },
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      const transaction = await tx.transaction.findUnique({
        where: { reference },
        include: { user: true },
      });

      if (
        !transaction ||
        transaction.category !== 'funding' ||
        transaction.type !== 'credit'
      ) {
        return { success: false, status: 'not_found' as const };
      }
      if (transaction.status === 'completed') {
        return {
          success: true,
          status: 'completed' as const,
          alreadyProcessed: true,
        };
      }
      if (transaction.status !== 'pending') {
        return { success: false, status: 'not_pending' as const };
      }

      // Paystack reports NGN amounts in kobo; wallet and ledger values are
      // stored in naira. A signed event is not enough: the exact amount and
      // currency must also match the funding instruction we created.
      if (
        providerData &&
        (providerData.currency !== 'NGN' ||
          !Number.isSafeInteger(providerData.amount) ||
          providerData.amount !== Math.round(Number(transaction.amount) * 100))
      ) {
        return { success: false, status: 'provider_amount_mismatch' as const };
      }

      if (
        providerData?.providerStatus &&
        providerData.providerStatus !== 'success'
      ) {
        return { success: false, status: 'provider_not_success' as const };
      }

      // Compare-and-set prevents a webhook and a browser verification call
      // from both crediting the same pending funding transaction.
      const claimed = await tx.transaction.updateMany({
        where: {
          reference,
          category: 'funding',
          type: 'credit',
          status: 'pending',
        },
        data: {
          status: 'completed',
          providerStatus: providerData?.providerStatus || 'success',
          providerTransactionId:
            providerData?.providerTransactionId != null
              ? String(providerData.providerTransactionId)
              : undefined,
          providerLastCheckedAt: providerData ? new Date() : undefined,
        },
      });
      if (claimed.count !== 1) {
        const current = await tx.transaction.findUnique({
          where: { reference },
        });
        if (current?.status === 'completed') {
          return {
            success: true,
            status: 'completed' as const,
            alreadyProcessed: true,
          };
        }
        return { success: false, status: 'not_pending' as const };
      }

      await tx.wallet.update({
        where: { userId: transaction.userId },
        data: { balance: { increment: transaction.amount } },
      });

      const walletAccount = await this.ledgerService.getOrCreateCustomerAccount(
        LedgerAccountType.CUSTOMER_WALLET,
        transaction.userId,
        tx,
      );
      const paystackClearingAccount =
        await this.ledgerService.getOrCreateSystemAccount(
          LedgerAccountType.SYSTEM_PAYSTACK_CLEARING,
          tx,
        );
      await this.ledgerService.postJournal(
        tx,
        [
          {
            accountId: paystackClearingAccount.id,
            direction: LedgerDirection.DEBIT,
            amount: Number(transaction.amount),
          },
          {
            accountId: walletAccount.id,
            direction: LedgerDirection.CREDIT,
            amount: Number(transaction.amount),
          },
        ],
        { transactionId: transaction.id, memo: 'Paystack wallet top-up' },
      );

      this.mailerService
        .sendMail({
          to: transaction.user.email,
          subject: 'Wallet Funded Successfully 🚀',
          html: `<div style="font-family:sans-serif; padding: 20px;"><h2>Wallet Top-Up Successful</h2><p>Your wallet was credited with <strong>NGN ${transaction.amount.toString()}</strong> via Paystack.</p><p>Reference: ${reference}</p></div>`,
        })
        .catch(console.error);

      return { success: true, status: 'completed' as const, transaction };
    });

    if (result.success && 'transaction' in result && result.transaction) {
      // The wallet credit and journal are already committed atomically.
      // Do not hold Paystack's webhook acknowledgement open for ancillary
      // fraud/analytics work; failures are logged and can be reconciled.
      void this.runFraudCheck(result.transaction).catch((error) =>
        console.error('Post-funding fraud check failed:', error),
      );
      void this.analyticsService
        .track(ANALYTICS_EVENTS.WALLET_FUNDED, {
          userId: result.transaction.userId,
          properties: { amount: Number(result.transaction.amount) },
        })
        .catch((error) =>
          console.error('Wallet-funded analytics failed:', error),
        );
    }

    return {
      success: result.success,
      status: result.status,
      alreadyProcessed:
        'alreadyProcessed' in result ? result.alreadyProcessed : false,
    };
  }

  // Scheduled reconciliation calls Paystack's authenticated verification
  // endpoint for an existing local funding reference. It never discovers
  // customers from balance-ledger rows and never creates a funding record.
  // Only a provider-confirmed success with an exact reference, amount and
  // currency can reach the same atomic wallet-credit path used by webhooks.
  async reconcilePendingFunding(reference: string) {
    const local = await this.prisma.transaction.findUnique({
      where: { reference },
      select: { id: true, category: true, type: true, status: true },
    });
    if (
      !local ||
      local.category !== 'funding' ||
      local.type !== 'credit' ||
      local.status !== 'pending'
    ) {
      return { success: false, status: 'not_pending' };
    }

    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) {
      throw new ServiceUnavailableException(
        'Paystack verification is not configured.',
      );
    }

    const response = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(15000),
      },
    );
    const payload = await response.json();
    if (!response.ok || !payload?.status || !payload.data) {
      throw new Error('Paystack funding verification returned an invalid response.');
    }
    const data = payload.data;
    if (data.reference !== reference) {
      await this.prisma.transaction.updateMany({
        where: { id: local.id, status: 'pending' },
        data: {
          providerStatus: 'reference_mismatch',
          providerLastCheckedAt: new Date(),
        },
      });
      return { success: false, status: 'provider_reference_mismatch' };
    }

    const providerStatus =
      typeof data.status === 'string' ? data.status : 'unknown';
    const providerTransactionId =
      typeof data.id === 'string' || typeof data.id === 'number'
        ? String(data.id)
        : undefined;

    if (providerStatus !== 'success') {
      await this.prisma.transaction.updateMany({
        where: { id: local.id, status: 'pending' },
        data: {
          providerStatus,
          providerTransactionId,
          providerLastCheckedAt: new Date(),
        },
      });
      // A non-success response is retained for investigation. This worker
      // deliberately does not fail the local instruction or move money.
      return { success: false, status: providerStatus };
    }

    return this.completeFundingTransaction(reference, {
      amount: data.amount,
      currency: data.currency,
      providerTransactionId,
      providerStatus,
    });
  }

  async handlePaystackWebhook(
    reference: string,
    providerData: {
      amount: number;
      currency: string;
      providerTransactionId?: string | number;
      providerStatus?: string;
    },
  ) {
    const result = await this.completeFundingTransaction(
      reference,
      providerData,
    );
    return { handled: true, ...result };
  }

  // Called by the frontend right after the Paystack checkout browser
  // session returns. Asks Paystack directly whether the payment actually
  // succeeded, and if so, completes it immediately rather than waiting on
  // a webhook that may be delayed or never arrive at all (very common in
  // local/dev environments without a public HTTPS callback URL registered).
  async verifyFunding(userId: string, reference: string) {
    const localTxn = await this.prisma.transaction.findFirst({
      where: { reference, userId },
    });
    if (
      !localTxn ||
      localTxn.category !== 'funding' ||
      localTxn.type !== 'credit'
    ) {
      throw new NotFoundException('Funding transaction not found.');
    }

    if (localTxn.status === 'completed') {
      return { success: true, status: 'completed' };
    }

    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!secret) {
      throw new ServiceUnavailableException(
        'Paystack verification is not configured.',
      );
    }

    try {
      const verifyResponse = await fetch(
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
        {
          headers: {
            Authorization: `Bearer ${secret}`,
          },
        },
      );
      const verifyData = await verifyResponse.json();

      if (
        verifyResponse.ok &&
        verifyData.status &&
        verifyData.data?.status === 'success'
      ) {
        // Never let a successful provider response for a different reference
        // settle this user's pending funding instruction.
        if (verifyData.data.reference !== reference) {
          return { success: false, status: 'provider_reference_mismatch' };
        }
        const result = await this.completeFundingTransaction(reference, {
          amount: verifyData.data.amount,
          currency: verifyData.data.currency,
          providerTransactionId: verifyData.data.id,
          providerStatus: verifyData.data.status,
        });
        return { success: result.success, status: result.status };
      }

      // Paystack hasn't confirmed success yet (still processing, or the
      // user actually abandoned/failed the checkout) — report the real
      // state back rather than pretending it worked.
      const providerStatus =
        typeof verifyData.data?.status === 'string'
          ? verifyData.data.status
          : 'pending';
      await this.prisma.transaction.updateMany({
        where: { id: localTxn.id, status: 'pending' },
        data: {
          providerStatus,
          providerTransactionId:
            typeof verifyData.data?.id === 'string' ||
            typeof verifyData.data?.id === 'number'
              ? String(verifyData.data.id)
              : undefined,
          providerLastCheckedAt: new Date(),
        },
      });
      return { success: false, status: providerStatus };
    } catch {
      return {
        success: false,
        status: 'pending',
        error: 'Could not reach Paystack to confirm this payment yet.',
      };
    }
  }
}
