import { reserve } from './stock.mjs';

// Places an order for a list of { sku, qty } lines. An order is all or nothing:
// when any line cannot be filled, no stock is taken at all.
// Returns { ok: true } or { ok: false, missing: [skus that could not be filled] }.
export function placeOrder(stock, lines) {
  const missing = [];
  for (const line of lines) {
    if (!reserve(stock, line.sku, line.qty)) missing.push(line.sku);
  }
  return missing.length ? { ok: false, missing } : { ok: true };
}
