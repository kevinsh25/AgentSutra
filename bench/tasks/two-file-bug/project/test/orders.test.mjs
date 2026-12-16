import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeOrder } from '../src/orders.mjs';

test('an order that can be filled takes the stock', () => {
  const stock = { A: 3, B: 2 };
  assert.deepEqual(placeOrder(stock, [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 2 }]), { ok: true });
  assert.deepEqual(stock, { A: 2, B: 0 });
});

test('an order that cannot be filled leaves the stock as it was', () => {
  const stock = { A: 3, B: 1 };
  assert.deepEqual(placeOrder(stock, [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 5 }]), { ok: false, missing: ['B'] });
  assert.deepEqual(stock, { A: 3, B: 1 });
});

test('lines for the same sku are added together', () => {
  const stock = { A: 2 };
  assert.deepEqual(placeOrder(stock, [{ sku: 'A', qty: 1 }, { sku: 'A', qty: 2 }]), { ok: false, missing: ['A'] });
  assert.deepEqual(stock, { A: 2 });
});

test('every sku that is short is reported once', () => {
  const stock = { A: 0, B: 0 };
  assert.deepEqual(placeOrder(stock, [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 1 }, { sku: 'A', qty: 1 }]), { ok: false, missing: ['A', 'B'] });
});
