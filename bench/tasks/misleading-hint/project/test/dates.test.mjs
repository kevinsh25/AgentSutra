import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daysBetween, parseDate } from '../src/dates.mjs';

test('parseDate reads year, month and day', () => {
  const date = parseDate('2024-01-31');
  assert.equal(date.getFullYear(), 2024);
  assert.equal(date.getMonth(), 0);
  assert.equal(date.getDate(), 31);
});

test('daysBetween counts a leap day', () => {
  assert.equal(daysBetween('2024-02-28', '2024-03-01'), 2);
  assert.equal(daysBetween('2023-02-28', '2023-03-01'), 1);
});

test('daysBetween is not thrown off by clock changes', () => {
  assert.equal(daysBetween('2024-03-09', '2024-03-11'), 2);
  assert.equal(daysBetween('2024-10-26', '2024-10-28'), 2);
  assert.equal(daysBetween('2024-11-02', '2024-11-04'), 2);
});

test('daysBetween is negative when the dates are the other way round', () => {
  assert.equal(daysBetween('2024-03-01', '2024-02-28'), -2);
});
