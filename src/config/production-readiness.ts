type Env = Record<string, string | undefined>;

export function shouldEnforceProductionReadiness(
  env: Env = process.env,
): boolean {
  return env.ENFORCE_PRODUCTION_READINESS === 'true';
}

/** Opt-in release-candidate gate; it must not take the current non-live service offline. */
export function productionReadinessErrors(env: Env = process.env): string[] {
  if (env.NODE_ENV !== 'production') return [];

  const errors: string[] = [];
  const corsOrigins = (env.CORS_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const hasTermii = !!(env.TERMII_API_KEY && env.TERMII_SENDER_ID);
  const hasSmtp = !!(
    env.SMTP_HOST &&
    env.SMTP_USER &&
    env.SMTP_PASS &&
    (env.SMTP_FROM || env.SMTP_USER)
  );

  errors.push(
    'KYC verification is wired to a mock provider; integrate and contract a real provider before production.',
  );
  errors.push(
    'Sanctions/PEP screening is wired to a mock provider; integrate and contract a real provider before production.',
  );
  errors.push(
    'Card issuing is wired to a mock provider; integrate a licensed issuer before production.',
  );
  errors.push(
    'External bank payouts, bill payments and airtime/data fulfilment are not connected to verified production rails; implement provider acceptance, asynchronous status transitions, reversals and settlement reconciliation before production.',
  );

  if (env.REQUIRE_SIGNUP_OTP !== 'true') {
    errors.push('REQUIRE_SIGNUP_OTP must be true in production.');
  }
  if (env.OTP_DELIVERY_PROVIDER === 'mock') {
    errors.push('OTP_DELIVERY_PROVIDER cannot be mock in production.');
  }
  if (!hasTermii && !hasSmtp) {
    errors.push(
      'At least one real OTP delivery channel (Termii SMS or authenticated SMTP email) must be configured.',
    );
  }
  if (
    corsOrigins.length === 0 ||
    corsOrigins.includes('*') ||
    corsOrigins.some((value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol !== 'https:' || parsed.origin !== value;
      } catch {
        return true;
      }
    })
  ) {
    errors.push(
      'CORS_ORIGINS must contain explicit HTTPS origins and must not use a wildcard.',
    );
  }

  if (!env.JWT_SECRET || env.JWT_SECRET.length < 32) {
    errors.push(
      'JWT_SECRET must be a unique secret of at least 32 characters.',
    );
  }
  if (
    !env.ADMIN_JWT_SECRET ||
    env.ADMIN_JWT_SECRET.length < 32 ||
    env.ADMIN_JWT_SECRET === env.JWT_SECRET
  ) {
    errors.push(
      'ADMIN_JWT_SECRET must be a separate unique secret of at least 32 characters.',
    );
  }

  const adminKey = env.ADMIN_2FA_ENCRYPTION_KEY || '';
  const piiKey = env.CUSTOMER_PII_ENCRYPTION_KEY || '';
  if (!/^[0-9a-f]{64}$/i.test(adminKey)) {
    errors.push('ADMIN_2FA_ENCRYPTION_KEY must be 64 hexadecimal characters.');
  }
  if (!/^[0-9a-f]{64}$/i.test(piiKey)) {
    errors.push(
      'CUSTOMER_PII_ENCRYPTION_KEY must be 64 hexadecimal characters.',
    );
  }
  if (adminKey && piiKey && adminKey.toLowerCase() === piiKey.toLowerCase()) {
    errors.push(
      'ADMIN_2FA_ENCRYPTION_KEY and CUSTOMER_PII_ENCRYPTION_KEY must be different.',
    );
  }
  if (!/^sk_live_[A-Za-z0-9]+$/.test(env.PAYSTACK_SECRET_KEY || '')) {
    errors.push(
      'PAYSTACK_SECRET_KEY must be a validly shaped live secret key for production.',
    );
  }
  if (env.STORAGE_DRIVER !== 's3') {
    errors.push(
      'STORAGE_DRIVER must be s3 in production; local/inline storage is not durable multi-instance storage.',
    );
  }
  if (!env.S3_BUCKET || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY) {
    errors.push(
      'S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be configured for durable production object storage.',
    );
  }
  if (
    env.ADMIN_IP_ALLOWLIST_ENFORCE !== 'true' ||
    !(env.ADMIN_IP_ALLOWLIST || '').trim()
  ) {
    errors.push(
      'ADMIN_IP_ALLOWLIST_ENFORCE=true and an explicit ADMIN_IP_ALLOWLIST are required for production admin access.',
    );
  }
  return errors;
}

export function assertProductionReadiness(env: Env = process.env): void {
  const errors = productionReadinessErrors(env);
  if (errors.length) {
    throw new Error(
      `Refusing production release: ${errors.length} production-readiness blocker(s):\n- ${errors.join('\n- ')}`,
    );
  }
}
