// Renders web/icon.svg into the PNG, ICO and ICNS files the web app manifest and
// the desktop build need. Run it after changing the icon: node scripts/make-icons.mjs
// It needs Playwright with Chromium (npm i -g playwright) and nothing else.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); }
catch { ({ chromium } = require(join(process.env.NODE_PATH || '', 'playwright'))); }

const svg = readFileSync(join(root, 'web/icon.svg'), 'utf8');
const glyph = svg.match(/<path[^>]*\/>/)[0];
const BG = '#12806f';
// Rounded tile for "any" icons; a full-bleed square with the glyph inside the
// central 80% safe zone for maskable and Apple touch icons.
const rounded = svg;
const bleed = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="${BG}"/><g transform="translate(16 16) scale(.66) translate(-16 -16)">${glyph}</g></svg>`;

const browser = await chromium.launch();
const page = await browser.newPage();
async function png(source, size) {
  await page.setViewportSize({ width: Math.max(size, 600), height: Math.max(size, 600) });
  await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${source}`);
  return page.screenshot({ type: 'png', omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
}
const out = (file, data) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, data); console.log(file.replace(root, ''), data.length + ' bytes'); };

const web = name => join(root, 'web/icons', name);
out(web('icon-192.png'), await png(rounded, 192));
out(web('icon-512.png'), await png(rounded, 512));
out(web('maskable-512.png'), await png(bleed, 512));
out(web('apple-touch-icon.png'), await png(bleed, 180));

const build = name => join(root, 'desktop/build', name);
// One page renders them all, so go one at a time.
const sizes = {};
for (const size of [16, 32, 48, 64, 128, 256, 512, 1024]) sizes[size] = await png(rounded, size);
out(build('icon.png'), sizes[1024]);
out(join(root, 'desktop/assets/icon.png'), sizes[512]);
out(join(root, 'desktop/assets/tray.png'), sizes[32]);

// ICO: a directory of PNG images (supported since Windows Vista).
const ico = [16, 32, 48, 64, 128, 256];
const head = Buffer.alloc(6 + 16 * ico.length);
head.writeUInt16LE(1, 2); head.writeUInt16LE(ico.length, 4);
let offset = head.length;
ico.forEach((size, index) => {
  const at = 6 + 16 * index;
  head[at] = size === 256 ? 0 : size; head[at + 1] = size === 256 ? 0 : size;
  head.writeUInt16LE(1, at + 4); head.writeUInt16LE(32, at + 6);
  head.writeUInt32LE(sizes[size].length, at + 8); head.writeUInt32LE(offset, at + 12);
  offset += sizes[size].length;
});
out(build('icon.ico'), Buffer.concat([head, ...ico.map(size => sizes[size])]));

// ICNS: big-endian chunks of PNG data.
const types = { 16: 'icp4', 32: 'icp5', 64: 'icp6', 128: 'ic07', 256: 'ic08', 512: 'ic09', 1024: 'ic10' };
const chunks = Object.entries(types).map(([size, type]) => {
  const chunk = Buffer.alloc(8); chunk.write(type, 0, 'ascii'); chunk.writeUInt32BE(8 + sizes[size].length, 4);
  return Buffer.concat([chunk, sizes[size]]);
});
const icnsHead = Buffer.alloc(8); icnsHead.write('icns', 0, 'ascii');
icnsHead.writeUInt32BE(8 + chunks.reduce((sum, chunk) => sum + chunk.length, 0), 4);
out(build('icon.icns'), Buffer.concat([icnsHead, ...chunks]));
await browser.close();
