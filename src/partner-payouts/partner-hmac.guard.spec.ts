import {
  ExecutionContext,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac } from 'crypto';
import { PartnerHmacGuard } from './partner-hmac.guard';

describe('PartnerHmacGuard', () => {
  const original = { ...process.env };
  let prisma: any;
  let guard: PartnerHmacGuard;
  beforeEach(() => {
    process.env.ZANNYCHAT_PARTNER_API_ENABLED = 'true';
    process.env.ZANNYCHAT_PARTNER_KEY_ID = 'zannychat-prod-key';
    process.env.ZANNYCHAT_PARTNER_HMAC_SECRET =
      'a-test-secret-with-at-least-thirty-two-bytes';
    prisma = {
      partnerRequestNonce: {
        create: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    guard = new PartnerHmacGuard(prisma);
  });
  afterAll(() => {
    for (const key of Object.keys(process.env))
      if (!(key in original)) delete process.env[key];
    Object.assign(process.env, original);
  });
  function context(req: any): ExecutionContext {
    const value = { switchToHttp: () => ({ getRequest: () => req }) };
    return value as unknown as ExecutionContext;
  }
  it('accepts a valid signature and persists the nonce before allowing the request', async () => {
    const rawBody = Buffer.from('{"amountKobo":1000}');
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = 'unique_nonce_value_123';
    const signature = createHmac(
      'sha256',
      process.env.ZANNYCHAT_PARTNER_HMAC_SECRET,
    )
      .update(timestamp)
      .update('.')
      .update(nonce)
      .update('.')
      .update(rawBody)
      .digest('hex');
    const req = {
      rawBody,
      headers: {
        'x-zp-key-id': 'zannychat-prod-key',
        'x-zp-timestamp': timestamp,
        'x-zp-nonce': nonce,
        'x-zp-signature': 'sha256=' + signature,
      },
    };
    await expect(guard.canActivate(context(req))).resolves.toBe(true);
    expect(prisma.partnerRequestNonce.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ nonce, keyId: 'zannychat-prod-key' }),
      }),
    );
  });
  it('rejects nonce replay', async () => {
    prisma.partnerRequestNonce.create.mockRejectedValueOnce({ code: 'P2002' });
    const rawBody = Buffer.from('{}');
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = 'unique_nonce_value_123';
    const signature = createHmac(
      'sha256',
      process.env.ZANNYCHAT_PARTNER_HMAC_SECRET,
    )
      .update(timestamp)
      .update('.')
      .update(nonce)
      .update('.')
      .update(rawBody)
      .digest('hex');
    await expect(
      guard.canActivate(
        context({
          rawBody,
          headers: {
            'x-zp-key-id': 'zannychat-prod-key',
            'x-zp-timestamp': timestamp,
            'x-zp-nonce': nonce,
            'x-zp-signature': 'sha256=' + signature,
          },
        }),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
  it('allows authenticated read-only GET recovery while payout creation is disabled', async () => {
    process.env.ZANNYCHAT_PARTNER_API_ENABLED = 'false';
    const rawBody = Buffer.alloc(0);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = 'read_only_nonce_value_123';
    const signature = createHmac(
      'sha256',
      process.env.ZANNYCHAT_PARTNER_HMAC_SECRET,
    )
      .update(timestamp)
      .update('.')
      .update(nonce)
      .update('.')
      .update(rawBody)
      .digest('hex');
    const req = {
      method: 'GET',
      headers: {
        'x-zp-key-id': 'zannychat-prod-key',
        'x-zp-timestamp': timestamp,
        'x-zp-nonce': nonce,
        'x-zp-signature': 'sha256=' + signature,
      },
    };
    await expect(guard.canActivate(context(req))).resolves.toBe(true);
  });

  it('fails closed while disabled', async () => {
    process.env.ZANNYCHAT_PARTNER_API_ENABLED = 'false';
    await expect(
      guard.canActivate(context({ headers: {} })),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
