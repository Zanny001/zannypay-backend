import { ServiceUnavailableException } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import { ConfiguredOtpDeliveryProvider } from './otp-delivery.provider';

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(),
}));

describe('ConfiguredOtpDeliveryProvider', () => {
  const originalEnv = { ...process.env };
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    process.env.TERMII_API_KEY = 'termii-test-key';
    process.env.TERMII_SENDER_ID = 'ZannyPayTest';
    process.env.TERMII_BASE_URL = 'https://termii.example.test';
    fetchSpy = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    fetchSpy.mockRestore();
    jest.clearAllMocks();
  });

  it('converts a network error or timeout into a safe delivery error', async () => {
    fetchSpy.mockRejectedValue(
      new Error('network failure containing private details'),
    );
    const provider = new ConfiguredOtpDeliveryProvider();

    await expect(
      provider.send('08030000000', '123456', 'SIGNUP_VERIFICATION'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('rejects a non-success HTTP response without exposing provider details', async () => {
    fetchSpy.mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => ({}),
    });
    const provider = new ConfiguredOtpDeliveryProvider();

    await expect(
      provider.send('08030000000', '123456', 'SIGNUP_VERIFICATION'),
    ).rejects.toThrow('SMS delivery is temporarily unavailable');
  });

  it('rejects an unreadable provider response', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('invalid json');
      },
    });
    const provider = new ConfiguredOtpDeliveryProvider();

    await expect(
      provider.send('08030000000', '123456', 'SIGNUP_VERIFICATION'),
    ).rejects.toThrow('SMS delivery could not be confirmed');
  });

  it('rejects SMTP delivery when the configured relay did not accept the target address', async () => {
    process.env.SMTP_HOST = 'smtp.example.test';
    process.env.SMTP_USER = 'zannypay@example.test';
    process.env.SMTP_PASS = 'test-password';
    const sendMail = jest.fn().mockResolvedValue({
      accepted: [],
      rejected: ['customer@example.test'],
    });
    const close = jest.fn();
    jest.mocked(nodemailer.createTransport).mockReturnValue({
      sendMail,
      close,
    } as any);
    const provider = new ConfiguredOtpDeliveryProvider();

    await expect(
      provider.send('customer@example.test', '123456', 'EMAIL_VERIFICATION'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('accepts the documented Termii success response', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ code: 'ok', message_id: 'test-message-id' }),
    });
    const provider = new ConfiguredOtpDeliveryProvider();

    await expect(
      provider.send('08030000000', '123456', 'SIGNUP_VERIFICATION'),
    ).resolves.toBeUndefined();

    const [, request] = fetchSpy.mock.calls[0];
    expect(request?.body).toContain('234803000000');
  });
});
