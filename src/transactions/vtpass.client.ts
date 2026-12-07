import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  GatewayTimeoutException,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
type VtpassPayload = Record<string, unknown>;
type VtpassResponse = Record<string, any>;
type VtpassEnvironment = 'sandbox' | 'live';

@Injectable()
export class VtpassClient {
  private readonly logger = new Logger(VtpassClient.name);
  private readonly catalogueCache = new Map<
    string,
    { expiresAt: number; value: VtpassResponse }
  >();
  private readonly catalogueRequests = new Map<
    string,
    Promise<VtpassResponse>
  >();
  private readonly catalogueCacheTtlMs = 30_000;
  private readonly catalogueCacheMaxEntries = 100;

  private cloneResponse(value: VtpassResponse): VtpassResponse {
    return JSON.parse(JSON.stringify(value)) as VtpassResponse;
  }

  private async cachedCatalogueGet(path: string): Promise<VtpassResponse> {
    // Validate the current endpoint and credentials before consulting cache.
    // Removing or rotating credentials must never leave a stale cache serving
    // data as though the provider connection were still configured.
    const baseUrl = this.baseUrl();
    this.credentials('GET');
    const cacheKey = `${baseUrl}:${path}`;
    const now = Date.now();
    const cached = this.catalogueCache.get(cacheKey);

    if (cached && cached.expiresAt > now) {
      return this.cloneResponse(cached.value);
    }
    if (cached) this.catalogueCache.delete(cacheKey);

    const inFlight = this.catalogueRequests.get(cacheKey);
    if (inFlight !== undefined)
      return inFlight.then((value) => this.cloneResponse(value));

    const request = this.request(path, 'GET')
      .then((value) => {
        this.catalogueCache.set(cacheKey, {
          expiresAt: Date.now() + this.catalogueCacheTtlMs,
          value: this.cloneResponse(value),
        });
        while (this.catalogueCache.size > this.catalogueCacheMaxEntries) {
          const oldestKey = this.catalogueCache.keys().next().value;
          if (oldestKey === undefined) break;
          this.catalogueCache.delete(oldestKey);
        }
        return value;
      })
      .finally(() => {
        this.catalogueRequests.delete(cacheKey);
      });

    this.catalogueRequests.set(cacheKey, request);
    return request.then((value) => this.cloneResponse(value));
  }
  private environment(): VtpassEnvironment {
    const configured = (process.env.VTPASS_ENVIRONMENT || 'sandbox')
      .trim()
      .toLowerCase();
    if (configured !== 'sandbox' && configured !== 'live')
      throw new ServiceUnavailableException(
        'VTpass environment is not configured safely.',
      );
    return configured;
  }
  private baseUrl(): string {
    const live = this.environment() === 'live';
    const configured = live
      ? process.env.VTPASS_LIVE_BASE_URL || ''
      : process.env.VTPASS_SANDBOX_BASE_URL || 'https://sandbox.vtpass.com/api';
    let parsed: URL;
    try {
      parsed = new URL(configured);
    } catch {
      throw new ServiceUnavailableException(
        'VTpass ' +
          (live ? 'live' : 'sandbox') +
          ' endpoint is not configured. Set ' +
          (live ? 'VTPASS_LIVE_BASE_URL' : 'VTPASS_SANDBOX_BASE_URL') +
          ' to the official HTTPS VTpass API base URL.',
      );
    }
    // Both environments must use the provider's TLS endpoint. In particular,
    // never let a misconfigured sandbox URL redirect provider credentials to
    // an arbitrary host.
    if (
      parsed.protocol !== 'https:' ||
      !/(^|\.)vtpass\.com$/i.test(parsed.hostname) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      throw new ServiceUnavailableException(
        'VTpass ' +
          (live ? 'live' : 'sandbox') +
          ' endpoint must be an HTTPS VTpass host without credentials, query strings or fragments.',
      );
    }
    return parsed.toString().replace(/\/+$/, '');
  }
  private credentials(method: 'GET' | 'POST') {
    const live = this.environment() === 'live';
    const apiKey = live
      ? process.env.VTPASS_LIVE_API_KEY
      : process.env.VTPASS_API_KEY;
    const publicKey = live
      ? process.env.VTPASS_LIVE_PUBLIC_KEY
      : process.env.VTPASS_PUBLIC_KEY;
    const secretKey = live
      ? process.env.VTPASS_LIVE_SECRET_KEY
      : process.env.VTPASS_SECRET_KEY;
    const requiredNames =
      method === 'GET'
        ? live
          ? 'VTPASS_LIVE_API_KEY and VTPASS_LIVE_PUBLIC_KEY'
          : 'VTPASS_API_KEY and VTPASS_PUBLIC_KEY'
        : live
          ? 'VTPASS_LIVE_API_KEY and VTPASS_LIVE_SECRET_KEY'
          : 'VTPASS_API_KEY and VTPASS_SECRET_KEY';
    if (method === 'GET' ? !apiKey || !publicKey : !apiKey || !secretKey)
      throw new ServiceUnavailableException(
        `VTpass ${live ? 'live' : 'sandbox'} credentials are incomplete for this ${method} request. Configure ${requiredNames} in the backend environment; do not put these values in the mobile app.`,
      );
    return { apiKey, publicKey, secretKey };
  }
  private async request(
    path: string,
    method: 'GET' | 'POST',
    payload?: VtpassPayload,
  ): Promise<VtpassResponse> {
    const baseUrl = this.baseUrl();
    const credentials = this.credentials(method);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'api-key': credentials.apiKey,
      ...(method === 'GET'
        ? { 'public-key': credentials.publicKey }
        : { 'secret-key': credentials.secretKey }),
    };
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/${path}`, {
        method,
        headers,
        redirect: 'error',
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError')
        throw new GatewayTimeoutException(
          'VTpass did not respond in time. The transaction must be checked before retrying.',
        );
      this.logger.warn(
        `VTpass network error on ${path}: ${error instanceof Error ? error.name : 'unknown'}`,
      );
      throw new ServiceUnavailableException(
        'VTpass is temporarily unreachable.',
      );
    }
    if (!response.ok) {
      this.logger.warn(`VTpass returned HTTP ${response.status} for ${path}`);
      throw new ServiceUnavailableException(
        'VTpass could not process the request.',
      );
    }
    try {
      return (await response.json()) as VtpassResponse;
    } catch {
      throw new ServiceUnavailableException(
        'VTpass returned an invalid response.',
      );
    }
  }
  isPurchaseEnabled(): boolean {
    const environment = this.environment();
    const commonGate = process.env.VTPASS_BILL_PAYMENTS_ENABLED === 'true';
    const gatesSatisfied =
      environment === 'sandbox'
        ? process.env.NODE_ENV !== 'production' &&
          commonGate &&
          process.env.VTPASS_SANDBOX_PURCHASES_ENABLED === 'true' &&
          process.env.VTPASS_SANDBOX_VERIFIED === 'true'
        : process.env.NODE_ENV === 'production' &&
          commonGate &&
          process.env.VTPASS_LIVE_PURCHASES_ENABLED === 'true' &&
          process.env.VTPASS_LIVE_VERIFIED === 'true';

    if (!gatesSatisfied) return false;

    // Feature readiness includes the credentials and destination URL needed
    // to execute a purchase, so the mobile UI never offers a dead-end flow.
    try {
      this.credentials('POST');
      this.baseUrl();
      return true;
    } catch {
      return false;
    }
  }

  assertPurchaseConfigured() {
    if (!this.isPurchaseEnabled()) {
      throw new ServiceUnavailableException(
        'VTpass purchases are disabled. Sandbox purchases require the explicit non-production sandbox gates; live purchases require all production verification gates.',
      );
    }
    this.credentials('POST');
    this.baseUrl();
  }
  getServices(identifier: string) {
    if (!/^[a-z][a-z0-9-]{1,30}$/i.test(identifier))
      throw new ServiceUnavailableException('Invalid VTpass service category.');
    return this.cachedCatalogueGet(
      `services?identifier=${encodeURIComponent(identifier)}`,
    );
  }
  getServiceVariations(serviceId: string) {
    if (!/^[a-z0-9-]{2,80}$/i.test(serviceId))
      throw new ServiceUnavailableException(
        'Invalid VTpass service identifier.',
      );
    return this.cachedCatalogueGet(
      `service-variations?serviceID=${encodeURIComponent(serviceId)}`,
    );
  }
  verifyCustomer(payload: VtpassPayload) {
    return this.request('merchant-verify', 'POST', payload);
  }
  purchase(payload: VtpassPayload) {
    this.assertPurchaseConfigured();
    return this.request('pay', 'POST', payload);
  }
  requery(requestId: string) {
    return this.request('requery', 'POST', { request_id: requestId });
  }
  createRequestId(now = new Date()): string {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Lagos',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
    const value = (type: string) =>
      parts.find((part) => part.type === type)?.value ?? '';
    return (
      value('year') +
      value('month') +
      value('day') +
      value('hour') +
      value('minute') +
      randomBytes(5).toString('hex').toUpperCase()
    );
  }
}
