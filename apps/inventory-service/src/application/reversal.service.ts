import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { ReverseDocumentInput } from '@inventory-platform/contracts';
import { buildReversalLegs, DomainError, qty, type OriginalSerialMove, type SerialStatus } from '@inventory-platform/core';
import type { Db } from '../db/database.js';
import { writeAudit } from '../infrastructure/audit.js';
import type { MutationResult } from '../infrastructure/idempotency/mutation.service.js';
import type { TenantContext } from '../shared/context.js';
import { requireUuid } from '../shared/ids.js';
import { PostingService, type PostingResponse, type ResolvedLine } from './posting.service.js';
import { WarehouseAccessService } from './warehouse-access.service.js';

/** Khôi phục giao dịch bằng chứng từ REVERSAL (không bao giờ sửa/xóa ledger) — case 15. */
@Injectable()
export class ReversalService {
  constructor(
    private readonly access: WarehouseAccessService,
    private readonly posting: PostingService,
  ) {}

  async reverse(trx: Db, ctx: TenantContext, documentId: string, input: ReverseDocumentInput): Promise<MutationResult<PostingResponse>> {
    const id = requireUuid(documentId, 'chứng từ');
    const doc = await trx.selectFrom('inventory_documents').selectAll().where('tenant_id', '=', ctx.tenantId).where('id', '=', id).forUpdate().executeTakeFirst();
    if (!doc) throw new DomainError('NOT_FOUND', 'Không tìm thấy chứng từ');
    const warehouses = [doc.source_warehouse_id, doc.target_warehouse_id].filter((x): x is string => Boolean(x));
    await this.access.assert(trx, ctx, warehouses, 'WRITE');
    if (doc.status === 'REVERSED') throw new DomainError('DOCUMENT_ALREADY_REVERSED', 'Chứng từ đã được đảo');
    if (doc.document_type === 'REVERSAL' || doc.status !== 'POSTED') {
      throw new DomainError('DOCUMENT_NOT_REVERSIBLE', 'Không thể đảo chứng từ ' + doc.document_type + ' ở trạng thái ' + doc.status);
    }

    const lines = await trx.selectFrom('inventory_document_lines').selectAll().where('tenant_id', '=', ctx.tenantId).where('document_id', '=', id).orderBy('line_no').execute();
    // đảo theo thứ tự ngược seq (undo): trạng thái serial cuối = trạng thái trước chứng từ gốc
    const movements = await trx.selectFrom('stock_movements').selectAll().where('tenant_id', '=', ctx.tenantId).where('document_id', '=', id).orderBy('seq', 'desc').execute();
    const lineNoById = new Map(lines.map((l) => [l.id, l.line_no]));
    const legs = buildReversalLegs(
      movements.map((m) => ({
        id: m.id,
        lineNo: lineNoById.get(m.document_line_id)!,
        key: { warehouseId: m.warehouse_id, locationId: m.location_id, itemId: m.item_id, batchId: m.batch_id },
        signedQuantity: m.quantity,
        unitCost: m.unit_cost,
      })),
    );
    const legIndex = new Map(movements.map((m, i) => [m.id, i]));
    const serialRows = movements.length
      ? await trx
          .selectFrom('stock_movement_serials as ms')
          .innerJoin('inventory_serials as s', (j) => j.onRef('s.tenant_id', '=', 'ms.tenant_id').onRef('s.id', '=', 'ms.serial_id'))
          .select(['ms.movement_id', 'ms.serial_id', 'ms.from_status', 'ms.to_status', 's.serial_number', 's.item_id'])
          .where('ms.tenant_id', '=', ctx.tenantId)
          .where('ms.movement_id', 'in', movements.map((m) => m.id))
          .execute()
      : [];
    const movementById = new Map(movements.map((m) => [m.id, m]));
    const reversalSerials: OriginalSerialMove[] = serialRows.map((r) => {
      const m = movementById.get(r.movement_id)!;
      return {
        reversalLegIndex: legIndex.get(r.movement_id)!,
        lineNo: lineNoById.get(m.document_line_id)!,
        itemId: r.item_id,
        serialId: r.serial_id,
        serialNumber: r.serial_number,
        movementId: r.movement_id,
        seq: m.seq,
        fromStatus: r.from_status as SerialStatus | null,
        toStatus: r.to_status as SerialStatus,
        warehouseId: m.warehouse_id,
        locationId: m.location_id,
      };
    });
    const resolved: ResolvedLine[] = lines.map((l) => ({
      lineNo: l.line_no,
      itemId: l.item_id,
      externalProductId: l.external_product_id,
      quantity: qty(l.quantity),
      inputQuantity: l.input_quantity,
      inputUnitId: l.input_unit_id,
      conversionFactor: qty(l.conversion_factor),
      unitCost: l.unit_cost,
      // dòng đảo của điều chỉnh có hướng ngược lại
      direction: l.direction === 1 ? 'OUT' : l.direction === -1 ? 'IN' : undefined,
      note: l.note,
      // đảo: nơi hàng vào thành nơi hàng ra và ngược lại
      sourceLocationId: l.target_location_id,
      targetLocationId: l.source_location_id,
    }));

    const result = await this.posting.post(
      trx,
      ctx,
      {
        documentType: 'REVERSAL',
        sourceWarehouseId: doc.source_warehouse_id,
        targetWarehouseId: doc.target_warehouse_id,
        reasonCode: input.reasonCode,
        note: input.note ?? null,
        externalRef: doc.external_ref_type && doc.external_ref_id ? { type: doc.external_ref_type, id: doc.external_ref_id } : null,
        reversalOfDocumentId: doc.id,
        metadata: { reversedDocumentNo: doc.document_no },
      },
      resolved,
      legs,
      reversalSerials,
    );
    await trx.updateTable('inventory_documents').set({ status: 'REVERSED', version: sql`version + 1` }).where('tenant_id', '=', ctx.tenantId).where('id', '=', id).execute();
    await writeAudit(trx, ctx, {
      action: 'document.reversed',
      resourceType: 'inventory_document',
      resourceId: id,
      changes: { reversalDocumentId: result.body.document.id, reasonCode: input.reasonCode },
    });
    return result;
  }
}
