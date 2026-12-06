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
      path: '/api/v1/wallet/transfer',
      screen: 'TransferScreen',
      statusCode: 400,
    });
    expect(JSON.stringify(record)).not.toContain('1234');
    expect(JSON.stringify(record)).not.toContain('0123456789');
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
});
