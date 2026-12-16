// A stand-in for docker or podman. It writes down every call, answers `version`, `image inspect`, `ps`, `kill` and `run` from a
// scenario file, and for `run` executes the command in the bind-mounted folder with a clean environment (only what --env gave),
// so callers can be tested end to end. It runs on this computer, not in a container, but it holds to what the tests rely on:
// - `--mount` is read the way the engines read it: one CSV line of key=value fields (a comma or a line break in a path
//   changes the fields, a quoted field may hold commas), so a mount injection behaves as it would with docker;
// - a read-only mount cannot be changed: what it covers is saved before the command and put back after it, and the run
//   fails with "Read-only file system" when the command changed it. Like the engine, a mount over a path in /work that
//   does not exist makes an empty folder there first;
// - the environment is only what --env gave (and a PATH); the network, user and mounts are written to runs.jsonl.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, tempDir } from './helpers.mjs';

const SCRIPT = `
const fs = require('fs'), path = require('path'), cp = require('child_process');
const dir = process.env.FAKE_DOCKER_DIR || __dirname;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify(args) + '\\n');
const scenario = () => JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8'));
const fail = (text, code = 1) => { process.stderr.write(text + '\\n'); process.exit(code); };
// One --mount value as docker reads it: the first line of a CSV record, each field split at its first "=".
function parseMount(value) {
  const fields = [];
  let field = '', quoted = false, at = 0;
  for (; at < value.length; at++) {
    const ch = value[at];
    if (quoted) { if (ch === '"' && value[at + 1] === '"') { field += '"'; at++; } else if (ch === '"') quoted = false; else field += ch; continue; }
    if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') { fields.push(field); field = ''; }
    else if (ch === '\\n' || ch === '\\r') break;
    else field += ch;
  }
  if (quoted) return { error: 'parse error: extraneous or missing " in quoted-field' };
  fields.push(field);
  const out = {};
  for (const item of fields) {
    const eq = item.indexOf('=');
    const key = (eq < 0 ? item : item.slice(0, eq)).toLowerCase(), val = eq < 0 ? null : item.slice(eq + 1);
    if (key === 'readonly' || key === 'ro') out.readonly = val === null || val === 'true' || val === '1';
    else if (key === 'src' || key === 'source') out.src = val;
    else if (key === 'dst' || key === 'destination' || key === 'target') out.dst = val;
    else if (key === 'type') out.type = val;
    else return { error: 'unexpected key \\'' + key + '\\' in \\'' + item + '\\'' };
  }
  return out;
}
// The state of a file or folder, to put it back exactly.
function save(where) {
  let stat;
  try { stat = fs.lstatSync(where); } catch { return null; }
  if (stat.isSymbolicLink()) return { link: fs.readlinkSync(where) };
  if (stat.isFile()) return { file: fs.readFileSync(where).toString('base64'), mode: stat.mode & 0o777 };
  if (stat.isDirectory()) return { dir: Object.fromEntries(fs.readdirSync(where).sort().map(name => [name, save(path.join(where, name))])), mode: stat.mode & 0o777 };
  return { other: true };
}
function restore(where, saved) {
  fs.rmSync(where, { recursive: true, force: true });
  if (!saved) return;
  if (saved.link) fs.symlinkSync(saved.link, where);
  else if (saved.file !== undefined) { fs.writeFileSync(where, Buffer.from(saved.file, 'base64')); fs.chmodSync(where, saved.mode); }
  else if (saved.dir) { fs.mkdirSync(where); for (const [name, inner] of Object.entries(saved.dir)) restore(path.join(where, name), inner); fs.chmodSync(where, saved.mode); }
}
const sc = scenario();
const [command, sub] = args;
if (command === 'version') { if (sc.down) fail('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'); process.stdout.write('27.0.0\\n'); process.exit(0); }
if (command === 'image' && sub === 'inspect') {
  if (sc.down) fail('Cannot connect to the Docker daemon');
  const image = args[args.length - 1];
  if (!(sc.images || []).includes(image)) fail('Error response from daemon: No such image: ' + image);
  process.stdout.write('sha256:' + 'ab'.repeat(32) + '\\n'); process.exit(0);
}
if (command === 'ps') {
  const wanted = args.flatMap((a, i) => args[i - 1] === '--filter' ? [a.replace(/^label=/, '')] : []);
  const out = (sc.containers || []).filter(c => wanted.every(w => w.includes('=') ? c.labels[w.split('=')[0]] === w.slice(w.indexOf('=') + 1) : w in c.labels));
  process.stdout.write(out.map(c => c.id).join('\\n') + (out.length ? '\\n' : '')); process.exit(0);
}
if (command === 'kill') {
  let ok = false;
  for (const target of args.slice(1)) {
    const file = path.join(dir, 'running', target);
    if (fs.existsSync(file)) { try { process.kill(-Number(fs.readFileSync(file, 'utf8')), 'SIGKILL'); } catch {} ok = true; }
    if ((sc.containers || []).some(c => c.id === target)) { sc.containers = sc.containers.filter(c => c.id !== target); fs.writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify(sc)); ok = true; }
  }
  if (!ok) fail('Error response from daemon: No such container: ' + args[1]);
  process.exit(0);
}
if (command === 'run') {
  const valued = new Set(['--name', '--pull', '--label', '--workdir', '--mount', '--network', '--cap-drop', '--security-opt', '--pids-limit', '--memory', '--cpus', '--user', '--userns', '--env', '--publish']);
  const opts = { env: {}, mounts: [] };
  let i = 1, name = '';
  for (; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) break;
    if (valued.has(a)) {
      const v = args[++i];
      if (a === '--mount') opts.mounts.push(parseMount(v)); else if (a === '--env') opts.env[v.split('=')[0]] = v.slice(v.indexOf('=') + 1);
      else if (a === '--name') name = v; else if (a === '--workdir') opts.workdir = v; else if (a === '--network') opts.network = v; else if (a === '--user') opts.user = v;
    }
  }
  const image = args[i], rest = args.slice(i + 1);
  fs.appendFileSync(path.join(dir, 'runs.jsonl'), JSON.stringify({ name, image, network: opts.network, user: opts.user, env: opts.env, mounts: opts.mounts, command: rest }) + '\\n');
  if (sc.runFails) fail('docker: Error response from daemon: cannot start the container', 125);
  const bad = opts.mounts.find(m => m.error);
  if (bad) fail('docker: invalid argument for "--mount" flag: ' + bad.error, 125);
  const bind = opts.mounts.find(m => m.dst === '/work');
  // Where a path inside the container is on this computer: below /work it is in the bound folder, elsewhere the mount's own path.
  const hostOf = dst => dst === '/work' || dst.startsWith('/work/') ? path.join(bind.src, path.relative('/work', dst)) : dst;
  const guarded = opts.mounts.filter(m => m.readonly && m.dst !== '/work').map(m => {
    const where = hostOf(m.dst);
    if (!fs.existsSync(where) && m.dst.startsWith('/work/')) { try { fs.mkdirSync(where, { recursive: true }); } catch {} }   // the engine's mount point
    return { dst: m.dst, where, saved: save(where) };
  });
  const cwd = hostOf(opts.workdir);
  fs.mkdirSync(path.join(dir, 'running'), { recursive: true });
  const child = cp.spawn(rest[0], rest.slice(1), { cwd, env: { PATH: '/usr/bin:/bin', ...opts.env }, stdio: ['ignore', 'inherit', 'pipe'], detached: true });
  fs.writeFileSync(path.join(dir, 'running', name), String(child.pid));
  child.stderr.on('data', chunk => process.stderr.write(chunk));
  child.on('error', e => fail('exec failed: ' + e.message, 127));
  child.on('close', (code, signal) => {
    try { fs.rmSync(path.join(dir, 'running', name)); } catch {}
    let changed = false;
    for (const entry of guarded) if (JSON.stringify(save(entry.where)) !== JSON.stringify(entry.saved)) { changed = true; restore(entry.where, entry.saved); process.stderr.write('touch ' + entry.dst + ': Read-only file system\\n'); fs.appendFileSync(path.join(dir, 'violations.jsonl'), JSON.stringify(entry.dst) + '\\n'); }
    process.exit(signal ? 137 : changed && !code ? 1 : code);
  });
  process.on('SIGTERM', () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
} else fail('unknown command ' + command, 2);
`;

export function fakeDocker(t, scenario = {}) {
  const dir = tempDir(t, 'sutra-docker-');
  const script = join(dir, 'docker.cjs');
  writeFileSync(script, SCRIPT);
  const program = process.platform === 'win32' ? join(dir, 'docker.cmd') : join(dir, 'docker');
  if (process.platform === 'win32') writeFileSync(program, '@"' + process.execPath + '" "' + script + '" %*\r\n');
  else { writeFileSync(program, '#!' + process.execPath + '\nrequire(' + JSON.stringify(script) + ');\n'); chmodSync(program, 0o755); }
  mkdirSync(join(dir, 'running'), { recursive: true });
  const previous = [process.env.AGENTSUTRA_DOCKER, process.env.FAKE_DOCKER_DIR];
  process.env.AGENTSUTRA_DOCKER = program;
  process.env.FAKE_DOCKER_DIR = dir;
  cleanup(t, () => {
    for (const [name, value] of [['AGENTSUTRA_DOCKER', previous[0]], ['FAKE_DOCKER_DIR', previous[1]]]) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  });
  const file = join(dir, 'scenario.json');
  const fake = {
    dir, program,
    scenario: value => writeFileSync(file, JSON.stringify({ images: ['node:22'], ...value })),
    update: change => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...change })),
    calls: () => existsSync(join(dir, 'calls.jsonl')) ? readFileSync(join(dir, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [],
    runs: () => fake.calls().filter(call => call[0] === 'run'),
    // What the engine made of each run: { name, image, network, user, env, mounts: [{ type, src, dst, readonly }], command }.
    parsed: () => existsSync(join(dir, 'runs.jsonl')) ? readFileSync(join(dir, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [],
    violations: () => existsSync(join(dir, 'violations.jsonl')) ? readFileSync(join(dir, 'violations.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [],
    running: () => existsSync(join(dir, 'running')) ? readdirSyncSafe(join(dir, 'running')) : [],
    missing: () => { process.env.AGENTSUTRA_DOCKER = join(dir, 'no-such-program'); }
  };
  fake.scenario(scenario);
  return fake;
}
import { readdirSync } from 'node:fs';
const readdirSyncSafe = path => { try { return readdirSync(path); } catch { return []; } };
