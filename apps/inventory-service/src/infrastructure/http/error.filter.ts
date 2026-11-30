import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { ERROR_STATUS, type ErrorBody, type ErrorCode } from '@inventory-platform/contracts';
import { DomainError } from '@inventory-platform/core';
import { translateDbError } from '../../shared/pg-errors.js';
import type { Logger } from '../logger.js';
import type { AppRequest } from './request.js';

function httpCode(status: number): ErrorCode {
  if (status === 404) return 'NOT_FOUND';
  if (status === 401) return 'UNAUTHENTICATED';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 400 && status < 500) return 'VALIDATION_FAILED';
  return 'INTERNAL_ERROR';
}

export function toErrorResponse(e: unknown, requestId: string | undefined, logger: Logger): { status: number; body: ErrorBody } {
  let err: DomainError | null = e instanceof DomainError ? e : translateDbError(e);
  if (!err && e instanceof HttpException) {
    const s = e.getStatus();
    err = new DomainError(httpCode(s), s === 404 ? 'Không tìm thấy' : e.message);
  }
  if (!err && e && typeof e === 'object' && 'type' in e && typeof (e as { status?: unknown }).status === 'number') {
    // lỗi của body-parser (JSON hỏng, body quá lớn)
    const s = (e as unknown as { status: number }).status;
    err = new DomainError('VALIDATION_FAILED', s === 413 ? 'Body quá lớn' : 'Body không phải JSON hợp lệ');
  }
  if (!err) {
    logger.error({ err: e, requestId }, 'unhandled error');
    err = new DomainError('INTERNAL_ERROR', 'Lỗi hệ thống');
  } else if (err.code === 'INTERNAL_ERROR') {
    logger.error({ err: e, requestId }, err.message);
  }
  const status = (ERROR_STATUS as Record<string, number>)[err.code] ?? 500;
  const body: ErrorBody = { error: { code: err.code, message: err.message, requestId } };
  if (err.details !== undefined) body.error.details = err.details;
  return { status, body };
}

function retryAfter(details: unknown): number | undefined {
  const v = details && typeof details === 'object' ? (details as { retryAfterSeconds?: unknown }).retryAfterSeconds : undefined;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.ceil(v) : undefined;
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<AppRequest>();
    const res = http.getResponse<Response>();
    const { status, body } = toErrorResponse(exception, req.requestId, this.logger);
    if (status === 429) res.setHeader('Retry-After', String(retryAfter(body.error.details) ?? 60));
    if (status === 503) res.setHeader('Retry-After', '1');
    res.status(status).json(body);
  }
}

/** Express error middleware cho lỗi xảy ra trước router Nest (body-parser). */
export function bodyErrorHandler(logger: Logger) {
  return (err: unknown, req: Request, res: Response, next: NextFunction): void => {
    if (res.headersSent) return next(err);
    const { status, body } = toErrorResponse(err, (req as AppRequest).requestId, logger);
    res.status(status).json(body);
  };
}
