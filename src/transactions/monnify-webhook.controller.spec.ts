import { MonnifyWebhookController } from './monnify-webhook.controller';

describe('MonnifyWebhookController', () => {
  const original = { ...process.env };
  const transfers = {
    handleWebhook: jest
      .fn()
      .mockResolvedValue({ success: false, status: 'unsupported_event' }),
  };
  const controller = new MonnifyWebhookController(transfers as any);
  const response = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.MONNIFY_ENVIRONMENT = 'sandbox';
    process.env.MONNIFY_WEBHOOKS_ENABLED = 'true';
    process.env.MONNIFY_SANDBOX_WEBHOOKS_ENABLED = 'true';
    process.env.MONNIFY_WEBHOOK_IP_ALLOWLIST_ENABLED = 'false';
    response.status.mockReturnThis();
  });

  afterAll(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in original)) delete process.env[key];
    }
    Object.assign(process.env, original);
  });

  it('accepts configured sandbox notifications without a production signature', async () => {
    const rawBody = Buffer.from(
      '{"eventType":"UNSUPPORTED_EVENT","eventData":{}}',
    );
    await controller.handleWebhook(
      {
        ip: '127.0.0.1',
        rawBody,
        headers: {},
        body: { eventType: 'UNSUPPORTED_EVENT', eventData: {} },
      },
      response as any,
    );
    expect(transfers.handleWebhook).toHaveBeenCalledWith(
      'UNSUPPORTED_EVENT',
      {},
      rawBody,
    );
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith({ received: true });
  });

  it('rejects unsigned sandbox notifications when the sandbox webhook gate is off', async () => {
    process.env.MONNIFY_SANDBOX_WEBHOOKS_ENABLED = 'false';
    await expect(
      controller.handleWebhook(
        {
          ip: '127.0.0.1',
          rawBody: Buffer.from('{}'),
          headers: {},
          body: { eventType: 'UNSUPPORTED_EVENT', eventData: {} },
        },
        response as any,
      ),
    ).rejects.toThrow('Unsigned Monnify sandbox webhooks are not enabled.');
    expect(transfers.handleWebhook).not.toHaveBeenCalled();
  });

  it('requires the documented Monnify source IP in live mode', async () => {
    process.env.MONNIFY_ENVIRONMENT = 'live';
    process.env.MONNIFY_SECRET_KEY = 'live-secret';
    await expect(
      controller.handleWebhook(
        {
          ip: '203.0.113.10',
          rawBody: Buffer.from('{}'),
          headers: { 'monnify-signature': '0'.repeat(128) },
          body: { eventType: 'UNSUPPORTED_EVENT', eventData: {} },
        },
        response as any,
      ),
    ).rejects.toThrow('Monnify webhook source IP is not allowed.');
    expect(transfers.handleWebhook).not.toHaveBeenCalled();
  });
});
