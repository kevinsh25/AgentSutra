// Fixed offline examples. This program never evaluates the user's prompt.
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const guard = process.argv[2] === 'guard';
console.log('Checking the sample storefront…');
await delay(350);
const original = readFileSync('price.mjs', 'utf8');
const change = guard
  ? '  if (discount >= price) return 0;\n  return price - discount;'
  : '  return Math.max(0, price - discount);';
writeFileSync('price.mjs', original.replace('  return price - discount;', change));
await delay(guard ? 850 : 300);
console.log(guard ? 'Return early when a discount covers the full price.' : 'Clamp the final price at zero with Math.max().');
