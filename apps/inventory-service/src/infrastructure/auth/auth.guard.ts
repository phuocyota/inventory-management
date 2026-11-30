import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SCOPES, type Scope } from '@inventory-platform/contracts';
import { DomainError } from '@inventory-platform/core';
import { isUuid } from '../../shared/ids.js';
import type { Response } from 'express';
import type { AppRequest } from '../http/request.js';
import { RateLimiter } from '../rate-limit/rate-limiter.js';
import { PUBLIC_KEY, SCOPE_KEY } from './decorators.js';
import { PrincipalService } from './principal.service.js';
import { TokenService } from './token.service.js';

/**
 * AuthGuard → RateLimit (theo app) → TenantGuard → ScopeGuard gộp một chỗ (SECURITY_DESIGN §3, §6).
 * WarehouseGuard và ownership nằm trong use case vì cần biết kho/tài nguyên cụ thể.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly principals: PrincipalService,
    private readonly rateLimiter: RateLimiter,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true;
    const required = this.reflector.getAllAndOverride<Scope | undefined>(SCOPE_KEY, targets);
    if (!required) throw new DomainError('INTERNAL_ERROR', 'Endpoint chưa khai báo scope');

    const req = context.switchToHttp().getRequest<AppRequest>();
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !/^Bearer\s+\S+$/i.test(header)) {
      throw new DomainError('UNAUTHENTICATED', 'Thiếu Authorization: Bearer <token>');
    }
    const claims = await this.tokens.verify(header.replace(/^Bearer\s+/i, '').trim());
    const credential = await this.principals.credential(claims.credentialId, claims.applicationId);
    if (!credential) throw new DomainError('UNAUTHENTICATED', 'Credential đã bị thu hồi hoặc ứng dụng không hoạt động');
    // P3-05: tính ngay sau khi biết app (cả request sai tenant/scope cũng tốn token)
    await this.rateLimiter.application(claims.applicationId, credential.rateLimitPerMinute, context.switchToHttp().getResponse<Response>());

    const tenantHeader = req.headers['x-tenant-id'];
    if (!isUuid(tenantHeader)) throw new DomainError('TENANT_HEADER_REQUIRED', 'Thiếu hoặc sai header X-Tenant-Id');
    const tenantId = tenantHeader.toLowerCase();
    const grant = await this.principals.tenantGrant(claims.applicationId, tenantId);
    if (!grant || grant.tenantStatus === 'ARCHIVED') throw new DomainError('TENANT_NOT_GRANTED', 'Ứng dụng không được cấp quyền vào tenant này');
    if (grant.tenantStatus === 'SUSPENDED' && !required.endsWith(':read')) {
      throw new DomainError('TENANT_SUSPENDED', 'Tenant đang bị tạm ngưng: chỉ cho phép đọc');
    }

    const known = new Set<string>(SCOPES);
    const effective = new Set(claims.scopes.filter((s) => known.has(s) && grant.allowedScopes.includes(s)) as Scope[]);
    if (!effective.has(required)) throw new DomainError('SCOPE_MISSING', 'Thiếu scope ' + required, { required });

    const actor = req.headers['x-actor-id'];
    req.ctx = {
      tenantId,
      tenantStatus: grant.tenantStatus,
      applicationId: claims.applicationId,
      applicationCode: credential.appCode,
      credentialId: claims.credentialId,
      scopes: effective,
      allWarehouses: grant.allWarehouses,
      actor: typeof actor === 'string' && actor.length > 0 && actor.length <= 100 ? actor : null,
      requestId: req.requestId,
    };
    return true;
  }
}
