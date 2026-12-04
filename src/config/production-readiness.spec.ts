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

  it('blocks a production candidate while mock providers and payout rails remain', () => {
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
    expect(errors.join(' ')).toMatch(
      /External bank payouts, bill payments and airtime\/data fulfilment are not connected/,
    );
    expect(() => assertProductionReadiness(productionEnv())).toThrow(
      /Refusing production release/,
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
