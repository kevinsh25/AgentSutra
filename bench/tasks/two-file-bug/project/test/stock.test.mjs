import { test } from 'node:test';
import assert from 'node:assert/strict';
import { available, reserve } from '../src/stock.mjs';

test('reserve takes stock out when there is enough', () => {
  const stock = { A: 5 };
  assert.equal(reserve(stock, 'A', 2), true);
  assert.equal(available(stock, 'A'), 3);
});

test('reserve refuses and changes nothing when there is not enough', () => {
  const stock = { A: 1 };
  assert.equal(reserve(stock, 'A', 2), false);
  assert.equal(available(stock, 'A'), 1);
});

test('an unknown sku has no stock', () => {
  const stock = {};
  assert.equal(reserve(stock, 'Z', 1), false);
  assert.equal(available(stock, 'Z'), 0);
  assert.deepEqual(stock, {});
});
