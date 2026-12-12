import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Req,
  Res,
  UseGuards,
  Query,
  NotFoundException,
} from '@nestjs/common';
import type { Response } from 'express';
import { TransactionsService } from './transactions.service';
import { PaystackTransfersService } from './paystack-transfers.service';
import { MonnifyClient } from './monnify.client';
import { MonnifyTransfersService } from './monnify-transfers.service';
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

const RECEIPT_VERIFICATION_PAGE =
  "<!doctype html>\n<html lang=\"en\">\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n  <meta name=\"robots\" content=\"noindex,nofollow\">\n  <meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'\">\n  <title>ZannyPay receipt verification</title>\n  <style>\n    * { box-sizing: border-box; }\n    body { margin: 0; min-height: 100vh; background: #06194A; color: #F4F9FF; font-family: Arial, sans-serif; display: flex; align-items: center; justify-content: center; padding: 24px; }\n    main { width: 100%; max-width: 440px; background: #0B1D33; border: 1px solid #1B3B57; border-radius: 24px; padding: 28px; }\n    .brand { display: flex; align-items: center; gap: 12px; margin-bottom: 28px; }\n    .mark { width: 42px; height: 42px; border-radius: 13px; background: #22B8E6; color: #06194A; display: grid; place-items: center; font-size: 23px; font-weight: 900; }\n    .brand-name { font-size: 17px; font-weight: 800; }\n    .eyebrow { font-size: 9px; letter-spacing: 2px; color: #8FB8D8; margin-top: 4px; }\n    .summary { border: 1px solid #22B8E6; border-radius: 20px; padding: 20px; text-align: center; }\n    .summary-label { font-size: 11px; color: #B8D9F5; }\n    .amount { font-size: 30px; font-weight: 900; margin-top: 10px; }\n    .status { display: inline-block; margin-top: 14px; padding: 7px 14px; border-radius: 20px; font-size: 12px; font-weight: 800; background: #22B8E622; color: #22B8E6; }\n    .row { display: flex; justify-content: space-between; gap: 14px; padding: 13px 0; border-bottom: 1px solid #1B3B57; }\n    .row:last-child { border: 0; }\n    .label { color: #9AAEC4; font-size: 12px; }\n    .value { font-size: 12px; font-weight: 700; text-align: right; overflow-wrap: anywhere; }\n    .disclaimer { color: #8FB8D8; font-size: 11px; line-height: 1.6; text-align: center; margin: 22px 0 0; }\n    .message { color: #B8D9F5; font-size: 13px; line-height: 1.6; text-align: center; margin: 20px 0 0; }\n    [hidden] { display: none !important; }\n  </style>\n</head>\n<body>\n  <main>\n    <div class=\"brand\"><div class=\"mark\">Z</div><div><div class=\"brand-name\">ZannyPay</div><div class=\"eyebrow\">SECURE RECEIPT CHECK</div></div></div>\n    <section id=\"receipt\" hidden>\n      <div class=\"summary\">\n        <div class=\"summary-label\">VERIFIED TRANSACTION</div>\n        <div id=\"amount\" class=\"amount\"></div>\n        <div id=\"status\" class=\"status\"></div>\n      </div>\n      <div style=\"padding-top:20px\">\n        <div class=\"row\"><span class=\"label\">Transaction type</span><strong id=\"type\" class=\"value\"></strong></div>\n        <div class=\"row\"><span class=\"label\">Reference</span><strong id=\"reference\" class=\"value\"></strong></div>\n        <div class=\"row\"><span class=\"label\">Transaction date</span><strong id=\"date\" class=\"value\"></strong></div>\n      </div>\n      <p class=\"disclaimer\">This page verifies the transaction status currently recorded by ZannyPay. It does not expose account numbers, payer identity or recipient contact details.</p>\n    </section>\n    <p id=\"message\" class=\"message\">Checking this receipt securely…</p>\n  </main>\n  <script>\n    (async function () {\n      const token = window.location.hash.slice(1);\n      window.history.replaceState(null, '', window.location.pathname);\n      const message = document.getElementById('message');\n      const receiptView = document.getElementById('receipt');\n      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {\n        message.textContent = 'This verification link is invalid, expired or revoked.';\n        return;\n      }\n      try {\n        const response = await fetch(window.location.pathname + '/verify', {\n          method: 'POST',\n          headers: { 'Content-Type': 'application/json' },\n          credentials: 'omit',\n          cache: 'no-store',\n          body: JSON.stringify({ token: token })\n        });\n        if (!response.ok) throw new Error('unavailable');\n        const receipt = await response.json();\n        const labels = { completed: 'Completed', pending: 'Pending', failed: 'Failed', reversed: 'Reversed', refunded: 'Refunded' };\n        const colors = { completed: '#22B8E6', pending: '#E6B85C', failed: '#E07878', reversed: '#E6B85C', refunded: '#22B8E6' };\n        const status = labels[receipt.status] || 'Pending';\n        document.getElementById('amount').textContent = new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN', minimumFractionDigits: 2 }).format(Number(receipt.amount));\n        document.getElementById('status').textContent = status;\n        document.getElementById('status').style.color = colors[receipt.status] || '#B8D9F5';\n        document.getElementById('status').style.backgroundColor = (colors[receipt.status] || '#B8D9F5') + '22';\n        document.getElementById('type').textContent = String(receipt.transactionType || 'ZannyPay transaction');\n        document.getElementById('reference').textContent = String(receipt.reference || '');\n        document.getElementById('date').textContent = new Date(receipt.createdAt).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' });\n        receiptView.hidden = false;\n        message.hidden = true;\n      } catch (_) {\n        message.textContent = 'This verification link is invalid, expired or revoked. Open the original receipt in ZannyPay to request a fresh code.';\n      }\n    })();\n  </script>\n</body>\n</html>";

// Changed from 'transactions' to 'wallet' to match frontend WalletContext
@Controller('wallet')
export class TransactionsController {
  constructor(
    private readonly transactionsService: TransactionsService,
    private readonly vtpassClient: VtpassClient,
    private readonly vtpassPayments: VtpassPaymentsService,
    private readonly paystackTransfers: PaystackTransfersService,
    private readonly monnifyClient: MonnifyClient,
    private readonly monnifyTransfers: MonnifyTransfersService,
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

  // Monnify's catalogue and name-enquiry routes are read-only. They do not
  // reserve wallet funds or initiate a payout; Paystack remains the active
  // transfer provider until the separately reviewed Monnify payout lifecycle
  // is complete and explicitly selected.
  @UseGuards(JwtAuthGuard)
  @Get('monnify/banks')
  async listMonnifyBanks() {
    return this.monnifyClient.listBanks();
  }

  @UseGuards(JwtAuthGuard)
  @Get('monnify/resolve-bank-account')
  async resolveMonnifyBankAccount(
    @Query('accountNumber') accountNumber: string,
    @Query('bankCode') bankCode: string,
  ) {
    return this.monnifyClient.resolveBankAccount(
      String(accountNumber || '').trim(),
      String(bankCode || '').trim(),
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get('banks')
  async listBanks() {
    if (process.env.MONNIFY_TRANSFER_ROUTING_ENABLED === 'true') {
      return this.monnifyClient.listBanks();
    }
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
    if (process.env.MONNIFY_TRANSFER_ROUTING_ENABLED === 'true') {
      return this.monnifyClient.resolveBankAccount(
        String(accountNumber || '').trim(),
        String(bankCode || '').trim(),
      );
    }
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
      if (process.env.MONNIFY_TRANSFER_ROUTING_ENABLED === 'true') {
        return this.monnifyTransfers.transfer(userId, transferDto);
      }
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
    try {
      return await this.monnifyTransfers.verifyByIdempotencyKey(userId, key);
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
      return this.paystackTransfers.verifyByIdempotencyKey(userId, key);
    }
  }

  @UseGuards(JwtAuthGuard)
  @Get('transfer-status/:reference')
  async getTransferStatus(@Req() req, @Param('reference') reference: string) {
    const userId = req.user.sub || req.user.userId;
    if (reference.startsWith('zp-mny-')) {
      return this.monnifyTransfers.verify(userId, reference);
    }
    return this.paystackTransfers.verify(userId, reference);
  }

  @UseGuards(JwtAuthGuard)
  @Post('receipt-verifications')
  async createReceiptVerification(
    @Req() req,
    @Body('transactionId') transactionId: string,
  ) {
    const userId = req.user.sub || req.user.userId;
    return this.receiptVerification.issue(userId, transactionId);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('receipt-verifications/:id')
  async revokeReceiptVerification(@Req() req, @Param('id') id: string) {
    const userId = req.user.sub || req.user.userId;
    return this.receiptVerification.revoke(userId, id);
  }

  // Public scan page. The bearer token is carried only in the URL fragment,
  // which browsers do not send to the server or include in HTTP referrers.
  @Get('receipt-verifications')
  async receiptVerificationPage(@Res() res: Response) {
    return res
      .set({
        'Cache-Control': 'no-store, max-age=0',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'X-Robots-Tag': 'noindex, nofollow',
      })
      .status(200)
      .type('html')
      .send(RECEIPT_VERIFICATION_PAGE);
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('receipt-verifications/verify')
  async verifyReceiptToken(@Body('token') token: string) {
    return this.receiptVerification.verify(token);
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
