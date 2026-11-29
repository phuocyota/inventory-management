import type { Request, Response } from 'express';
import { DomainError } from '@inventory-platform/core';
import type { TenantContext } from '../../shared/context.js';
import type { MutationRequest } from '../idempotency/mutation.service.js';

export interface AppRequest extends Request {
  requestId: string;
  ctx?: TenantContext;
}

export function ctxOf(req: AppRequest): TenantContext {
  if (!req.ctx) throw new DomainError('UNAUTHENTICATED', 'Chưa xác thực');
  return req.ctx;
}

export function mutationRequest(req: AppRequest): MutationRequest {
  const key = req.headers['idempotency-key'];
  return { method: req.method, path: req.path, idempotencyKey: typeof key === 'string' ? key : undefined, body: req.body };
}

export function sendMutation<T>(res: Response, r: { status: number; body: T; replayed: boolean }): T {
  res.status(r.status);
  if (r.replayed) res.setHeader('Idempotent-Replayed', 'true');
  return r.body;
}
