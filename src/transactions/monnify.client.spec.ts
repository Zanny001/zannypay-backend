import { ServiceUnavailableException } from '@nestjs/common';
import {
  MonnifyClient,
  MonnifyDefinitiveRejectionException,
} from './monnify.client';

describe('MonnifyClient', () => {
  const original = { ...process.env };
  const originalFetch = global.fetch;
  let service: MonnifyClient;

  beforeEach(() => {
    process.env.MONNIFY_ENVIRONMENT = 'sandbox';
    process.env.MONNIFY_API_BASE_URL = 'https://sandbox.monnify.com';
    process.env.MONNIFY_API_KEY = 'MK_TEST_example';
    process.env.MONNIFY_SECRET_KEY = 'sandbox-secret';
    process.env.MONNIFY_DISBURSEMENTS_ENABLED = 'false';
    service = new MonnifyClient();
    global.fetch = jest.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    for (const key of Object.keys(process.env)) {
      if (!(key in original)) delete process.env[key];
    }
    Object.assign(process.env, original);
  });

  it('authenticates once and reuses the bearer token for read-only calls', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          requestSuccessful: true,
          responseCode: '0',
          responseBody: { accessToken: 'sandbox-token', expiresIn: 3600 },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          requestSuccessful: true,
          responseCode: '0',
          responseBody: [{ name: 'Test Bank', code: '058' }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          requestSuccessful: true,
          responseCode: '0',
          responseBody: {
            accountNumber: '0123456789',
            accountName: 'Test Recipient',
            bankCode: '058',
            bankName: 'Test Bank',
          },
        }),
      });

    await expect(service.listBanks()).resolves.toEqual([
      { name: 'Test Bank', code: '058' },
    ]);
    await expect(
      service.resolveBankAccount('0123456789', '058'),
    ).resolves.toMatchObject({ accountName: 'Test Recipient' });

    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(
      (global.fetch as jest.Mock).mock.calls[1][1].headers.Authorization,
    ).toBe('Bearer sandbox-token');
  });

  it('classifies a provider 4xx response as a definitive rejection', async () => {
    process.env.MONNIFY_DISBURSEMENTS_ENABLED = 'true';
    process.env.MONNIFY_SOURCE_ACCOUNT_NUMBER = '9999999999';
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          requestSuccessful: true,
          responseCode: '0',
          responseBody: { accessToken: 'sandbox-token', expiresIn: 3600 },
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({
          requestSuccessful: false,
          responseCode: 'D04',
        }),
      });

    await expect(
      service.initiateSingleTransfer({
        amount: 100,
        reference: 'zp-test-reference-123',
        narration: 'Sandbox test',
        destinationBankCode: '058',
        destinationAccountNumber: '0123456789',
        destinationAccountName: 'Test Recipient',
      }),
    ).rejects.toBeInstanceOf(MonnifyDefinitiveRejectionException);
  });

  it('keeps provider code 99 ambiguous until status verification', async () => {
    process.env.MONNIFY_DISBURSEMENTS_ENABLED = 'true';
    process.env.MONNIFY_SOURCE_ACCOUNT_NUMBER = '9999999999';
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          requestSuccessful: true,
          responseCode: '0',
          responseBody: { accessToken: 'sandbox-token', expiresIn: 3600 },
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({
          requestSuccessful: false,
          responseCode: '99',
        }),
      });

    const request = service.initiateSingleTransfer({
      amount: 100,
      reference: 'zp-test-reference-123',
      narration: 'Sandbox test',
      destinationBankCode: '058',
      destinationAccountNumber: '0123456789',
      destinationAccountName: 'Test Recipient',
    });
    await expect(request).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(request).rejects.not.toBeInstanceOf(
      MonnifyDefinitiveRejectionException,
    );
  });


  it('resends merchant OTP against the existing transfer reference', async () => {
    process.env.MONNIFY_DISBURSEMENTS_ENABLED = 'true';
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          requestSuccessful: true,
          responseCode: '0',
          responseBody: { accessToken: 'sandbox-token', expiresIn: 3600 },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          requestSuccessful: true,
          responseCode: '0',
          responseBody: { reference: 'zp-test-reference-123' },
        }),
      });

    await expect(
      service.resendSingleTransferOtp('zp-test-reference-123'),
    ).resolves.toEqual({ reference: 'zp-test-reference-123' });

    expect(global.fetch).toHaveBeenLastCalledWith(
      'https://sandbox.monnify.com/api/v2/disbursements/single/resend-otp',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ reference: 'zp-test-reference-123' }),
      }),
    );
  });

  it('rejects environment and base URL mismatches before making a request', async () => {
    process.env.MONNIFY_API_BASE_URL = 'https://api.monnify.com';
    await expect(service.listBanks()).rejects.toThrow(
      'Monnify API URL does not match the selected environment.',
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('does not initiate a payout while disbursements are disabled', async () => {
    await expect(
      service.initiateSingleTransfer({
        amount: 100,
        reference: 'zp-test-reference-123',
        narration: 'Sandbox test',
        destinationBankCode: '058',
        destinationAccountNumber: '0123456789',
        destinationAccountName: 'Test Recipient',
      }),
    ).rejects.toThrow('Monnify disbursements are disabled.');
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
