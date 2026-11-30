import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { createWebhookSchema, updateWebhookSchema, webhookDeliveryListQuerySchema, webhookListQuerySchema } from '@inventory-platform/contracts';
import { WebhookService } from '../application/webhook.service.js';
import { RequireScope } from '../infrastructure/auth/decorators.js';
import { ctxOf, mutationRequest, sendMutation, type AppRequest } from '../infrastructure/http/request.js';
import { MutationService } from '../infrastructure/idempotency/mutation.service.js';
import { parse } from '../shared/validation.js';

/** P3-03: đăng ký webhook (scope webhook:manage); chỉ app tạo ra subscription thấy/sửa được nó. */
@Controller('v1/webhooks')
export class WebhooksController {
  constructor(
    private readonly webhooks: WebhookService,
    private readonly mutation: MutationService,
  ) {}

  @Post()
  @RequireScope('webhook:manage')
  async create(@Req() req: AppRequest, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(createWebhookSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.webhooks.create(trx, ctx, input)));
  }

  @Get()
  @RequireScope('webhook:manage')
  list(@Req() req: AppRequest, @Query() query: unknown) {
    return this.webhooks.list(ctxOf(req), parse(webhookListQuerySchema, query));
  }

  @Post('deliveries/:deliveryId/replay')
  @RequireScope('webhook:manage')
  async replay(@Req() req: AppRequest, @Param('deliveryId') deliveryId: string, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.webhooks.replay(trx, ctx, deliveryId)));
  }

  @Get(':id')
  @RequireScope('webhook:manage')
  get(@Req() req: AppRequest, @Param('id') id: string) {
    return this.webhooks.get(ctxOf(req), id);
  }

  @Patch(':id')
  @RequireScope('webhook:manage')
  async update(@Req() req: AppRequest, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(updateWebhookSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.webhooks.update(trx, ctx, id, input)));
  }

  @Delete(':id')
  @RequireScope('webhook:manage')
  async remove(@Req() req: AppRequest, @Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.webhooks.remove(trx, ctx, id)));
  }

  @Get(':id/deliveries')
  @RequireScope('webhook:manage')
  deliveries(@Req() req: AppRequest, @Param('id') id: string, @Query() query: unknown) {
    return this.webhooks.deliveries(ctxOf(req), id, parse(webhookDeliveryListQuerySchema, query));
  }
}
