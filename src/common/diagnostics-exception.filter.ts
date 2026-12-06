import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Request, Response } from 'express';

@Catch()
export class DiagnosticsExceptionFilter implements ExceptionFilter {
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

    // Deliberately omit request bodies, headers, query values, and user data:
    // financial identifiers, PINs and credentials must never enter logs.
    console.error(
      JSON.stringify({
        event: 'api_fault',
        requestId,
        method: request.method,
        path: request.path,
        screen: request.clientScreen || 'unknown',
        statusCode: status,
        message: Array.isArray(message) ? message.join('; ') : message,
        stack: exception instanceof Error ? exception.stack : undefined,
        timestamp: new Date().toISOString(),
      }),
    );

    if (response.headersSent) return;
    response.status(status).json({
      statusCode: status,
      message: message || 'An unexpected error occurred.',
      requestId,
    });
  }
}
