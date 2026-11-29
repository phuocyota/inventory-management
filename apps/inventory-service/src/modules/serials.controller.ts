import { Controller, Get, Param, Query, Req } from '@nestjs/common';
import { serialHistoryQuerySchema, serialListQuerySchema } from '@inventory-platform/contracts';
import { SerialService } from '../application/serial.service.js';
import { RequireScope } from '../infrastructure/auth/decorators.js';
import { ctxOf, type AppRequest } from '../infrastructure/http/request.js';
import { parse } from '../shared/validation.js';

/** P2-03: tra cứu serial. Trạng thái serial chỉ đổi qua chứng từ (PostingService). */
@Controller('v1/serials')
export class SerialsController {
  constructor(private readonly serials: SerialService) {}

  @Get()
  @RequireScope('stock:read')
  list(@Req() req: AppRequest, @Query() query: unknown) {
    return this.serials.list(ctxOf(req), parse(serialListQuerySchema, query));
  }

  @Get(':id')
  @RequireScope('stock:read')
  get(@Req() req: AppRequest, @Param('id') id: string) {
    return this.serials.get(ctxOf(req), id);
  }

  @Get(':id/location')
  @RequireScope('stock:read')
  location(@Req() req: AppRequest, @Param('id') id: string) {
    return this.serials.location(ctxOf(req), id);
  }

  @Get(':id/history')
  @RequireScope('ledger:read')
  history(@Req() req: AppRequest, @Param('id') id: string, @Query() query: unknown) {
    return this.serials.history(ctxOf(req), id, parse(serialHistoryQuerySchema, query));
  }
}
