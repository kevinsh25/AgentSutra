// A stand-in for docker or podman. It writes down every call, answers `version`, `image inspect`, `ps`, `kill` and `run` from a
// scenario file, and for `run` executes the command in the bind-mounted folder with a clean environment (only what --env gave),
// so callers can be tested end to end. It enforces nothing: tests read the recorded argument lists.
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
      if (a === '--mount') opts.mounts.push(v); else if (a === '--env') opts.env[v.split('=')[0]] = v.slice(v.indexOf('=') + 1);
      else if (a === '--name') name = v; else if (a === '--workdir') opts.workdir = v;
    }
  }
  const image = args[i], rest = args.slice(i + 1);
  if (sc.runFails) fail('docker: Error response from daemon: cannot start the container', 125);
  const bind = opts.mounts.map(m => Object.fromEntries(m.split(',').map(p => p.split('=')))).find(m => m.dst === '/work');
  const cwd = path.join(bind.src, path.relative('/work', opts.workdir));
  fs.mkdirSync(path.join(dir, 'running'), { recursive: true });
  const child = cp.spawn(rest[0], rest.slice(1), { cwd, env: { PATH: '/usr/bin:/bin', ...opts.env }, stdio: ['ignore', 'inherit', 'inherit'], detached: true });
  fs.writeFileSync(path.join(dir, 'running', name), String(child.pid));
  child.on('error', e => fail('exec failed: ' + e.message, 127));
  child.on('close', (code, signal) => { try { fs.rmSync(path.join(dir, 'running', name)); } catch {} process.exit(signal ? 137 : code); });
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
    running: () => existsSync(join(dir, 'running')) ? readdirSyncSafe(join(dir, 'running')) : [],
    missing: () => { process.env.AGENTSUTRA_DOCKER = join(dir, 'no-such-program'); }
  };
  fake.scenario(scenario);
  return fake;
}
import { readdirSync } from 'node:fs';
const readdirSyncSafe = path => { try { return readdirSync(path); } catch { return []; } };
