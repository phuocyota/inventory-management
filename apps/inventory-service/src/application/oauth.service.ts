import { Inject, Injectable } from '@nestjs/common';
import { SCOPES } from '@inventory-platform/contracts';
import { DomainError } from '@inventory-platform/core';
import type { Db } from '../db/database.js';
import { dummyHash, verifySecret } from '../infrastructure/auth/secrets.js';
import { TokenService } from '../infrastructure/auth/token.service.js';
import { DB } from '../shared/tokens.js';

const MAX_FAILURES = 10;
const WINDOW_MS = 15 * 60_000;

/** client_credentials → JWT. Sai secret / revoked / không tồn tại đều trả cùng INVALID_CLIENT (chống dò). */
@Injectable()
export class OAuthService {
  private readonly failures = new Map<string, { count: number; first: number; lockedUntil: number }>();

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly tokens: TokenService,
  ) {}

  private checkLock(key: string): void {
    const f = this.failures.get(key);
    if (f && f.lockedUntil > Date.now()) {
      throw new DomainError('RATE_LIMITED', 'Quá nhiều lần xác thực sai, thử lại sau', { retryAfterSeconds: Math.ceil((f.lockedUntil - Date.now()) / 1000) });
    }
  }

  private recordFailure(key: string): void {
    const now = Date.now();
    const f = this.failures.get(key);
    if (!f || now - f.first > WINDOW_MS) {
      if (this.failures.size > 10000) this.failures.clear();
      this.failures.set(key, { count: 1, first: now, lockedUntil: 0 });
      return;
    }
    f.count += 1;
    if (f.count >= MAX_FAILURES) f.lockedUntil = now + WINDOW_MS;
  }

  async issue(input: { client_id: string; client_secret: string; scope?: string }, ip: string) {
    const key = ip + '|' + input.client_id;
    this.checkLock(key);
    const cred = await this.db
      .selectFrom('api_credentials as c')
      .innerJoin('applications as a', 'a.id', 'c.application_id')
      .select(['c.id', 'c.application_id', 'c.secret_hash', 'c.scopes', 'c.status', 'c.expires_at', 'a.status as app_status'])
      .where('c.client_id', '=', input.client_id)
      .executeTakeFirst();
    const secretOk = await verifySecret(cred ? cred.secret_hash : await dummyHash(), input.client_secret);
    const usable = cred !== undefined && cred.status === 'ACTIVE' && cred.app_status === 'ACTIVE' && (cred.expires_at === null || cred.expires_at.getTime() > Date.now());
    if (!cred || !usable || !secretOk) {
      this.recordFailure(key);
      throw new DomainError('INVALID_CLIENT', 'Client không hợp lệ');
    }
    this.failures.delete(key);

    const requested = input.scope ? [...new Set(input.scope.split(/\s+/).filter(Boolean))] : cred.scopes;
    const known = new Set<string>(SCOPES);
    const notGranted = requested.filter((s) => !known.has(s) || !cred.scopes.includes(s));
    if (notGranted.length) throw new DomainError('SCOPE_MISSING', 'Credential không được cấp scope: ' + notGranted.join(' '), { scopes: notGranted });

    await this.db.updateTable('api_credentials').set({ last_used_at: new Date() }).where('id', '=', cred.id).execute();
    const { token, expiresIn } = await this.tokens.issue({ applicationId: cred.application_id, credentialId: cred.id, scopes: requested });
    return { access_token: token, token_type: 'Bearer', expires_in: expiresIn, scope: requested.join(' ') };
  }
}
