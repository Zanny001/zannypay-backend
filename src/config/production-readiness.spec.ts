import {
  assertProductionReadiness,
  productionReadinessErrors,
  shouldEnforceProductionReadiness,
} from './production-readiness';

const productionEnv = () => ({
  NODE_ENV: 'production',
  REQUIRE_SIGNUP_OTP: 'true',
  OTP_DELIVERY_PROVIDER: 'hybrid',
  CORS_ORIGINS: 'https://admin.example.com',
  JWT_SECRET: 'a'.repeat(32),
  ADMIN_JWT_SECRET: 'b'.repeat(32),
  ADMIN_2FA_ENCRYPTION_KEY: 'c'.repeat(64),
  CUSTOMER_PII_ENCRYPTION_KEY: 'd'.repeat(64),
  PAYSTACK_SECRET_KEY: 'sk_live_example123',
  PAYSTACK_TRANSFERS_ENABLED: 'true',
  PAYSTACK_LIVE_TRANSFERS_ENABLED: 'true',
  PAYSTACK_LIVE_VERIFIED: 'true',
  VTPASS_ENVIRONMENT: 'live',
  VTPASS_LIVE_BASE_URL: 'https://vtpass.com/api',
  VTPASS_LIVE_API_KEY: 'vtpass-live-api-key',
  VTPASS_LIVE_PUBLIC_KEY: 'vtpass-live-public-key',
  VTPASS_LIVE_SECRET_KEY: 'vtpass-live-secret-key',
  VTPASS_BILL_PAYMENTS_ENABLED: 'true',
  VTPASS_LIVE_PURCHASES_ENABLED: 'true',
  VTPASS_LIVE_VERIFIED: 'true',
  STORAGE_DRIVER: 's3',
  S3_BUCKET: 'zannypay-production',
  S3_ACCESS_KEY_ID: 'access-key',
  S3_SECRET_ACCESS_KEY: 'secret-key',
  ADMIN_IP_ALLOWLIST_ENFORCE: 'true',
  ADMIN_IP_ALLOWLIST: '203.0.113.10',
  TERMII_API_KEY: 'termii-key',
  TERMII_SENDER_ID: 'ZannyPay',
});

describe('production readiness gate', () => {
  it('is opt-in so an incomplete non-live service does not fail startup', () => {
    expect(shouldEnforceProductionReadiness({ NODE_ENV: 'production' })).toBe(
      false,
    );
    expect(
      shouldEnforceProductionReadiness({
        NODE_ENV: 'production',
        ENFORCE_PRODUCTION_READINESS: 'true',
      }),
    ).toBe(true);
  });

  it('does not block non-production environments', () => {
    expect(productionReadinessErrors({ NODE_ENV: 'development' })).toEqual([]);
  });

  it('blocks a production candidate while KYC, sanctions and card providers remain mocked', () => {
    const errors = productionReadinessErrors(productionEnv());
    expect(errors.join(' ')).toMatch(
      /KYC verification is wired to a mock provider/,
    );
    expect(errors.join(' ')).toMatch(
      /Sanctions\/PEP screening is wired to a mock provider/,
    );
    expect(errors.join(' ')).toMatch(
      /Card issuing is wired to a mock provider/,
    );
    expect(errors.join(' ')).not.toMatch(/Paystack live bank payouts require/);
    expect(errors.join(' ')).not.toMatch(
      /VTpass live airtime\/data and bill purchases require/,
    );
    expect(errors.join(' ')).not.toMatch(
      /VTpass live catalogue and purchase credentials/,
    );
    expect(() => assertProductionReadiness(productionEnv())).toThrow(
      /Refusing production release/,
    );
  });

  it('requires an approved live payout provider and VTpass purchase gate and credentials', () => {
    const errors = productionReadinessErrors({
      ...productionEnv(),
      PAYSTACK_TRANSFERS_ENABLED: 'false',
      PAYSTACK_LIVE_VERIFIED: 'false',
      VTPASS_ENVIRONMENT: 'sandbox',
      VTPASS_LIVE_PURCHASES_ENABLED: 'false',
      VTPASS_LIVE_VERIFIED: 'false',
      VTPASS_LIVE_BASE_URL: 'http://example.com/api',
      VTPASS_LIVE_API_KEY: undefined,
      VTPASS_LIVE_PUBLIC_KEY: undefined,
      VTPASS_LIVE_SECRET_KEY: undefined,
    });

    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          'At least one approved live bank payout provider',
        ),
        expect.stringContaining('VTPASS_ENVIRONMENT=live'),
        expect.stringContaining('VTPASS_LIVE_BASE_URL'),
      ]),
    );
  });

  it('accepts Monnify as the approved live payout provider without Paystack payout eligibility', () => {
    const errors = productionReadinessErrors({
      ...productionEnv(),
      PAYSTACK_TRANSFERS_ENABLED: 'false',
      PAYSTACK_LIVE_TRANSFERS_ENABLED: 'false',
      PAYSTACK_LIVE_VERIFIED: 'false',
      PAYSTACK_SECRET_KEY: undefined,
      MONNIFY_ENVIRONMENT: 'live',
      MONNIFY_API_BASE_URL: 'https://api.monnify.com',
      MONNIFY_API_KEY: 'live-api-key',
      MONNIFY_TRANSFER_ROUTING_ENABLED: 'true',
      MONNIFY_SECRET_KEY: 'live-secret-key',
      MONNIFY_SOURCE_ACCOUNT_NUMBER: '1234567890',
      MONNIFY_DISBURSEMENTS_ENABLED: 'true',
      MONNIFY_LIVE_DISBURSEMENTS_ENABLED: 'true',
      MONNIFY_LIVE_VERIFIED: 'true',
      MONNIFY_AUTOMATED_DISBURSEMENTS_READY: 'true',
      MONNIFY_WEBHOOKS_ENABLED: 'true',
      MONNIFY_WEBHOOK_IP_ALLOWLIST_ENABLED: 'true',
    });
    expect(errors.join(' ')).not.toMatch(
      /At least one approved live bank payout provider/,
    );
  });

  it('does not accept Monnify live payout readiness without all release controls', () => {
    const errors = productionReadinessErrors({
      ...productionEnv(),
      PAYSTACK_TRANSFERS_ENABLED: 'false',
      PAYSTACK_LIVE_TRANSFERS_ENABLED: 'false',
      PAYSTACK_LIVE_VERIFIED: 'false',
      MONNIFY_ENVIRONMENT: 'live',
      MONNIFY_API_BASE_URL: 'https://api.monnify.com',
      MONNIFY_API_KEY: 'MK_TEST_not_live',
      MONNIFY_TRANSFER_ROUTING_ENABLED: 'true',
      MONNIFY_SECRET_KEY: 'live-secret-key',
      MONNIFY_SOURCE_ACCOUNT_NUMBER: '1234567890',
      MONNIFY_DISBURSEMENTS_ENABLED: 'true',
      MONNIFY_LIVE_DISBURSEMENTS_ENABLED: 'true',
      MONNIFY_LIVE_VERIFIED: 'true',
      MONNIFY_AUTOMATED_DISBURSEMENTS_READY: 'false',
      MONNIFY_WEBHOOKS_ENABLED: 'true',
      MONNIFY_WEBHOOK_IP_ALLOWLIST_ENABLED: 'true',
    });
    expect(errors.join(' ')).toMatch(
      /At least one approved live bank payout provider/,
    );
  });

  it('rejects test Paystack keys and identical JWT secrets', () => {
    const errors = productionReadinessErrors({
      ...productionEnv(),
      PAYSTACK_SECRET_KEY: 'sk_test_example123',
      ADMIN_JWT_SECRET: 'a'.repeat(32),
    });
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('validly shaped live secret key'),
        expect.stringContaining('separate unique secret'),
      ]),
    );
  });

  it('requires an OTP channel, explicit CORS, strong secrets, S3 and admin IP allowlisting', () => {
    const errors = productionReadinessErrors({
      ...productionEnv(),
      TERMII_API_KEY: undefined,
      TERMII_SENDER_ID: undefined,
      SMTP_PASS: undefined,
      CORS_ORIGINS: '*',
      JWT_SECRET: 'short',
      ADMIN_JWT_SECRET: 'short',
      ADMIN_2FA_ENCRYPTION_KEY: 'bad',
      CUSTOMER_PII_ENCRYPTION_KEY: 'bad',
      S3_BUCKET: undefined,
      ADMIN_IP_ALLOWLIST_ENFORCE: 'false',
      ADMIN_IP_ALLOWLIST: '',
    });
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('At least one real OTP delivery channel'),
        expect.stringContaining('must not use a wildcard'),
        expect.stringContaining('JWT_SECRET'),
        expect.stringContaining('ADMIN_JWT_SECRET'),
        expect.stringContaining('ADMIN_2FA_ENCRYPTION_KEY'),
        expect.stringContaining('CUSTOMER_PII_ENCRYPTION_KEY'),
        expect.stringContaining('S3_BUCKET'),
        expect.stringContaining('ADMIN_IP_ALLOWLIST_ENFORCE'),
      ]),
    );
  });
});
