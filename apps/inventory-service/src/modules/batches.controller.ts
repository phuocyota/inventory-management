import { Body, Controller, Get, Param, Patch, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { batchHistoryQuerySchema, batchListQuerySchema, updateBatchSchema } from '@inventory-platform/contracts';
import { BatchService } from '../application/batch.service.js';
import { RequireScope } from '../infrastructure/auth/decorators.js';
import { ctxOf, mutationRequest, sendMutation, type AppRequest } from '../infrastructure/http/request.js';
import { MutationService } from '../infrastructure/idempotency/mutation.service.js';
import { parse } from '../shared/validation.js';

@Controller('v1/batches')
export class BatchesController {
  constructor(
    private readonly batches: BatchService,
    private readonly mutation: MutationService,
  ) {}

  @Get()
  @RequireScope('stock:read')
  list(@Req() req: AppRequest, @Query() query: unknown) {
    return this.batches.list(ctxOf(req), parse(batchListQuerySchema, query));
  }

  @Get(':id')
  @RequireScope('stock:read')
  get(@Req() req: AppRequest, @Param('id') id: string) {
    return this.batches.get(ctxOf(req), id);
  }

  @Get(':id/history')
  @RequireScope('ledger:read')
  history(@Req() req: AppRequest, @Param('id') id: string, @Query() query: unknown) {
    return this.batches.history(ctxOf(req), id, parse(batchHistoryQuerySchema, query));
  }

  /** Đổi trạng thái lô (cách ly / thu hồi / đóng). Metadata lô bất biến (BR-06). */
  @Patch(':id')
  @RequireScope('stock:write')
  async update(@Req() req: AppRequest, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(updateBatchSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.batches.update(trx, ctx, id, input)));
  }
}
