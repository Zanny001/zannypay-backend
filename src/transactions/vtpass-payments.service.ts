import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { LedgerAccountType, LedgerDirection } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { createHmac } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { shouldRunScheduledJobs } from '../common/scheduled-jobs.util';
import { LedgerService } from '../ledger/ledger.service';
import { VtpassClient } from './vtpass.client';
import { VtpassBillPurchaseDto } from './dto/vtpass-bill-purchase.dto';

type ProviderState = 'completed' | 'failed' | 'pending';

@Injectable()
export class VtpassPaymentsService {
  private readonly logger = new Logger(VtpassPaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly vtpass: VtpassClient,
  ) {}

  private responseState(payload: any): ProviderState {
    const code = String(payload?.code ?? '');
    const status = String(
      payload?.content?.transactions?.status ??
        payload?.transactions?.status ??
        '',
    ).toLowerCase();

    if (['000', '001'].includes(code) && status === 'delivered')
      return 'completed';
    if (code === '016' || code === '040' || code === '091') {
      return 'failed';
    }
    // VTpass explicitly instructs integrators to requery every unrecognised,
    // pending, timeout or unclear response. Unknown is never treated as failure.
    return 'pending';
  }

  private variationList(payload: any): any[] {
    const list =
      payload?.content?.variations ??
      payload?.content?.varations ??
      payload?.content?.data?.variations ??
      payload?.data?.variations ??
      payload?.content;
    return Array.isArray(list) ? list : [];
  }

  private serviceList(payload: any): any[] {
    return Array.isArray(payload?.content) ? payload.content : [];
  }

  private async resolveProductPrice(
    identifier: string,
    serviceID: string,
    variationCode?: string,
    requestedAmount?: number,
  ) {
    const catalogue = await this.vtpass.getServices(identifier);
    const service = this.serviceList(catalogue).find(
      (item) => String(item?.serviceID) === serviceID,
    );
    if (!service) {
      throw new BadRequestException(
        'The selected bill provider is not available in the current VTpass catalogue.',
      );
    }

    const minimum = Number(
      service.minimum ?? service.minimium_amount ?? service.minimum_amount,
    );
    const maximum = Number(service.maximum ?? service.maximum_amount);
    if (
      !Number.isFinite(minimum) ||
      !Number.isFinite(maximum) ||
      minimum <= 0 ||
      maximum < minimum
    ) {
      throw new BadRequestException(
        'VTpass has not published safe amount limits for this product.',
      );
    }

    const productType = String(service.product_type || '').toLowerCase();
    const variationCategories = [
      'data',
      'tv',
      'tv-subscription',
      'internet',
      'education',
      'insurance',
    ];
    if (
      !variationCode &&
      (this.requiresMerchantVerification(serviceID) ||
        variationCategories.includes(identifier.toLowerCase()) ||
        productType === 'variation')
    ) {
      throw new BadRequestException(
        'Select a product variation before continuing.',
      );
    }

    let variation: any = null;
    if (variationCode) {
      const response = await this.vtpass.getServiceVariations(serviceID);
      const matchingVariations = this.variationList(response).filter(
        (item) => String(item?.variation_code) === variationCode,
      );
      if (matchingVariations.length === 0) {
        throw new BadRequestException(
          'The selected bill product is no longer available. Refresh the product list.',
        );
      }
      if (matchingVariations.length > 1) {
        throw new BadRequestException(
          'This provider returned an ambiguous product code. Select a different product or contact support.',
        );
      }
      variation = matchingVariations[0];
    }

    const fixed = variation
      ? variation.fixedPrice === true ||
        ['yes', 'true'].includes(String(variation.fixedPrice).toLowerCase())
      : false;
    const catalogueAmount = variation ? Number(variation.variation_amount) : 0;
    let amount: number;

    if (fixed && Number.isFinite(catalogueAmount) && catalogueAmount > 0) {
      if (catalogueAmount < minimum || catalogueAmount > maximum) {
        throw new BadRequestException(
          'The provider catalogue price is outside the published service limits.',
        );
      }
      amount = Math.round(catalogueAmount * 100) / 100;
      if (
        requestedAmount !== undefined &&
        Math.abs(Number(requestedAmount) - amount) > 0.001
      ) {
        throw new BadRequestException(
          'The bill amount does not match the current provider price. Refresh and try again.',
        );
      }
    } else {
      if (
        requestedAmount === undefined ||
        !Number.isFinite(Number(requestedAmount))
      ) {
        throw new BadRequestException(
          'Enter an amount for this flexible-price product.',
        );
      }
      amount = Math.round(Number(requestedAmount) * 100) / 100;
      if (amount < minimum || amount > maximum) {
        throw new BadRequestException(
          `Enter an amount between ₦${minimum.toLocaleString('en-NG')} and ₦${maximum.toLocaleString('en-NG')}.`,
        );
      }
    }

    return {
      amount,
      productName: String(
        variation?.name ||
          variation?.variation_name ||
          service.name ||
          serviceID,
      ),
    };
  }

  private requiresMerchantVerification(serviceID: string) {
    return /(electric|dstv|gotv|startimes)/i.test(serviceID);
  }

  private async verifyRequiredCustomer(dto: VtpassBillPurchaseDto) {
    if (!this.requiresMerchantVerification(dto.serviceID)) return;
    if (/electric/i.test(dto.serviceID) && !dto.customerType) {
      throw new BadRequestException(
        'Select prepaid or postpaid before verifying this electricity meter.',
      );
    }
    const verified = await this.vtpass.verifyCustomer({
      serviceID: dto.serviceID,
      billersCode: dto.billersCode.trim(),
      ...(dto.customerType
        ? { type: dto.customerType.trim().toLowerCase() }
        : {}),
    });
    // VTpass's response-code reference documents 020 as BILLER CONFIRMED,
    // while product-specific verification guides (electricity and TV) return
    // 000 with customer/meter identity fields. Accept either documented
    // success shape, but never accept a bare 000 or an explicit wrong-biller
    // response as proof that the account was verified.
    const verificationCode = String(verified?.code ?? '');
    const verificationContent = verified?.content;
    const identityFields = [
      'Customer_Name',
      'customer_name',
      'CustomerName',
      'customerName',
      'Meter_Number',
      'MeterNumber',
      'Smartcard_Number',
      'SmartCardNumber',
      'account_name',
      'Account_Name',
    ];
    const explicitlyWrongBiller =
      verificationContent &&
      typeof verificationContent === 'object' &&
      (verificationContent.WrongBillersCode === true ||
        verificationContent.wrongBillersCode === true);
    const hasVerifiedIdentity =
      verificationContent &&
      typeof verificationContent === 'object' &&
      identityFields.some((field) => {
        const value = verificationContent[field];
        return typeof value === 'string' && value.trim().length > 0;
      });
    const confirmed =
      !explicitlyWrongBiller &&
      (verificationCode === '020' ||
        (verificationCode === '000' && Boolean(hasVerifiedIdentity)));
    if (!confirmed) {
      throw new BadRequestException(
        verified?.response_description ||
          'We could not verify this customer account. Check the details and try again.',
      );
    }
  }

  async purchase(userId: string, dto: VtpassBillPurchaseDto) {
    // The client owns the environment-specific release policy. Sandbox
    // purchases are permitted only behind explicit non-production test gates;
    // live purchases remain production-only and independently verified.
    this.vtpass.assertPurchaseConfigured();

    const identifier = dto.identifier.trim();
    const serviceID = dto.serviceID.trim();
    const variationCode = dto.variation_code?.trim() || '';
    const billersCode = dto.billersCode.trim();
    const customerType = dto.customerType?.trim().toLowerCase() || '';
    const idempotencyKey = `${userId}:${dto.idempotencyKey}`;
    const hmacSecret = process.env.JWT_SECRET;
    if (!hmacSecret) {
      throw new ServiceUnavailableException(
        'Bill payment security configuration is incomplete.',
      );
    }
    // Bind the idempotency key to every value that can change the
    // fulfilment destination or product, while keeping raw customer data
    // out of the transaction row. The HMAC is internal-only and never
    // returned in customer or admin receipt payloads.
    const requestFingerprint = JSON.stringify({
      identifier,
      serviceID,
      variationCode: variationCode || null,
      billersCode,
      amount: Number(dto.amount),
      phone: dto.phone?.trim() || null,
      customerType: customerType || null,
    });
    const customerIdentifierHash = createHmac('sha256', hmacSecret)
      .update(requestFingerprint)
      .digest('hex');
    const existing = await this.prisma.transaction.findFirst({
      where: { userId, idempotencyKey },
    });
    if (existing) {
      const maskedIdentifier = `••••${billersCode.slice(-4)}`;
      if (
        existing.providerIdentifier !== dto.identifier ||
        existing.providerServiceId !== serviceID ||
        existing.providerVariationCode !== (variationCode || null) ||
        existing.customerIdentifier !== maskedIdentifier ||
        existing.customerIdentifierHash !== customerIdentifierHash ||
        Math.abs(Number(existing.amount) - Number(dto.amount)) > 0.001
      ) {
        throw new BadRequestException(
          'This idempotency key was already used for a different bill purchase.',
        );
      }
      return this.receipt(existing);
    }

    const { amount, productName } = await this.resolveProductPrice(
      identifier,
      serviceID,
      variationCode || undefined,
      dto.amount,
    );
    await this.verifyRequiredCustomer(dto);
    const requestId = this.vtpass.createRequestId();
    let reserved: any;
    try {
      reserved = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({
          where: { id: userId },
        });
        if (!user) throw new NotFoundException('User not found.');
        if (!String(dto.phone || user.phone || '').trim()) {
          throw new BadRequestException(
            'Add a valid phone number before purchasing this service.',
          );
        }
        if (user.isFrozen) {
          throw new ForbiddenException(
            'Your account is currently restricted. Please contact support.',
          );
        }
        if (!(await bcrypt.compare(dto.pin, user.pin))) {
          throw new UnauthorizedException('Incorrect PIN.');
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
            category:
              identifier === 'airtime'
                ? 'airtime'
                : identifier === 'data'
                  ? 'data'
                  : 'bill_payment',
            title: productName,
            subtitle: `Account ending ${billersCode.slice(-4)}`,
            amount,
            status: 'pending',
            reference: `VTP-${requestId}`,
            idempotencyKey,
            providerRequestId: requestId,
            providerStatus: 'initiated',
            providerIdentifier: dto.identifier,
            providerServiceId: serviceID,
            providerVariationCode: variationCode || null,
            customerIdentifier: `••••${billersCode.slice(-4)}`,
            customerIdentifierHash,
          },
        });

        const walletAccount = await this.ledger.getOrCreateCustomerAccount(
          LedgerAccountType.CUSTOMER_WALLET,
          userId,
          tx,
        );
        const billerClearing = await this.ledger.getOrCreateSystemAccount(
          LedgerAccountType.SYSTEM_BILLER_CLEARING,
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
              accountId: billerClearing.id,
              direction: LedgerDirection.CREDIT,
              amount,
            },
          ],
          {
            transactionId: transaction.id,
            memo: `VTpass reservation: ${serviceID}/${variationCode}`,
          },
        );
        return { transaction, user };
      });
    } catch (error: any) {
      if (error?.code === 'P2002') {
        const replay = await this.prisma.transaction.findFirst({
          where: { userId, idempotencyKey },
        });
        if (replay) {
          const maskedIdentifier = `••••${billersCode.slice(-4)}`;
          if (
            replay.providerIdentifier !== dto.identifier ||
            replay.providerServiceId !== serviceID ||
            replay.providerVariationCode !== (variationCode || null) ||
            replay.customerIdentifier !== maskedIdentifier ||
            replay.customerIdentifierHash !== customerIdentifierHash ||
            Math.abs(Number(replay.amount) - Number(dto.amount)) > 0.001
          ) {
            throw new BadRequestException(
              'This idempotency key was already used for a different bill purchase.',
            );
          }
          return this.receipt(replay);
        }
      }
      throw error;
    }

    // Once a request ID has been reserved, never issue another /pay for it.
    // A timeout or network error is an unknown outcome and remains pending.
    let providerResponse: any;
    try {
      providerResponse = await this.vtpass.purchase({
        request_id: requestId,
        serviceID,
        billersCode,
        ...(variationCode ? { variation_code: variationCode } : {}),
        amount,
        phone: dto.phone?.trim() || String(reserved.user.phone || '').trim(),
        ...(customerType ? { type: customerType } : {}),
      });
    } catch {
      this.logger.warn(
        `VTpass purchase outcome uncertain for ${requestId}; transaction left pending for requery.`,
      );
      await this.prisma.transaction.updateMany({
        where: { id: reserved.transaction.id, status: 'pending' },
        data: {
          providerStatus: 'purchase_response_unknown',
          providerLastCheckedAt: new Date(),
        },
      });
      const current = await this.prisma.transaction.findUnique({
        where: { id: reserved.transaction.id },
      });
      return {
        ...this.receipt(current),
        message:
          'Payment is processing. Check the transaction status; do not submit a new purchase.',
      };
    }

    await this.applyProviderOutcome(reserved.transaction.id, providerResponse);
    const current = await this.prisma.transaction.findUnique({
      where: { id: reserved.transaction.id },
    });
    return this.receipt(current);
  }

  private receipt(transaction: any) {
    if (!transaction) return null;
    return {
      success: transaction.status === 'completed',
      transactionId: transaction.id,
      reference: transaction.reference,
      requestId: transaction.providerRequestId,
      providerRequestId: transaction.providerRequestId,
      status: transaction.status,
      category: transaction.category,
      providerStatus: transaction.providerStatus,
      amount: Number(transaction.amount),
      product: transaction.title,
      serviceProvider: transaction.providerServiceId,
      serviceId: transaction.providerServiceId,
      serviceIdentifier: transaction.providerIdentifier,
      variationCode: transaction.providerVariationCode,
      customer: transaction.customerIdentifier,
      providerTransactionId: transaction.providerTransactionId,
      purchasedCode: transaction.purchasedCode,
      providerLastCheckedAt: transaction.providerLastCheckedAt,
      createdAt: transaction.createdAt,
      message:
        transaction.status === 'pending'
          ? 'Payment is processing. We are checking the provider status.'
          : transaction.status === 'failed'
            ? 'The provider confirmed that this payment failed. Your wallet has been refunded.'
            : 'Payment completed successfully.',
    };
  }

  private async applyProviderOutcome(transactionId: string, payload: any) {
    const state = this.responseState(payload);
    const providerStatus = String(
      payload?.content?.transactions?.status ??
        payload?.transactions?.status ??
        payload?.code ??
        'unknown',
    ).slice(0, 64);
    const providerTransactionId = payload?.content?.transactions?.transactionId
      ? String(payload.content.transactions.transactionId).slice(0, 128)
      : null;
    const purchasedCodeValue =
      payload?.purchased_code ||
      payload?.token ||
      payload?.mainToken ||
      payload?.main_token;
    const purchasedCode = purchasedCodeValue
      ? String(purchasedCodeValue).slice(0, 512)
      : null;

    if (state === 'pending') {
      await this.prisma.transaction.updateMany({
        where: { id: transactionId, status: 'pending' },
        data: { providerStatus, providerLastCheckedAt: new Date() },
      });
      return;
    }
    if (state === 'completed') {
      await this.prisma.transaction.updateMany({
        where: { id: transactionId, status: 'pending' },
        data: {
          status: 'completed',
          providerStatus,
          providerTransactionId,
          purchasedCode,
          providerLastCheckedAt: new Date(),
        },
      });
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      // Select only fields needed for the VTpass reversal. This worker may
      // run while a newer additive Paystack migration is still unapplied on
      // a shared test database; selecting the whole Prisma model would make
      // this query fail on unrelated, not-yet-created columns.
      const original = await tx.transaction.findUnique({
        where: { id: transactionId },
        select: {
          id: true,
          userId: true,
          amount: true,
          status: true,
          reference: true,
          providerRequestId: true,
        },
      });
      if (!original || original.status !== 'pending') return;
      const claimed = await tx.transaction.updateMany({
        where: { id: transactionId, status: 'pending' },
        data: {
          status: 'failed',
          providerStatus,
          providerLastCheckedAt: new Date(),
        },
      });
      if (claimed.count !== 1) return;

      const wallet = await tx.wallet.updateMany({
        where: { userId: original.userId },
        data: { balance: { increment: Number(original.amount) } },
      });
      if (wallet.count !== 1)
        throw new Error('Wallet missing during VTpass reversal.');

      const reversal = await tx.transaction.create({
        data: {
          userId: original.userId,
          type: 'credit',
          category: 'bill_reversal',
          title: 'Bill payment reversal',
          subtitle: original.reference,
          amount: original.amount,
          status: 'completed',
          reference: `VTP-REV-${original.providerRequestId}`,
          reversedTransactionId: original.id,
          reversalReason: `VTpass confirmed failure (${providerStatus})`,
        },
      });
      await this.ledger.reverseJournal(
        tx,
        original.id,
        reversal.id,
        `VTpass confirmed failure — reverse ${original.reference}`,
      );
    });
  }

  async getTransactionByIdempotencyKey(userId: string, key: string) {
    const normalizedKey = String(key || '').trim();
    if (!/^[A-Za-z0-9._:-]{16,80}$/.test(normalizedKey)) {
      throw new BadRequestException('Invalid bill purchase reference.');
    }
    const transaction = await this.prisma.transaction.findFirst({
      where: {
        userId,
        idempotencyKey: `${userId}:${normalizedKey}`,
        providerRequestId: { not: null },
      },
      select: { id: true },
    });
    if (!transaction) {
      throw new NotFoundException('Bill transaction not found.');
    }
    return this.getTransaction(userId, transaction.id);
  }

  async getTransaction(userId: string, transactionId: string) {
    const transaction = await this.prisma.transaction.findFirst({
      where: { id: transactionId, userId, providerRequestId: { not: null } },
    });
    if (!transaction)
      throw new NotFoundException('Bill transaction not found.');

    // A customer opening a pending receipt can request a fresh status check.
    // Rate-limit this per transaction using the same checkpoint as the cron
    // worker; requery is read-only and never sends a second purchase.
    const shouldRequery =
      transaction.status === 'pending' &&
      (!transaction.providerLastCheckedAt ||
        transaction.providerLastCheckedAt.getTime() < Date.now() - 30_000);
    if (shouldRequery) {
      try {
        const response = await this.vtpass.requery(
          transaction.providerRequestId,
        );
        await this.applyProviderOutcome(transaction.id, response);
      } catch {
        await this.prisma.transaction.updateMany({
          where: { id: transaction.id, status: 'pending' },
          data: {
            providerStatus: 'requery_unavailable',
            providerLastCheckedAt: new Date(),
          },
        });
      }
    }
    const current = await this.prisma.transaction.findUnique({
      where: { id: transaction.id },
    });
    return this.receipt(current);
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async reconcilePending() {
    if (!shouldRunScheduledJobs()) {
      this.logger.debug(
        'VTpass pending-transaction scheduler disabled outside production.',
      );
      return;
    }
    const staleBefore = new Date(Date.now() - 30_000);
    const pending = await this.prisma.transaction.findMany({
      // Keep the scheduler independent of unrelated optional Transaction
      // columns added by other feature migrations.
      select: {
        id: true,
        providerRequestId: true,
      },
      where: {
        category: { in: ['bill_payment', 'airtime', 'data'] },
        status: 'pending',
        providerRequestId: { not: null },
        createdAt: { lt: staleBefore },
        OR: [
          { providerLastCheckedAt: null },
          { providerLastCheckedAt: { lt: staleBefore } },
        ],
      },
      orderBy: [
        { providerLastCheckedAt: { sort: 'asc', nulls: 'first' } },
        { createdAt: 'asc' },
      ],
      take: 50,
    });
    for (const transaction of pending) {
      try {
        const response = await this.vtpass.requery(
          transaction.providerRequestId,
        );
        await this.applyProviderOutcome(transaction.id, response);
      } catch {
        this.logger.warn(
          `VTpass requery failed for transaction ${transaction.id}; it remains pending.`,
        );
        await this.prisma.transaction.updateMany({
          where: { id: transaction.id, status: 'pending' },
          data: {
            providerStatus: 'requery_unavailable',
            providerLastCheckedAt: new Date(),
          },
        });
      }
    }
  }
}
