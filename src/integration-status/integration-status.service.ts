import { Injectable } from '@nestjs/common';

const isConfiguredValue = (value?: string) =>
  !!value && !/^(?:REPLACE_|YOUR_|CHANGE_ME|EXAMPLE|<)/i.test(value.trim());

type IntegrationReadiness = {
  configured: boolean;
  status: 'configured' | 'missing_credentials' | 'not_integrated';
  note: string;
};

@Injectable()
export class IntegrationStatusService {
  private bankNetworkCache: {
    status: 'operational' | 'degraded' | 'unavailable';
    latencyMs: number | null;
    checkedAt: string;
    expiresAt: number;
    message: string;
  } | null = null;

  async getBankNetworkStatus() {
    const now = Date.now();
    if (this.bankNetworkCache && this.bankNetworkCache.expiresAt > now) {
      const { expiresAt: _expiresAt, ...cached } = this.bankNetworkCache;
      return cached;
    }
    const checkedAt = new Date().toISOString();
    const startedAt = Date.now();
    let result: NonNullable<typeof this.bankNetworkCache>;
    if (!isConfiguredValue(process.env.PAYSTACK_SECRET_KEY)) {
      result = {
        status: 'unavailable',
        latencyMs: null,
        checkedAt,
        expiresAt: now + 30_000,
        message: 'Paystack credentials are not configured.',
      };
    } else {
      try {
        const response = await fetch(
          'https://api.paystack.co/bank?currency=NGN&perPage=1&page=1',
          {
            headers: {
              Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
            },
            signal: AbortSignal.timeout(5000),
          },
        );
        const payload = await response.json();
        const latencyMs = Date.now() - startedAt;
        const healthy =
          response.ok &&
          payload?.status === true &&
          Array.isArray(payload.data);
        result = {
          status: healthy
            ? latencyMs > 2000
              ? 'degraded'
              : 'operational'
            : 'unavailable',
          latencyMs,
          checkedAt,
          expiresAt: now + 30_000,
          message: healthy
            ? 'Paystack bank-directory API responded. Individual bank core networks are not directly probed by this check.'
            : 'Paystack bank-directory API returned an unhealthy response.',
        };
      } catch {
        result = {
          status: 'unavailable',
          latencyMs: Date.now() - startedAt,
          checkedAt,
          expiresAt: now + 30_000,
          message: 'Paystack bank-directory API could not be reached.',
        };
      }
    }
    this.bankNetworkCache = result;
    const { expiresAt: _expiresAt, ...publicResult } = result;
    return publicResult;
  }

  getStatus() {
    const env = process.env;
    const smsConfigured =
      isConfiguredValue(env.TERMII_API_KEY) &&
      isConfiguredValue(env.TERMII_SENDER_ID);
    const emailConfigured =
      isConfiguredValue(env.SMTP_HOST) &&
      isConfiguredValue(env.SMTP_USER) &&
      isConfiguredValue(env.SMTP_PASS) &&
      isConfiguredValue(env.SMTP_FROM || env.SMTP_USER);
    const paystackSecret = env.PAYSTACK_SECRET_KEY || '';
    const paystackConfigured =
      isConfiguredValue(paystackSecret) &&
      /^sk_(?:test|live)_/i.test(paystackSecret);
    const paystackLiveGatesSatisfied =
      env.NODE_ENV === 'production' &&
      paystackSecret.startsWith('sk_live_') &&
      env.PAYSTACK_TRANSFERS_ENABLED === 'true' &&
      env.PAYSTACK_LIVE_TRANSFERS_ENABLED === 'true' &&
      env.PAYSTACK_LIVE_VERIFIED === 'true';
    const vtpassEnvironment = (env.VTPASS_ENVIRONMENT || 'sandbox')
      .trim()
      .toLowerCase();
    const vtpassLive = vtpassEnvironment === 'live';
    const vtpassConfigured =
      vtpassEnvironment === 'sandbox'
        ? isConfiguredValue(env.VTPASS_API_KEY) &&
          isConfiguredValue(env.VTPASS_PUBLIC_KEY) &&
          isConfiguredValue(env.VTPASS_SECRET_KEY)
        : vtpassLive &&
          isConfiguredValue(env.VTPASS_LIVE_API_KEY) &&
          isConfiguredValue(env.VTPASS_LIVE_PUBLIC_KEY) &&
          isConfiguredValue(env.VTPASS_LIVE_SECRET_KEY);
    const status = (
      configured: boolean,
      note: string,
      notIntegrated = false,
    ): IntegrationReadiness => ({
      configured,
      status: notIntegrated
        ? 'not_integrated'
        : configured
          ? 'configured'
          : 'missing_credentials',
      note,
    });

    const paystackPayoutNote = !paystackConfigured
      ? 'The Paystack payout adapter, recipient verification, idempotency, status recovery and reconciliation are integrated. Configure a valid PAYSTACK_SECRET_KEY. Live payouts additionally require production mode, PAYSTACK_TRANSFERS_ENABLED, PAYSTACK_LIVE_TRANSFERS_ENABLED and PAYSTACK_LIVE_VERIFIED, plus Paystack business eligibility and production verification.'
      : paystackSecret.startsWith('sk_test_')
        ? 'The Paystack payout adapter, recipient verification, idempotency, status recovery and reconciliation are integrated and a test key is configured. Test-key presence does not confirm payout eligibility or enable live payouts. Live payouts require a live key, production mode, all explicit release gates, Paystack business eligibility and production verification.'
        : paystackLiveGatesSatisfied
          ? 'A live Paystack key and the software release gates are configured. This does not prove Paystack business eligibility, provider approval, successful account resolution or settlement readiness; complete controlled verification and reconciliation before customer release.'
          : 'A live Paystack key is present, but the production-only software release gates are not all satisfied. Confirm Paystack business eligibility and production verification before enabling live payouts.';

    const vtpassNote = vtpassLive
      ? vtpassConfigured
        ? 'The VTpass client, catalogue, customer verification, idempotent wallet reservation, settlement/reversal and scheduled requery are integrated with live credentials present. Live purchases additionally require production mode and VTPASS_BILL_PAYMENTS_ENABLED, VTPASS_LIVE_PURCHASES_ENABLED and VTPASS_LIVE_VERIFIED. Credential presence does not prove provider approval or successful settlement; complete controlled production verification first.'
        : 'Configure VTPASS_LIVE_API_KEY, VTPASS_LIVE_PUBLIC_KEY and VTPASS_LIVE_SECRET_KEY for the live VTpass client. Live purchases also require production mode and all three explicit release gates; provider approval and reconciliation must be verified separately.'
      : vtpassEnvironment === 'sandbox'
        ? vtpassConfigured
          ? 'VTpass sandbox client, authenticated catalogue and customer-verification endpoints, catalogue-backed fixed/flexible amount validation, idempotent transaction reservation, atomic wallet/ledger posting, provider settlement/reversal and scheduled requery are implemented. However, wallet-funded purchases are deliberately blocked in sandbox mode unless the explicit non-production gates VTPASS_BILL_PAYMENTS_ENABLED, VTPASS_SANDBOX_PURCHASES_ENABLED and VTPASS_SANDBOX_VERIFIED are all true. Live purchases require VTPASS_ENVIRONMENT=live, NODE_ENV=production, VTPASS_BILL_PAYMENTS_ENABLED, VTPASS_LIVE_PURCHASES_ENABLED and VTPASS_LIVE_VERIFIED.'
          : 'Configure VTPASS_API_KEY, VTPASS_PUBLIC_KEY and VTPASS_SECRET_KEY for sandbox integration. Purchases remain disabled until the explicit non-production sandbox gates and end-to-end sandbox verification are complete.'
        : 'VTPASS_ENVIRONMENT must be set to sandbox or live.';

    return {
      generatedAt: new Date().toISOString(),
      disclaimer:
        'Configuration status only. It does not prove provider account approval, network connectivity, successful delivery, or live transaction capability.',
      integrations: {
        phoneOtp: status(
          smsConfigured,
          smsConfigured
            ? 'Termii credentials are present; send a test OTP before production rollout.'
            : 'Configure TERMII_API_KEY and TERMII_SENDER_ID.',
        ),
        emailVerification: status(
          emailConfigured,
          emailConfigured
            ? 'SMTP credentials are present; verify sender-domain authentication and send a test email.'
            : 'Configure SMTP_HOST, SMTP_USER, SMTP_PASS and SMTP_FROM.',
        ),
        bankAccountNameVerification: status(
          paystackConfigured,
          paystackConfigured
            ? 'Paystack secret is present; perform a live/test account-resolution check.'
            : 'Configure PAYSTACK_SECRET_KEY.',
        ),
        externalBankPayouts: status(paystackConfigured, paystackPayoutNote),
        bvnNinAndLiveness: status(
          false,
          'No production identity-verification adapter is integrated. Select and contract an approved Nigerian identity provider.',
          true,
        ),
        virtualCardIssuing: status(
          false,
          'No genuine card-issuing adapter is integrated. The development mock is not a payment card.',
          true,
        ),
        airtimeDataAndBills: status(vtpassConfigured, vtpassNote),
        loans: status(
          false,
          'No approved lender, funded facility, underwriting rules or disbursement adapter is integrated.',
          true,
        ),
        savingsInterest: status(
          false,
          'Production savings interest is paused until a contracted, funded yield source and required approvals are in place.',
          true,
        ),
      },
    };
  }
}
