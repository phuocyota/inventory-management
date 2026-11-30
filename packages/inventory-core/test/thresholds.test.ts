import { test } from 'node:test';
import assert from 'node:assert/strict';
import { qty, stockLevelEvent, type Qty } from '../src/index.js';

/** Chạy một chuỗi tồn liên tiếp, trả về sự kiện của từng bước. */
const run = (levels: string[], threshold: Qty | null) =>
  levels.slice(1).map((after, i) => stockLevelEvent(qty(levels[i]!), qty(after), threshold));

test('stockLevelEvent: vượt ngưỡng xuống phát LOW một lần; dao động dưới ngưỡng không phát lại', () => {
  assert.deepEqual(run(['10', '6', '4', '3', '4', '2', '4.5'], qty(5)), [null, 'LOW', null, null, null, null]);
});

test('stockLevelEvent: đúng bằng ngưỡng chưa phải low; hồi lên ≥ ngưỡng rồi rơi lại là lần vượt mới', () => {
  assert.deepEqual(run(['10', '5', '4', '5', '4', '6', '4.999999'], qty(5)), [null, 'LOW', null, 'LOW', null, 'LOW']);
});

test('stockLevelEvent: rơi thẳng từ ≥ ngưỡng xuống 0 chỉ phát OUT_OF_STOCK; ở 0 rồi vẫn 0 không phát', () => {
  assert.deepEqual(run(['10', '0', '0', '3', '0'], qty(5)), ['OUT_OF_STOCK', null, null, 'OUT_OF_STOCK']);
  assert.deepEqual(run(['4', '1', '0', '0'], qty(5)), [null, 'OUT_OF_STOCK', null]);
});

test('stockLevelEvent: không cấu hình ngưỡng vẫn phát hết hàng; ngưỡng 0 không bao giờ LOW', () => {
  assert.deepEqual(run(['3', '1', '0'], null), [null, 'OUT_OF_STOCK']);
  assert.deepEqual(run(['3', '1', '0'], qty(0)), [null, 'OUT_OF_STOCK']);
});

test('stockLevelEvent: nhập tăng tồn không phát', () => {
  assert.deepEqual(run(['0', '2', '10'], qty(5)), [null, null]);
});
