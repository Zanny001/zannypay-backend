import { IntegrationStatusService } from './integration-status.service';

describe('IntegrationStatusService', () => {
  const original = { ...process.env };

  beforeEach(() => {
    if (original.NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = original.NODE_ENV;
    for (const key of [
      'TERMII_API_KEY',
      'TERMII_SENDER_ID',
      'SMTP_HOST',
      'SMTP_USER',
      'SMTP_PASS',
      'SMTP_FROM',
      'PAYSTACK_SECRET_KEY',
      'PAYSTACK_TRANSFERS_ENABLED',
      'PAYSTACK_LIVE_TRANSFERS_ENABLED',
      'PAYSTACK_LIVE_VERIFIED',
      'VTPASS_ENVIRONMENT',
      'VTPASS_API_KEY',
      'VTPASS_PUBLIC_KEY',
      'VTPASS_SECRET_KEY',
      'VTPASS_LIVE_API_KEY',
      'VTPASS_LIVE_PUBLIC_KEY',
      'VTPASS_LIVE_SECRET_KEY',
      'VTPASS_BILL_PAYMENTS_ENABLED',
      'VTPASS_SANDBOX_PURCHASES_ENABLED',
      'VTPASS_SANDBOX_VERIFIED',
      'VTPASS_LIVE_PURCHASES_ENABLED',
      'VTPASS_LIVE_VERIFIED',
    ]) {
      delete process.env[key];
    }
  });

  afterAll(() => {
    process.env = original;
  });

  it('reports bank provider network unavailable when Paystack credentials are missing', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    try {
      const result =
        await new IntegrationStatusService().getBankNetworkStatus();
      expect(result.status).toBe('unavailable');
      expect(result.latencyMs).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('reports missing credentials without claiming provider adapters are absent', () => {
    const result = new IntegrationStatusService().getStatus();
    expect(result.integrations.phoneOtp.configured).toBe(false);
    expect(result.integrations.emailVerification.configured).toBe(false);
    expect(result.integrations.externalBankPayouts.configured).toBe(false);
    expect(result.integrations.externalBankPayouts.status).toBe(
      'missing_credentials',
    );
    expect(result.integrations.externalBankPayouts.note).toContain(
      'payout adapter',
    );
    expect(result.integrations.virtualCardIssuing.status).toBe(
      'not_integrated',
    );
    expect(result.integrations.savingsInterest.status).toBe('not_integrated');
  });

  it('does not treat example placeholders as configured credentials', () => {
    process.env.TERMII_API_KEY = 'REPLACE_WITH_TERMII_API_KEY';
    process.env.TERMII_SENDER_ID = 'REPLACE_WITH_SENDER_ID';
    process.env.PAYSTACK_SECRET_KEY = 'REPLACE_WITH_PAYSTACK_SECRET_KEY';

    const result = new IntegrationStatusService().getStatus();
    expect(result.integrations.phoneOtp.configured).toBe(false);
    expect(result.integrations.bankAccountNameVerification.configured).toBe(
      false,
    );
    expect(result.integrations.externalBankPayouts.status).toBe(
      'missing_credentials',
    );
  });

  it('reports a configured Paystack test adapter without claiming live readiness', () => {
    process.env.TERMII_API_KEY = 'test-key';
    process.env.TERMII_SENDER_ID = 'ZannyPay';
    process.env.SMTP_HOST = 'smtp.example.test';
    process.env.SMTP_USER = 'test@example.test';
    process.env.SMTP_PASS = 'test-password';
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_example';

    const result = new IntegrationStatusService().getStatus();
    expect(result.integrations.phoneOtp.configured).toBe(true);
    expect(result.integrations.emailVerification.configured).toBe(true);
    expect(result.integrations.externalBankPayouts.status).toBe('configured');
    expect(result.integrations.externalBankPayouts.note).toContain(
      'does not confirm payout eligibility',
    );
    expect(result.disclaimer).toContain('does not prove');
  });

  it('does not report live payouts ready when any production gate is missing', () => {
    process.env.NODE_ENV = 'production';
    process.env.PAYSTACK_SECRET_KEY = 'sk_live_example';
    process.env.PAYSTACK_TRANSFERS_ENABLED = 'true';
    process.env.PAYSTACK_LIVE_TRANSFERS_ENABLED = 'true';

    const result = new IntegrationStatusService().getStatus();
    expect(result.integrations.externalBankPayouts.status).toBe('configured');
    expect(result.integrations.externalBankPayouts.note).toContain(
      'release gates are not all satisfied',
    );
  });

  it('describes VTpass sandbox configuration while keeping purchase gates explicit', () => {
    process.env.VTPASS_API_KEY = 'sandbox-api';
    process.env.VTPASS_PUBLIC_KEY = 'sandbox-public';
    process.env.VTPASS_SECRET_KEY = 'sandbox-secret';

    const result = new IntegrationStatusService().getStatus();
    const integration = result.integrations.airtimeDataAndBills;
    expect(integration.status).toBe('configured');
    expect(integration.note).toContain('deliberately blocked in sandbox mode');
    expect(integration.note).toContain('VTPASS_SANDBOX_PURCHASES_ENABLED');
    expect(integration.note).toContain('VTPASS_SANDBOX_VERIFIED');
    expect(integration.note).toContain('VTPASS_LIVE_PURCHASES_ENABLED');
  });

  it('reports missing VTpass live credentials without claiming the client is unintegrated', () => {
    process.env.VTPASS_ENVIRONMENT = 'live';

    const result = new IntegrationStatusService().getStatus();
    expect(result.integrations.airtimeDataAndBills.status).toBe(
      'missing_credentials',
    );
    expect(result.integrations.airtimeDataAndBills.note).toContain(
      'VTPASS_LIVE_API_KEY',
    );
  });
});
