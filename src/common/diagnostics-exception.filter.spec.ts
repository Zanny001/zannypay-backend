import { BadRequestException } from '@nestjs/common';
import { DiagnosticsExceptionFilter } from './diagnostics-exception.filter';

describe('DiagnosticsExceptionFilter', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns the request correlation ID with a standard HTTP exception', () => {
    const request = {
      requestId: 'zp-test-request-123',
      clientScreen: 'TransferScreen',
      method: 'POST',
      path: '/api/v1/wallet/transfer',
      route: { path: '/wallet/transfer' },
      body: { pin: '1234', accountNumber: '0123456789' },
    };
    const response = {
      headersSent: false,
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: () => response,
      }),
    } as any;
    const log = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    new DiagnosticsExceptionFilter().catch(
      new BadRequestException('Invalid transfer request'),
      host,
    );

    expect(response.status).toHaveBeenCalledWith(400);
    expect(response.json).toHaveBeenCalledWith({
      statusCode: 400,
      message: 'Invalid transfer request',
      requestId: 'zp-test-request-123',
    });
    expect(log).toHaveBeenCalledTimes(1);
    const record = JSON.parse(log.mock.calls[0][0]);
    expect(record).toMatchObject({
      event: 'api_fault',
      requestId: 'zp-test-request-123',
      method: 'POST',
      path: '/wallet/transfer',
      screen: 'TransferScreen',
      statusCode: 400,
    });
    expect(JSON.stringify(record)).not.toContain('1234');
    expect(JSON.stringify(record)).not.toContain('0123456789');
    expect(JSON.stringify(record)).not.toContain('Invalid transfer request');
  });

  it('logs only allowlisted Paystack diagnostics from a structured provider exception', () => {
    const response = {
      headersSent: false,
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({
          requestId: 'zp-paystack-diagnostic-123',
          method: 'GET',
          route: { path: '/wallet/resolve-bank-account' },
        }),
        getResponse: () => response,
      }),
    } as any;
    const log = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    new DiagnosticsExceptionFilter().catch(
      new BadRequestException({
        message: 'Could not resolve account 0123456789',
        diagnosticCode: 'PAYSTACK_BANK_ACCOUNT_RESOLUTION_REJECTED',
        providerHttpStatus: 400,
        providerErrorCategory: 'account_not_resolved',
        rawProviderResponse: 'must-not-be-logged',
      }),
      host,
    );

    const record = JSON.parse(log.mock.calls[0][0]);
    expect(record).toMatchObject({
      event: 'api_fault',
      diagnosticCode: 'PAYSTACK_BANK_ACCOUNT_RESOLUTION_REJECTED',
      providerHttpStatus: 400,
      providerErrorCategory: 'account_not_resolved',
    });
    expect(JSON.stringify(record)).not.toContain('0123456789');
    expect(JSON.stringify(record)).not.toContain('must-not-be-logged');
    expect(JSON.stringify(record)).not.toContain('Could not resolve account');
  });

  it('does not write a second response when headers have already been sent', () => {
    const response = {
      headersSent: true,
      status: jest.fn(),
      json: jest.fn(),
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({
          requestId: 'zp-test-request-456',
          method: 'GET',
          path: '/api/v1/profile',
        }),
        getResponse: () => response,
      }),
    } as any;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    new DiagnosticsExceptionFilter().catch(
      new BadRequestException('Invalid request'),
      host,
    );

    expect(response.status).not.toHaveBeenCalled();
    expect(response.json).not.toHaveBeenCalled();
  });

  it('persists a sanitized API fault for the admin diagnostics feed', () => {
    const analytics = { track: jest.fn().mockResolvedValue(undefined) };
    const response = {
      headersSent: false,
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({
          requestId: 'zp-api-fault-123456',
          clientScreen: 'TransferScreen',
          method: 'POST',
          path: '/api/v1/wallet/transfer',
          route: { path: '/wallet/transfer' },
          body: { pin: '4321', accountNumber: '1234567890' },
        }),
        getResponse: () => response,
      }),
    } as any;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    new DiagnosticsExceptionFilter(analytics as any).catch(
      new BadRequestException('Transfer rejected'),
      host,
    );

    expect(analytics.track).toHaveBeenCalledWith(
      'api_fault',
      expect.objectContaining({
        platform: 'backend',
        properties: expect.objectContaining({
          requestId: 'zp-api-fault-123456',
          screen: 'TransferScreen',
          method: 'POST',
          path: '/wallet/transfer',
          statusCode: 400,
          errorName: 'BadRequestException',
        }),
      }),
    );
    const properties = analytics.track.mock.calls[0][1].properties;
    expect(JSON.stringify(properties)).not.toContain('4321');
    expect(JSON.stringify(properties)).not.toContain('1234567890');
    expect(JSON.stringify(properties)).not.toContain('Transfer rejected');
  });
});
