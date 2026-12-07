import { VtpassClient } from './vtpass.client';

describe('VtpassClient', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      VTPASS_ENVIRONMENT: 'sandbox',
      VTPASS_API_KEY: 'test-api-key',
      VTPASS_PUBLIC_KEY: 'test-public-key',
      VTPASS_SECRET_KEY: 'test-secret-key',
    };
    global.fetch = jest.fn<typeof fetch>();
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  it('uses the sandbox base URL and public key for GET catalogue calls', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ response_description: '000', content: [] }),
    });
    await new VtpassClient().getServices('data');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://sandbox.vtpass.com/api/services?identifier=data',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          'api-key': 'test-api-key',
          'public-key': 'test-public-key',
        }),
      }),
    );
  });

  it('caches successful catalogue responses briefly and returns independent copies', async () => {
    const response = {
      response_description: '000',
      content: [{ serviceID: 'mtn' }],
    };
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => response,
    });

    const client = new VtpassClient();
    const first = await client.getServices('airtime');
    first.content.push({ serviceID: 'mutated-by-caller' });
    const second = await client.getServices('airtime');

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(second.content).toEqual([{ serviceID: 'mtn' }]);
  });

  it('coalesces simultaneous requests for the same catalogue resource', async () => {
    let resolveFetch: ((value: unknown) => void) | undefined;
    (global.fetch as jest.Mock).mockReturnValue(
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    );

    const client = new VtpassClient();
    const first = client.getServices('data');
    const second = client.getServices('data');
    expect(global.fetch).toHaveBeenCalledTimes(1);

    resolveFetch?.({
      ok: true,
      json: async () => ({ response_description: '000', content: [] }),
    });
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
  });

  it('does not serve a cached catalogue after required credentials are removed', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ response_description: '000', content: [] }),
    });

    const client = new VtpassClient();
    await client.getServices('airtime');
    delete process.env.VTPASS_API_KEY;

    await expect(client.getServices('airtime')).rejects.toThrow(
      'Configure VTPASS_API_KEY and VTPASS_PUBLIC_KEY',
    );
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('normalizes whitespace and case in the configured environment', async () => {
    Object.assign(process.env, {
      VTPASS_ENVIRONMENT: ' SANDBOX ',
      VTPASS_SANDBOX_BASE_URL: 'https://sandbox.vtpass.com/api/',
    });
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ content: [] }),
    });
    await new VtpassClient().getServices('airtime');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://sandbox.vtpass.com/api/services?identifier=airtime',
      expect.any(Object),
    );
  });

  it.each([
    'http://sandbox.vtpass.com/api',
    'https://attacker.example/api',
    'https://sandbox.vtpass.com.evil.example/api',
    'https://user:pass@sandbox.vtpass.com/api',
    'https://sandbox.vtpass.com/api?redirect=https://attacker.example',
  ])(
    'rejects unsafe sandbox endpoint %s before making a request',
    async (endpoint) => {
      process.env.VTPASS_SANDBOX_BASE_URL = endpoint;
      await expect(new VtpassClient().getServices('data')).rejects.toThrow(
        'VTpass sandbox endpoint must be an HTTPS VTpass host',
      );
      expect(global.fetch).not.toHaveBeenCalled();
    },
  );

  it('blocks wallet purchases in sandbox mode', () => {
    expect(() => new VtpassClient().assertPurchaseConfigured()).toThrow(
      'VTpass purchases are disabled.',
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('allows sandbox purchases only with both explicit sandbox gates outside production', async () => {
    Object.assign(process.env, {
      NODE_ENV: 'test',
      VTPASS_ENVIRONMENT: 'sandbox',
      VTPASS_BILL_PAYMENTS_ENABLED: 'true',
      VTPASS_SANDBOX_PURCHASES_ENABLED: 'true',
      VTPASS_SANDBOX_VERIFIED: 'true',
    });
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({
        code: '000',
        content: { transactions: { status: 'delivered' } },
      }),
    });

    const client = new VtpassClient();
    expect(client.isPurchaseEnabled()).toBe(true);
    await client.purchase({
      request_id: '202612041200ABCDEF1234',
      serviceID: 'mtn',
    });

    expect(global.fetch).toHaveBeenCalledWith(
      'https://sandbox.vtpass.com/api/pay',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'api-key': 'test-api-key',
          'secret-key': 'test-secret-key',
        }),
      }),
    );
  });

  it('does not report sandbox purchase readiness when sandbox credentials are missing', () => {
    Object.assign(process.env, {
      NODE_ENV: 'test',
      VTPASS_ENVIRONMENT: 'sandbox',
      VTPASS_BILL_PAYMENTS_ENABLED: 'true',
      VTPASS_SANDBOX_PURCHASES_ENABLED: 'true',
      VTPASS_SANDBOX_VERIFIED: 'true',
    });
    delete process.env.VTPASS_API_KEY;
    delete process.env.VTPASS_SECRET_KEY;

    expect(new VtpassClient().isPurchaseEnabled()).toBe(false);
  });

  it('keeps sandbox purchases disabled in production even when sandbox flags are set', () => {
    Object.assign(process.env, {
      NODE_ENV: 'production',
      VTPASS_ENVIRONMENT: 'sandbox',
      VTPASS_BILL_PAYMENTS_ENABLED: 'true',
      VTPASS_SANDBOX_PURCHASES_ENABLED: 'true',
      VTPASS_SANDBOX_VERIFIED: 'true',
    });

    expect(new VtpassClient().isPurchaseEnabled()).toBe(false);
    expect(() => new VtpassClient().assertPurchaseConfigured()).toThrow(
      'VTpass purchases are disabled.',
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('explains which live endpoint variable is missing without falling back to sandbox', async () => {
    Object.assign(process.env, { VTPASS_ENVIRONMENT: 'live' });
    delete process.env.VTPASS_LIVE_BASE_URL;

    await expect(new VtpassClient().getServices('airtime')).rejects.toThrow(
      'Set VTPASS_LIVE_BASE_URL to the official HTTPS VTpass API base URL.',
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('uses separate live credentials and endpoint after all live gates are enabled', async () => {
    Object.assign(process.env, {
      NODE_ENV: 'production',
      VTPASS_ENVIRONMENT: 'live',
      VTPASS_LIVE_BASE_URL: 'https://vtpass.com/api',
      VTPASS_LIVE_API_KEY: 'live-api',
      VTPASS_LIVE_SECRET_KEY: 'live-secret',
      VTPASS_LIVE_PURCHASES_ENABLED: 'true',
      VTPASS_LIVE_VERIFIED: 'true',
      VTPASS_BILL_PAYMENTS_ENABLED: 'true',
    });
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ code: '000' }),
    });
    await new VtpassClient().purchase({ request_id: 'REQ1' });
    expect(global.fetch).toHaveBeenCalledWith(
      'https://vtpass.com/api/pay',
      expect.objectContaining({
        headers: expect.objectContaining({
          'api-key': 'live-api',
          'secret-key': 'live-secret',
        }),
      }),
    );
  });

  it('rejects HTTP redirects on authenticated provider requests', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ code: '000' }),
    });
    await new VtpassClient().requery('202611241925ABCDEF1234');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://sandbox.vtpass.com/api/requery',
      expect.objectContaining({ redirect: 'error' }),
    );
  });

  it('uses the secret key for POST requests', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ code: '000' }),
    });
    await new VtpassClient().requery('202611241925ABCDEF1234');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://sandbox.vtpass.com/api/requery',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'api-key': 'test-api-key',
          'secret-key': 'test-secret-key',
        }),
        body: JSON.stringify({ request_id: '202611241925ABCDEF1234' }),
      }),
    );
  });

  it('fails closed when credentials are missing', async () => {
    delete process.env.VTPASS_PUBLIC_KEY;
    await expect(new VtpassClient().getServices('data')).rejects.toThrow(
      'VTpass sandbox credentials are incomplete for this GET request. Configure VTPASS_API_KEY and VTPASS_PUBLIC_KEY in the backend environment; do not put these values in the mobile app.',
    );
  });

  it('names both sandbox GET credentials when the API key is missing', async () => {
    delete process.env.VTPASS_API_KEY;
    await expect(new VtpassClient().getServices('data')).rejects.toThrow(
      'Configure VTPASS_API_KEY and VTPASS_PUBLIC_KEY in the backend environment',
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('does not require the POST secret key for read-only catalogue requests', async () => {
    delete process.env.VTPASS_SECRET_KEY;
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ response_description: '000', content: [] }),
    });
    await expect(
      new VtpassClient().getServices('airtime'),
    ).resolves.toBeDefined();
  });

  it('rejects malformed service identifiers before making a request', async () => {
    expect(() => new VtpassClient().getServices('../pay')).toThrow(
      'Invalid VTpass service category.',
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('loads product variations from the documented service-variations endpoint', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({
        response_description: '000',
        content: { variations: [] },
      }),
    });
    await new VtpassClient().getServiceVariations('gotv');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://sandbox.vtpass.com/api/service-variations?serviceID=gotv',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('generates a request ID with a Lagos timestamp prefix and unique suffix', () => {
    const id = new VtpassClient().createRequestId(
      new Date('2026-11-24T18:25:00.000Z'),
    );
    expect(id).toMatch(/^202611241925[A-F0-9]{10}$/);
  });
});
