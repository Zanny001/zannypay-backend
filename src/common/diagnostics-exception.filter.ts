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

    // Only copy a strict allowlist of non-sensitive provider diagnostics from
    // structured exceptions. Never log provider messages or request data.
    const exceptionPayload =
      payload && typeof payload === 'object'
        ? (payload as Record<string, unknown>)
        : {};
    const diagnosticCode =
      typeof exceptionPayload.diagnosticCode === 'string' &&
      /^PAYSTACK_[A-Z0-9_]{1,80}$/.test(exceptionPayload.diagnosticCode)
        ? exceptionPayload.diagnosticCode
        : undefined;
    const providerHttpStatus =
      Number.isInteger(exceptionPayload.providerHttpStatus) &&
      Number(exceptionPayload.providerHttpStatus) >= 400 &&
      Number(exceptionPayload.providerHttpStatus) <= 599
        ? Number(exceptionPayload.providerHttpStatus)
        : undefined;
    const allowedProviderErrorCategories = [
      'provider_rejected',
      'provider_auth_or_permission',
      'provider_unavailable',
      'bank_code_rejected',
      'account_not_resolved',
      'account_number_mismatch',
      'account_name_missing',
    ];
    const providerErrorCategory =
      typeof exceptionPayload.providerErrorCategory === 'string' &&
      allowedProviderErrorCategories.includes(
        exceptionPayload.providerErrorCategory,
      )
        ? exceptionPayload.providerErrorCategory
        : undefined;
    const safeProviderDiagnostic = {
      ...(diagnosticCode ? { diagnosticCode } : {}),
      ...(providerHttpStatus ? { providerHttpStatus } : {}),
      ...(providerErrorCategory ? { providerErrorCategory } : {}),
    };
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
        ...safeProviderDiagnostic,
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
          path: route,
          screen: request.clientScreen || 'unknown',
          statusCode: status,
          errorName,
          ...safeProviderDiagnostic,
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
