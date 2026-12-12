import { createHmac } from 'crypto';
import {
  verifyMonnifyDisbursementValidationSignature,
  verifyMonnifyWebhookSignature,
} from './monnify-signature';

describe('Monnify signature verification', () => {
  const secret = 'test-secret-value';

  it('accepts the documented SHA-512 production webhook signature', () => {
    const raw = Buffer.from(
      '{"eventType":"SUCCESSFUL_DISBURSEMENT","eventData":{"reference":"zp-test-123"}}',
    );
    const signature = createHmac('sha512', secret)
      .update(raw)
      .digest('hex');

    expect(
      verifyMonnifyWebhookSignature(raw, signature, secret, 'live'),
    ).toBe(true);
  });

  it('rejects changed bodies and malformed signatures for production webhooks', () => {
    const raw = Buffer.from('{"reference":"zp-test-123"}');
    const signature = createHash('sha512')
      .update(secret, 'utf8')
      .update(raw)
      .digest('hex');

    expect(
      verifyMonnifyWebhookSignature(
        Buffer.from('{"reference":"zp-other"}'),
        signature,
        secret,
        'live',
      ),
    ).toBe(false);
    expect(
      verifyMonnifyWebhookSignature(raw, 'invalid', secret, 'live'),
    ).toBe(false);
    expect(
      verifyMonnifyWebhookSignature(raw, undefined, secret, 'live'),
    ).toBe(false);
  });

  it('allows an unsigned sandbox notification only in sandbox mode', () => {
    const raw = Buffer.from('{"eventType":"SUCCESSFUL_DISBURSEMENT"}');
    expect(
      verifyMonnifyWebhookSignature(raw, undefined, secret, 'sandbox'),
    ).toBe(true);
    expect(
      verifyMonnifyWebhookSignature(raw, 'bad-signature', secret, 'sandbox'),
    ).toBe(false);
  });

  it('verifies the separate HMAC-SHA256 transaction-validation callback format', () => {
    const message = '123456:SINGLE:zp-transfer-123';
    const signature = createHmac('sha256', secret)
      .update(message)
      .digest('hex');

    expect(
      verifyMonnifyDisbursementValidationSignature(
        signature,
        '123456',
        'SINGLE',
        'zp-transfer-123',
        secret,
      ),
    ).toBe(true);
    expect(
      verifyMonnifyDisbursementValidationSignature(
        signature,
        '123456',
        'SINGLE',
        'zp-transfer-other',
        secret,
      ),
    ).toBe(false);
  });
});
