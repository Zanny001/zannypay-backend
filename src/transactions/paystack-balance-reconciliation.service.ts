import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { shouldRunScheduledJobs } from '../common/scheduled-jobs.util';
import { TransactionsService } from './transactions.service';

type PaystackBalanceLedgerRow = {
  id: number;
  currency: string;
  difference: number;
  balance: number;
  reason?: string | null;
  model_responsible?: string | null;
  model_row?: number | string | null;
  createdAt: string;
  updatedAt?: string;
};

@Injectable()
export class PaystackBalanceReconciliationService {
  private readonly logger = new Logger(
    PaystackBalanceReconciliationService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly transactions: TransactionsService,
  ) {}

  // Recheck old local funding intents against Paystack's authenticated
  // transaction-verification endpoint. This is intentionally opt-in through
  // its own flag, separate from balance-ledger importing. It never creates
  // funding instructions and never marks a non-success provider response
  // failed or changes a wallet balance.
  @Cron('0 */15 * * * *')
  async reconcilePendingFundingTransactions() {
    const paystackSecret = process.env.PAYSTACK_SECRET_KEY;
    if (
      !shouldRunScheduledJobs() ||
      process.env.PAYSTACK_FUNDING_RECONCILIATION_ENABLED !== 'true' ||
      !paystackSecret?.startsWith('sk_live_')
    ) {
      return;
    }

    const now = Date.now();
    const createdBefore = new Date(now - 10 * 60 * 1000);
    const checkedBefore = new Date(now - 60 * 60 * 1000);
    const pending = await this.prisma.transaction.findMany({
      where: {
        category: 'funding',
        type: 'credit',
        status: 'pending',
        createdAt: { lt: createdBefore },
        OR: [
          { providerLastCheckedAt: null },
          { providerLastCheckedAt: { lt: checkedBefore } },
        ],
      },
      select: { reference: true },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });

    let checked = 0;
    for (const transaction of pending) {
      try {
        await this.transactions.reconcilePendingFunding(transaction.reference);
        checked += 1;
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Unknown verification error';
        // Back off failed lookups for one hour so a provider outage cannot
        // pin the first page of 50 pending references indefinitely.
        try {
          await this.prisma.transaction.updateMany({
            where: {
              reference: transaction.reference,
              category: 'funding',
              type: 'credit',
              status: 'pending',
            },
            data: {
              providerStatus: 'verification_error',
              providerLastCheckedAt: new Date(),
            },
          });
        } catch (recordError) {
          const recordMessage =
            recordError instanceof Error
              ? recordError.message
              : 'Unknown metadata update error';
          this.logger.error(
            `Could not record Paystack funding recheck failure for ${transaction.reference}: ${recordMessage}`,
          );
        }
        this.logger.warn(
          `Paystack funding recheck failed for ${transaction.reference}: ${message}`,
        );
      }
    }
    this.logger.log(
      `Paystack pending-funding recheck complete: ${checked}/${pending.length} references checked.`,
    );
  }

  // Import-only reconciliation. It never creates ledger journals or changes
  // customer balances; unmatched provider deductions require finance review.
  @Cron('0 15 * * * *')
  async reconcileRecentBalanceLedger() {
    if (!shouldRunScheduledJobs()) return;
    if (
      process.env.PAYSTACK_BALANCE_RECONCILIATION_ENABLED !== 'true' ||
      !process.env.PAYSTACK_SECRET_KEY
    ) {
      return;
    }

    const to = new Date();
    const from = new Date(to.getTime() - 7 * 24 * 60 * 60 * 1000);
    const fromDate = from.toISOString().slice(0, 10);
    const toDate = to.toISOString().slice(0, 10);
    const perPage = 100;
    const maxPages = 100;
    let imported = 0;
    let unmatched = 0;

    for (let page = 1; page <= maxPages; page++) {
      const url = new URL('https://api.paystack.co/balance/ledger');
      url.searchParams.set('page', String(page));
      url.searchParams.set('perPage', String(perPage));
      url.searchParams.set('from', fromDate);
      url.searchParams.set('to', toDate);

      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` },
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) {
        throw new Error(
          `Paystack balance ledger returned HTTP ${response.status}`,
        );
      }
      const payload = await response.json();
      if (!payload?.status || !Array.isArray(payload.data) || !payload.meta) {
        throw new Error(
          'Paystack returned an invalid balance-ledger response.',
        );
      }

      const rows = payload.data as PaystackBalanceLedgerRow[];
      // Paystack records the transfer principal and may record its transfer
      // charge/stamp-duty as separate balance-ledger movements. Match all
      // recognized transfer-linked model rows to the same provider transfer
      // ID; never treat a fee or stamp-duty row as a customer wallet journal.
      const transferRows = rows.filter(
        (row) =>
          ['Transfer', 'TransferFee', 'StampDuty'].includes(
            String(row.model_responsible || ''),
          ) && row.model_row != null,
      );
      const fundingRows = rows.filter(
        (row) =>
          row.model_responsible === 'Transaction' && row.model_row != null,
      );
      const transferIds = [
        ...new Set(transferRows.map((row) => String(row.model_row))),
      ];
      const fundingTransactionIds = [
        ...new Set(fundingRows.map((row) => String(row.model_row))),
      ];
      const transactionLookup = [
        ...(transferIds.length
          ? [{ providerTransferId: { in: transferIds } }]
          : []),
        ...(fundingTransactionIds.length
          ? [
              {
                providerTransactionId: { in: fundingTransactionIds },
                category: 'funding',
                type: 'credit',
              },
            ]
          : []),
      ];
      const transactions = transactionLookup.length
        ? await this.prisma.transaction.findMany({
            where: { OR: transactionLookup },
            select: {
              id: true,
              providerTransferId: true,
              providerTransactionId: true,
            },
          })
        : [];
      const transactionByProviderTransferId = new Map(
        transactions
          .filter((transaction) => transaction.providerTransferId)
          .map((transaction) => [
            transaction.providerTransferId,
            transaction.id,
          ]),
      );
      const transactionByProviderTransactionId = new Map(
        transactions
          .filter((transaction) => transaction.providerTransactionId)
          .map((transaction) => [
            transaction.providerTransactionId,
            transaction.id,
          ]),
      );

      const records = rows.map((row) => {
        if (
          !Number.isSafeInteger(row.id) ||
          !Number.isSafeInteger(row.difference) ||
          !Number.isSafeInteger(row.balance) ||
          !row.currency ||
          !row.createdAt ||
          Number.isNaN(Date.parse(row.createdAt))
        ) {
          throw new Error(
            'Paystack balance ledger contains a malformed entry.',
          );
        }
        const modelRow = row.model_row == null ? null : String(row.model_row);
        const recognizedTransferModel = [
          'Transfer',
          'TransferFee',
          'StampDuty',
        ].includes(String(row.model_responsible || ''));
        const recognizedFundingModel =
          row.model_responsible === 'Transaction';
        const matchedTransactionId = !modelRow
          ? null
          : recognizedFundingModel
            ? transactionByProviderTransactionId.get(modelRow) || null
            : recognizedTransferModel
              ? transactionByProviderTransferId.get(modelRow) || null
              : null;
        const reason = row.reason || null;
        const reconciliationStatus = !matchedTransactionId
          ? 'unmatched'
          : recognizedFundingModel
            ? 'matched_funding'
            : row.model_responsible === 'StampDuty' ||
                /stamp\s*duty/i.test(reason || '')
              ? 'matched_stamp_duty'
              : row.model_responsible === 'TransferFee' ||
                  /transfer\s*fee/i.test(reason || '')
                ? 'matched_transfer_fee'
                : 'matched_transfer';
        return {
          providerEntryId: String(row.id),
          modelResponsible: row.model_responsible || null,
          modelRow,
          currency: row.currency,
          differenceKobo: BigInt(row.difference),
          balanceKobo: BigInt(row.balance),
          reason,
          providerCreatedAt: new Date(row.createdAt),
          matchedTransactionId,
          reconciliationStatus,
          raw: {
            id: row.id,
            currency: row.currency,
            difference: row.difference,
            balance: row.balance,
            reason: row.reason ?? null,
            model_responsible: row.model_responsible ?? null,
            model_row: modelRow,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt ?? null,
          },
        };
      });

      if (records.length) {
        await this.prisma.paystackBalanceLedgerEntry.createMany({
          data: records,
          skipDuplicates: true,
        });
        // Re-evaluate existing rows on every overlapping run. A payout's
        // provider transfer ID may arrive after its first ledger import.
        for (const record of records) {
          if (record.matchedTransactionId) {
            await this.prisma.paystackBalanceLedgerEntry.updateMany({
              where: { providerEntryId: record.providerEntryId },
              data: {
                matchedTransactionId: record.matchedTransactionId,
                reconciliationStatus: record.reconciliationStatus,
              },
            });
          }
        }
        imported += records.length;
        unmatched += records.filter(
          (record) => record.reconciliationStatus === 'unmatched',
        ).length;
      }

      const pageCount = Number(payload.meta.pageCount);
      if (!Number.isInteger(pageCount) || pageCount < 0) {
        throw new Error(
          'Paystack balance-ledger pagination metadata is invalid.',
        );
      }
      if (page >= pageCount || rows.length === 0) break;
      if (page === maxPages && pageCount > maxPages) {
        throw new Error(
          'Paystack balance ledger exceeded the safe 100-page reconciliation limit.',
        );
      }
    }

    this.logger.log(
      `Paystack balance-ledger import complete: ${imported} rows scanned, ${unmatched} unmatched (including non-transfer movements). Transfer fees and stamp duty are classified for finance review; no accounting adjustments were posted.`,
    );
  }
}
