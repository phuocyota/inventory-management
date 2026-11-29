import { Inject, Injectable } from '@nestjs/common';
import { errors, jwtVerify, SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { DomainError } from '@inventory-platform/core';
import type { AppConfig } from '../../config.js';
import { CONFIG } from '../../shared/tokens.js';

const ISSUER = 'inventory-platform';
const AUDIENCE = 'inventory-api';

export interface AccessClaims {
  applicationId: string;
  credentialId: string;
  scopes: string[];
}

@Injectable()
export class TokenService {
  private readonly key: Uint8Array;

  constructor(@Inject(CONFIG) private readonly config: AppConfig) {
    this.key = new TextEncoder().encode(config.INVENTORY_JWT_SECRET);
  }

  async issue(claims: AccessClaims): Promise<{ token: string; expiresIn: number }> {
    const now = Math.floor(Date.now() / 1000);
    const ttl = this.config.ACCESS_TOKEN_TTL_SECONDS;
    const token = await new SignJWT({ cid: claims.credentialId, scp: claims.scopes })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(claims.applicationId)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt(now)
      .setExpirationTime(now + ttl)
      .setJti(randomUUID())
      .sign(this.key);
    return { token, expiresIn: ttl };
  }

  async verify(token: string): Promise<AccessClaims> {
    try {
      const { payload } = await jwtVerify(token, this.key, { issuer: ISSUER, audience: AUDIENCE, algorithms: ['HS256'] });
      const scp = payload.scp;
      if (typeof payload.sub !== 'string' || typeof payload.cid !== 'string' || !Array.isArray(scp) || !scp.every((s) => typeof s === 'string')) {
        throw new DomainError('UNAUTHENTICATED', 'Access token không hợp lệ');
      }
      return { applicationId: payload.sub, credentialId: payload.cid, scopes: scp as string[] };
    } catch (e) {
      if (e instanceof DomainError) throw e;
      if (e instanceof errors.JWTExpired) throw new DomainError('TOKEN_EXPIRED', 'Access token đã hết hạn');
      throw new DomainError('UNAUTHENTICATED', 'Access token không hợp lệ');
    }
  }
}
