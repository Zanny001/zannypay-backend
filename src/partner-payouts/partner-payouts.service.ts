import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { LedgerAccountType, LedgerDirection } from '@prisma/client';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { LedgerService } from '../ledger/ledger.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreatePartnerPayoutDto } from './dto/create-partner-payout.dto';

type ProviderStatus =
  | 'pending'
  | 'otp'
  | 'success'
  | 'failed'
  | 'reversed'
  | 'abandoned'
  | 'blocked'
  | 'rejected';

@Injectable()
export class PartnerPayoutsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
  ) {}

  private assertEnabled() {
    if (process.env.ZANNYCHAT_PARTNER_API_ENABLED !== 'true') {
      throw new ServiceUnavailableException('Partner payout API is disabled.');
    }
    if (
      process.env.ZANNYCHAT_PARTNER_PAYSTACK_TRANSFERS_ENABLED !== 'true' ||
      !process.env.ZANNYCHAT_PARTNER_PAYSTACK_SECRET_KEY
    ) {
      throw new ServiceUnavailableException(
        'Payout provider is not configured.',
      );
    }
    const key = process.env.ZANNYCHAT_PARTNER_PAYSTACK_SECRET_KEY;
    if (
      key.startsWith('sk_live_') &&
      (process.env.NODE_ENV !== 'production' ||
        process.env.ZANNYCHAT_PARTNER_PAYSTACK_LIVE_TRANSFERS_ENABLED !==
          'true' ||
        process.env.ZANNYCHAT_PARTNER_PAYSTACK_LIVE_VERIFIED !== 'true')
    ) {
      throw new ServiceUnavailableException(
        'Live bank payouts are not released.',
      );
    }
    if (!key.startsWith('sk_live_') && !key.startsWith('sk_test_')) {
      throw new ServiceUnavailableException(
        'Payout provider credentials are invalid.',
      );
    }
  }

  private partnerId() {
    const id = process.env.ZANNYCHAT_PARTNER_KEY_ID || '';
    if (!id)
      throw new ServiceUnavailableException(
        'Partner identity is not configured.',
      );
    return id;
  }

  private requestHash(
    dto: CreatePartnerPayoutDto,
    beneficiaryTokenHash: string,
  ) {
    return createHash('sha256')
      .update(
        JSON.stringify({
          payoutId: dto.payoutId,
          amountKobo: dto.amountKobo,
          currency: dto.currency,
          beneficiaryTokenHash,
          reason: dto.reason.trim(),
        }),
      )
      .digest('hex');
  }

  private async paystack(path: string, init?: RequestInit) {
    try {
      const response = await fetch(`https://api.paystack.co${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${process.env.ZANNYCHAT_PARTNER_PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json',
          ...(init?.headers || {}),
        },
        redirect: 'error',
        signal: init?.signal || AbortSignal.timeout(15000),
      });
      const payload = await response.json().catch(() => ({}));
      return { response, payload };
    } catch {
      throw new ServiceUnavailableException(
        'Payout provider status is uncertain; retain this payout reference and do not submit a new request.',
      );
    }
  }

  private response(row: any, replayed = false) {
    return {
      payoutId: row.externalPayoutId,
      status: row.status,
      providerStatus: row.providerStatus || null,
      reference: row.reference,
      transferCode: row.transferCode || null,
      amountKobo: Number(row.amountKobo),
      currency: row.currency,
      providerFeeKobo:
        row.providerFeeKobo == null ? null : Number(row.providerFeeKobo),
      failureCode: row.failureCode || null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      replayed,
    };
  }

  async listBanks() {
    this.assertEnabled();
    const result = await this.paystack('/bank?country=nigeria&perPage=200');
    return {
      banks: (result.payload?.data || []).map((bank: any) => ({
        name: String(bank.name || ''),
        code: String(bank.code || ''),
        slug: String(bank.slug || ''),
      })),
    };
  }

  async createBeneficiary(input: { accountNumber: string; bankCode: string }) {
    this.assertEnabled();
    if (
      !/^\d{10}$/.test(input.accountNumber) ||
      !/^\d{2,8}$/.test(input.bankCode)
    ) {
      throw new BadRequestException(
        'A valid Nigerian bank account is required.',
      );
    }
    const resolved = await this.paystack(
      `/bank/resolve?account_number=${encodeURIComponent(input.accountNumber)}&bank_code=${encodeURIComponent(input.bankCode)}`,
    );
    const accountName = String(
      resolved.payload?.data?.account_name || '',
    ).trim();
    if (
      !resolved.response.ok ||
      !resolved.payload?.status ||
      !accountName ||
      String(resolved.payload?.data?.account_number || input.accountNumber) !==
        input.accountNumber
    ) {
      throw new BadRequestException('Beneficiary verification failed.');
    }
    const banks = await this.paystack('/bank?country=nigeria&perPage=200');
    const bank = (banks.payload?.data || []).find(
      (item: any) => String(item.code) === input.bankCode,
    );
    if (!bank)
      throw new BadRequestException('Select a supported Nigerian bank.');
    const recipient = await this.paystack('/transferrecipient', {
      method: 'POST',
      body: JSON.stringify({
        type: 'nuban',
        name: accountName,
        account_number: input.accountNumber,
        bank_code: input.bankCode,
        currency: 'NGN',
      }),
    });
    const recipientCode = recipient.payload?.data?.recipient_code;
    if (
      !recipient.response.ok ||
      !recipient.payload?.status ||
      typeof recipientCode !== 'string'
    ) {
      throw new ServiceUnavailableException(
        'Payout provider could not prepare the beneficiary.',
      );
    }
    const token = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const row = await this.prisma.partnerBeneficiary.create({
      data: {
        partnerId: this.partnerId(),
        tokenHash,
        bankCode: input.bankCode,
        bankName: String(bank.name || ''),
        accountName,
        accountLast4: input.accountNumber.slice(-4),
        recipientCode,
      },
    });
    return {
      beneficiary: {
        token,
        bankCode: row.bankCode,
        bankName: row.bankName,
        accountName: row.accountName,
        accountLast4: row.accountLast4,
        currency: 'NGN',
        status: row.status,
      },
    };
  }

  async revokeBeneficiary(token: string) {
    this.assertEnabled();
    if (!/^[a-f0-9]{64}$/i.test(token)) {
      throw new BadRequestException('Invalid partner beneficiary token.');
    }
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const result = await this.prisma.partnerBeneficiary.updateMany({
      where: { partnerId: this.partnerId(), tokenHash, status: 'active' },
      data: { status: 'disabled' },
    });
    return { revoked: result.count === 1 };
  }

  private async reverseJournals(tx: any, journalIds: string[], memo: string) {
    const ids = journalIds.filter(Boolean);
    if (!ids.length) return null;
    const entries = await tx.ledgerEntry.findMany({
      where: { journalId: { in: ids } },
    });
    if (!entries.length) return null;
    return this.ledger.postJournal(
      tx,
      entries.map((entry: any) => ({
        accountId: entry.ledgerAccountId,
        direction:
          entry.direction === LedgerDirection.DEBIT
            ? LedgerDirection.CREDIT
            : LedgerDirection.DEBIT,
        amount: Number(entry.amount),
      })),
      { memo },
    );
  }

  private async reservePartnerFloat(payoutId: string) {
    return this.prisma.$transaction(async (tx) => {
      // Serialize all partner-float reservations so concurrent payout requests
      // cannot both spend the same available prefunded balance.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('zannychat-partner-payout-float'))`;
      const payout = await tx.partnerPayout.findUnique({
        where: { id: payoutId },
      });
      if (!payout) throw new NotFoundException('Partner payout was not found.');
      const float = await this.ledger.getOrCreateSystemAccount(
        LedgerAccountType.SYSTEM_ZANNYCHAT_PARTNER_FLOAT,
        tx,
      );
      const [credits, debits] = await Promise.all([
        tx.ledgerEntry.aggregate({
          where: {
            ledgerAccountId: float.id,
            direction: LedgerDirection.CREDIT,
          },
          _sum: { amount: true },
        }),
        tx.ledgerEntry.aggregate({
          where: {
            ledgerAccountId: float.id,
            direction: LedgerDirection.DEBIT,
          },
          _sum: { amount: true },
        }),
      ]);
      const available =
        Number(credits._sum.amount || 0) - Number(debits._sum.amount || 0);
      const amount = Number(payout.amountKobo) / 100;
      if (available + 0.0001 < amount) {
        throw new BadRequestException(
          'ZannyPay partner payout float is insufficient; no bank transfer was submitted.',
        );
      }
      const clearing = await this.ledger.getOrCreateSystemAccount(
        LedgerAccountType.SYSTEM_EXTERNAL_PAYOUT_CLEARING,
        tx,
      );
      const reservationJournalId = await this.ledger.postJournal(
        tx,
        [
          { accountId: float.id, direction: LedgerDirection.DEBIT, amount },
          { accountId: clearing.id, direction: LedgerDirection.CREDIT, amount },
        ],
        { memo: `Reserve ZannyChat creator payout ${payout.externalPayoutId}` },
      );
      return tx.partnerPayout.update({
        where: { id: payout.id },
        data: { reservationJournalId, status: 'pending' },
      });
    });
  }

  private async settlePartnerPayout(
    payoutId: string,
    status: ProviderStatus,
    providerData: {
      transfer_code?: string;
      id?: number | string;
      fee_charged?: number;
    } = {},
  ) {
    return this.prisma.$transaction(async (tx) => {
      const payout = await tx.partnerPayout.findUnique({
        where: { id: payoutId },
      });
      if (!payout) return { success: false, status: 'not_found' };

      if (status === 'pending' || status === 'otp') {
        const updated = await tx.partnerPayout.updateMany({
          where: { id: payout.id, status: { in: ['pending', 'initiating'] } },
          data: {
            status: 'pending',
            providerStatus: status,
            ...(providerData.transfer_code
              ? { transferCode: providerData.transfer_code }
              : {}),
            ...(providerData.id != null
              ? { providerTransferId: String(providerData.id) }
              : {}),
          },
        });
        return { success: true, status, alreadyProcessed: updated.count === 0 };
      }

      const isFailure = [
        'failed',
        'reversed',
        'abandoned',
        'blocked',
        'rejected',
      ].includes(status);
      if (!isFailure && status !== 'success')
        return { success: true, status: 'ignored' };
      if (payout.status === 'failed') {
        return {
          success: true,
          status: payout.providerStatus || 'failed',
          alreadyProcessed: true,
        };
      }
      if (payout.status === 'completed' && status !== 'reversed') {
        return { success: true, status: 'completed', alreadyProcessed: true };
      }
      if (
        payout.status !== 'completed' &&
        !['pending', 'initiating'].includes(payout.status)
      ) {
        return { success: false, status: payout.status };
      }
      if (
        status === 'success' &&
        (!Number.isSafeInteger(providerData.fee_charged) ||
          Number(providerData.fee_charged) < 0)
      ) {
        return { success: false, status: 'provider_fee_missing' };
      }

      const nextStatus = status === 'success' ? 'completed' : 'failed';
      const claimed = await tx.partnerPayout.updateMany({
        where: {
          id: payout.id,
          status:
            payout.status === 'completed'
              ? 'completed'
              : { in: ['pending', 'initiating'] },
        },
        data: {
          status: nextStatus,
          providerStatus: status,
          ...(providerData.transfer_code
            ? { transferCode: providerData.transfer_code }
            : {}),
          ...(providerData.id != null
            ? { providerTransferId: String(providerData.id) }
            : {}),
          ...(Number.isSafeInteger(providerData.fee_charged)
            ? { providerFeeKobo: BigInt(providerData.fee_charged) }
            : {}),
          ...(status === 'success'
            ? { settledAt: new Date() }
            : { failureCode: `provider_${status}` }),
        },
      });
      if (claimed.count !== 1)
        return { success: false, status: 'already_settled' };

      if (status === 'success') {
        const amount = Number(payout.amountKobo) / 100;
        const clearing = await this.ledger.getOrCreateSystemAccount(
          LedgerAccountType.SYSTEM_EXTERNAL_PAYOUT_CLEARING,
          tx,
        );
        const paystackClearing = await this.ledger.getOrCreateSystemAccount(
          LedgerAccountType.SYSTEM_PAYSTACK_CLEARING,
          tx,
        );
        const settlementJournalId = await this.ledger.postJournal(
          tx,
          [
            {
              accountId: clearing.id,
              direction: LedgerDirection.DEBIT,
              amount,
            },
            {
              accountId: paystackClearing.id,
              direction: LedgerDirection.CREDIT,
              amount,
            },
          ],
          {
            memo: `Settle ZannyChat creator payout ${payout.externalPayoutId}`,
          },
        );
        const fee = Number(providerData.fee_charged || 0) / 100;
        let feeJournalId: string | null = null;
        if (fee > 0) {
          const feeExpense = await this.ledger.getOrCreateSystemAccount(
            LedgerAccountType.SYSTEM_PROCESSOR_FEE_EXPENSE,
            tx,
          );
          feeJournalId = await this.ledger.postJournal(
            tx,
            [
              {
                accountId: feeExpense.id,
                direction: LedgerDirection.DEBIT,
                amount: fee,
              },
              {
                accountId: paystackClearing.id,
                direction: LedgerDirection.CREDIT,
                amount: fee,
              },
            ],
            {
              memo: `Paystack fee for ZannyChat payout ${payout.externalPayoutId}`,
            },
          );
        }
        await tx.partnerPayout.update({
          where: { id: payout.id },
          data: {
            settlementJournalId,
            ...(feeJournalId ? { feeJournalId } : {}),
          },
        });
      } else {
        const journals =
          payout.status === 'completed'
            ? [payout.settlementJournalId, payout.reservationJournalId]
            : [payout.reservationJournalId];
        const reversalJournalId = await this.reverseJournals(
          tx,
          journals.filter((value): value is string => Boolean(value)),
          `Reverse ZannyChat creator payout ${payout.externalPayoutId}: ${status}`,
        );
        if (reversalJournalId) {
          await tx.partnerPayout.update({
            where: { id: payout.id },
            data: { reversalJournalId },
          });
        }
      }
      return { success: true, status: nextStatus };
    });
  }

  async create(dto: CreatePartnerPayoutDto) {
    this.assertEnabled();
    const partnerId = this.partnerId();
    if (!/^[a-f0-9]{64}$/i.test(dto.beneficiaryToken)) {
      throw new BadRequestException(
        'A verified partner beneficiary token is required.',
      );
    }
    const beneficiaryTokenHash = createHash('sha256')
      .update(dto.beneficiaryToken)
      .digest('hex');
    const hash = this.requestHash(dto, beneficiaryTokenHash);
    const existing = await this.prisma.partnerPayout.findUnique({
      where: { idempotencyKey: dto.idempotencyKey },
    });
    if (existing) {
      if (
        existing.partnerId !== partnerId ||
        existing.externalPayoutId !== dto.payoutId ||
        existing.requestHash !== hash
      ) {
        throw new ConflictException(
          'Idempotency key is already bound to a different payout request.',
        );
      }
      return this.response(existing, true);
    }

    const beneficiary = await this.prisma.partnerBeneficiary.findFirst({
      where: { partnerId, tokenHash: beneficiaryTokenHash, status: 'active' },
    });
    if (!beneficiary)
      throw new NotFoundException(
        'Verified partner beneficiary was not found.',
      );

    const reference = `zc-${randomUUID()}`;
    let payout: any;
    try {
      payout = await this.prisma.partnerPayout.create({
        data: {
          partnerId,
          externalPayoutId: dto.payoutId,
          idempotencyKey: dto.idempotencyKey,
          requestHash: hash,
          amountKobo: BigInt(dto.amountKobo),
          currency: 'NGN',
          bankCode: beneficiary.bankCode,
          accountLast4: beneficiary.accountLast4,
          reference,
          status: 'initiating',
        },
      });
    } catch (error: any) {
      if (error?.code === 'P2002') {
        const raced = await this.prisma.partnerPayout.findUnique({
          where: { idempotencyKey: dto.idempotencyKey },
        });
        if (
          raced &&
          raced.partnerId === partnerId &&
          raced.externalPayoutId === dto.payoutId &&
          raced.requestHash === hash
        ) {
          return this.response(raced, true);
        }
        throw new ConflictException(
          'Payout identifier or idempotency key already exists.',
        );
      }
      throw error;
    }

    try {
      try {
        payout = await this.reservePartnerFloat(payout.id);
      } catch (error) {
        await this.prisma.partnerPayout.update({
          where: { id: payout.id },
          data: {
            status: 'failed',
            providerStatus: 'rejected',
            failureCode:
              error instanceof BadRequestException
                ? 'partner_float_insufficient'
                : 'partner_float_reservation_failed',
          },
        });
        throw error;
      }

      const initiated = await this.paystack('/transfer', {
        method: 'POST',
        body: JSON.stringify({
          source: 'balance',
          amount: dto.amountKobo,
          recipient: beneficiary.recipientCode,
          reference,
          currency: 'NGN',
          reason: dto.reason.slice(0, 100),
        }),
      });
      if (!initiated.response.ok || !initiated.payload?.status) {
        if (
          initiated.response.status >= 500 ||
          initiated.response.status === 429
        ) {
          return this.response(
            await this.prisma.partnerPayout.findUnique({
              where: { id: payout.id },
            }),
          );
        }
        await this.settlePartnerPayout(payout.id, 'rejected');
        return this.response(
          await this.prisma.partnerPayout.findUnique({
            where: { id: payout.id },
          }),
        );
      }

      const data = initiated.payload.data || {};
      const providerStatus = String(data.status || 'pending') as ProviderStatus;
      const normalized = [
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
      let verifiedData: any = data;
      if (
        [
          'success',
          'failed',
          'reversed',
          'abandoned',
          'blocked',
          'rejected',
        ].includes(normalized)
      ) {
        const verified = await this.paystack(
          `/transfer/verify/${encodeURIComponent(reference)}`,
        );
        verifiedData = verified.payload?.data || {};
        if (
          !verified.response.ok ||
          !verified.payload?.status ||
          verifiedData.reference !== reference ||
          Number(verifiedData.amount) !== dto.amountKobo ||
          verifiedData.currency !== 'NGN' ||
          verifiedData.status !== normalized ||
          !Number.isSafeInteger(verifiedData.fee_charged) ||
          verifiedData.fee_charged < 0
        ) {
          return this.response(
            await this.prisma.partnerPayout.findUnique({
              where: { id: payout.id },
            }),
          );
        }
      }
      await this.settlePartnerPayout(payout.id, normalized, {
        transfer_code: verifiedData.transfer_code || data.transfer_code,
        id: verifiedData.id ?? data.id,
        fee_charged: verifiedData.fee_charged,
      });
      const updated = await this.prisma.partnerPayout.findUnique({
        where: { id: payout.id },
      });
      return this.response(updated || payout);
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      const current = await this.prisma.partnerPayout.findUnique({
        where: { id: payout.id },
      });
      return this.response(current || payout);
    }
  }

  async get(payoutId: string) {
    // Read-only reconciliation remains available when new payout creation is
    // disabled, so an operator can stop new transfers without stranding an
    // already-submitted payout in an unknown state.
    const partnerId = this.partnerId();
    const row = await this.prisma.partnerPayout.findFirst({
      where: { partnerId, externalPayoutId: payoutId },
    });
    if (!row) throw new NotFoundException('Partner payout was not found.');
    if (
      ['pending', 'completed'].includes(row.status) &&
      row.reference &&
      process.env.ZANNYCHAT_PARTNER_PAYSTACK_SECRET_KEY
    ) {
      const verified = await this.paystack(
        `/transfer/verify/${encodeURIComponent(row.reference)}`,
      );
      const data = verified.payload?.data || {};
      if (
        verified.response.ok &&
        verified.payload?.status &&
        data.reference === row.reference &&
        Number(data.amount) === Number(row.amountKobo) &&
        data.currency === 'NGN'
      ) {
        const status = String(data.status || 'pending') as ProviderStatus;
        const maySettle =
          row.status === 'completed'
            ? status === 'reversed'
            : [
                'success',
                'failed',
                'reversed',
                'abandoned',
                'blocked',
                'rejected',
              ].includes(status);
        if (
          status === 'pending' ||
          status === 'otp' ||
          (maySettle &&
            Number.isSafeInteger(data.fee_charged) &&
            data.fee_charged >= 0)
        ) {
          await this.settlePartnerPayout(row.id, status, {
            transfer_code: data.transfer_code,
            id: data.id,
            fee_charged: data.fee_charged,
          });
          const updated = await this.prisma.partnerPayout.findUnique({
            where: { id: row.id },
          });
          return this.response(updated || row);
        }
      }
    }
    return this.response(row);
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
    if (!data?.reference?.startsWith('zc-'))
      return { success: true, status: 'not_found' };
    const row = await this.prisma.partnerPayout.findUnique({
      where: { reference: data.reference },
    });
    if (!row) return { success: true, status: 'not_found' };
    const eventStatus: Record<string, ProviderStatus> = {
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
    const verified = await this.paystack(
      `/transfer/verify/${encodeURIComponent(row.reference)}`,
    );
    const provider = verified.payload?.data || {};
    if (
      !verified.response.ok ||
      !verified.payload?.status ||
      provider.reference !== row.reference ||
      Number(provider.amount) !== Number(row.amountKobo) ||
      provider.currency !== 'NGN' ||
      provider.status !== status
    ) {
      return { success: false, status: 'provider_verification_failed' };
    }
    if (
      [
        'success',
        'failed',
        'reversed',
        'abandoned',
        'blocked',
        'rejected',
      ].includes(status) &&
      (!Number.isSafeInteger(provider.fee_charged) || provider.fee_charged < 0)
    ) {
      return { success: false, status: 'provider_fee_unavailable' };
    }
    const result = await this.settlePartnerPayout(row.id, status, {
      transfer_code: provider.transfer_code,
      id: provider.id,
      fee_charged: provider.fee_charged,
    });
    return { success: result.success, status: result.status };
  }
}
