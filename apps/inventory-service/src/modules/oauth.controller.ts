import { Body, Controller, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { tokenRequestSchema } from '@inventory-platform/contracts';
import { OAuthService } from '../application/oauth.service.js';
import { Public } from '../infrastructure/auth/decorators.js';
import type { AppRequest } from '../infrastructure/http/request.js';
import { RateLimiter } from '../infrastructure/rate-limit/rate-limiter.js';
import { parse } from '../shared/validation.js';

@Controller('v1/oauth')
export class OAuthController {
  constructor(
    private readonly oauth: OAuthService,
    private readonly rateLimiter: RateLimiter,
  ) {}

  /** Nhận application/x-www-form-urlencoded (chuẩn OAuth2) hoặc JSON. */
  @Public()
  @Post('token')
  @HttpCode(200)
  async token(@Req() req: AppRequest, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    await this.rateLimiter.tokenEndpoint(req.ip ?? 'unknown', res);
    const input = parse(tokenRequestSchema, body ?? {});
    return this.oauth.issue(input, req.ip ?? 'unknown');
  }
}
