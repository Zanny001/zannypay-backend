import {
  BadRequestException,
  Controller,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { MonnifyTransfersService } from './monnify-transfers.service';
import { verifyMonnifyWebhookSignature } from './monnify-signature';

const MONNIFY_WEBHOOK_IP = '35.242.133.146';

@Controller('monnify')
export class MonnifyWebhookController {
  constructor(private readonly transfers: MonnifyTransfersService) {}

  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Post('webhook')
  async handleWebhook(@Req() req: any, @Res() res: Response) {
    if (process.env.MONNIFY_WEBHOOKS_ENABLED !== 'true') {
      throw new ServiceUnavailableException('Monnify webhooks are disabled.');
    }
    const environment = (process.env.MONNIFY_ENVIRONMENT || 'sandbox')
      .trim()
      .toLowerCase();
    if (environment !== 'sandbox' && environment !== 'live') {
      throw new ServiceUnavailableException('Monnify environment is invalid.');
    }

    const ip = String(req.ip || '').replace(/^::ffff:/, '');
    const allowlistRequired =
      environment === 'live' ||
      process.env.MONNIFY_WEBHOOK_IP_ALLOWLIST_ENABLED === 'true';
    if (allowlistRequired && ip !== MONNIFY_WEBHOOK_IP) {
      throw new UnauthorizedException(
        'Monnify webhook source IP is not allowed.',
      );
    }

    const rawBody: unknown = req.rawBody;
    if (!Buffer.isBuffer(rawBody)) {
      throw new BadRequestException(
        'Raw Monnify webhook payload is unavailable.',
      );
    }
    const signature = req.headers['monnify-signature'];
    const secret = process.env.MONNIFY_SECRET_KEY || '';
    if (environment === 'live') {
      if (!verifyMonnifyWebhookSignature(rawBody, signature, secret, 'live')) {
        throw new UnauthorizedException('Invalid Monnify webhook signature.');
      }
    } else if (
      process.env.MONNIFY_SANDBOX_WEBHOOKS_ENABLED !== 'true' ||
      !verifyMonnifyWebhookSignature(rawBody, signature, secret, 'sandbox')
    ) {
      throw new UnauthorizedException(
        'Unsigned Monnify sandbox webhooks are not enabled.',
      );
    }

    const body = req.body;
    if (
      !body ||
      typeof body.eventType !== 'string' ||
      !body.eventData ||
      typeof body.eventData !== 'object' ||
      Array.isArray(body.eventData)
    ) {
      throw new BadRequestException('Monnify webhook payload is invalid.');
    }
    const result = await this.transfers.handleWebhook(
      body.eventType,
      body.eventData,
      rawBody,
    );
    if (
      !result.success &&
      result.status !== 'unsupported_event' &&
      result.status !== 'not_found'
    ) {
      throw new BadRequestException(
        `Monnify webhook was not applied: ${result.status}.`,
      );
    }
    return res.status(200).json({ received: true });
  }
}
