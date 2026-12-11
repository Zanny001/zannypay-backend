import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class PartnerHmacGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    if (
      process.env.ZANNYCHAT_PARTNER_API_ENABLED !== 'true' &&
      request.method !== 'GET'
    ) {
      throw new ServiceUnavailableException(
        'Partner payout API is not enabled.',
      );
    }

    const keyId = process.env.ZANNYCHAT_PARTNER_KEY_ID || '';
    const secret = process.env.ZANNYCHAT_PARTNER_HMAC_SECRET || '';
    if (keyId.length < 8 || secret.length < 32) {
      throw new ServiceUnavailableException(
        'Partner authentication is not configured.',
      );
    }

    const suppliedKeyId = String(request.headers['x-zp-key-id'] || '');
    const timestamp = String(request.headers['x-zp-timestamp'] || '');
    const nonce = String(request.headers['x-zp-nonce'] || '');
    const signature = String(request.headers['x-zp-signature'] || '');
    if (
      suppliedKeyId !== keyId ||
      !/^\d{10}$/.test(timestamp) ||
      !/^[A-Za-z0-9_-]{16,96}$/.test(nonce) ||
      !/^sha256=[a-f0-9]{64}$/i.test(signature) ||
      !(Buffer.isBuffer(request.rawBody) || request.method === 'GET')
    ) {
      throw new UnauthorizedException(
        'Invalid partner authentication headers.',
      );
    }

    const seconds = Number(timestamp);
    if (
      !Number.isSafeInteger(seconds) ||
      Math.abs(Date.now() / 1000 - seconds) > 300
    ) {
      throw new UnauthorizedException(
        'Partner request timestamp is outside the allowed window.',
      );
    }

    const expected = createHmac('sha256', secret)
      .update(timestamp)
      .update('.')
      .update(nonce)
      .update('.')
      .update(
        Buffer.isBuffer(request.rawBody) ? request.rawBody : Buffer.alloc(0),
      )
      .digest();
    const supplied = Buffer.from(signature.slice(7), 'hex');
    if (
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    ) {
      throw new UnauthorizedException('Invalid partner request signature.');
    }

    try {
      await this.prisma.partnerRequestNonce.create({
        data: {
          nonce,
          keyId,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        },
      });
    } catch (error: any) {
      if (error?.code === 'P2002') {
        throw new UnauthorizedException(
          'Partner request nonce has already been used.',
        );
      }
      throw error;
    }

    // Opportunistic bounded cleanup; the expiry index keeps this cheap.
    void this.prisma.partnerRequestNonce
      .deleteMany({
        where: { expiresAt: { lt: new Date() } },
      })
      .catch(() => undefined);

    return true;
  }
}
