import { createHash } from 'crypto';
import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';

type MonnifyEnvelope<T> = {
  requestSuccessful?: boolean;
  responseCode?: string;
  responseMessage?: string;
  responseBody?: T;
};

type MonnifyToken = { value: string; expiresAt: number; configKey: string };

export class MonnifyDefinitiveRejectionException extends ServiceUnavailableException {}

@Injectable()
export class MonnifyClient {
  private token: MonnifyToken | null = null;

  private configuration() {
    const environment = (process.env.MONNIFY_ENVIRONMENT || 'sandbox')
      .trim()
      .toLowerCase();
    if (environment !== 'sandbox' && environment !== 'live') {
      throw new ServiceUnavailableException('Monnify environment is invalid.');
    }

    const expectedBase =
      environment === 'live'
        ? 'https://api.monnify.com'
        : 'https://sandbox.monnify.com';
    const configuredBase = (
      process.env.MONNIFY_API_BASE_URL || expectedBase
    ).replace(/\/+$/, '');
    if (configuredBase !== expectedBase) {
      throw new ServiceUnavailableException(
        'Monnify API URL does not match the selected environment.',
      );
    }

    const apiKey = process.env.MONNIFY_API_KEY?.trim();
    const secretKey = process.env.MONNIFY_SECRET_KEY?.trim();
    if (
      !apiKey ||
      !secretKey ||
      apiKey.startsWith('REPLACE_') ||
      secretKey.startsWith('REPLACE_')
    ) {
      throw new ServiceUnavailableException(
        'Monnify credentials are not configured.',
      );
    }
    if (
      (environment === 'sandbox' && !apiKey.startsWith('MK_TEST_')) ||
      (environment === 'live' && apiKey.startsWith('MK_TEST_'))
    ) {
      throw new ServiceUnavailableException(
        'Monnify credentials do not match the selected environment.',
      );
    }
    return { environment, baseUrl: expectedBase, apiKey, secretKey };
  }

  private async request<T>(
    path: string,
    options: RequestInit = {},
  ): Promise<T> {
    const config = this.configuration();
    let response: Response;
    let payload: MonnifyEnvelope<T>;
    try {
      response = await fetch(`${config.baseUrl}${path}`, {
        ...options,
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          ...(options.headers || {}),
        },
        signal: options.signal || AbortSignal.timeout(15000),
      });
      payload = (await response.json()) as MonnifyEnvelope<T>;
    } catch {
      throw new ServiceUnavailableException(
        'Monnify could not be reached. Check the transaction status before retrying.',
      );
    }
    if (!response.ok) {
      // A timeout, 5xx or rate-limit response can be ambiguous. Do not treat
      // those as a definitive rejection because Monnify may have accepted the
      // payout before the connection failed.
      if (
        response.status >= 500 ||
        response.status === 429 ||
        payload?.responseCode === '99'
      ) {
        throw new ServiceUnavailableException(
          'Monnify response is uncertain. Check the transfer status before retrying.',
        );
      }
      throw new MonnifyDefinitiveRejectionException(
        'Monnify rejected the request before accepting the transfer.',
      );
    }
    if (payload?.responseCode === '99') {
      throw new ServiceUnavailableException(
        'Monnify response is uncertain. Check the transfer status before retrying.',
      );
    }
    if (payload?.requestSuccessful !== true || payload.responseCode !== '0') {
      // A provider-level rejection envelope is definitive; never expose its
      // raw body, which may contain personal or financial information.
      throw new MonnifyDefinitiveRejectionException(
        'Monnify rejected the request before accepting the transfer.',
      );
    }
    return payload.responseBody;
  }

  private async accessToken(): Promise<string> {
    const config = this.configuration();
    const secretFingerprint = createHash('sha256')
      .update(config.secretKey)
      .digest('hex');
    const configKey = `${config.environment}:${config.apiKey}:${secretFingerprint}`;
    if (
      this.token &&
      this.token.configKey === configKey &&
      this.token.expiresAt > Date.now() + 60_000
    ) {
      return this.token.value;
    }
    const authorization = Buffer.from(
      `${config.apiKey}:${config.secretKey}`,
    ).toString('base64');
    const body = await this.request<{ accessToken: string; expiresIn: number }>(
      '/api/v1/auth/login',
      { method: 'POST', headers: { Authorization: `Basic ${authorization}` } },
    );
    if (
      typeof body?.accessToken !== 'string' ||
      !body.accessToken ||
      !Number.isFinite(body.expiresIn)
    ) {
      throw new ServiceUnavailableException(
        'Monnify authentication returned an invalid response.',
      );
    }
    this.token = {
      value: body.accessToken,
      expiresAt: Date.now() + Math.max(60, body.expiresIn) * 1000,
      configKey,
    };
    return this.token.value;
  }

  private async authorized<T>(
    path: string,
    options: RequestInit = {},
  ): Promise<T> {
    const token = await this.accessToken();
    return this.request<T>(path, {
      ...options,
      headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
    });
  }

  async listBanks() {
    return this.authorized<Array<Record<string, unknown>>>('/api/v1/banks');
  }

  async resolveBankAccount(accountNumber: string, bankCode: string) {
    if (!/^\d{10}$/.test(accountNumber) || !/^\d{2,8}$/.test(bankCode)) {
      throw new BadRequestException(
        'A valid 10-digit account number and bank code are required.',
      );
    }
    return this.authorized<{
      accountNumber: string;
      accountName: string;
      bankCode: string;
      bankName: string;
    }>(
      `/api/v2/disbursements/account/validate?accountNumber=${encodeURIComponent(accountNumber)}&bankCode=${encodeURIComponent(bankCode)}`,
    );
  }

  private assertDisbursementsEnabled() {
    const config = this.configuration();
    if (process.env.MONNIFY_DISBURSEMENTS_ENABLED !== 'true') {
      throw new ServiceUnavailableException(
        'Monnify disbursements are disabled.',
      );
    }
    if (config.environment === 'live') {
      if (
        process.env.NODE_ENV !== 'production' ||
        process.env.MONNIFY_LIVE_DISBURSEMENTS_ENABLED !== 'true' ||
        process.env.MONNIFY_LIVE_VERIFIED !== 'true'
      ) {
        throw new ServiceUnavailableException(
          'Live Monnify disbursements are not approved for this deployment.',
        );
      }
    }
  }

  async initiateSingleTransfer(input: {
    amount: number;
    reference: string;
    narration: string;
    destinationBankCode: string;
    destinationAccountNumber: string;
    destinationAccountName: string;
  }) {
    this.assertDisbursementsEnabled();
    const sourceAccountNumber =
      process.env.MONNIFY_SOURCE_ACCOUNT_NUMBER?.trim();
    if (!sourceAccountNumber || !/^\d{10}$/.test(sourceAccountNumber)) {
      throw new ServiceUnavailableException(
        'Monnify disbursement source account is not configured.',
      );
    }
    if (
      !Number.isFinite(input.amount) ||
      input.amount <= 0 ||
      !/^\d{10}$/.test(input.destinationAccountNumber) ||
      !/^\d{2,8}$/.test(input.destinationBankCode) ||
      !input.destinationAccountName.trim() ||
      !/^[A-Za-z0-9_-]{8,100}$/.test(input.reference)
    ) {
      throw new ServiceUnavailableException(
        'Monnify transfer details are invalid.',
      );
    }
    return this.authorized<Record<string, unknown>>(
      '/api/v2/disbursements/single',
      {
        method: 'POST',
        body: JSON.stringify({
          amount: Number(input.amount.toFixed(2)),
          reference: input.reference,
          narration: input.narration.slice(0, 80),
          destinationBankCode: input.destinationBankCode,
          destinationAccountNumber: input.destinationAccountNumber,
          destinationAccountName: input.destinationAccountName.trim(),
          currency: 'NGN',
          sourceAccountNumber,
          async: true,
        }),
      },
    );
  }

  async authorizeSingleTransfer(reference: string, authorizationCode: string) {
    this.assertDisbursementsEnabled();
    if (
      !/^[A-Za-z0-9_-]{8,100}$/.test(reference) ||
      !/^\d{4,8}$/.test(authorizationCode)
    ) {
      throw new ServiceUnavailableException(
        'Monnify authorization details are invalid.',
      );
    }
    return this.authorized<Record<string, unknown>>(
      '/api/v2/disbursements/single/validate-otp',
      {
        method: 'POST',
        body: JSON.stringify({ reference, authorizationCode }),
      },
    );
  }

  async resendSingleTransferOtp(reference: string) {
    this.assertDisbursementsEnabled();
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(reference)) {
      throw new BadRequestException('Monnify reference is invalid.');
    }
    return this.authorized<Record<string, unknown>>(
      '/api/v2/disbursements/single/resend-otp',
      {
        method: 'POST',
        body: JSON.stringify({ reference }),
      },
    );
  }

  async getSingleTransferStatus(reference: string) {
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(reference)) {
      throw new ServiceUnavailableException('Monnify reference is invalid.');
    }
    return this.authorized<Record<string, unknown>>(
      `/api/v2/disbursements/single/summary?reference=${encodeURIComponent(reference)}`,
    );
  }
}
