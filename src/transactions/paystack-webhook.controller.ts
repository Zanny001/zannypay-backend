import {
  BadRequestException,
  UnauthorizedException,
  Controller,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { TransactionsService } from './transactions.service';
import { PaystackTransfersService } from './paystack-transfers.service';
import { PartnerPayoutsService } from '../partner-payouts/partner-payouts.service';
import {
  verifyPaystackSignature,
  verifyPaystackSigningSecret,
} from './paystack-signature';

@Controller('paystack')
export class PaystackWebhookController {
  constructor(
    private readonly transactionsService: TransactionsService,
    private readonly paystackTransfers: PaystackTransfersService,
    private readonly partnerPayouts: PartnerPayoutsService,
  ) {}

  // Paystack calls this synchronously before processing a payout when Server
  // Approval is enabled in the Paystack Dashboard. Never perform slow provider
  // calls here: fail closed within Paystack's short callback deadline.
  // Paystack may call this for multiple concurrent payouts. Keep an IP-based
  // abuse ceiling, but do not let the general API limit (20/minute) reject
  // normal provider traffic. This remains bounded at 120 requests/minute/IP.
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Post('transfer-approval')
  async approveTransfer(@Req() req, @Res() res) {
    const result = await this.paystackTransfers.approveServerTransfer(
      req.body && typeof req.body === 'object' ? req.body : {},
    );
    return res.status(result.approved ? 200 : 400).json({});
  }

  @Post('webhook')
  async handleWebhook(@Req() req, @Res() res) {
    const rawBody: unknown = req.rawBody;
    if (!Buffer.isBuffer(rawBody)) {
      throw new BadRequestException('Raw webhook payload is unavailable.');
    }

    const signingHeader = req.headers['paystack-signature'];
    const signingSecret = process.env.PAYSTACK_WEBHOOK_SECRET;
    if (signingHeader !== undefined && signingSecret) {
      if (!verifyPaystackSigningSecret(rawBody, signingHeader, signingSecret)) {
        throw new UnauthorizedException('Invalid Paystack webhook signature.');
      }
    } else {
      // Until the whsec_ secret is configured (or before Paystack has enabled
      // the new header for this environment), retain legacy verification.
      // Paystack sends both headers while the API secret remains active.
      const secret = process.env.PAYSTACK_SECRET_KEY;
      if (!secret) {
        throw new ServiceUnavailableException(
          signingHeader !== undefined
            ? 'Configure PAYSTACK_WEBHOOK_SECRET to verify Paystack-Signature.'
            : 'Paystack webhook verification is not configured.',
        );
      }
      const legacySignature = req.headers['x-paystack-signature'];
      if (!verifyPaystackSignature(rawBody, legacySignature, secret)) {
        throw new UnauthorizedException('Invalid Paystack webhook signature.');
      }
    }

    const body = req.body;
    if (typeof body?.event === 'string' && body.event.startsWith('transfer.')) {
      const transferData = body.data || {};
      if (
        typeof transferData.reference !== 'string' ||
        !transferData.reference ||
        !Number.isSafeInteger(transferData.amount) ||
        transferData.amount <= 0 ||
        transferData.currency !== 'NGN'
      ) {
        throw new BadRequestException(
          'Paystack transfer reference, amount or currency is invalid.',
        );
      }
      // Keep the existing customer transfer lifecycle isolated from the
      // ZannyChat partner payout subsystem. The reference prefix is assigned
      // by the corresponding service before any provider request is made.
      const isPartnerPayout = transferData.reference.startsWith('zc-');
      const result = isPartnerPayout
        ? await this.partnerPayouts.handleWebhook(body.event, transferData)
        : await this.paystackTransfers.handleWebhook(body.event, transferData);
      if (!result.success && result.status !== 'not_found') {
        throw new UnprocessableEntityException(
          `Paystack transfer event was not applied: ${result.status}.`,
        );
      }
    }
    if (body?.event === 'charge.success') {
      const reference = body.data?.reference;
      const amount = body.data?.amount;
      const currency = body.data?.currency;
      if (typeof reference !== 'string' || reference.length === 0) {
        throw new BadRequestException('Paystack charge reference is missing.');
      }
      if (!Number.isSafeInteger(amount) || amount <= 0 || currency !== 'NGN') {
        throw new BadRequestException(
          'Paystack charge amount or currency is invalid.',
        );
      }

      const result = await this.transactionsService.handlePaystackWebhook(
        reference,
        {
          amount,
          currency,
          providerTransactionId:
            typeof body.data?.id === 'string' ||
            typeof body.data?.id === 'number'
              ? body.data.id
              : undefined,
          providerStatus:
            typeof body.data?.status === 'string'
              ? body.data.status
              : 'success',
        },
      );
      if (!result.success) {
        throw new UnprocessableEntityException(
          `Paystack funding event was not applied: ${result.status}.`,
        );
      }
    }

    return res.status(200).send('Event Acknowledged');
  }
}
