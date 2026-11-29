import { Body, Controller, Get, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { cancelStocktakeSchema, completeStocktakeSchema, createStocktakeSchema, stocktakeCountsSchema, stocktakeListQuerySchema } from '@inventory-platform/contracts';
import { StocktakeService } from '../application/stocktake.service.js';
import { RequireScope } from '../infrastructure/auth/decorators.js';
import { ctxOf, mutationRequest, sendMutation, type AppRequest } from '../infrastructure/http/request.js';
import { MutationService } from '../infrastructure/idempotency/mutation.service.js';
import { parse } from '../shared/validation.js';

/** P2-08: kiểm kê. Mutation cần scope stocktake:write + quyền STOCKTAKE trên kho; đọc cần stock:read + READ. */
@Controller('v1/stocktakes')
export class StocktakesController {
  constructor(
    private readonly stocktakes: StocktakeService,
    private readonly mutation: MutationService,
  ) {}

  @Post()
  @RequireScope('stocktake:write')
  async create(@Req() req: AppRequest, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(createStocktakeSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.stocktakes.create(trx, ctx, input)));
  }

  @Get()
  @RequireScope('stock:read')
  list(@Req() req: AppRequest, @Query() query: unknown) {
    return this.stocktakes.list(ctxOf(req), parse(stocktakeListQuerySchema, query));
  }

  @Get(':id')
  @RequireScope('stock:read')
  get(@Req() req: AppRequest, @Param('id') id: string) {
    return this.stocktakes.get(ctxOf(req), id);
  }

  @Post(':id/start')
  @RequireScope('stocktake:write')
  async start(@Req() req: AppRequest, @Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.stocktakes.start(trx, ctx, id)));
  }

  @Post(':id/counts')
  @RequireScope('stocktake:write')
  async counts(@Req() req: AppRequest, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(stocktakeCountsSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.stocktakes.counts(trx, ctx, id, input)));
  }

  @Post(':id/submit')
  @RequireScope('stocktake:write')
  async submit(@Req() req: AppRequest, @Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.stocktakes.submit(trx, ctx, id)));
  }

  @Post(':id/complete')
  @RequireScope('stocktake:write')
  async complete(@Req() req: AppRequest, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(completeStocktakeSchema, body ?? {});
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.stocktakes.complete(trx, ctx, id, input)));
  }

  @Post(':id/cancel')
  @RequireScope('stocktake:write')
  async cancel(@Req() req: AppRequest, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(cancelStocktakeSchema, body ?? {});
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.stocktakes.cancel(trx, ctx, id, input)));
  }
}
