import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fmt, resolveConversionFactor, stableJson, toBaseQuantity, type UnitInfo } from '../src/index.js';

const u = (id: string, dimension: UnitInfo['dimension'], factor: string, allowsFraction = true): UnitInfo => ({
  id,
  code: id,
  dimension,
  factorToDimensionBase: factor,
  allowsFraction,
});
const kg = u('kg', 'MASS', '1000');
const g = u('g', 'MASS', '1');
const ml = u('ml', 'VOLUME', '1');
const pcs = u('pcs', 'COUNT', '1', false);
const box = u('box', 'PACKAGING', '1', false);

test('kg → g theo dimension', () => {
  assert.equal(fmt(toBaseQuantity('2.5', resolveConversionFactor(kg, g, []), g)), '2500');
});

test('khác dimension không quy đổi ngầm', () => {
  assert.throws(() => resolveConversionFactor(ml, g, []), /Không có quy đổi/);
});

test('PACKAGING cần quy đổi riêng của item', () => {
  assert.throws(() => resolveConversionFactor(box, pcs, []), /Không có quy đổi/);
  assert.equal(fmt(toBaseQuantity('2', resolveConversionFactor(box, pcs, [{ unitId: 'box', factorToBase: '24' }]), pcs)), '48');
});

test('đơn vị nguyên từ chối số lẻ', () => {
  assert.throws(() => toBaseQuantity('1.5', resolveConversionFactor(pcs, pcs, []), pcs), /chỉ nhận số nguyên/);
});

test('vượt 6 chữ số thập phân bị từ chối, không làm tròn', () => {
  assert.throws(() => toBaseQuantity('0.0000001', resolveConversionFactor(g, g, []), g), /6 chữ số/);
  assert.throws(() => toBaseQuantity('0.0001', resolveConversionFactor(g, kg, []), kg), /6 chữ số/);
});

test('stableJson không phụ thuộc thứ tự khóa', () => {
  assert.equal(stableJson({ b: 1, a: [1, { d: 2, c: undefined }] }), stableJson({ a: [1, { d: 2 }], b: 1 }));
});
