// Stock levels are a plain object: { sku: units }.

export function available(stock, sku) {
  return stock[sku] ?? 0;
}

// Takes `qty` units of `sku` out of stock. Returns true when it did.
export function reserve(stock, sku, qty) {
  stock[sku] = available(stock, sku) - qty;
  return true;
}
