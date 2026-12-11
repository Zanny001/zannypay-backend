import {
  Controller,
  Get,
  Post,
  Delete,
  NotFoundException,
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
import { Throttle } from '@nestjs/throttler';
import { ReceiptVerificationService } from './receipt-verification.service';

const RECEIPT_HTML_ESCAPE: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const escapeReceiptHtml = (value: string | number) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => RECEIPT_HTML_ESCAPE[char] || char);

// Changed from 'transactions' to 'wallet' to match frontend WalletContext
@Controller('wallet')
export class TransactionsController {
  constructor(
    private readonly transactionsService: TransactionsService,
    private readonly vtpassClient: VtpassClient,
    private readonly vtpassPayments: VtpassPaymentsService,
    private readonly paystackTransfers: PaystackTransfersService,
    private readonly receiptVerification: ReceiptVerificationService,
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
  @Post('receipt-verifications')
  async createReceiptVerification(@Req() req, @Body('transactionId') transactionId: string) {
    const userId = req.user.sub || req.user.userId;
    return this.receiptVerification.issue(userId, transactionId);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('receipt-verifications/:id')
  async revokeReceiptVerification(@Req() req, @Param('id') id: string) {
    const userId = req.user.sub || req.user.userId;
    return this.receiptVerification.revoke(userId, id);
  }

  // Public scan target. The 256-bit opaque token is hashed at rest, expires,
  // can be revoked by the owner, and resolves only a minimal receipt summary.
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Get('receipt-verifications/:token')
  async verifyReceipt(@Param('token') token: string, @Res() res: Response) {
    try {
      const receipt = await this.receiptVerification.verify(token);
      const labels: Record<string, string> = {
        completed: 'Completed',
        pending: 'Pending',
        failed: 'Failed',
        reversed: 'Reversed',
        refunded: 'Refunded',
      };
      const colors: Record<string, string> = {
        completed: '#22B8E6',
        pending: '#E6B85C',
        failed: '#E07878',
        reversed: '#E6B85C',
        refunded: '#22B8E6',
      };
      const amount = new Intl.NumberFormat('en-NG', {
        style: 'currency',
        currency: 'NGN',
        minimumFractionDigits: 2,
      }).format(receipt.amount);
      const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>ZannyPay receipt verification</title>
</head>
<body style="margin:0;min-height:100vh;background:#06194A;color:#F4F9FF;font-family:Arial,sans-serif;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box">
  <main style="width:100%;max-width:440px;background:#0B1D33;border:1px solid #1B3B57;border-radius:24px;padding:28px;box-sizing:border-box">
    <div style="display:flex;align-items:center;gap:12px;margin-bottom:28px">
      <div style="width:42px;height:42px;border-radius:13px;background:#22B8E6;color:#06194A;display:flex;align-items:center;justify-content:center;font-size:23px;font-weight:900">Z</div>
      <div><div style="font-size:17px;font-weight:800">ZannyPay</div><div style="font-size:9px;letter-spacing:2px;color:#8FB8D8;margin-top:4px">SECURE RECEIPT CHECK</div></div>
    </div>
    <div style="border:1px solid ${colors[receipt.status]};border-radius:20px;padding:20px;text-align:center">
      <div style="font-size:11px;color:#B8D9F5">VERIFIED TRANSACTION</div>
      <div style="font-size:30px;font-weight:900;margin-top:10px">${amount}</div>
      <div style="display:inline-block;margin-top:14px;padding:7px 14px;border-radius:20px;background:${colors[receipt.status]}22;color:${colors[receipt.status]};font-size:12px;font-weight:800">${labels[receipt.status]}</div>
    </div>
    <div style="padding-top:20px">
      <div style="display:flex;justify-content:space-between;gap:14px;padding:13px 0;border-bottom:1px solid #1B3B57"><span style="color:#9AAEC4;font-size:12px">Transaction type</span><strong style="font-size:12px;text-align:right">${escapeReceiptHtml(receipt.transactionType)}</strong></div>
      <div style="display:flex;justify-content:space-between;gap:14px;padding:13px 0;border-bottom:1px solid #1B3B57"><span style="color:#9AAEC4;font-size:12px">Reference</span><strong style="font-size:12px;text-align:right;overflow-wrap:anywhere">${escapeReceiptHtml(receipt.reference)}</strong></div>
      <div style="display:flex;justify-content:space-between;gap:14px;padding:13px 0"><span style="color:#9AAEC4;font-size:12px">Transaction date</span><strong style="font-size:12px;text-align:right">${new Date(receipt.createdAt).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' })}</strong></div>
    </div>
    <p style="color:#8FB8D8;font-size:11px;line-height:1.6;text-align:center;margin:22px 0 0">This page verifies the transaction status currently recorded by ZannyPay. It does not expose account numbers, payer identity or recipient contact details.</p>
  </main>
</body>
</html>`;
      return res
        .set({
          'Cache-Control': 'no-store, max-age=0',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'X-Robots-Tag': 'noindex, nofollow',
        })
        .status(200)
        .type('html')
        .send(html);
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Receipt unavailable</title></head><body style="margin:0;min-height:100vh;background:#06194A;color:#F4F9FF;font-family:Arial,sans-serif;display:grid;place-items:center;padding:24px;box-sizing:border-box"><main style="max-width:420px;background:#0B1D33;border:1px solid #1B3B57;border-radius:20px;padding:28px;text-align:center"><div style="color:#22B8E6;font-size:13px;font-weight:800;letter-spacing:1px">ZANNYPAY</div><h1 style="font-size:21px">Receipt link unavailable</h1><p style="color:#B8D9F5;font-size:13px;line-height:1.6">This verification link may have expired or been revoked. Open the original receipt in ZannyPay to request a fresh verification code.</p></main></body></html>`;
      return res
        .set({
          'Cache-Control': 'no-store, max-age=0',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'X-Robots-Tag': 'noindex, nofollow',
        })
        .status(404)
        .type('html')
        .send(html);
    }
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
