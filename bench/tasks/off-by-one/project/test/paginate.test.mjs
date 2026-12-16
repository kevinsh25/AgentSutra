import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageCount, paginate } from '../src/paginate.mjs';

const items = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];

test('page 1 is the first page', () => {
  assert.deepEqual(paginate(items, 1, 3), ['a', 'b', 'c']);
});

test('the last page may be shorter', () => {
  assert.deepEqual(paginate(items, 3, 3), ['g']);
});

test('a page past the end is empty', () => {
  assert.deepEqual(paginate(items, 4, 3), []);
});

test('pageCount rounds up', () => {
  assert.equal(pageCount(7, 3), 3);
  assert.equal(pageCount(6, 3), 2);
  assert.equal(pageCount(0, 3), 0);
});
