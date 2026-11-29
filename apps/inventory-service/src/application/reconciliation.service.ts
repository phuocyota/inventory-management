import { sql } from 'kysely';
import type { Db } from '../db/database.js';
import { uuidv7 } from '../shared/ids.js';
import { nn } from '../shared/numbers.js';

export interface ReconciliationIssue {
  tenantId: string;
  issueType: 'BALANCE_LEDGER_MISMATCH' | 'LEDGER_CHAIN_BROKEN' | 'DOCUMENT_LINE_MISMATCH' | 'SERIAL_COUNT_MISMATCH' | 'ORPHAN_SERIAL_STATE' | 'DOCUMENT_SERIAL_COUNT_MISMATCH' | 'RESERVED_MISMATCH' | 'STOCKTAKE_ADJUSTMENT_MISMATCH';
  balanceId: string | null;
  itemId: string | null;
  warehouseId: string | null;
  serialId?: string | null;
  expected: string | null;
  actual: string | null;
  details: Record<string, unknown>;
}

export interface ReconciliationReport {
  runId: string;
  status: 'PASSED' | 'FAILED' | 'ERROR';
  checkedKeys: number;
  issues: ReconciliationIssue[];
  error?: string;
}

/**
 * Đối soát projection với ledger (DATABASE_DESIGN §10) — CHỈ báo cáo, không bao giờ tự sửa.
 * R1: on_hand = Σ movements theo stock key. R2: chuỗi before/after liên tục theo seq. R6: Σ|movement| theo dòng = quantity × số chân.
 * R4 (I-08): item serial — count(serial IN_STOCK|RESERVED tại key) = on_hand. R5: trạng thái serial = to_status của movement cuối trong lịch sử (kho + location khớp movement đó).
 * R7: số serial của dòng chứng từ = quantity.
 * R3 (I-06): reserved = Σ stock_reservation_lines của reservation ACTIVE theo balance. R8: serial RESERVED ⇔ link active tới reservation ACTIVE cùng kho.
 * R9 (P2-11): kiểm kê COMPLETED ↔ chứng từ STOCKTAKE_ADJUSTMENT — liên kết hai chiều (đúng loại, đúng kho, đã ghi sổ) và với item QUANTITY/BATCH:
 *   Σ difference dòng kiểm kê = Σ movement của chứng từ theo (location, item, lô). Item serial điều chỉnh theo trạng thái serial hiện tại nên không so số (R7 lo).
 */
export class ReconciliationService {
  constructor(private readonly db: Db) {}

  async run(tenantId?: string): Promise<ReconciliationReport> {
    const runId = uuidv7();
    await this.db.insertInto('reconciliation_runs').values({ id: runId, tenant_id: tenantId ?? null, status: 'RUNNING' }).execute();
    try {
      const { issues, checkedKeys } = await this.db
        .transaction()
        .setIsolationLevel('repeatable read')
        .setAccessMode('read only')
        .execute(async (trx) => this.check(trx, tenantId));
      await this.db.transaction().execute(async (trx) => {
        if (issues.length) {
          await trx
            .insertInto('reconciliation_issues')
            .values(
              issues.map((i) => ({
                id: uuidv7(),
                run_id: runId,
                tenant_id: i.tenantId,
                issue_type: i.issueType,
                balance_id: i.balanceId,
                item_id: i.itemId,
                warehouse_id: i.warehouseId,
                serial_id: i.serialId ?? null,
                expected: i.expected,
                actual: i.actual,
                details: JSON.stringify(i.details),
              })),
            )
            .execute();
        }
        await trx
          .updateTable('reconciliation_runs')
          .set({ status: issues.length ? 'FAILED' : 'PASSED', finished_at: new Date(), checked_keys: checkedKeys, issue_count: issues.length })
          .where('id', '=', runId)
          .execute();
      });
      return { runId, status: issues.length ? 'FAILED' : 'PASSED', checkedKeys, issues };
    } catch (e) {
      const error = (e as Error).message;
      await this.db.updateTable('reconciliation_runs').set({ status: 'ERROR', finished_at: new Date(), error }).where('id', '=', runId).execute();
      return { runId, status: 'ERROR', checkedKeys: 0, issues: [], error };
    }
  }

  private async check(trx: Db, tenantId?: string): Promise<{ issues: ReconciliationIssue[]; checkedKeys: number }> {
    const tb = tenantId ? sql`AND b.tenant_id = ${tenantId}::uuid` : sql``;
    const tm = tenantId ? sql`AND m.tenant_id = ${tenantId}::uuid` : sql``;
    const td = tenantId ? sql`AND l.tenant_id = ${tenantId}::uuid` : sql``;
    const issues: ReconciliationIssue[] = [];

    const counted = await sql<{ n: string }>`SELECT count(*) AS n FROM stock_balances b WHERE TRUE ${tb}`.execute(trx);
    const checkedKeys = Number(counted.rows[0]?.n ?? 0);

    // R1
    const r1 = await sql<{ tenant_id: string; balance_id: string | null; warehouse_id: string; item_id: string; location_id: string | null; batch_id: string | null; expected: string; actual: string }>`
      WITH m AS (
        SELECT m.tenant_id, m.warehouse_id, m.location_id, m.item_id, m.batch_id, sum(m.quantity) AS q
        FROM stock_movements m WHERE TRUE ${tm}
        GROUP BY 1, 2, 3, 4, 5
      ), b AS (SELECT * FROM stock_balances b WHERE TRUE ${tb})
      SELECT coalesce(b.tenant_id, m.tenant_id) AS tenant_id, b.id AS balance_id,
             coalesce(b.warehouse_id, m.warehouse_id) AS warehouse_id, coalesce(b.item_id, m.item_id) AS item_id,
             coalesce(b.location_id, m.location_id) AS location_id, coalesce(b.batch_id, m.batch_id) AS batch_id,
             coalesce(m.q, 0) AS expected, coalesce(b.on_hand, 0) AS actual
      FROM b FULL OUTER JOIN m
        ON b.tenant_id = m.tenant_id AND b.warehouse_id = m.warehouse_id AND b.item_id = m.item_id
       AND b.location_id IS NOT DISTINCT FROM m.location_id AND b.batch_id IS NOT DISTINCT FROM m.batch_id
      WHERE coalesce(m.q, 0) <> coalesce(b.on_hand, 0)`.execute(trx);
    for (const r of r1.rows) {
      issues.push({
        tenantId: r.tenant_id,
        issueType: 'BALANCE_LEDGER_MISMATCH',
        balanceId: r.balance_id,
        itemId: r.item_id,
        warehouseId: r.warehouse_id,
        expected: nn(r.expected),
        actual: nn(r.actual),
        details: { locationId: r.location_id, batchId: r.batch_id },
      });
    }

    // R2
    const r2 = await sql<{ tenant_id: string; id: string; seq: string; warehouse_id: string; item_id: string; on_hand_before: string; prev_after: string | null }>`
      SELECT * FROM (
        SELECT m.tenant_id, m.id, m.seq, m.warehouse_id, m.item_id, m.on_hand_before,
               lag(m.on_hand_after) OVER (PARTITION BY m.tenant_id, m.warehouse_id, m.location_id, m.item_id, m.batch_id ORDER BY m.seq) AS prev_after
        FROM stock_movements m WHERE TRUE ${tm}
      ) x
      WHERE x.on_hand_before <> coalesce(x.prev_after, 0)`.execute(trx);
    for (const r of r2.rows) {
      issues.push({
        tenantId: r.tenant_id,
        issueType: 'LEDGER_CHAIN_BROKEN',
        balanceId: null,
        itemId: r.item_id,
        warehouseId: r.warehouse_id,
        expected: nn(r.prev_after ?? '0'),
        actual: nn(r.on_hand_before),
        details: { movementId: r.id, seq: r.seq },
      });
    }

    // R6
    const r6 = await sql<{ tenant_id: string; line_id: string; document_id: string; item_id: string; expected: string; actual: string | null }>`
      SELECT l.tenant_id, l.id AS line_id, l.document_id, l.item_id,
             l.quantity * (CASE WHEN d.document_type = 'TRANSFER' OR (d.document_type = 'REVERSAL' AND d.source_warehouse_id IS NOT NULL AND d.target_warehouse_id IS NOT NULL) THEN 2 ELSE 1 END) AS expected,
             (SELECT sum(abs(m.quantity)) FROM stock_movements m WHERE m.tenant_id = l.tenant_id AND m.document_line_id = l.id) AS actual
      FROM inventory_document_lines l
      JOIN inventory_documents d ON d.tenant_id = l.tenant_id AND d.id = l.document_id
      WHERE d.status IN ('POSTED', 'REVERSED') ${td}
        AND l.quantity * (CASE WHEN d.document_type = 'TRANSFER' OR (d.document_type = 'REVERSAL' AND d.source_warehouse_id IS NOT NULL AND d.target_warehouse_id IS NOT NULL) THEN 2 ELSE 1 END)
            IS DISTINCT FROM (SELECT sum(abs(m.quantity)) FROM stock_movements m WHERE m.tenant_id = l.tenant_id AND m.document_line_id = l.id)`.execute(trx);
    for (const r of r6.rows) {
      issues.push({
        tenantId: r.tenant_id,
        issueType: 'DOCUMENT_LINE_MISMATCH',
        balanceId: null,
        itemId: r.item_id,
        warehouseId: null,
        expected: nn(r.expected),
        actual: nn(r.actual ?? '0'),
        details: { documentId: r.document_id, lineId: r.line_id },
      });
    }
    const ts = tenantId ? sql`AND s.tenant_id = ${tenantId}::uuid` : sql``;

    // R4
    const r4 = await sql<{ tenant_id: string; balance_id: string | null; warehouse_id: string; item_id: string; location_id: string | null; batch_id: string | null; expected: string; actual: string }>`
      WITH s AS (
        SELECT s.tenant_id, s.warehouse_id, s.location_id, s.item_id, s.batch_id, count(*) AS c
        FROM inventory_serials s WHERE s.status IN ('IN_STOCK', 'RESERVED') ${ts}
        GROUP BY 1, 2, 3, 4, 5
      ), b AS (
        SELECT b.* FROM stock_balances b JOIN inventory_items i ON i.tenant_id = b.tenant_id AND i.id = b.item_id
        WHERE i.tracking_type IN ('SERIAL', 'BATCH_SERIAL') ${tb}
      )
      SELECT coalesce(b.tenant_id, s.tenant_id) AS tenant_id, b.id AS balance_id,
             coalesce(b.warehouse_id, s.warehouse_id) AS warehouse_id, coalesce(b.item_id, s.item_id) AS item_id,
             coalesce(b.location_id, s.location_id) AS location_id, coalesce(b.batch_id, s.batch_id) AS batch_id,
             coalesce(s.c, 0) AS expected, coalesce(b.on_hand, 0) AS actual
      FROM b FULL OUTER JOIN s
        ON b.tenant_id = s.tenant_id AND b.warehouse_id = s.warehouse_id AND b.item_id = s.item_id
       AND b.location_id IS NOT DISTINCT FROM s.location_id AND b.batch_id IS NOT DISTINCT FROM s.batch_id
      WHERE coalesce(s.c, 0) <> coalesce(b.on_hand, 0)`.execute(trx);
    for (const r of r4.rows) {
      issues.push({
        tenantId: r.tenant_id,
        issueType: 'SERIAL_COUNT_MISMATCH',
        balanceId: r.balance_id,
        itemId: r.item_id,
        warehouseId: r.warehouse_id,
        expected: nn(r.expected),
        actual: nn(r.actual),
        details: { locationId: r.location_id, batchId: r.batch_id },
      });
    }

    // R5 (RESERVED không ghi movement — so như IN_STOCK)
    const r5 = await sql<{ tenant_id: string; id: string; item_id: string; status: string; warehouse_id: string | null; last_movement_id: string | null; movement_id: string | null; to_status: string | null; movement_warehouse_id: string | null }>`
      SELECT s.tenant_id, s.id, s.item_id, s.status, s.warehouse_id, s.last_movement_id, x.movement_id, x.to_status, x.warehouse_id AS movement_warehouse_id
      FROM inventory_serials s
      LEFT JOIN LATERAL (
        SELECT ms.movement_id, ms.to_status, m.warehouse_id, m.location_id
        FROM stock_movement_serials ms JOIN stock_movements m ON m.tenant_id = ms.tenant_id AND m.id = ms.movement_id
        WHERE ms.tenant_id = s.tenant_id AND ms.serial_id = s.id
        ORDER BY m.seq DESC LIMIT 1
      ) x ON TRUE
      WHERE TRUE ${ts} AND (
        (x.movement_id IS NULL AND s.status <> 'REGISTERED')
        OR (x.movement_id IS NOT NULL AND (
          x.to_status <> (CASE WHEN s.status = 'RESERVED' THEN 'IN_STOCK' ELSE s.status END)
          OR x.movement_id IS DISTINCT FROM s.last_movement_id
          OR (s.status IN ('IN_STOCK', 'RESERVED', 'QUARANTINE') AND (s.warehouse_id IS DISTINCT FROM x.warehouse_id OR s.location_id IS DISTINCT FROM x.location_id))
        ))
      )`.execute(trx);
    for (const r of r5.rows) {
      issues.push({
        tenantId: r.tenant_id,
        issueType: 'ORPHAN_SERIAL_STATE',
        balanceId: null,
        itemId: r.item_id,
        warehouseId: r.warehouse_id,
        serialId: r.id,
        expected: null,
        actual: null,
        details: { status: r.status, lastMovementId: r.last_movement_id, historyMovementId: r.movement_id, historyStatus: r.to_status, historyWarehouseId: r.movement_warehouse_id },
      });
    }

    // R7
    const r7 = await sql<{ tenant_id: string; line_id: string; document_id: string; item_id: string; expected: string; actual: string }>`
      SELECT * FROM (
        SELECT l.tenant_id, l.id AS line_id, l.document_id, l.item_id, l.quantity AS expected,
               (SELECT count(*) FROM inventory_document_line_serials ls WHERE ls.tenant_id = l.tenant_id AND ls.document_line_id = l.id) AS actual
        FROM inventory_document_lines l
        JOIN inventory_documents d ON d.tenant_id = l.tenant_id AND d.id = l.document_id
        JOIN inventory_items i ON i.tenant_id = l.tenant_id AND i.id = l.item_id
        WHERE i.tracking_type IN ('SERIAL', 'BATCH_SERIAL') AND d.status IN ('POSTED', 'REVERSED') ${td}
      ) x WHERE x.expected <> x.actual`.execute(trx);
    for (const r of r7.rows) {
      issues.push({
        tenantId: r.tenant_id,
        issueType: 'DOCUMENT_SERIAL_COUNT_MISMATCH',
        balanceId: null,
        itemId: r.item_id,
        warehouseId: null,
        expected: nn(r.expected),
        actual: nn(r.actual),
        details: { documentId: r.document_id, lineId: r.line_id },
      });
    }

    // R3
    const tl = tenantId ? sql`AND l.tenant_id = ${tenantId}::uuid` : sql``;
    const r3 = await sql<{ tenant_id: string; balance_id: string; warehouse_id: string; item_id: string; location_id: string | null; batch_id: string | null; expected: string; actual: string }>`
      WITH r AS (
        SELECT l.tenant_id, l.balance_id, sum(l.quantity) AS q
        FROM stock_reservation_lines l
        JOIN stock_reservations s ON s.tenant_id = l.tenant_id AND s.id = l.reservation_id
        WHERE s.status = 'ACTIVE' ${tl}
        GROUP BY 1, 2
      )
      SELECT b.tenant_id, b.id AS balance_id, b.warehouse_id, b.item_id, b.location_id, b.batch_id, coalesce(r.q, 0) AS expected, b.reserved AS actual
      FROM stock_balances b LEFT JOIN r ON r.tenant_id = b.tenant_id AND r.balance_id = b.id
      WHERE coalesce(r.q, 0) <> b.reserved ${tb}`.execute(trx);
    for (const r of r3.rows) {
      issues.push({
        tenantId: r.tenant_id,
        issueType: 'RESERVED_MISMATCH',
        balanceId: r.balance_id,
        itemId: r.item_id,
        warehouseId: r.warehouse_id,
        expected: nn(r.expected),
        actual: nn(r.actual),
        details: { locationId: r.location_id, batchId: r.batch_id },
      });
    }

    // R8
    const r8 = await sql<{ tenant_id: string; id: string; item_id: string; warehouse_id: string | null; status: string; current_reservation_id: string | null; link_reservation_id: string | null; reservation_status: string | null }>`
      SELECT s.tenant_id, s.id, s.item_id, s.warehouse_id, s.status, s.current_reservation_id, l.reservation_id AS link_reservation_id, r.status AS reservation_status
      FROM inventory_serials s
      LEFT JOIN stock_reservation_serials rs ON rs.tenant_id = s.tenant_id AND rs.serial_id = s.id AND rs.active
      LEFT JOIN stock_reservation_lines l ON l.tenant_id = rs.tenant_id AND l.id = rs.reservation_line_id
      LEFT JOIN stock_reservations r ON r.tenant_id = s.tenant_id AND r.id = coalesce(l.reservation_id, s.current_reservation_id)
      WHERE (s.status = 'RESERVED' OR rs.serial_id IS NOT NULL) ${ts}
        AND NOT (s.status = 'RESERVED' AND l.reservation_id IS NOT NULL AND l.reservation_id = s.current_reservation_id
                 AND r.status = 'ACTIVE' AND l.warehouse_id = s.warehouse_id AND l.location_id IS NOT DISTINCT FROM s.location_id)`.execute(trx);
    for (const r of r8.rows) {
      issues.push({
        tenantId: r.tenant_id,
        issueType: 'ORPHAN_SERIAL_STATE',
        balanceId: null,
        itemId: r.item_id,
        warehouseId: r.warehouse_id,
        serialId: r.id,
        expected: null,
        actual: null,
        details: { status: r.status, currentReservationId: r.current_reservation_id, linkReservationId: r.link_reservation_id, reservationStatus: r.reservation_status },
      });
    }

    // R9a: liên kết kiểm kê ↔ chứng từ điều chỉnh
    const tst = tenantId ? sql`AND s.tenant_id = ${tenantId}::uuid` : sql``;
    const tdd = tenantId ? sql`AND d.tenant_id = ${tenantId}::uuid` : sql``;
    const r9a = await sql<{ tenant_id: string; stocktake_id: string | null; warehouse_id: string | null; status: string | null; adjustment_document_id: string | null; document_id: string | null; document_type: string | null; document_status: string | null; document_warehouse_id: string | null; document_stocktake_id: string | null }>`
      WITH s AS (SELECT s.* FROM stocktakes s WHERE s.adjustment_document_id IS NOT NULL ${tst}),
           d AS (SELECT d.* FROM inventory_documents d WHERE (d.stocktake_id IS NOT NULL OR d.document_type = 'STOCKTAKE_ADJUSTMENT') ${tdd})
      SELECT coalesce(s.tenant_id, d.tenant_id) AS tenant_id, coalesce(s.id, d.stocktake_id) AS stocktake_id, coalesce(s.warehouse_id, d.target_warehouse_id) AS warehouse_id,
             s.status, s.adjustment_document_id, d.id AS document_id, d.document_type, d.status AS document_status,
             d.target_warehouse_id AS document_warehouse_id, d.stocktake_id AS document_stocktake_id
      FROM s FULL OUTER JOIN d ON d.tenant_id = s.tenant_id AND d.id = s.adjustment_document_id
      WHERE NOT (s.id IS NOT NULL AND d.id IS NOT NULL AND s.status = 'COMPLETED' AND d.stocktake_id = s.id
                 AND d.document_type = 'STOCKTAKE_ADJUSTMENT' AND d.status IN ('POSTED', 'REVERSED') AND d.target_warehouse_id = s.warehouse_id)`.execute(trx);
    for (const r of r9a.rows) {
      issues.push({
        tenantId: r.tenant_id,
        issueType: 'STOCKTAKE_ADJUSTMENT_MISMATCH',
        balanceId: null,
        itemId: null,
        warehouseId: r.warehouse_id,
        expected: null,
        actual: null,
        details: {
          check: 'LINK',
          stocktakeId: r.stocktake_id,
          stocktakeStatus: r.status,
          adjustmentDocumentId: r.adjustment_document_id,
          documentId: r.document_id,
          documentType: r.document_type,
          documentStatus: r.document_status,
          documentWarehouseId: r.document_warehouse_id,
          documentStocktakeId: r.document_stocktake_id,
        },
      });
    }

    // R9b: số lượng điều chỉnh theo key (item QUANTITY/BATCH)
    const r9b = await sql<{ tenant_id: string; stocktake_id: string; warehouse_id: string; adjustment_document_id: string | null; location_id: string | null; item_id: string; batch_id: string | null; expected: string; actual: string }>`
      WITH st AS (SELECT s.* FROM stocktakes s WHERE s.status = 'COMPLETED' ${tst}),
      e AS (
        SELECT l.tenant_id, l.stocktake_id, l.location_id, l.item_id, l.batch_id, sum(l.difference) AS q
        FROM stocktake_lines l
        JOIN st ON st.tenant_id = l.tenant_id AND st.id = l.stocktake_id
        JOIN inventory_items i ON i.tenant_id = l.tenant_id AND i.id = l.item_id
        WHERE i.tracking_type IN ('QUANTITY', 'BATCH') AND l.difference <> 0
        GROUP BY 1, 2, 3, 4, 5
      ), a AS (
        SELECT st.tenant_id, st.id AS stocktake_id, m.location_id, m.item_id, m.batch_id, sum(m.quantity) AS q
        FROM st
        JOIN stock_movements m ON m.tenant_id = st.tenant_id AND m.document_id = st.adjustment_document_id
        JOIN inventory_items i ON i.tenant_id = m.tenant_id AND i.id = m.item_id
        WHERE i.tracking_type IN ('QUANTITY', 'BATCH')
        GROUP BY 1, 2, 3, 4, 5
      )
      SELECT st.tenant_id, st.id AS stocktake_id, st.warehouse_id, st.adjustment_document_id,
             coalesce(e.location_id, a.location_id) AS location_id, coalesce(e.item_id, a.item_id) AS item_id, coalesce(e.batch_id, a.batch_id) AS batch_id,
             coalesce(e.q, 0) AS expected, coalesce(a.q, 0) AS actual
      FROM e FULL OUTER JOIN a
        ON a.tenant_id = e.tenant_id AND a.stocktake_id = e.stocktake_id AND a.item_id = e.item_id
       AND a.location_id IS NOT DISTINCT FROM e.location_id AND a.batch_id IS NOT DISTINCT FROM e.batch_id
      JOIN st ON st.tenant_id = coalesce(e.tenant_id, a.tenant_id) AND st.id = coalesce(e.stocktake_id, a.stocktake_id)
      WHERE coalesce(e.q, 0) <> coalesce(a.q, 0)`.execute(trx);
    for (const r of r9b.rows) {
      issues.push({
        tenantId: r.tenant_id,
        issueType: 'STOCKTAKE_ADJUSTMENT_MISMATCH',
        balanceId: null,
        itemId: r.item_id,
        warehouseId: r.warehouse_id,
        expected: nn(r.expected),
        actual: nn(r.actual),
        details: { check: 'QUANTITY', stocktakeId: r.stocktake_id, adjustmentDocumentId: r.adjustment_document_id, locationId: r.location_id, batchId: r.batch_id },
      });
    }
    return { issues, checkedKeys };
  }
}
