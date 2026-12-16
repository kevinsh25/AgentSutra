import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatInvoice, formatQuote, formatRefund } from '../src/report.mjs';

const items = [
  { name: 'Widget', quantity: 3, unitPrice: 2.5 },
  { name: 'Gadget', quantity: 1, unitPrice: 10 }
];

test('formatInvoice lists each item and the total', () => {
  assert.equal(formatInvoice({ items, currency: 'EUR' }), [
    'Widget       3 x 2.50 = 7.50',
    'Gadget       1 x 10.00 = 10.00',
    'TOTAL        17.50 EUR'
  ].join('\n'));
});

test('formatRefund shows negative amounts', () => {
  assert.equal(formatRefund({ items, currency: 'EUR' }), [
    'Widget       3 x 2.50 = -7.50',
    'Gadget       1 x 10.00 = -10.00',
    'REFUND       -17.50 EUR'
  ].join('\n'));
});

test('formatQuote says how long the estimate is valid', () => {
  assert.equal(formatQuote({ items: [items[0]], currency: 'USD', validDays: 30 }), [
    'Widget       3 x 2.50 = 7.50',
    'ESTIMATE     7.50 USD (valid 30 days)'
  ].join('\n'));
});

test('an empty list still prints a total', () => {
  assert.equal(formatInvoice({ items: [], currency: 'EUR' }), 'TOTAL        0.00 EUR');
});
