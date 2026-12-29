// What `npm publish` would put in the package must be enough to run every command, and nothing more.
// Offline: `npm pack` makes a tarball from the working folder, it never talks to the registry.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { cleanup, tempDir } from './helpers.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const win = process.platform === 'win32';
const npmAvailable = (() => { try { execFileSync('npm', ['--version'], { stdio: 'ignore', shell: win }); return true; } catch { return false; } })();
const skip = npmAvailable ? false : 'npm is not on the PATH';
const npm = (args, options = {}) => execFileSync('npm', args, { cwd: root, encoding: 'utf8', shell: win, maxBuffer: 64 * 1024 * 1024, ...options });
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

// ---- entry points and what they import (static, dynamic with a literal, and `new URL('./x', import.meta.url)`)
const ENTRY_POINTS = ['agentsutra.mjs', 'examples/demo-agent.mjs', 'examples/demo-server.mjs'];
// Statements start a line (so code held in a string, such as a generated test file, is not mistaken for an import).
const IMPORT = /(?:^[ \t]*(?:\}|import|export)\b[^\n]*?\bfrom\s*|^[ \t]*import\s*|(?<![\w'"`])import\s*\(\s*)(['"])(\.{1,2}\/[^'"\n]+)\1/gm;
// The path may start with ./ or ../ or be a bare name (`new URL('demo-agent.mjs', import.meta.url)`), but not a scheme or an absolute path.
const URL_REF = /new URL\(\s*(['"`])((?:\.{1,2}\/)?[^'"`\n:\/][^'"`\n:]*)\1\s*,\s*import\.meta\.url/g;
const urlRefs = source => [...source.matchAll(URL_REF)].map(match => match[2]);

function reachable() {
  const files = new Set(), references = [], seen = new Set();
  const queue = [...ENTRY_POINTS];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(join(root, file), 'utf8');
    for (const [, , spec] of source.matchAll(IMPORT)) {
      const target = posix.normalize(posix.join(posix.dirname(file), spec));
      files.add(target);
      if (/\.(mjs|js|cjs)$/.test(target)) queue.push(target);
    }
    for (const spec of urlRefs(source)) references.push({ from: file, target: posix.normalize(posix.join(posix.dirname(file), spec)) });
  }
  return { files: [...files], references, scanned: [...seen] };
}

const inPackage = (packed, target) => packed.has(target) || [...packed].some(path => path.startsWith(target.replace(/\/$/, '') + '/'));

test('the import walk sees new URL(...) references with and without a ./ prefix', () => {
  assert.deepEqual(urlRefs("new URL('./a.mjs', import.meta.url)"), ['./a.mjs']);
  assert.deepEqual(urlRefs('new URL("../b/c.html", import.meta.url)'), ['../b/c.html']);
  assert.deepEqual(urlRefs("new URL('demo-agent.mjs', import.meta.url)"), ['demo-agent.mjs']);
  assert.deepEqual(urlRefs("new URL( `dir/x.json` , import.meta.url)"), ['dir/x.json']);
  assert.deepEqual(urlRefs("new URL('https://example.com/x', import.meta.url)"), []);
  assert.deepEqual(urlRefs("new URL('/abs/x', import.meta.url)"), []);
  assert.deepEqual(urlRefs("new URL('x', base)"), []);
  // and it is really used on the code: studio/providers.mjs starts the demo agent by a bare name
  const { references } = reachable();
  assert.ok(references.some(ref => ref.from === 'studio/providers.mjs' && ref.target === 'studio/demo-agent.mjs'), 'the bare-name reference in studio/providers.mjs is followed');
});

test('the package is publishable and says where it lives', () => {
  assert.notEqual(pkg.private, true, 'package.json must not be private');
  assert.equal(pkg.name, 'agentsutra');
  assert.match(pkg.version, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
  assert.deepEqual(pkg.bin, { agentsutra: 'agentsutra.mjs' });
  assert.match(pkg.engines.node, />=22/);
  assert.equal(pkg.publishConfig.access, 'public');
  assert.equal(pkg.publishConfig.provenance, true);
  assert.ok(pkg.keywords.length >= 3 && pkg.homepage && pkg.bugs?.url && pkg.repository?.url);
  assert.equal(pkg.license, 'MIT');
  assert.ok(!pkg.dependencies && !pkg.devDependencies, 'the root package has no dependencies');
  assert.match(readFileSync(join(root, 'agentsutra.mjs'), 'utf8'), /^#!\/usr\/bin\/env node\n/);
  assert.match(readFileSync(join(root, 'core/util.mjs'), 'utf8'), new RegExp("VERSION = '" + pkg.version.replace(/\./g, '\\.') + "'"), 'core/util.mjs VERSION matches package.json');
});

test('the tarball holds everything the commands import and nothing that should stay out', { skip }, () => {
  const [report] = JSON.parse(npm(['pack', '--dry-run', '--json', '--ignore-scripts']));
  const packed = new Set(report.files.map(file => file.path.replace(/\\/g, '/')));
  const { files, references, scanned } = reachable();
  assert.ok(scanned.length > 20, 'the walk found the code (' + scanned.length + ' files)');
  assert.ok(scanned.includes('studio/server.mjs') && scanned.includes('cli/catalogue.mjs') && scanned.includes('core/server.mjs'), 'the walk follows dynamic imports');

  const missing = files.filter(file => !packed.has(file));
  assert.deepEqual(missing, [], 'imported but not packed');
  const missingRefs = references.filter(ref => !inPackage(packed, ref.target)).map(ref => ref.from + ' -> ' + ref.target);
  assert.deepEqual(missingRefs, [], 'referenced by path but not packed');
  for (const file of ['studio/public/index.html', 'web/index.html', 'core/pair/pair.html', 'examples/demo.json', 'LICENSE', 'README.md', 'package.json'])
    assert.ok(packed.has(file), file + ' is packed');

  const unwanted = [...packed].filter(path => /^(test|desktop|docs|bench|installer|releases|mcp_orchestrator|mcp_orchestrator_ui|packaging|\.github|\.claude)\//.test(path)
    || /\.(go|swift|log|test\.mjs)$/.test(path) || /(^|\/)(\.env[^/]*|\.git|node_modules|secrets\.json|state\.json)$/.test(path) || /\.local\.json$/.test(path)
    || (/\.(png|jpg)$/.test(path) && !path.startsWith('web/icons/')));
  assert.deepEqual(unwanted, [], 'in the package but should stay out');
  assert.ok(report.size < 2 * 1024 * 1024, 'the tarball stays small (' + report.size + ' bytes)');
});

// A folder the tarball unpacks into, with the app's own data folder kept apart.
function unpacked(t) {
  const out = tempDir(t, 'sutra-pack-');
  const json = JSON.parse(npm(['pack', '--json', '--ignore-scripts', '--pack-destination', out]));
  const tarball = join(out, json[0].filename);
  const dir = join(out, 'unpacked');
  spawnSync('node', ['-e', 'require("fs").mkdirSync(process.argv[1])', dir]);
  const untar = spawnSync('tar', ['-xzf', tarball, '-C', dir], { encoding: 'utf8' });
  assert.equal(untar.status, 0, 'tar: ' + untar.stderr + untar.error);
  return join(dir, 'package');
}

test('the unpacked copy prints its help and version and runs a command that needs no browser', { skip }, t => {
  const dir = unpacked(t);
  const home = tempDir(t, 'sutra-pack-home-');
  const env = { ...process.env, AGENTSUTRA_HOME: home };
  const help = spawnSync(process.execPath, [join(dir, 'agentsutra.mjs'), '--help'], { encoding: 'utf8', env, cwd: dir });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /run your coding agents side by side/);
  const version = spawnSync(process.execPath, [join(dir, 'agentsutra.mjs'), '--version'], { encoding: 'utf8', env, cwd: dir });
  assert.equal(version.stdout.trim(), pkg.version);
  const check = spawnSync(process.execPath, [join(dir, 'agentsutra.mjs'), 'check', join(dir, 'examples/demo.json')], { encoding: 'utf8', env, cwd: dir });
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /Manifest OK/);
  // Studio is a separate entry; loading it proves its files are there.
  const studio = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(process.argv[1]); console.log("studio-ok")', new URL('file://' + (win ? '/' : '') + join(dir, 'studio/server.mjs').replace(/\\/g, '/')).href],
    { encoding: 'utf8', env, cwd: dir });
  assert.match(studio.stdout, /studio-ok/, studio.stderr);
});

test('the unpacked copy starts the demo app and stops it again', { skip }, async t => {
  const dir = unpacked(t);
  const home = tempDir(t, 'sutra-pack-home-');
  const child = spawn(process.execPath, [join(dir, 'agentsutra.mjs'), 'ui', '--demo', '--no-open', '--port', '0'], {
    cwd: dir, env: { ...process.env, AGENTSUTRA_HOME: home, CI: '1' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  cleanup(t, async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited; } });
  const deadline = Date.now() + 20000;
  let link;
  while (!link && Date.now() < deadline && child.exitCode === null) {
    link = /(http:\/\/127\.0\.0\.1:\d+\/[^\s]*)/.exec(output)?.[1];
    if (!link) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(link, 'the app printed its link. Output: ' + output);
  const origin = new URL(link).origin;
  // Without the private token the app refuses; with it, the page loads. Either answer proves the packed web folder is served.
  const page = await fetch(link, { redirect: 'manual' });
  assert.ok([200, 302, 303].includes(page.status), 'the private link answers (' + page.status + ')');
  const bare = await fetch(origin + '/api/state');
  assert.ok([401, 403].includes(bare.status), 'a request without the token is refused (' + bare.status + ')');
  child.kill();
  const { code, signal } = await exited;
  assert.ok(code === 0 || signal || win, 'the app stopped (code ' + code + ', signal ' + signal + ')');
});
