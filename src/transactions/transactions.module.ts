import { Module } from '@nestjs/common';
import { TransactionsController } from './transactions.controller';
import { PaystackWebhookController } from './paystack-webhook.controller';
import { TransactionsService } from './transactions.service';
import { FraudModule } from '../fraud/fraud.module';
import { BeneficiariesModule } from '../beneficiaries/beneficiaries.module';
import { VtpassClient } from './vtpass.client';
import { VtpassPaymentsService } from './vtpass-payments.service';
import { PaystackTransfersService } from './paystack-transfers.service';
import { PaystackBalanceReconciliationService } from './paystack-balance-reconciliation.service';
import { ReceiptVerificationService } from './receipt-verification.service';
import { PartnerPayoutsModule } from '../partner-payouts/partner-payouts.module';
import { MonnifyClient } from './monnify.client';
import { MonnifyTransfersService } from './monnify-transfers.service';
import { MonnifyWebhookController } from './monnify-webhook.controller';

@Module({
  imports: [FraudModule, BeneficiariesModule, PartnerPayoutsModule],
  controllers: [
    TransactionsController,
    PaystackWebhookController,
    MonnifyWebhookController,
  ],
  providers: [
    TransactionsService,
    VtpassClient,
    VtpassPaymentsService,
    PaystackTransfersService,
    PaystackBalanceReconciliationService,
    ReceiptVerificationService,
    MonnifyClient,
    MonnifyTransfersService,
  ],
  exports: [PaystackTransfersService, MonnifyClient, MonnifyTransfersService],
})
export class TransactionsModule {}
