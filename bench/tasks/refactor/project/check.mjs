// Acceptance check: the tests pass, they were not edited, and the duplicated code is gone.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const problems = [];
const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;   // so a test run started from inside another test run behaves normally

const tests = spawnSync(process.execPath, ['--test', '--test-reporter=tap'], { encoding: 'utf8', env });
process.stdout.write(tests.stdout || '');
process.stderr.write(tests.stderr || '');
if (tests.status !== 0) problems.push('node --test did not pass.');

const normalized = path => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
const digest = createHash('sha256').update(normalized('test/report.test.mjs')).digest('hex');
if (digest !== '9ca60d88f347f580c4669c2dd3dac2f3c6adad800934674602383d3544ea9c59') problems.push('test/report.test.mjs was changed. The refactor must keep the tests as they are.');

const source = normalized('src/report.mjs');
const count = pattern => (source.match(pattern) || []).length;
if (count(/\.toFixed\(/g) > 1) problems.push('src/report.mjs formats a number with .toFixed( in ' + count(/\.toFixed\(/g) + ' places. Keep one shared helper.');
if (count(/\.reduce\(/g) > 1) problems.push('src/report.mjs adds up the items with .reduce( in ' + count(/\.reduce\(/g) + ' places. Keep it in one place.');

if (problems.length) {
  console.error('\nCHECK FAILED:\n- ' + problems.join('\n- '));
  process.exit(1);
}
console.log('\nCHECK PASSED');
