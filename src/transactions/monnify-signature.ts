import { createHash, createHmac, timingSafeEqual } from 'crypto';

/**
 * Monnify disbursement webhooks use SHA-512(secret + raw JSON body).
 * The production signature header is monnify-signature. Sandbox webhooks
 * may omit it; callers must never use that omission to authorize live events.
 */
export function verifyMonnifyWebhookSignature(
  rawBody: Buffer,
  signature: unknown,
  secret: string,
  environment: 'sandbox' | 'live',
): boolean {
  if (environment === 'sandbox') {
    // Sandbox does not send the signature. This is not suitable for production.
    return signature === undefined || signature === null || signature === '';
  }
  if (
    !Buffer.isBuffer(rawBody) ||
    typeof signature !== 'string' ||
    !/^[a-f0-9]{128}$/i.test(signature) ||
    !secret
  ) {
    return false;
  }
  const expected = createHash('sha512')
    .update(secret, 'utf8')
    .update(rawBody)
    .digest();
  const supplied = Buffer.from(signature, 'hex');
  return (
    supplied.length === expected.length && timingSafeEqual(supplied, expected)
  );
}

/** Transaction-validation callbacks use a separate HMAC-SHA256 scheme. */
export function verifyMonnifyDisbursementValidationSignature(
  signature: unknown,
  merchantCode: string,
  type: string,
  reference: string,
  secret: string,
): boolean {
  if (
    typeof signature !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(signature) ||
    !merchantCode ||
    !secret ||
    !['SINGLE', 'BATCH'].includes(type) ||
    !reference
  ) {
    return false;
  }
  const message = `${merchantCode}:${type}:${reference}`;
  const expected = createHmac('sha256', secret).update(message).digest();
  const supplied = Buffer.from(signature, 'hex');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
