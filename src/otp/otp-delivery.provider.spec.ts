import { ServiceUnavailableException } from '@nestjs/common';
import { ConfiguredOtpDeliveryProvider } from './otp-delivery.provider';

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
  });

  it('converts a network error or timeout into a safe delivery error', async () => {
    fetchSpy.mockRejectedValue(new Error('network failure containing private details'));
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
    } as Response);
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
    } as unknown as Response);
    const provider = new ConfiguredOtpDeliveryProvider();

    await expect(
      provider.send('08030000000', '123456', 'SIGNUP_VERIFICATION'),
    ).rejects.toThrow('SMS delivery could not be confirmed');
  });

  it('accepts the documented Termii success response', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ code: 'ok', message_id: 'test-message-id' }),
    } as Response);
    const provider = new ConfiguredOtpDeliveryProvider();

    await expect(
      provider.send('08030000000', '123456', 'SIGNUP_VERIFICATION'),
    ).resolves.toBeUndefined();

    const [, request] = fetchSpy.mock.calls[0];
    expect(request?.body).toContain('234803000000');
  });
});
