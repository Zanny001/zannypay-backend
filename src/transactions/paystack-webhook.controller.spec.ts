import * as crypto from 'crypto';
import { UnauthorizedException } from '@nestjs/common';
import { PaystackWebhookController } from './paystack-webhook.controller';

describe('PaystackWebhookController', () => {
  const rawBody = Buffer.from('{"event":"charge.success"}');
  const originalWebhookSecret = process.env.PAYSTACK_WEBHOOK_SECRET;
  const originalSecretKey = process.env.PAYSTACK_SECRET_KEY;
  const transactionsService = {
    handlePaystackWebhook: jest
      .fn()
      .mockResolvedValue({ success: true, status: 'completed' }),
  };
  const paystackTransfers = {
    handleWebhook: jest
      .fn()
      .mockResolvedValue({ success: true, status: 'completed' }),
    approveServerTransfer: jest.fn().mockResolvedValue({ approved: true }),
  };
  const partnerPayouts = {
    handleWebhook: jest.fn().mockResolvedValue({ success: true, status: 'not_found' }),
  };
  const controller = new PaystackWebhookController(
    transactionsService as any,
    paystackTransfers as any,
    partnerPayouts as any,
  );
  const response = {
    status: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    partnerPayouts.handleWebhook.mockResolvedValue({ success: true, status: 'not_found' });
    response.status.mockReturnThis();
    response.send.mockReturnThis();
  });

  afterAll(() => {
    if (originalWebhookSecret === undefined)
      delete process.env.PAYSTACK_WEBHOOK_SECRET;
    else process.env.PAYSTACK_WEBHOOK_SECRET = originalWebhookSecret;
    if (originalSecretKey === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = originalSecretKey;
  });

  it('verifies the timestamped signing secret before applying a charge.success event', async () => {
    const secret = 'whsec_test-signing-secret';
    process.env.PAYSTACK_WEBHOOK_SECRET = secret;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto
      .createHmac('sha512', secret)
      .update(timestamp)
      .update('.')
      .update(rawBody)
      .digest('hex');
    const req = {
      rawBody,
      headers: {
        'paystack-signature': `t=${timestamp},v1=whk_test-key:${signature}`,
      },
      body: {
        event: 'charge.success',
        data: { id: 812345, reference: 'FND-test', amount: 10000, currency: 'NGN', status: 'success' },
      },
    };

    await controller.handleWebhook(req, response as any);

    expect(transactionsService.handlePaystackWebhook).toHaveBeenCalledWith(
      'FND-test',
      { amount: 10000, currency: 'NGN', providerTransactionId: 812345, providerStatus: 'success' },
    );
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.send).toHaveBeenCalledWith('Event Acknowledged');
  });

  it('routes ordinary ZannyPay transfer lifecycle events only to the customer payout service', async () => {
    const secret = 'whsec_test-signing-secret';
    process.env.PAYSTACK_WEBHOOK_SECRET = secret;
    const payload = Buffer.from(
      JSON.stringify({
        event: 'transfer.success',
        data: { reference: 'ZP-test', amount: 10000, currency: 'NGN' },
      }),
    );
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto
      .createHmac('sha512', secret)
      .update(timestamp)
      .update('.')
      .update(payload)
      .digest('hex');
    await controller.handleWebhook(
      {
        rawBody: payload,
        headers: {
          'paystack-signature': `t=${timestamp},v1=whk_test-key:${signature}`,
        },
        body: {
          event: 'transfer.success',
          data: { reference: 'ZP-test', amount: 10000, currency: 'NGN' },
        },
      },
      response as any,
    );
    expect(paystackTransfers.handleWebhook).toHaveBeenCalledWith(
      'transfer.success',
      {
        reference: 'ZP-test',
        amount: 10000,
        currency: 'NGN',
      },
    );
    expect(partnerPayouts.handleWebhook).not.toHaveBeenCalled();
  });

  it('routes ZannyChat partner references only to the partner payout service', async () => {
    const secret = 'whsec_test-signing-secret';
    process.env.PAYSTACK_WEBHOOK_SECRET = secret;
    const payload = Buffer.from(
      JSON.stringify({
        event: 'transfer.success',
        data: { reference: 'zc-test', amount: 10000, currency: 'NGN' },
      }),
    );
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto
      .createHmac('sha512', secret)
      .update(timestamp)
      .update('.')
      .update(payload)
      .digest('hex');
    await controller.handleWebhook(
      {
        rawBody: payload,
        headers: {
          'paystack-signature': `t=${timestamp},v1=whk_test-key:${signature}`,
        },
        body: {
          event: 'transfer.success',
          data: { reference: 'zc-test', amount: 10000, currency: 'NGN' },
        },
      },
      response as any,
    );
    expect(partnerPayouts.handleWebhook).toHaveBeenCalledWith(
      'transfer.success',
      {
        reference: 'zc-test',
        amount: 10000,
        currency: 'NGN',
      },
    );
    expect(paystackTransfers.handleWebhook).not.toHaveBeenCalled();
  });

  it('rejects an invalid timestamped signature without applying the event', async () => {
    process.env.PAYSTACK_WEBHOOK_SECRET = 'whsec_test-signing-secret';
    await expect(
      controller.handleWebhook(
        {
          rawBody,
          headers: {
            'paystack-signature': 't=1760270400,v1=whk_test-key:'.concat(
              '0'.repeat(128),
            ),
          },
          body: {
            event: 'charge.success',
            data: { reference: 'FND-test', amount: 10000, currency: 'NGN' },
          },
        },
        response as any,
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(transactionsService.handlePaystackWebhook).not.toHaveBeenCalled();
  });

  it('continues to verify the legacy header while the signing secret is not configured', async () => {
    delete process.env.PAYSTACK_WEBHOOK_SECRET;
    const secret = 'sk_test_unit_test_only';
    process.env.PAYSTACK_SECRET_KEY = secret;
    const signature = crypto
      .createHmac('sha512', secret)
      .update(rawBody)
      .digest('hex');
    const req = {
      rawBody,
      headers: {
        'paystack-signature': 't=1760270400,v1=whk_test-key:' + '0'.repeat(128),
        'x-paystack-signature': signature,
      },
      body: {
        event: 'charge.success',
        data: { id: 987654, reference: 'FND-legacy', amount: 10000, currency: 'NGN', status: 'success' },
      },
    };

    await controller.handleWebhook(req, response as any);

    expect(transactionsService.handlePaystackWebhook).toHaveBeenCalledWith(
      'FND-legacy',
      { amount: 10000, currency: 'NGN', providerTransactionId: 987654, providerStatus: 'success' },
    );
  });

  it('returns HTTP 200 only when the server approval policy approves', async () => {
    paystackTransfers.approveServerTransfer.mockResolvedValueOnce({
      approved: true,
    });
    await controller.approveTransfer(
      { body: { reference: 'zp-test' } },
      response as any,
    );
    expect(paystackTransfers.approveServerTransfer).toHaveBeenCalledWith({
      reference: 'zp-test',
    });
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith({});
  });

  it('returns HTTP 400 when the server approval policy rejects', async () => {
    paystackTransfers.approveServerTransfer.mockResolvedValueOnce({
      approved: false,
      reason: 'policy_rejected',
    });
    await controller.approveTransfer(
      { body: { reference: 'unknown' } },
      response as any,
    );
    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith({});
  });
});
