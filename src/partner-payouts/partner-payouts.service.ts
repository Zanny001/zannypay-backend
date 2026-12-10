import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { CreatePartnerPayoutDto } from './dto/create-partner-payout.dto';

type ProviderStatus = 'pending' | 'otp' | 'success' | 'failed' | 'reversed' | 'abandoned' | 'blocked' | 'rejected';

@Injectable()
export class PartnerPayoutsService {
  constructor(private readonly prisma: PrismaService) {}

  private assertEnabled() {
    if (process.env.ZANNYCHAT_PARTNER_API_ENABLED !== 'true') {
      throw new ServiceUnavailableException('Partner payout API is disabled.');
    }
    if (process.env.PAYSTACK_TRANSFERS_ENABLED !== 'true' || !process.env.PAYSTACK_SECRET_KEY) {
      throw new ServiceUnavailableException('Payout provider is not configured.');
    }
    const key = process.env.PAYSTACK_SECRET_KEY;
    if (key.startsWith('sk_live_') && (
      process.env.NODE_ENV !== 'production' ||
      process.env.PAYSTACK_LIVE_TRANSFERS_ENABLED !== 'true' ||
      process.env.PAYSTACK_LIVE_VERIFIED !== 'true'
    )) {
      throw new ServiceUnavailableException('Live bank payouts are not released.');
    }
    if (!key.startsWith('sk_live_') && !key.startsWith('sk_test_')) {
      throw new ServiceUnavailableException('Payout provider credentials are invalid.');
    }
  }

  private partnerId() {
    const id = process.env.ZANNYCHAT_PARTNER_KEY_ID || '';
    if (!id) throw new ServiceUnavailableException('Partner identity is not configured.');
    return id;
  }

  private requestHash(dto: CreatePartnerPayoutDto, beneficiaryTokenHash: string) {
    return createHash('sha256').update(JSON.stringify({
      payoutId: dto.payoutId,
      amountKobo: dto.amountKobo,
      currency: dto.currency,
      beneficiaryTokenHash,
      reason: dto.reason.trim(),
    })).digest('hex');
  }

  async listBanks() {
    this.assertEnabled();
    const result = await this.paystack('/bank?country=nigeria&perPage=200');
    return { banks: (result.payload?.data || []).map((bank: any) => ({
      name: String(bank.name || ''),
      code: String(bank.code || ''),
      slug: String(bank.slug || ''),
    })) };
  }

  async createBeneficiary(input: { accountNumber: string; bankCode: string }) {
    this.assertEnabled();
    if (!/^\d{10}$/.test(input.accountNumber) || !/^\d{2,8}$/.test(input.bankCode)) {
      throw new BadRequestException('A valid Nigerian bank account is required.');
    }
    const resolved = await this.paystack(
      `/bank/resolve?account_number=${encodeURIComponent(input.accountNumber)}&bank_code=${encodeURIComponent(input.bankCode)}`,
    );
    const accountName = String(resolved.payload?.data?.account_name || '').trim();
    if (!resolved.response.ok || !resolved.payload?.status || !accountName ||
        String(resolved.payload?.data?.account_number || input.accountNumber) !== input.accountNumber) {
      throw new BadRequestException('Beneficiary verification failed.');
    }
    const banks = await this.paystack('/bank?country=nigeria&perPage=200');
    const bank = (banks.payload?.data || []).find((item: any) => String(item.code) === input.bankCode);
    if (!bank) throw new BadRequestException('Select a supported Nigerian bank.');
    const recipient = await this.paystack('/transferrecipient', {
      method: 'POST',
      body: JSON.stringify({
        type: 'nuban', name: accountName, account_number: input.accountNumber,
        bank_code: input.bankCode, currency: 'NGN',
      }),
    });
    const recipientCode = recipient.payload?.data?.recipient_code;
    if (!recipient.response.ok || !recipient.payload?.status || typeof recipientCode !== 'string') {
      throw new ServiceUnavailableException('Payout provider could not prepare the beneficiary.');
    }
    const token = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const row = await this.prisma.partnerBeneficiary.create({
      data: {
        partnerId: this.partnerId(), tokenHash, bankCode: input.bankCode,
        bankName: String(bank.name || ''), accountName,
        accountLast4: input.accountNumber.slice(-4), recipientCode,
      },
    });
    return {
      beneficiary: {
        token, bankCode: row.bankCode, bankName: row.bankName,
        accountName: row.accountName, accountLast4: row.accountLast4,
        currency: 'NGN', status: row.status,
      },
    };
  }

  private async paystack(path: string, init?: RequestInit) {
    try {
      const response = await fetch(`https://api.paystack.co${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json',
          ...(init?.headers || {}),
        },
        redirect: 'error',
        signal: init?.signal || AbortSignal.timeout(15000),
      });
      const payload = await response.json().catch(() => ({}));
      return { response, payload };
    } catch {
      throw new ServiceUnavailableException('Payout provider status is uncertain; retain this payout reference and do not submit a new request.');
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
      providerFeeKobo: row.providerFeeKobo == null ? null : Number(row.providerFeeKobo),
      failureCode: row.failureCode || null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      replayed,
    };
  }

  async revokeBeneficiary(token: string) {
    this.assertEnabled();
    if (!/^[a-f0-9]{64}$/i.test(token)) throw new BadRequestException('Invalid partner beneficiary token.');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const result = await this.prisma.partnerBeneficiary.updateMany({
      where: { partnerId: this.partnerId(), tokenHash, status: 'active' },
      data: { status: 'disabled' },
    });
    return { revoked: result.count === 1 };
  }

  async create(dto: CreatePartnerPayoutDto) {
    this.assertEnabled();
    const partnerId = this.partnerId();
    if (!/^[a-f0-9]{64}$/i.test(dto.beneficiaryToken)) {
      throw new BadRequestException('A verified partner beneficiary token is required.');
    }
    const beneficiaryTokenHash = createHash('sha256').update(dto.beneficiaryToken).digest('hex');
    const hash = this.requestHash(dto, beneficiaryTokenHash);
    const existing = await this.prisma.partnerPayout.findUnique({
      where: { idempotencyKey: dto.idempotencyKey },
    });
    if (existing) {
      if (existing.partnerId !== partnerId || existing.externalPayoutId !== dto.payoutId || existing.requestHash !== hash) {
        throw new ConflictException('Idempotency key is already bound to a different payout request.');
      }
      return this.response(existing, true);
    }

    const beneficiary = await this.prisma.partnerBeneficiary.findFirst({
      where: { partnerId, tokenHash: beneficiaryTokenHash, status: 'active' },
    });
    if (!beneficiary) throw new NotFoundException('Verified partner beneficiary was not found.');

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
        const raced = await this.prisma.partnerPayout.findUnique({ where: { idempotencyKey: dto.idempotencyKey } });
        if (raced && raced.partnerId === partnerId && raced.externalPayoutId === dto.payoutId && raced.requestHash === hash) {
          return this.response(raced, true);
        }
        throw new ConflictException('Payout identifier or idempotency key already exists.');
      }
      throw error;
    }

    try {
      const recipientCode = beneficiary.recipientCode;
      await this.prisma.partnerPayout.update({ where: { id: payout.id }, data: { recipientCode, status: 'pending' } });
      const initiated = await this.paystack('/transfer', {
        method: 'POST',
        body: JSON.stringify({
          source: 'balance',
          amount: dto.amountKobo,
          recipient: recipientCode,
          reference,
          currency: 'NGN',
          reason: dto.reason.slice(0, 100),
        }),
      });
      if (!initiated.response.ok || !initiated.payload?.status) {
        // A timeout/5xx may hide an accepted instruction. Never auto-retry.
        if (initiated.response.status >= 500 || initiated.response.status === 429) {
          return this.response(await this.prisma.partnerPayout.findUnique({ where: { id: payout.id } }));
        }
        const failed = await this.prisma.partnerPayout.update({
          where: { id: payout.id },
          data: { status: 'failed', providerStatus: 'rejected', failureCode: 'provider_rejected' },
        });
        return this.response(failed);
      }

      const data = initiated.payload.data || {};
      const providerStatus = String(data.status || 'pending') as ProviderStatus;
      const normalized = ['success','failed','reversed','abandoned','blocked','rejected','otp'].includes(providerStatus) ? providerStatus : 'pending';
      let verifiedData: any = null;
      if (['success','failed','reversed','abandoned','blocked','rejected'].includes(normalized)) {
        const verified = await this.paystack(`/transfer/verify/${encodeURIComponent(reference)}`);
        verifiedData = verified.payload?.data || {};
        if (!verified.response.ok || !verified.payload?.status || verifiedData.reference !== reference || Number(verifiedData.amount) !== dto.amountKobo || verifiedData.currency !== 'NGN' || verifiedData.status !== normalized || !Number.isSafeInteger(verifiedData.fee_charged) || verifiedData.fee_charged < 0) {
          const current = await this.prisma.partnerPayout.findUnique({ where: { id: payout.id } });
          return this.response(current || payout);
        }
      }
      const updated = await this.prisma.partnerPayout.update({
        where: { id: payout.id },
        data: {
          status: normalized === 'success' ? 'completed' : ['failed','reversed','abandoned','blocked','rejected'].includes(normalized) ? 'failed' : 'pending',
          providerStatus: normalized,
          ...((verifiedData?.transfer_code || data.transfer_code) ? { transferCode: String(verifiedData?.transfer_code || data.transfer_code) } : {}),
          ...(Number.isSafeInteger(verifiedData?.id ?? data.id) ? { providerTransferId: String(verifiedData?.id ?? data.id) } : {}),
          ...(Number.isSafeInteger(verifiedData?.fee_charged) ? { providerFeeKobo: BigInt(verifiedData.fee_charged) } : {}),
          ...(normalized === 'success' ? { settledAt: new Date() } : {}),
          ...(['failed','reversed','abandoned','blocked','rejected'].includes(normalized) ? { failureCode: `provider_${normalized}` } : {}),
        },
      });
      return this.response(updated);
    } catch (error) {
      // Keep ambiguous network failures pending. A definitive beneficiary/provider
      // rejection above is already persisted as failed.
      if (error instanceof BadRequestException) throw error;
      const current = await this.prisma.partnerPayout.findUnique({ where: { id: payout.id } });
      return this.response(current || payout);
    }
  }

  async get(payoutId: string) {
    this.assertEnabled();
    const row = await this.prisma.partnerPayout.findFirst({
      where: { partnerId: this.partnerId(), externalPayoutId: payoutId },
    });
    if (!row) throw new NotFoundException('Partner payout was not found.');
    if (['pending', 'completed'].includes(row.status) && row.reference) {
      const verified = await this.paystack(`/transfer/verify/${encodeURIComponent(row.reference)}`);
      const data = verified.payload?.data || {};
      if (verified.response.ok && verified.payload?.status && data.reference === row.reference &&
          Number(data.amount) === Number(row.amountKobo) && data.currency === 'NGN') {
        const status = String(data.status || 'pending') as ProviderStatus;
        const maySettle = row.status === 'completed' ? status === 'reversed' : ['success','failed','reversed','abandoned','blocked','rejected'].includes(status);
        if (maySettle && Number.isSafeInteger(data.fee_charged) && data.fee_charged >= 0) {
          const terminal = await this.prisma.partnerPayout.update({
            where: { id: row.id },
            data: {
              status: status === 'success' ? 'completed' : 'failed',
              providerStatus: status,
              ...(Number.isSafeInteger(data.fee_charged) && data.fee_charged >= 0 ? { providerFeeKobo: BigInt(data.fee_charged) } : {}),
              ...(Number.isSafeInteger(data.id) ? { providerTransferId: String(data.id) } : {}),
              ...(status === 'success' ? { settledAt: new Date() } : { failureCode: `provider_${status}` }),
            },
          });
          return this.response(terminal);
        }
      }
    }
    return this.response(row);
  }

  async handleWebhook(event: string, data: { reference?: string; amount?: number; currency?: string; transfer_code?: string }) {
    if (!data?.reference?.startsWith('zc-')) return { success: true, status: 'not_found' };
    const row = await this.prisma.partnerPayout.findUnique({ where: { reference: data.reference } });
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
    const verified = await this.paystack(`/transfer/verify/${encodeURIComponent(row.reference)}`);
    const provider = verified.payload?.data || {};
    if (!verified.response.ok || !verified.payload?.status || provider.reference !== row.reference ||
        Number(provider.amount) !== Number(row.amountKobo) || provider.currency !== 'NGN' || provider.status !== status) {
      return { success: false, status: 'provider_verification_failed' };
    }
    if (['success','failed','reversed','abandoned','blocked','rejected'].includes(status) &&
        (!Number.isSafeInteger(provider.fee_charged) || provider.fee_charged < 0)) {
      return { success: false, status: 'provider_fee_unavailable' };
    }
    const allowedStatuses = status === 'reversed' ? ['pending', 'initiating', 'completed'] : ['pending', 'initiating'];
    const updated = await this.prisma.partnerPayout.updateMany({
      where: { id: row.id, status: { in: allowedStatuses } },
      data: {
        status: status === 'success' ? 'completed' : ['failed','reversed','abandoned','blocked','rejected'].includes(status) ? 'failed' : 'pending',
        providerStatus: status,
        ...(provider.transfer_code ? { transferCode: String(provider.transfer_code) } : {}),
        ...(Number.isSafeInteger(provider.id) ? { providerTransferId: String(provider.id) } : {}),
        ...(Number.isSafeInteger(provider.fee_charged) ? { providerFeeKobo: BigInt(provider.fee_charged) } : {}),
        ...(status === 'success' ? { settledAt: new Date() } : { failureCode: `provider_${status}` }),
      },
    });
    return { success: true, status: updated.count === 1 ? status : 'already_settled' };
  }
}
