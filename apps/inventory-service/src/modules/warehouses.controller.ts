import { Body, Controller, Get, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  createLocationSchema,
  createWarehouseSchema,
  locationListQuerySchema,
  updateLocationSchema,
  updateWarehouseSchema,
  warehouseListQuerySchema,
} from '@inventory-platform/contracts';
import { LocationService } from '../application/location.service.js';
import { WarehouseService } from '../application/warehouse.service.js';
import { RequireScope } from '../infrastructure/auth/decorators.js';
import { ctxOf, mutationRequest, sendMutation, type AppRequest } from '../infrastructure/http/request.js';
import { MutationService } from '../infrastructure/idempotency/mutation.service.js';
import { requireUuid } from '../shared/ids.js';
import { parse } from '../shared/validation.js';

@Controller('v1/warehouses')
export class WarehousesController {
  constructor(
    private readonly warehouses: WarehouseService,
    private readonly locations: LocationService,
    private readonly mutation: MutationService,
  ) {}

  @Post()
  @RequireScope('warehouse:write')
  async create(@Req() req: AppRequest, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(createWarehouseSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.warehouses.create(trx, ctx, input)));
  }

  @Get()
  @RequireScope('warehouse:read')
  list(@Req() req: AppRequest, @Query() query: unknown) {
    return this.warehouses.list(ctxOf(req), parse(warehouseListQuerySchema, query));
  }

  @Get(':id')
  @RequireScope('warehouse:read')
  get(@Req() req: AppRequest, @Param('id') id: string) {
    return this.warehouses.get(ctxOf(req), requireUuid(id, 'kho'));
  }

  @Patch(':id')
  @RequireScope('warehouse:write')
  async update(@Req() req: AppRequest, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const wid = requireUuid(id, 'kho');
    const input = parse(updateWarehouseSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.warehouses.update(trx, ctx, wid, input)));
  }

  // ---------- Locations (P2-07) ----------
  @Post(':id/locations')
  @RequireScope('warehouse:write')
  async createLocation(@Req() req: AppRequest, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const wid = requireUuid(id, 'kho');
    const input = parse(createLocationSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.locations.create(trx, ctx, wid, input)));
  }

  @Get(':id/locations')
  @RequireScope('warehouse:read')
  listLocations(@Req() req: AppRequest, @Param('id') id: string, @Query() query: unknown) {
    return this.locations.list(ctxOf(req), requireUuid(id, 'kho'), parse(locationListQuerySchema, query));
  }

  @Get(':id/locations/:locationId')
  @RequireScope('warehouse:read')
  getLocation(@Req() req: AppRequest, @Param('id') id: string, @Param('locationId') locationId: string) {
    return this.locations.get(ctxOf(req), requireUuid(id, 'kho'), locationId);
  }

  @Patch(':id/locations/:locationId')
  @RequireScope('warehouse:write')
  async updateLocation(@Req() req: AppRequest, @Param('id') id: string, @Param('locationId') locationId: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const wid = requireUuid(id, 'kho');
    const input = parse(updateLocationSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.locations.update(trx, ctx, wid, locationId, input)));
  }
}
