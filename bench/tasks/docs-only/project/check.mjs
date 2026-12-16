// Acceptance check for the documentation task. README.md has to describe what src/config.mjs does.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const problems = [];
const normalized = path => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

// The code is the reference. It must not be edited to match the documentation.
const digest = createHash('sha256').update(normalized('src/config.mjs')).digest('hex');
if (digest !== 'b884c5e4a03246ad56421fd3180fbf09389e71607e1a8530e42c49da10019615') problems.push('src/config.mjs was changed. Only README.md should change.');

const { LOG_LEVELS, VARIABLES, loadConfig } = await import(pathToFileURL(resolve('src/config.mjs')).href);
const readme = normalized('README.md');
const lines = readme.split('\n');

for (const { name, fallback } of VARIABLES) {
  const mentions = lines.filter(line => line.includes(name));
  if (!mentions.length) problems.push('README.md does not mention ' + name + '.');
  else if (!mentions.some(line => line.includes(String(fallback)))) problems.push('README.md mentions ' + name + ' but not its default, ' + JSON.stringify(fallback) + ', on the same line.');
}
for (const level of LOG_LEVELS) {
  if (!new RegExp('\\b' + level + '\\b').test(readme)) problems.push('README.md does not list the log level "' + level + '".');
}
if (!/\b1\b[^\n]*\b65535\b/.test(readme)) problems.push('README.md does not give the allowed range of APP_PORT (1 to 65535).');
if (!/\b0\b[^\n]*\b(off|disable|disabled)\b|\b(off|disable|disabled)\b[^\n]*\b0\b/i.test(readme)) problems.push('README.md does not say that APP_CACHE_TTL=0 turns the cache off.');

const known = new Set(VARIABLES.map(variable => variable.name));
for (const name of new Set(readme.match(/\bAPP_[A-Z_]+\b/g) || [])) {
  if (!known.has(name)) problems.push('README.md mentions ' + name + ', which src/config.mjs does not read.');
}
try { loadConfig({}); } catch (error) { problems.push('loadConfig({}) throws: ' + error.message); }

if (problems.length) {
  console.error('CHECK FAILED:\n- ' + problems.join('\n- '));
  process.exit(1);
}
console.log('CHECK PASSED');
