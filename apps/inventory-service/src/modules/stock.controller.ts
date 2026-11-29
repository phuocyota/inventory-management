import { Body, Controller, Get, HttpCode, Post, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  availabilitySchema,
  balanceQuerySchema,
  stockAdjustmentSchema,
  stockExportSchema,
  stockImportSchema,
  stockTransferSchema,
} from '@inventory-platform/contracts';
import { QueryService } from '../application/query.service.js';
import { StockService } from '../application/stock.service.js';
import { RequireScope } from '../infrastructure/auth/decorators.js';
import { ctxOf, mutationRequest, sendMutation, type AppRequest } from '../infrastructure/http/request.js';
import { MutationService } from '../infrastructure/idempotency/mutation.service.js';
import { parse } from '../shared/validation.js';

@Controller('v1/stock')
export class StockController {
  constructor(
    private readonly stock: StockService,
    private readonly queries: QueryService,
    private readonly mutation: MutationService,
  ) {}

  @Post('imports')
  @RequireScope('stock:write')
  async imports(@Req() req: AppRequest, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(stockImportSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.stock.importStock(trx, ctx, input)));
  }

  @Post('exports')
  @RequireScope('stock:write')
  async exports(@Req() req: AppRequest, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(stockExportSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.stock.exportStock(trx, ctx, input)));
  }

  @Post('transfers')
  @RequireScope('stock:write')
  async transfers(@Req() req: AppRequest, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(stockTransferSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.stock.transfer(trx, ctx, input)));
  }

  @Post('adjustments')
  @RequireScope('stock:write')
  async adjustments(@Req() req: AppRequest, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(stockAdjustmentSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.stock.adjust(trx, ctx, input)));
  }

  @Get('balances')
  @RequireScope('stock:read')
  balances(@Req() req: AppRequest, @Query() query: unknown) {
    return this.queries.balances(ctxOf(req), parse(balanceQuerySchema, query));
  }

  /** Chỉ đọc: POST để gửi danh sách item, không cần Idempotency-Key. */
  @Post('availability')
  @HttpCode(200)
  @RequireScope('stock:read')
  availability(@Req() req: AppRequest, @Body() body: unknown) {
    return this.queries.availability(ctxOf(req), parse(availabilitySchema, body));
  }
}
