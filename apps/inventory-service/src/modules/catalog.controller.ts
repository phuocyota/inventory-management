import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  addMappingSchema,
  addUnitConversionSchema,
  createItemSchema,
  createUnitSchema,
  itemListQuerySchema,
  itemWarehouseSettingSchema,
  updateItemSchema,
} from '@inventory-platform/contracts';
import { CatalogService } from '../application/catalog.service.js';
import { RequireScope } from '../infrastructure/auth/decorators.js';
import { ctxOf, mutationRequest, sendMutation, type AppRequest } from '../infrastructure/http/request.js';
import { MutationService } from '../infrastructure/idempotency/mutation.service.js';
import { requireUuid } from '../shared/ids.js';
import { parse } from '../shared/validation.js';

@Controller('v1/units')
export class UnitsController {
  constructor(
    private readonly catalog: CatalogService,
    private readonly mutation: MutationService,
  ) {}

  @Get()
  @RequireScope('item:read')
  list(@Req() req: AppRequest) {
    return this.catalog.listUnits(ctxOf(req));
  }

  @Post()
  @RequireScope('item:write')
  async create(@Req() req: AppRequest, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(createUnitSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.catalog.createUnit(trx, ctx, input)));
  }
}

@Controller('v1/items')
export class ItemsController {
  constructor(
    private readonly catalog: CatalogService,
    private readonly mutation: MutationService,
  ) {}

  @Post()
  @RequireScope('item:write')
  async create(@Req() req: AppRequest, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(createItemSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.catalog.createItem(trx, ctx, input)));
  }

  @Get()
  @RequireScope('item:read')
  list(@Req() req: AppRequest, @Query() query: unknown) {
    return this.catalog.listItems(ctxOf(req), parse(itemListQuerySchema, query));
  }

  @Get(':id')
  @RequireScope('item:read')
  get(@Req() req: AppRequest, @Param('id') id: string) {
    return this.catalog.getItem(ctxOf(req), requireUuid(id, 'item'));
  }

  @Patch(':id')
  @RequireScope('item:write')
  async update(@Req() req: AppRequest, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(updateItemSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.catalog.updateItem(trx, ctx, id, input)));
  }

  @Post(':id/mappings')
  @RequireScope('item:write')
  async addMapping(@Req() req: AppRequest, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(addMappingSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.catalog.addMapping(trx, ctx, id, input)));
  }

  @Delete(':id/mappings/:mappingId')
  @RequireScope('item:write')
  async removeMapping(@Req() req: AppRequest, @Param('id') id: string, @Param('mappingId') mappingId: string, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.catalog.removeMapping(trx, ctx, id, mappingId)));
  }

  @Post(':id/unit-conversions')
  @RequireScope('item:write')
  async addConversion(@Req() req: AppRequest, @Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const input = parse(addUnitConversionSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.catalog.addConversion(trx, ctx, id, input)));
  }

  @Put(':id/warehouses/:warehouseId/settings')
  @RequireScope('item:write')
  async setWarehouseSetting(@Req() req: AppRequest, @Param('id') id: string, @Param('warehouseId') warehouseId: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const ctx = ctxOf(req);
    const wid = requireUuid(warehouseId, 'kho');
    const input = parse(itemWarehouseSettingSchema, body);
    return sendMutation(res, await this.mutation.run(ctx, mutationRequest(req), (trx) => this.catalog.setWarehouseSetting(trx, ctx, id, wid, input)));
  }
}
