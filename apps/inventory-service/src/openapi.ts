import { z } from 'zod';
import * as c from '@inventory-platform/contracts';

type Op = { method: 'get' | 'post' | 'patch' | 'put' | 'delete'; path: string; scope: c.Scope | null; summary: string; body?: z.ZodType; query?: z.ZodObject; mutation?: boolean };

const OPS: Op[] = [
  { method: 'post', path: '/v1/oauth/token', scope: null, summary: 'Đổi client credentials lấy access token', body: c.tokenRequestSchema },
  { method: 'post', path: '/v1/warehouses', scope: 'warehouse:write', summary: 'Tạo kho', body: c.createWarehouseSchema, mutation: true },
  { method: 'get', path: '/v1/warehouses', scope: 'warehouse:read', summary: 'Danh sách kho app có quyền', query: c.warehouseListQuerySchema },
  { method: 'get', path: '/v1/warehouses/{id}', scope: 'warehouse:read', summary: 'Chi tiết kho' },
  { method: 'patch', path: '/v1/warehouses/{id}', scope: 'warehouse:write', summary: 'Cập nhật kho (optimistic version)', body: c.updateWarehouseSchema, mutation: true },
  { method: 'post', path: '/v1/warehouses/{id}/locations', scope: 'warehouse:write', summary: 'Tạo location trong kho (P2-07)', body: c.createLocationSchema, mutation: true },
  { method: 'get', path: '/v1/warehouses/{id}/locations', scope: 'warehouse:read', summary: 'Danh sách location của kho', query: c.locationListQuerySchema },
  { method: 'get', path: '/v1/warehouses/{id}/locations/{locationId}', scope: 'warehouse:read', summary: 'Chi tiết location' },
  { method: 'patch', path: '/v1/warehouses/{id}/locations/{locationId}', scope: 'warehouse:write', summary: 'Cập nhật location (tên, isPickable, trạng thái; optimistic version)', body: c.updateLocationSchema, mutation: true },
  { method: 'get', path: '/v1/units', scope: 'item:read', summary: 'Danh sách đơn vị' },
  { method: 'post', path: '/v1/units', scope: 'item:write', summary: 'Tạo đơn vị', body: c.createUnitSchema, mutation: true },
  { method: 'post', path: '/v1/items', scope: 'item:write', summary: 'Đăng ký item', body: c.createItemSchema, mutation: true },
  { method: 'get', path: '/v1/items', scope: 'item:read', summary: 'Tìm item', query: c.itemListQuerySchema },
  { method: 'get', path: '/v1/items/{id}', scope: 'item:read', summary: 'Chi tiết item' },
  { method: 'patch', path: '/v1/items/{id}', scope: 'item:write', summary: 'Cập nhật item', body: c.updateItemSchema, mutation: true },
  { method: 'post', path: '/v1/items/{id}/mappings', scope: 'item:write', summary: 'Thêm mapping cho app gọi', body: c.addMappingSchema, mutation: true },
  { method: 'delete', path: '/v1/items/{id}/mappings/{mappingId}', scope: 'item:write', summary: 'Vô hiệu mapping của app gọi', mutation: true },
  { method: 'post', path: '/v1/items/{id}/unit-conversions', scope: 'item:write', summary: 'Thêm quy đổi đơn vị', body: c.addUnitConversionSchema, mutation: true },
  { method: 'put', path: '/v1/items/{id}/warehouses/{warehouseId}/settings', scope: 'item:write', summary: 'Ngưỡng tồn thấp theo kho', body: c.itemWarehouseSettingSchema, mutation: true },
  { method: 'post', path: '/v1/stock/imports', scope: 'stock:write', summary: 'Nhập kho (RECEIPT/OPENING/CUSTOMER_RETURN/PRODUCTION_OUTPUT)', body: c.stockImportSchema, mutation: true },
  { method: 'post', path: '/v1/stock/exports', scope: 'stock:write', summary: 'Xuất kho (ISSUE/DISPOSAL/SUPPLIER_RETURN/PRODUCTION_CONSUMPTION)', body: c.stockExportSchema, mutation: true },
  { method: 'post', path: '/v1/stock/transfers', scope: 'stock:write', summary: 'Chuyển kho', body: c.stockTransferSchema, mutation: true },
  { method: 'post', path: '/v1/stock/adjustments', scope: 'stock:write', summary: 'Điều chỉnh tồn', body: c.stockAdjustmentSchema, mutation: true },
  { method: 'get', path: '/v1/stock/balances', scope: 'stock:read', summary: 'Số dư tồn', query: c.balanceQuerySchema },
  { method: 'post', path: '/v1/stock/availability', scope: 'stock:read', summary: 'Tồn khả dụng nhiều item', body: c.availabilitySchema },
  { method: 'get', path: '/v1/documents', scope: 'ledger:read', summary: 'Danh sách chứng từ', query: c.documentListQuerySchema },
  { method: 'get', path: '/v1/documents/{id}', scope: 'ledger:read', summary: 'Chi tiết chứng từ (lines + movements)' },
  { method: 'post', path: '/v1/documents/{id}/reverse', scope: 'stock:write', summary: 'Đảo chứng từ', body: c.reverseDocumentSchema, mutation: true },
  { method: 'get', path: '/v1/ledger', scope: 'ledger:read', summary: 'Sổ biến động (seq giảm dần)', query: c.ledgerQuerySchema },
  { method: 'get', path: '/v1/batches', scope: 'stock:read', summary: 'Danh sách lô', query: c.batchListQuerySchema },
  { method: 'get', path: '/v1/batches/{id}', scope: 'stock:read', summary: 'Chi tiết lô + tồn theo kho' },
  { method: 'get', path: '/v1/batches/{id}/history', scope: 'ledger:read', summary: 'Lịch sử biến động của lô', query: c.batchHistoryQuerySchema },
  { method: 'get', path: '/v1/serials', scope: 'stock:read', summary: 'Danh sách serial', query: c.serialListQuerySchema },
  { method: 'get', path: '/v1/serials/{id}', scope: 'stock:read', summary: 'Chi tiết serial' },
  { method: 'get', path: '/v1/serials/{id}/location', scope: 'stock:read', summary: 'Vị trí hiện tại của serial' },
  { method: 'get', path: '/v1/serials/{id}/history', scope: 'ledger:read', summary: 'Lịch sử trạng thái serial', query: c.serialHistoryQuerySchema },
  { method: 'post', path: '/v1/reservations', scope: 'reservation:write', summary: 'Giữ hàng (phân bổ ngay lô/serial; cần quyền RESERVE trên kho)', body: c.createReservationSchema, mutation: true },
  { method: 'get', path: '/v1/reservations', scope: 'stock:read', summary: 'Danh sách reservation của app gọi', query: c.reservationListQuerySchema },
  { method: 'get', path: '/v1/reservations/{id}', scope: 'stock:read', summary: 'Chi tiết reservation (chỉ app tạo ra nó)' },
  { method: 'post', path: '/v1/reservations/{id}/confirm', scope: 'reservation:write', summary: 'Xác nhận → chứng từ RESERVATION_ISSUE (sau hạn → RESERVATION_EXPIRED)', body: c.confirmReservationSchema, mutation: true },
  { method: 'post', path: '/v1/reservations/{id}/release', scope: 'reservation:write', summary: 'Bỏ giữ hàng', body: c.releaseReservationSchema, mutation: true },
  { method: 'post', path: '/v1/stocktakes', scope: 'stocktake:write', summary: 'Tạo kiểm kê DRAFT (phạm vi kho/location/item/lô, freeze NONE | BLOCK_MOVEMENTS; cần quyền STOCKTAKE)', body: c.createStocktakeSchema, mutation: true },
  { method: 'get', path: '/v1/stocktakes', scope: 'stock:read', summary: 'Danh sách kiểm kê', query: c.stocktakeListQuerySchema },
  { method: 'get', path: '/v1/stocktakes/{id}', scope: 'stock:read', summary: 'Chi tiết kiểm kê kèm dòng, chênh lệch, kết quả serial' },
  { method: 'post', path: '/v1/stocktakes/{id}/start', scope: 'stocktake:write', summary: 'Chụp snapshot → COUNTING', mutation: true },
  { method: 'post', path: '/v1/stocktakes/{id}/counts', scope: 'stocktake:write', summary: 'Ghi số đếm (ghi đè theo dòng; key mới trong phạm vi → dòng hàng lạ)', body: c.stocktakeCountsSchema, mutation: true },
  { method: 'post', path: '/v1/stocktakes/{id}/submit', scope: 'stocktake:write', summary: '→ SUBMITTED (mọi dòng phải đã đếm)', mutation: true },
  { method: 'post', path: '/v1/stocktakes/{id}/complete', scope: 'stocktake:write', summary: '→ COMPLETED + chứng từ STOCKTAKE_ADJUSTMENT (chênh lệch theo snapshot)', body: c.completeStocktakeSchema, mutation: true },
  { method: 'post', path: '/v1/stocktakes/{id}/cancel', scope: 'stocktake:write', summary: 'Hủy kiểm kê (gỡ freeze)', body: c.cancelStocktakeSchema, mutation: true },
  { method: 'patch', path: '/v1/batches/{id}', scope: 'stock:write', summary: 'Đổi trạng thái lô (QUARANTINE/RECALLED/CLOSED)', body: c.updateBatchSchema, mutation: true },
  { method: 'post', path: '/v1/webhooks', scope: 'webhook:manage', summary: 'Đăng ký webhook (trả secret MỘT lần; https; kho cần quyền READ)', body: c.createWebhookSchema, mutation: true },
  { method: 'get', path: '/v1/webhooks', scope: 'webhook:manage', summary: 'Danh sách webhook của app gọi', query: c.webhookListQuerySchema },
  { method: 'get', path: '/v1/webhooks/{id}', scope: 'webhook:manage', summary: 'Chi tiết webhook' },
  { method: 'patch', path: '/v1/webhooks/{id}', scope: 'webhook:manage', summary: 'Sửa webhook (url, eventTypes, warehouseIds, ACTIVE/PAUSED, rotateSecret; optimistic version)', body: c.updateWebhookSchema, mutation: true },
  { method: 'delete', path: '/v1/webhooks/{id}', scope: 'webhook:manage', summary: 'Xóa webhook (không gửi thêm)', mutation: true },
  { method: 'get', path: '/v1/webhooks/{id}/deliveries', scope: 'webhook:manage', summary: 'Lịch sử gửi (không lưu body response)', query: c.webhookDeliveryListQuerySchema },
  { method: 'post', path: '/v1/webhooks/deliveries/{id}/replay', scope: 'webhook:manage', summary: 'Gửi lại một delivery (webhook phải ACTIVE)', mutation: true },
];

const jsonSchema = (s: z.ZodType) => z.toJSONSchema(s, { io: 'input', unrepresentable: 'any', target: 'draft-2020-12' });

/** OpenAPI 3.1 sinh trực tiếp từ zod schema của inventory-contracts (một nguồn sự thật). */
export function buildOpenApi(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of OPS) {
    const parameters: unknown[] = [];
    for (const m of op.path.matchAll(/\{(\w+)\}/g)) parameters.push({ name: m[1], in: 'path', required: true, schema: { type: 'string', format: 'uuid' } });
    if (op.scope) parameters.push({ name: 'X-Tenant-Id', in: 'header', required: true, schema: { type: 'string', format: 'uuid' } });
    if (op.mutation) parameters.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', maxLength: 255 } });
    if (op.query) {
      const props = (jsonSchema(op.query) as { properties?: Record<string, unknown> }).properties ?? {};
      for (const [name, schema] of Object.entries(props)) parameters.push({ name, in: 'query', required: false, schema });
    }
    (paths[op.path] ??= {})[op.method] = {
      summary: op.summary,
      ...(op.scope ? { security: [{ bearer: [] }], 'x-required-scope': op.scope } : { security: [] }),
      parameters,
      ...(op.body
        ? {
            requestBody: {
              required: true,
              content: {
                [op.path === '/v1/oauth/token' ? 'application/x-www-form-urlencoded' : 'application/json']: { schema: jsonSchema(op.body) },
              },
            },
          }
        : {}),
      responses: {
        [op.mutation && op.method === 'post' ? '201' : '200']: { description: 'OK' },
        ...(op.scope || op.path === '/v1/oauth/token'
          ? {
              '429': {
                description: 'RATE_LIMITED — token bucket theo app (token endpoint: theo IP)',
                headers: {
                  'Retry-After': { schema: { type: 'integer' }, description: 'Số giây nên đợi' },
                  'X-RateLimit-Limit': { schema: { type: 'integer' }, description: 'Request/phút' },
                  'X-RateLimit-Remaining': { schema: { type: 'integer' } },
                  'X-RateLimit-Reset': { schema: { type: 'integer' }, description: 'Số giây tới khi bucket đầy lại' },
                },
                content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
              },
            }
          : {}),
        default: { description: 'Lỗi', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Inventory Platform API', version: '1.0.0' },
    servers: [{ url: '/' }],
    paths,
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      schemas: {
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: { type: 'string', enum: Object.keys(c.ERROR_STATUS) },
                message: { type: 'string' },
                details: {},
                requestId: { type: 'string' },
              },
            },
          },
        },
      },
    },
  };
}
