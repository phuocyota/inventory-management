import { Body, Controller, Get, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { documentListQuerySchema, ledgerQuerySchema, reverseDocumentSchema } from '@inventory-platform/contracts';
import { QueryService } from '../application/query.service.js';
import { ReversalService } from '../application/reversal.service.js';
import { RequireScope } from '../infrastructure/auth/decorators.js';
import { ctxOf, mutationRequest, sendMutation, type AppRequest } from '../infrastructure/http/request.js';
import { MutationService } from '../infrastructure/idempotency/mutation.service.js';
import { parse } from '../shared/validation.js';

@Controller('v1')
export class DocumentsController {
  constructor(
    private readonly queries: QueryService,
    private readonly reversal: ReversalService,
    private readonly mutation: MutationService,
  ) {}

  @Get('documents')
  @RequireScope('ledger:read')
  list(@Req() req: AppRequest, @Query() query: unknown) {
    return this.queries.documents(ctxOf(req), parse(documentListQuerySchema, query));
  }

  @Get('documents/:id')
  @RequireScope('ledger:read')
  get(@Req() req: AppRequest, @Param('id') id: string) {
    return this.queries.document(ctxOf(req), id);
  }

  @Post('documents/:id/reverse')
  @RequireScope('stock:write')
  async reverse(@Req() req: AppRequest, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(reverseDocumentSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.reversal.reverse(trx, ctx, id, input)));
  }

  @Get('ledger')
  @RequireScope('ledger:read')
  ledger(@Req() req: AppRequest, @Query() query: unknown) {
    return this.queries.ledger(ctxOf(req), parse(ledgerQuerySchema, query));
  }
}
