import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Req,
  Res,
  UseGuards,
  Query,
} from '@nestjs/common';
import type { Response } from 'express';
import { TransactionsService } from './transactions.service';
import { PaystackTransfersService } from './paystack-transfers.service';
import { VtpassClient } from './vtpass.client';
import { VtpassCustomerVerifyDto } from './dto/vtpass-customer-verify.dto';
import { VtpassBillPurchaseDto } from './dto/vtpass-bill-purchase.dto';
import { VtpassPaymentsService } from './vtpass-payments.service';
import { TransferDto } from './dto/transfer.dto';
import { FundDto } from './dto/fund.dto';
import { BillDto } from './dto/bill.dto';
import { AirtimeDto } from './dto/airtime.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

// Changed from 'transactions' to 'wallet' to match frontend WalletContext
@Controller('wallet')
export class TransactionsController {
  constructor(
    private readonly transactionsService: TransactionsService,
    private readonly vtpassClient: VtpassClient,
    private readonly vtpassPayments: VtpassPaymentsService,
    private readonly paystackTransfers: PaystackTransfersService,
  ) {}

  // Read-only VTpass sandbox catalogue. This exposes provider-defined service
  // IDs and product variations to authenticated clients; it never initiates a charge.
  @UseGuards(JwtAuthGuard)
  @Get('bill-services')
  async listBillServices(@Query('identifier') identifier: string) {
    return this.vtpassClient.getServices(identifier || 'data');
  }

  @UseGuards(JwtAuthGuard)
  @Get('bill-services/:serviceId/variations')
  async listBillServiceVariations(@Param('serviceId') serviceId: string) {
    return this.vtpassClient.getServiceVariations(serviceId);
  }

  // Exposes only the purchase feature gate; no provider credentials or
  // environment details are returned to the authenticated mobile client.
  @UseGuards(JwtAuthGuard)
  @Get('bill-payment-status')
  getBillPaymentStatus() {
    const environment = (process.env.VTPASS_ENVIRONMENT || 'sandbox')
      .trim()
      .toLowerCase();
    return {
      enabled: this.vtpassClient.isPurchaseEnabled(),
      environment: environment === 'live' ? 'live' : 'sandbox',
    };
  }

  // Customer/account validation only; this does not debit a wallet or buy a product.
  @UseGuards(JwtAuthGuard)
  @Post('bill-verify')
  async verifyBillCustomer(@Body() payload: VtpassCustomerVerifyDto) {
    return this.vtpassClient.verifyCustomer({
      serviceID: payload.serviceID,
      billersCode: payload.billersCode.trim(),
      ...(payload.type ? { type: payload.type.trim() } : {}),
    });
  }

  // Wallet-backed bill purchases use the client's environment-specific release gates.
  // Sandbox is test-only and requires explicit non-production gates; live purchases
  // require the separately verified production gates.
  @UseGuards(JwtAuthGuard)
  @Post('bill-purchase')
  async purchaseBill(@Req() req, @Body() payload: VtpassBillPurchaseDto) {
    const userId = req.user.sub || req.user.userId;
    return this.vtpassPayments.purchase(userId, payload);
  }

  @UseGuards(JwtAuthGuard)
  @Get('bill-transactions/by-key/:key')
  async getBillTransactionByKey(@Req() req, @Param('key') key: string) {
    const userId = req.user.sub || req.user.userId;
    return this.vtpassPayments.getTransactionByIdempotencyKey(userId, key);
  }

  @UseGuards(JwtAuthGuard)
  @Get('bill-transactions/:id')
  async getBillTransaction(@Req() req, @Param('id') id: string) {
    const userId = req.user.sub || req.user.userId;
    return this.vtpassPayments.getTransaction(userId, id);
  }

  @UseGuards(JwtAuthGuard)
  @Get('banks')
  async listBanks() {
    return this.transactionsService.listPaystackBanks();
  }

  @UseGuards(JwtAuthGuard)
  @Get('bank-network-status')
  async getBankNetworkStatus() {
    return this.transactionsService.getPaystackBankNetworkStatus();
  }

  @UseGuards(JwtAuthGuard)
  @Get('resolve-bank-account')
  async resolveBankAccount(
    @Query('accountNumber') accountNumber: string,
    @Query('bankCode') bankCode: string,
  ) {
    return this.transactionsService.resolvePaystackBankAccount(
      accountNumber,
      bankCode,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post('transfer')
  async transferFunds(@Req() req, @Body() transferDto: TransferDto) {
    const userId = req.user.sub || req.user.userId;
    if (transferDto.bank && transferDto.bank !== 'ZannyPay') {
      return this.paystackTransfers.transfer(userId, transferDto);
    }
    return this.transactionsService.transferFunds(userId, transferDto);
  }

  @UseGuards(JwtAuthGuard)
  @Get('transfer-status/by-key/:key')
  async getTransferStatusByIdempotencyKey(
    @Req() req,
    @Param('key') key: string,
  ) {
    const userId = req.user.sub || req.user.userId;
    return this.paystackTransfers.verifyByIdempotencyKey(userId, key);
  }

  @UseGuards(JwtAuthGuard)
  @Get('transfer-status/:reference')
  async getTransferStatus(@Req() req, @Param('reference') reference: string) {
    const userId = req.user.sub || req.user.userId;
    return this.paystackTransfers.verify(userId, reference);
  }

  @UseGuards(JwtAuthGuard)
  @Post('fund')
  async fundWallet(@Req() req, @Body() fundDto: FundDto) {
    const userId = req.user.sub || req.user.userId;
    return this.transactionsService.fundWallet(userId, fundDto);
  }

  // Changed from 'bills' to 'billpay' to match frontend
  @UseGuards(JwtAuthGuard)
  @Post('billpay')
  async payBill(@Req() req, @Body() billDto: BillDto) {
    const userId = req.user.sub || req.user.userId;
    return this.transactionsService.payBill(userId, billDto);
  }

  // NEW: Airtime endpoint
  @UseGuards(JwtAuthGuard)
  @Post('airtime')
  async buyAirtime(@Req() req, @Body() airtimeDto: AirtimeDto) {
    const userId = req.user.sub || req.user.userId;
    return this.transactionsService.buyAirtime(userId, airtimeDto);
  }

  // Fallback confirmation path — Paystack webhooks can be slow, unconfigured
  // in dev/sandbox, or simply never reach an unpublished/local backend. The
  // frontend calls this right after the checkout browser session returns so
  // funding doesn't get stuck "Pending" waiting on a webhook that may never
  // arrive.
  @UseGuards(JwtAuthGuard)
  @Get('verify/:reference')
  async verifyFunding(@Req() req, @Param('reference') reference: string) {
    const userId = req.user.sub || req.user.userId;
    return this.transactionsService.verifyFunding(userId, reference);
  }

  // Serves the HTML success screen inside the mobile in-app browser/WebView
  // instructing the user to click the top-left "X" button to return to the app.
  @Get('payment-success')
  showPaymentSuccess(@Req() req, @Res() res: Response) {
    // Paystack's redirect is not proof of a successful charge. The app must
    // call the authenticated verify endpoint before displaying a success state.
    const rawReference = req.query?.reference;
    const reference = typeof rawReference === 'string' ? rawReference : '';
    const appReturnUrl = reference
      ? `zannypay://payment-complete?reference=${encodeURIComponent(reference)}`
      : 'zannypay://payment-complete';
    const safeReturnUrl = appReturnUrl
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;');
    const scriptReturnUrl = JSON.stringify(appReturnUrl);
    const html = `
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <meta name="robots" content="noindex,nofollow">
        <title>Return to ZannyPay</title>
      </head>
      <body style="display:flex;align-items:center;justify-content:center;min-height:100vh;font-family:Arial,sans-serif;text-align:center;background:#f4f6fb;padding:24px;margin:0;box-sizing:border-box;">
        <main style="background:#fff;padding:32px 24px;border-radius:20px;max-width:420px;width:100%;box-shadow:0 8px 32px rgba(20,35,70,.08);">
          <div style="font-size:42px;margin-bottom:12px;">🔐</div>
          <h1 style="color:#15213a;font-size:23px;margin:0 0 12px;">Return to ZannyPay</h1>
          <p style="font-size:15px;color:#596579;line-height:1.6;margin:0 0 24px;">Your checkout has ended. ZannyPay will securely verify the payment before updating your wallet. This page does not confirm that a payment succeeded.</p>
          <a href="${safeReturnUrl}" style="display:block;background:#2458d3;color:#fff;text-decoration:none;padding:15px;border-radius:12px;font-weight:700;">Return to app</a>
        </main>
        <script>setTimeout(function(){ window.location.href = ${scriptReturnUrl}; }, 700);</script>
      </body>
      </html>
    `;
    return res.status(200).type('html').send(html);
  }

  // NOTE: The actual Paystack webhook lives at POST /paystack/webhook
  // (see paystack-webhook.controller.ts), which verifies the HMAC
  // signature on every request. A second, unsigned webhook route used to
  // exist here at /wallet/paystack/webhook — it accepted a bare
  // {event: 'charge.success', data: {reference}} from anyone, with no auth
  // and no signature check, meaning any caller could mark any pending
  // transaction "completed" and get their wallet credited without ever
  // paying. It's been removed. If your Paystack Dashboard webhook URL was
  // pointed at /wallet/paystack/webhook, update it to /paystack/webhook.
}
