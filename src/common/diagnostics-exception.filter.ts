import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Request, Response } from 'express';
import {
  AnalyticsService,
  ANALYTICS_EVENTS,
} from '../analytics/analytics.service';

@Catch()
export class DiagnosticsExceptionFilter implements ExceptionFilter {
  constructor(private readonly analytics?: AnalyticsService) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<
      Request & { requestId?: string; clientScreen?: string }
    >();
    const response = http.getResponse<Response>();
    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;
    const payload =
      exception instanceof HttpException
        ? exception.getResponse()
        : { message: 'An unexpected error occurred.' };
    const message =
      typeof payload === 'string'
        ? payload
        : (payload as { message?: string | string[] }).message;
    const requestId = request.requestId || 'unavailable';
    const route =
      (request as Request & { route?: { path?: string } }).route?.path ||
      'unmatched_route';

    // Deliberately omit request bodies, headers, query values, and exception
    // messages: they can contain financial identifiers or user-supplied data.
    const errorName =
      exception instanceof Error ? exception.name : 'UnknownError';
    const stackTrace =
      exception instanceof Error && exception.stack
        ? exception.stack.split('\n').slice(1).join('\n').slice(0, 4000)
        : '';
    console.error(
      JSON.stringify({
        event: 'api_fault',
        requestId,
        method: request.method,
        path: route,
        screen: request.clientScreen || 'unknown',
        statusCode: status,
        errorName,
        stackTrace,
        timestamp: new Date().toISOString(),
      }),
    );

    if (this.analytics) {
      void this.analytics.track(ANALYTICS_EVENTS.API_FAULT, {
        platform: 'backend',
        properties: {
          requestId,
          method: request.method,
          path: request.path,
          screen: request.clientScreen || 'unknown',
          statusCode: status,
          errorName,
          stackTrace,
        },
      });
    }

    if (response.headersSent) return;
    response.status(status).json({
      statusCode: status,
      message: message || 'An unexpected error occurred.',
      requestId,
    });
  }
}
