import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import type { Logger } from '../logger.js';
import type { AppRequest } from './request.js';

/** X-Request-Id (nhận nếu hợp lệ, không thì sinh) + access log JSON một dòng/request. */
export function requestContext(logger: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const r = req as AppRequest;
    const incoming = req.headers['x-request-id'];
    r.requestId = typeof incoming === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(incoming) ? incoming : randomUUID();
    res.setHeader('X-Request-Id', r.requestId);
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      logger.info(
        {
          requestId: r.requestId,
          method: req.method,
          path: req.originalUrl.split('?')[0],
          status: res.statusCode,
          durationMs: Number(process.hrtime.bigint() - start) / 1e6,
          applicationId: r.ctx?.applicationId,
          tenantId: r.ctx?.tenantId,
        },
        'request',
      );
    });
    next();
  };
}
