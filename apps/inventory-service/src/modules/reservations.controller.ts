import { Body, Controller, Get, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { confirmReservationSchema, createReservationSchema, releaseReservationSchema, reservationListQuerySchema } from '@inventory-platform/contracts';
import { ReservationService } from '../application/reservation.service.js';
import { RequireScope } from '../infrastructure/auth/decorators.js';
import { ctxOf, mutationRequest, sendMutation, type AppRequest } from '../infrastructure/http/request.js';
import { MutationService } from '../infrastructure/idempotency/mutation.service.js';
import { parse } from '../shared/validation.js';

/** P2-05: giữ hàng. Mutation cần scope reservation:write + quyền RESERVE trên kho; reservation chỉ thấy được bởi app tạo ra nó. */
@Controller('v1/reservations')
export class ReservationsController {
  constructor(
    private readonly reservations: ReservationService,
    private readonly mutation: MutationService,
  ) {}

  @Post()
  @RequireScope('reservation:write')
  async create(@Req() req: AppRequest, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(createReservationSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.reservations.create(trx, ctx, input)));
  }

  @Get()
  @RequireScope('stock:read')
  list(@Req() req: AppRequest, @Query() query: unknown) {
    return this.reservations.list(ctxOf(req), parse(reservationListQuerySchema, query));
  }

  @Get(':id')
  @RequireScope('stock:read')
  get(@Req() req: AppRequest, @Param('id') id: string) {
    return this.reservations.get(ctxOf(req), id);
  }

  @Post(':id/confirm')
  @RequireScope('reservation:write')
  async confirm(@Req() req: AppRequest, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(confirmReservationSchema, body ?? {});
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.reservations.confirm(trx, ctx, id, input)));
  }

  @Post(':id/release')
  @RequireScope('reservation:write')
  async release(@Req() req: AppRequest, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(releaseReservationSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.reservations.release(trx, ctx, id, input)));
  }
}
