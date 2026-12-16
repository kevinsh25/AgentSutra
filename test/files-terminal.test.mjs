import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { request } from 'node:http';
import { delimiter, join } from 'node:path';
import { LIST_LIMIT, TEXT_LIMIT } from '../core/files.mjs';
import { BUFFER_BYTES, MAX_PER_SESSION, MAX_TOTAL, detectTerminal, forgetDetection, scriptLine } from '../core/terminal.mjs';
import { startServer } from '../core/server.mjs';
import { which } from '../core/util.mjs';
import { cleanup, git, startApp, tempDir, tempRepo } from './helpers.mjs';

const win = process.platform === 'win32';
const PYTHON = !win && !!which('python3');
const NO_TERMINAL = win ? 'a terminal needs a pseudo-terminal, which is not opened on Windows' : !(PYTHON || which('script')) ? 'neither python3 nor script is installed' : false;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async pid => { for (let i = 0; i < 200 && alive(pid); i++) await sleep(50); assert.ok(!alive(pid), 'process ' + pid + ' is gone'); };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');

// A session whose folder is the project folder itself, so the tests know exactly what is in it.
async function setup(t, { folder, options } = {}) {
  const dir = folder || tempRepo(t);
  const env = await startApp(t, options);
  const project = await env.call('POST', 'projects', { path: dir });
  const [session] = await env.start(project.id, undefined, { isolate: false });
  const id = session.id;
  const get = path => env.raw('GET', '/api/sessions/' + id + path);
  const list = async (path = '') => { const response = await get('/files?path=' + encodeURIComponent(path)); return { status: response.status, body: await response.json() }; };
  const read = async (path, raw = false) => { const response = await get('/file?path=' + encodeURIComponent(path) + (raw ? '&raw=1' : '')); return { status: response.status, headers: response.headers, response }; };
  const readJson = async path => { const result = await read(path); return { status: result.status, body: await result.response.json() }; };
  return { ...env, dir, id, session, get, list, read, readJson };
}

test('a folder is listed one level at a time, folders first, without Git\'s own folder', async t => {
  const env = await setup(t);
  mkdirSync(join(env.dir, 'zeta')); mkdirSync(join(env.dir, 'Alpha'));
  writeFileSync(join(env.dir, 'beta.txt'), 'b'); writeFileSync(join(env.dir, 'Apple.txt'), 'a'); writeFileSync(join(env.dir, 'zeta', 'inner.txt'), 'i');
  const root = await env.list();
  assert.equal(root.status, 200);
  assert.deepEqual(root.body.entries.map(entry => entry.name + ':' + entry.type), ['Alpha:dir', 'zeta:dir', 'Apple.txt:file', 'beta.txt:file', 'README.md:file'], 'folders first, then by name');
  assert.ok(!root.body.entries.some(entry => entry.name === '.git'), '.git is not listed');
  assert.equal(root.body.path, '');
  assert.deepEqual((await env.list('zeta')).body.entries.map(entry => entry.name), ['inner.txt'], 'the folder below is only read when asked for');
  assert.ok(!root.body.entries.some(entry => entry.name === 'inner.txt'), 'a listing is one level deep');
  assert.equal((await env.list('.git')).status, 403, 'the Git folder cannot be listed');
  assert.equal((await env.readJson('.git/config')).status, 403, 'nor read');
  assert.equal((await env.list('README.md')).status, 400, 'a file is not a folder');
  assert.equal((await env.list('nothing-here')).status, 404);
});

test('a long listing is cut and says so', async t => {
  const env = await setup(t);
  mkdirSync(join(env.dir, 'many'));
  for (let i = 0; i < LIST_LIMIT + 7; i++) writeFileSync(join(env.dir, 'many', 'f' + String(i).padStart(5, '0')), '');
  const { body } = await env.list('many');
  assert.equal(body.entries.length, LIST_LIMIT);
  assert.equal(body.total, LIST_LIMIT + 7);
  assert.equal(body.truncated, true);
  assert.equal(body.entries[0].name, 'f00000', 'the first entries in order are kept');
});

test('text is returned up to the size cap, odd characters are made visible, binary files are named', async t => {
  const env = await setup(t);
  writeFileSync(join(env.dir, 'a.txt'), 'one\r\ntwo\ttab\n\u202Ehidden\u202C \u001b[31mred\n');
  const small = (await env.readJson('a.txt')).body;
  assert.equal(small.kind, 'text');
  assert.equal(small.truncated, false);
  assert.ok(small.text.startsWith('one\ntwo\ttab\n'), 'line endings are normalised, a tab is kept');
  assert.ok(small.text.includes('\\u202E') && !small.text.includes('\u202E'), 'a text-direction mark is shown as an escape');
  assert.ok(small.text.includes('\\u001B[31m') && !small.text.includes('\u001b'), 'a terminal escape is shown as an escape');
  writeFileSync(join(env.dir, 'big.txt'), 'x'.repeat(TEXT_LIMIT - 10) + '\n' + 'é'.repeat(100));
  const big = (await env.readJson('big.txt')).body;
  assert.equal(big.truncated, true);
  assert.ok(Buffer.byteLength(big.text) <= TEXT_LIMIT + 4, 'the text is cut at the cap');
  assert.equal(big.size, TEXT_LIMIT - 10 + 1 + 200);
  assert.ok(!big.text.includes('\ufffd'), 'a character cut in half is dropped, not shown as a replacement');
  writeFileSync(join(env.dir, 'data.bin'), Buffer.from([1, 2, 0, 3, 4, 255]));
  assert.deepEqual((await env.readJson('data.bin')).body, { path: 'data.bin', name: 'data.bin', label: 'data.bin', pathLabel: 'data.bin', size: 6, kind: 'binary' });
  writeFileSync(join(env.dir, 'empty.txt'), '');
  assert.equal((await env.readJson('empty.txt')).body.text, '');
  assert.equal((await env.readJson('')).status, 400, 'the folder itself is not a file');
  assert.equal((await env.read('missing.txt')).status, 404);
});

test('paths that leave the folder are refused in every spelling, and no reply holds an absolute path', async t => {
  const env = await setup(t);
  const outside = tempDir(t, 'sutra-outside-');
  writeFileSync(join(outside, 'secret.txt'), 'top secret');
  const spellings = ['../x', '..', 'a/../../x', 'src/../../' + outside.split(/[\\/]/).pop() + '/secret.txt', '..\\x', '..%2fx', '/etc/passwd', outside + '/secret.txt',
    'C:\\Windows\\win.ini', 'C:/Windows/win.ini', '\\\\server\\share\\x', '%2e%2e/%2e%2e/etc/passwd', './../x', 'sub/./../../x'];
  for (const spelling of spellings) {
    for (const route of ['/files', '/file']) {
      const response = await env.get(route + '?path=' + encodeURIComponent(spelling));
      const text = await response.text();
      assert.ok([400, 403, 404].includes(response.status), route + ' ' + spelling + ' -> ' + response.status);
      assert.ok(!text.includes('top secret'), spelling);
      assert.ok(!text.includes(env.dir) && !text.includes(outside) && !text.includes(env.home), 'no folder path in the refusal for ' + spelling);
    }
  }
  const nul = await env.get('/file?path=' + encodeURIComponent('README.md\0.png'));
  assert.equal(nul.status, 400);
  assert.equal((await env.get('/file')).status, 400, 'a path is required');
  const ok = await env.get('/file?path=README.md');
  assert.equal(ok.status, 200);
  assert.ok(!(await ok.clone().text()).includes(env.dir), 'a good reply names the file relative to the folder');
});

test('a symlink that leaves the folder is shown as a link and not followed', { skip: win && 'creating symlinks needs a privilege on Windows' }, async t => {
  const env = await setup(t);
  const outside = tempDir(t, 'sutra-outside-');
  mkdirSync(join(outside, 'deep')); writeFileSync(join(outside, 'secret.txt'), 'top secret'); writeFileSync(join(outside, 'deep', 'more.txt'), 'more secret');
  symlinkSync(outside, join(env.dir, 'out-dir'), 'dir');
  symlinkSync(join(outside, 'secret.txt'), join(env.dir, 'out-file.txt'));
  symlinkSync('missing-target', join(env.dir, 'broken'));
  writeFileSync(join(env.dir, 'real.txt'), 'inside text'); mkdirSync(join(env.dir, 'sub'));
  symlinkSync('real.txt', join(env.dir, 'in-file.txt'));
  symlinkSync('sub', join(env.dir, 'in-dir'), 'dir');
  symlinkSync('.git', join(env.dir, 'to-git'), 'dir');
  const byName = Object.fromEntries((await env.list()).body.entries.map(entry => [entry.name, entry]));
  assert.equal(byName['out-dir'].type, 'link');
  assert.equal(byName['out-file.txt'].type, 'link');
  assert.equal(byName.broken.type, 'link');
  assert.equal(byName['to-git'].type, 'link', 'a link into .git is not followed either');
  assert.deepEqual([byName['in-file.txt'].type, byName['in-file.txt'].link], ['file', true], 'a link that stays inside is a file');
  assert.deepEqual([byName['in-dir'].type, byName['in-dir'].link], ['dir', true]);
  for (const path of ['out-dir', 'out-dir/secret.txt', 'out-dir/deep/more.txt', 'out-file.txt', 'to-git', 'to-git/config']) {
    for (const route of ['/files', '/file']) {
      const response = await env.get(route + '?path=' + encodeURIComponent(path));
      assert.equal(response.status, 403, route + ' ' + path);
      assert.ok(!(await response.text()).includes('secret'));
    }
  }
  assert.equal((await env.read('broken')).status, 404);
  assert.equal((await env.readJson('in-file.txt')).body.text, 'inside text', 'a link that stays inside can be read');
});

test('the data folder is never shown, even where it sits inside the project or a link leads to it', { skip: win && 'creating symlinks needs a privilege on Windows' }, async t => {
  const project = tempDir(t, 'sutra-project-');
  const home = join(project, '.agentsutra-data');
  writeFileSync(join(project, 'notes.txt'), 'notes');
  const app = await startServer({ port: 0, home, demo: true });
  cleanup(t, () => app.close());
  const call = async (method, path, body) => (await fetch('http://127.0.0.1:' + app.port + '/api/' + path, { method, headers: { cookie: 'agentsutra_session=' + app.token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })).json();
  const added = await call('POST', 'projects', { path: project });
  const { sessions: [session] } = await call('POST', 'sessions', { projectId: added.id, agents: [{ provider: 'demo' }], mode: 'ask', isolate: false });
  symlinkSync(home, join(project, 'to-data'), 'dir');
  const get = async path => fetch('http://127.0.0.1:' + app.port + '/api/sessions/' + session.id + path, { headers: { cookie: 'agentsutra_session=' + app.token } });
  const names = (await (await get('/files')).json()).entries.map(entry => entry.name);
  assert.ok(names.includes('notes.txt'));
  assert.ok(!names.includes('.agentsutra-data'), 'the data folder is not listed');
  for (const path of ['.agentsutra-data', '.agentsutra-data/instance.json', 'to-data', 'to-data/instance.json']) {
    for (const route of ['/files', '/file']) assert.equal((await get(route + '?path=' + encodeURIComponent(path))).status, 403, route + ' ' + path);
  }
});

test('a worktree session inside the data folder is shown, and its neighbours are not', async t => {
  const repo = tempRepo(t);
  const env = await startApp(t);
  const project = await env.call('POST', 'projects', { path: repo });
  const [session] = await env.start(project.id);   // isolated: its folder is inside the data folder
  const get = async path => env.raw('GET', '/api/sessions/' + session.id + path);
  const listing = await (await get('/files')).json();
  assert.ok(listing.entries.some(entry => entry.name === 'README.md'));
  assert.equal((await get('/files?path=' + encodeURIComponent('../../..'))).status, 403);
  assert.equal((await get('/file?path=' + encodeURIComponent('../../../state.json'))).status, 403);
});

test('pictures are sent with a fixed safe type; SVG, HTML and look-alikes are shown as text', async t => {
  const env = await setup(t);
  writeFileSync(join(env.dir, 'dot.png'), PNG);
  writeFileSync(join(env.dir, 'fake.png'), '<html><script>alert(1)</script></html>');
  writeFileSync(join(env.dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  writeFileSync(join(env.dir, 'page.html'), '<h1>hi</h1><script>alert(1)</script>');
  writeFileSync(join(env.dir, 'photo.JPG'), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]));
  const meta = (await env.readJson('dot.png')).body;
  assert.deepEqual([meta.kind, meta.size], ['image', PNG.length]);
  const raw = await env.read('dot.png', true);
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get('content-type'), 'image/png');
  assert.equal(raw.headers.get('x-content-type-options'), 'nosniff');
  assert.match(raw.headers.get('content-security-policy'), /sandbox/);
  assert.deepEqual(Buffer.from(await raw.response.arrayBuffer()), PNG);
  assert.equal((await env.read('photo.JPG', true)).headers.get('content-type'), 'image/jpeg', 'the type comes from the table, whatever the case of the extension');
  const fake = (await env.readJson('fake.png')).body;
  assert.equal(fake.kind, 'text', 'a file named .png that is not a picture is text');
  assert.equal((await env.read('fake.png', true)).status, 415, 'and is never sent as a picture');
  for (const name of ['logo.svg', 'page.html']) {
    const body = (await env.readJson(name)).body;
    assert.equal(body.kind, 'text', name + ' is shown as text');
    assert.ok(body.text.includes('<script>'));
    const asRaw = await env.read(name, true);
    assert.equal(asRaw.status, 415, name + ' has no raw route');
    assert.ok(!/image\/svg|text\/html/.test(asRaw.headers.get('content-type') || ''));
  }
});

test('a changed file is marked by the changes panel: the diff lists it under the same relative path', async t => {
  const env = await setup(t);
  writeFileSync(join(env.dir, 'README.md'), '# changed\n');
  const diff = await env.call('GET', 'sessions/' + env.id + '/diff');
  const files = (await env.readJson('README.md')).body.path;
  assert.ok(diff.files.some(file => file.path === files));
});

test('the files and terminal routes are all closed to paired devices', async t => {
  const home = tempDir(t, 'sutra-home-');
  const PUBLIC = 'sutra.example.ts.net';
  const app = await startServer({ port: 0, home, demo: true, remote: { publicHost: PUBLIC }, recheckMs: 100 });
  cleanup(t, () => app.close());
  const send = (path, { method = 'GET', host, origin, cookie, body } = {}) => new Promise((resolve, reject) => {
    const local = /^127\./.test(host || '');
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port: !local && app.tunnelPort ? app.tunnelPort : app.port, path, method,
      headers: { host, ...(origin ? { origin } : {}), ...(cookie ? { cookie } : {}), ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(data);
  });
  const owner = { host: '127.0.0.1:' + app.port, cookie: 'agentsutra_session=' + app.token };
  const code = JSON.parse((await send('/api/devices/pairing', { method: 'POST', body: {}, ...owner })).text).code;
  const claimed = await send('/pair/claim', { method: 'POST', host: PUBLIC, origin: 'https://' + PUBLIC, body: { code, name: 'phone' } });
  const token = /agentsutra_device=([^;]+)/.exec(claimed.headers['set-cookie'][0])[1];
  const routes = [['GET', '/files?path='], ['GET', '/file?path=README.md'], ['GET', '/file?path=a.png&raw=1'], ['GET', '/terminals'], ['POST', '/terminals', { rows: 24, cols: 80 }],
    ['GET', '/terminals/t_1/stream'], ['POST', '/terminals/t_1/input', { data: 'echo hi\n' }], ['POST', '/terminals/t_1/resize', { rows: 30, cols: 100 }], ['DELETE', '/terminals/t_1']];
  for (const [method, path, body] of routes) {
    const response = await send('/api/sessions/x1' + path, { method, host: PUBLIC, cookie: 'agentsutra_device=' + token, origin: method === 'GET' ? undefined : 'https://' + PUBLIC, body });
    assert.equal(response.status, 403, method + ' ' + path);
    assert.match(response.text, /not allowed to do that/);
  }
});

test('the owner routes check the token, the host and the origin', async t => {
  const env = await setup(t);
  const path = '/api/sessions/' + env.id;
  for (const [method, suffix, body] of [['GET', '/files'], ['GET', '/file?path=README.md'], ['GET', '/terminals'], ['POST', '/terminals', {}]]) {
    const bare = await fetch(env.base + path + suffix, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    assert.equal(bare.status, 401, method + ' ' + suffix + ' without the cookie');
    const foreign = await env.raw(method, path + suffix, body, { origin: 'http://evil.example' });
    assert.equal(foreign.status, 403, method + ' ' + suffix + ' from another origin');
  }
  assert.equal((await env.call('GET', 'sessions/' + env.id + '/terminals')).terminals.length, 0, 'nothing was started');
});

// ---------------------------------------------------------------------------------------------------------------
// The terminal

// Read a terminal's stream the way the browser does: frames of base64 bytes with an offset as their id.
function attach(env, terminal, headers = {}) {
  const controller = new AbortController();
  const view = { bytes: Buffer.alloc(0), lastId: null, ended: null, resets: 0, frames: 0, status: null, controller };
  const url = env.base + '/api/sessions/' + env.id + '/terminals/' + terminal + '/stream';
  const done = (async () => {
    const response = await fetch(url, { headers: { cookie: env.cookie, ...headers }, signal: controller.signal });
    view.status = response.status;
    let pending = '';
    const decoder = new TextDecoder();
    try {
      for await (const chunk of response.body) {
        pending += decoder.decode(chunk, { stream: true });
        let end;
        while ((end = pending.indexOf('\n\n')) >= 0) {
          const frame = pending.slice(0, end); pending = pending.slice(end + 2);
          const field = name => frame.split('\n').find(line => line.startsWith(name + ': '))?.slice(name.length + 2);
          const event = field('event'), data = field('data');
          if (event === 'end') view.ended = JSON.parse(data);
          else if (event === 'reset') view.resets++;
          else if (data !== undefined) { view.bytes = Buffer.concat([view.bytes, Buffer.from(data, 'base64')]); view.lastId = field('id'); view.frames++; }
        }
      }
    } catch { /* aborted */ }
  })();
  view.text = () => view.bytes.toString('utf8');
  view.wait = async (pattern, ms = 15000) => {
    const started = Date.now();
    while (Date.now() - started < ms) { if (pattern.test(view.text())) return view.text(); await sleep(25); }
    assert.fail('Timed out waiting for ' + pattern + ' in ' + JSON.stringify(view.text().slice(-400)));
  };
  view.stop = async () => { controller.abort(); await done; };
  cleanup(env.testContext, () => view.stop());
  return view;
}

async function terminalSetup(t, options) {
  const env = await setup(t, options);
  env.testContext = t;
  const open = async (size = { rows: 24, cols: 80 }, id = env.id) => (await env.call('POST', 'sessions/' + id + '/terminals', size)).terminal;
  const type = (terminal, data, id = env.id) => env.call('POST', 'sessions/' + id + '/terminals/' + terminal + '/input', { data });
  // The shell's pid is printed between markers so it cannot be confused with the typed line.
  const shellPid = async (view, terminal) => {
    const mark = 'PID' + Math.random().toString(36).slice(2, 8);
    await type(terminal, 'echo ' + mark + '=$$=END\n');
    const match = new RegExp(mark + '=(\\d+)=END').exec(await view.wait(new RegExp(mark + '=\\d+=END')));
    return Number(match[1]);
  };
  return { ...env, open, type, shellPid };
}

test('a terminal starts, takes typed input and prints the answer', { skip: NO_TERMINAL }, async t => {
  const env = await terminalSetup(t);
  const state = await env.call('GET', 'sessions/' + env.id + '/terminals');
  assert.equal(state.mode, PYTHON ? 'python' : 'script', 'the mode in use is reported');
  assert.equal(state.max, MAX_PER_SESSION);
  const terminal = await env.open();
  assert.equal(terminal.status, 'running');
  const view = attach(env, terminal.id);
  await env.type(terminal.id, 'echo sum=$((20+22)); pwd\n');
  const shown = await view.wait(/sum=42/);
  await view.wait(new RegExp(env.dir.split(/[\\/]/).pop()));
  assert.ok(shown.length > 0);
  assert.equal(view.status, 200);
  const listed = (await env.call('GET', 'sessions/' + env.id + '/terminals')).terminals;
  assert.deepEqual(listed.map(entry => entry.id), [terminal.id]);
  assert.ok(!JSON.stringify(listed).includes(env.dir), 'no folder path in the listing');
});

test('the shell starts in the session folder with a login-shell name and a terminal that reports its size', { skip: NO_TERMINAL }, async t => {
  const env = await terminalSetup(t);
  const terminal = await env.open({ rows: 31, cols: 97 });
  const view = attach(env, terminal.id);
  await env.type(terminal.id, 'echo "cwd=$(pwd -P)" "term=$TERM" "tty=$(test -t 0 && echo yes)"\n');
  const text = await view.wait(/tty=yes/);
  assert.match(text, /term=xterm-256color/);
  assert.ok(text.includes('cwd=' + realpathSync.native(env.dir)), 'started in the session folder');
  if (PYTHON) {
    await env.type(terminal.id, 'stty size\n');
    await view.wait(/31 97/);
  }
});

test('the window size follows a resize request', { skip: NO_TERMINAL || !PYTHON && 'the python helper is not available, so the terminal cannot be resized' }, async t => {
  const env = await terminalSetup(t);
  const terminal = await env.open({ rows: 24, cols: 80 });
  const view = attach(env, terminal.id);
  await env.type(terminal.id, 'stty size\n');
  await view.wait(/24 80/);
  await env.call('POST', 'sessions/' + env.id + '/terminals/' + terminal.id + '/resize', { rows: 40, cols: 132 });
  await env.type(terminal.id, 'stty size\n');
  await view.wait(/40 132/);
  for (const bad of [{ rows: 0, cols: 10 }, { rows: 10, cols: 100000 }, { rows: 'x', cols: 10 }, { rows: 1.5, cols: 10 }]) {
    await assert.rejects(env.call('POST', 'sessions/' + env.id + '/terminals/' + terminal.id + '/resize', bad), error => error.status === 400);
  }
});

test('a reconnect replays the end of the output, once, from a bounded buffer', { skip: NO_TERMINAL }, async t => {
  const env = await terminalSetup(t);
  const terminal = await env.open();
  const first = attach(env, terminal.id);
  await env.type(terminal.id, 'echo before-$((1+1))\n');   // the answer differs from the typed line, so only the output matches
  await first.wait(/before-2\r?\n/);
  const second = attach(env, terminal.id);   // a new page: no Last-Event-ID, so the whole buffer
  await second.wait(/before-2/);
  assert.equal(second.resets, 0);
  // Last-Event-ID: only what came after that point.
  const at = first.lastId;
  await env.type(terminal.id, 'echo after-$((1+2))\n');
  await first.wait(/after-3\r?\n/);
  const third = attach(env, terminal.id, { 'last-event-id': at });
  await third.wait(/after-3/);
  assert.ok(!third.text().includes('before-2'), 'what was seen already is not sent again');
  assert.equal(third.resets, 0);
  // More output than the buffer holds: the end is kept, and a client that is too far behind is told to reset.
  await env.type(terminal.id, 'head -c ' + (BUFFER_BYTES * 2) + ' /dev/zero | tr "\\0" x; echo; echo end-$((2+3))-marker\n');
  await first.wait(/end-5-marker\r?\n/, 30000);
  const late = attach(env, terminal.id);
  await late.wait(/end-5-marker/);
  assert.ok(late.bytes.length <= BUFFER_BYTES + 16, 'the replay is bounded: ' + late.bytes.length);
  assert.ok(!late.text().includes('before-2'), 'the start of the output has been dropped');
  const behind = attach(env, terminal.id, { 'last-event-id': '1' });
  await behind.wait(/end-5-marker/);
  assert.equal(behind.resets, 1, 'a client whose point is no longer kept is told to reset');
});

test('a terminal is limited per session and in total', { skip: NO_TERMINAL }, async t => {
  const env = await terminalSetup(t);
  const a = await env.open(), b = await env.open();
  assert.notEqual(a.id, b.id);
  await assert.rejects(env.open(), error => error.status === 409 && /already has 2 terminals/.test(error.message));
  const { call } = env;
  // The total across sessions.
  const sessions = [];
  const project = (await env.call('GET', 'state')).projects[0];
  for (let i = 0; i < Math.ceil(MAX_TOTAL / MAX_PER_SESSION); i++) sessions.push((await env.start(project.id, undefined, { isolate: false }))[0]);
  let opened = 2;
  for (const session of sessions) {
    for (let i = 0; i < MAX_PER_SESSION && opened < MAX_TOTAL; i++) { await env.open({ rows: 24, cols: 80 }, session.id); opened++; }
  }
  assert.equal(opened, MAX_TOTAL);
  await assert.rejects(env.open({ rows: 24, cols: 80 }, sessions.at(-1).id), error => error.status === 409 && /terminals are open across all sessions/.test(error.message));
  // Closing one makes room.
  await call('DELETE', 'sessions/' + env.id + '/terminals/' + a.id);
  assert.equal((await env.call('GET', 'sessions/' + env.id + '/terminals')).terminals.length, 1);
  await env.open({ rows: 24, cols: 80 }, sessions.at(-1).id);
});

test('closing a terminal ends its shell and the program it started', { skip: NO_TERMINAL }, async t => {
  const env = await terminalSetup(t);
  const terminal = await env.open();
  const view = attach(env, terminal.id);
  const shell = await env.shellPid(view, terminal.id);
  const helper = env.app.hub.terminals.pids(env.id)[0];
  assert.ok(alive(shell) && alive(helper));
  await env.type(terminal.id, 'sleep 300\n');
  await sleep(300);
  await env.call('DELETE', 'sessions/' + env.id + '/terminals/' + terminal.id);
  await gone(shell); await gone(helper);
  assert.equal((await env.call('GET', 'sessions/' + env.id + '/terminals')).terminals.length, 0);
  await assert.rejects(env.type(terminal.id, 'echo late\n'), error => error.status === 404);
  await view.stop();
});

test('typing exit ends the terminal and tells the stream', { skip: NO_TERMINAL }, async t => {
  const env = await terminalSetup(t);
  const terminal = await env.open();
  const view = attach(env, terminal.id);
  await env.shellPid(view, terminal.id);
  await env.type(terminal.id, 'exit 7\n');
  for (let i = 0; i < 200 && !view.ended; i++) await sleep(50);
  assert.ok(view.ended, 'the stream says it ended');
  assert.equal(view.ended.code, 7);
  await assert.rejects(env.type(terminal.id, 'echo hi\n'), error => error.status === 409);
  const state = (await env.call('GET', 'sessions/' + env.id + '/terminals')).terminals;
  assert.equal(state[0].status, 'ended');
  const again = attach(env, terminal.id);   // a late reconnect still reads the end
  for (let i = 0; i < 100 && !again.ended; i++) await sleep(25);
  assert.equal(again.ended?.code, 7);
  // An ended terminal does not count against the limit.
  await env.open(); await env.open();
});

test('deleting the session ends its terminals and leaves no process', { skip: NO_TERMINAL }, async t => {
  const env = await terminalSetup(t);
  const terminal = await env.open();
  const view = attach(env, terminal.id);
  const shell = await env.shellPid(view, terminal.id);
  const helper = env.app.hub.terminals.pids(env.id)[0];
  await env.call('DELETE', 'sessions/' + env.id);
  await gone(shell); await gone(helper);
  await view.stop();
});

test('stopping the app ends every terminal and leaves no process', { skip: NO_TERMINAL }, async t => {
  const repo = tempRepo(t);
  const home = tempDir(t, 'sutra-home-');
  const app = await startServer({ port: 0, home, demo: true });
  let closed = false;
  cleanup(t, async () => { if (!closed) await app.close(); });
  const headers = { cookie: 'agentsutra_session=' + app.token, 'content-type': 'application/json' };
  const post = async (path, body) => (await fetch('http://127.0.0.1:' + app.port + '/api/' + path, { method: 'POST', headers, body: JSON.stringify(body) })).json();
  const added = await post('projects', { path: repo });
  const { sessions: [session] } = await post('sessions', { projectId: added.id, agents: [{ provider: 'demo' }], mode: 'ask', isolate: false });
  await post('sessions/' + session.id + '/terminals', {});
  await post('sessions/' + session.id + '/terminals', {});
  const pids = app.hub.terminals.pids(session.id);
  assert.equal(pids.length, 2);
  assert.ok(pids.every(alive));
  await app.close(); closed = true;
  for (const pid of pids) await gone(pid);
});

test('the shell gets the person\'s environment without the launch token, the model key or a saved key', { skip: NO_TERMINAL }, async t => {
  const saved = { model: process.env.AGENTSUTRA_MODEL_KEY, claude: process.env.CLAUDECODE, mine: process.env.SUTRA_TEST_VISIBLE, copy: process.env.SUTRA_TEST_COPY, color: process.env.NO_COLOR };
  cleanup(t, () => { for (const [key, value] of [['AGENTSUTRA_MODEL_KEY', saved.model], ['CLAUDECODE', saved.claude], ['SUTRA_TEST_VISIBLE', saved.mine], ['SUTRA_TEST_COPY', saved.copy], ['NO_COLOR', saved.color]]) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  process.env.AGENTSUTRA_MODEL_KEY = 'sk-model-key-value-1234';
  process.env.CLAUDECODE = '1';
  process.env.SUTRA_TEST_VISIBLE = 'visible-value';
  process.env.NO_COLOR = '1';
  const env = await terminalSetup(t);
  process.env.SUTRA_TEST_COPY = 'x-' + env.app.token + '-y';   // a variable that holds the launch token
  const terminal = await env.open();
  const view = attach(env, terminal.id);
  await env.type(terminal.id, 'env > ' + JSON.stringify(join(env.dir, 'env.out')) + '; echo ENVDONE-$((1+1))\n');
  await view.wait(/ENVDONE-2/);
  const dump = readFileSync(join(env.dir, 'env.out'), 'utf8');
  assert.match(dump, /SUTRA_TEST_VISIBLE=visible-value/, 'the person\'s own variables are there');
  assert.ok(!dump.includes(env.app.token), 'no launch token');
  assert.ok(!dump.includes('sk-model-key-value-1234') && !/AGENTSUTRA_MODEL_KEY/.test(dump), 'no model key');
  assert.ok(!/^CLAUDECODE=/m.test(dump), 'the nested-agent variables are removed');
  assert.ok(!/^NO_COLOR=/m.test(dump), 'colour is not turned off');
  assert.match(dump, /^TERM=xterm-256color$/m);
});

test('only the owner\'s input route writes to a terminal, and what it prints stays out of transcripts and files', { skip: NO_TERMINAL }, async t => {
  const env = await terminalSetup(t);
  const terminal = await env.open();
  const view = attach(env, terminal.id);
  const route = 'sessions/' + env.id + '/terminals/' + terminal.id + '/input';
  for (const body of [{}, { data: 'a', bin: 'b' }, { data: 5 }, { text: 'echo hi' }, { data: 'a', extra: 1 }]) {
    await assert.rejects(env.call('POST', route, body), error => error.status === 400, JSON.stringify(body));
  }
  await assert.rejects(env.call('POST', route, { data: 'x'.repeat(70 * 1024) }), error => error.status === 413);
  await env.call('POST', route, { bin: 'echo bin-ok\n' });
  await view.wait(/bin-ok/);
  // The only caller of the write function is the route module.
  const calling = [];
  for (const file of readdirSync(new URL('../core', import.meta.url), { recursive: true })) {
    if (!/\.mjs$/.test(file)) continue;
    const text = readFileSync(new URL('../core/' + file, import.meta.url), 'utf8');
    if (/terminals\.write\(/.test(text)) calling.push(file.replaceAll('\\', '/'));
  }
  assert.deepEqual(calling, ['routes/terminal.mjs']);
  // A line an agent or a stranger wrote is not a terminal action: the transcript holds no route into the terminal.
  const marker = 'SECRET-TERMINAL-OUTPUT-' + Math.random().toString(36).slice(2);
  await env.type(terminal.id, 'echo ' + marker + '\n');
  await view.wait(new RegExp(marker + '\\r?\\n'));
  await env.call('POST', 'sessions/' + env.id + '/messages', { text: 'echo should-not-run-in-the-terminal' });
  await env.until(env.id, view2 => ['idle', 'waiting'].includes(view2.session.status));
  await sleep(200);
  assert.ok(!view.text().includes('should-not-run-in-the-terminal\r\n'), 'a message to the agent is not typed into the terminal');
  const transcript = JSON.stringify(await env.call('GET', 'sessions/' + env.id));
  assert.ok(!transcript.includes(marker), 'terminal output is not in the transcript');
  env.app.store.flush();
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
  for (const file of walk(env.home)) assert.ok(!readFileSync(file, 'utf8').includes(marker), 'not written to ' + file.slice(env.home.length));
  const exported = await env.raw('GET', '/api/sessions/' + env.id + '/export');
  assert.ok(!(await exported.text()).includes(marker), 'not in an export');
});

test('without python3 the script tool gives a fixed-size terminal', { skip: NO_TERMINAL || (win ? 'not on Windows' : !which('script') || !which('stty') ? 'script or stty is missing' : false) }, async t => {
  const bin = tempDir(t, 'sutra-bin-');
  const pathBefore = process.env.PATH;
  cleanup(t, () => { process.env.PATH = pathBefore; forgetDetection(); });
  for (const name of ['script', 'stty']) symlinkSync(which(name), join(bin, name));
  const env = await terminalSetup(t);   // set up first: it needs git
  process.env.PATH = bin + delimiter + '/nonexistent-dir';
  forgetDetection();
  if ((await detectTerminal()).mode !== 'script' || (await detectTerminal()).flavor !== 'util-linux') { forgetDetection(); return t.skip('script here is not the util-linux tool'); }
  assert.equal((await env.call('GET', 'sessions/' + env.id + '/terminals')).mode, 'script');
  const terminal = await env.open({ rows: 50, cols: 200 });
  assert.deepEqual([terminal.rows, terminal.cols, terminal.resizable], [30, 100, false]);
  const view = attach(env, terminal.id);
  await env.type(terminal.id, 'echo viascript-$((1+2)); stty size\n');
  await view.wait(/viascript-3/);
  await view.wait(/30 100/);
  await assert.rejects(env.call('POST', 'sessions/' + env.id + '/terminals/' + terminal.id + '/resize', { rows: 20, cols: 50 }), error => error.status === 409 && /fixed size/.test(error.message));
  const shell = await env.shellPid(view, terminal.id);
  await env.call('DELETE', 'sessions/' + env.id + '/terminals/' + terminal.id);
  await gone(shell);
});

test('with no way to open a pseudo-terminal the panel is told so and no program is started', { skip: win && 'covered by the platform check below' }, async t => {
  const empty = tempDir(t, 'sutra-empty-bin-');
  const pathBefore = process.env.PATH;
  cleanup(t, () => { process.env.PATH = pathBefore; forgetDetection(); });
  const env = await setup(t);
  process.env.PATH = empty;
  forgetDetection();
  const state = await env.call('GET', 'sessions/' + env.id + '/terminals');
  assert.equal(state.mode, 'none');
  assert.match(state.note, /Commands panel/);
  await assert.rejects(env.call('POST', 'sessions/' + env.id + '/terminals', {}), error => error.status === 409 && /Commands panel/.test(error.message));
  assert.equal(env.app.hub.terminals.pids(env.id).length, 0);
});

test('the terminal is not offered when the session folder is gone or the session is closed', { skip: NO_TERMINAL }, async t => {
  const env = await terminalSetup(t);
  await assert.rejects(env.call('GET', 'sessions/s_nothing/terminals'), error => error.status === 404);
  await assert.rejects(env.call('POST', 'sessions/s_nothing/terminals', {}), error => error.status === 404);
  await assert.rejects(env.call('POST', 'sessions/' + env.id + '/terminals', { rows: 24, cols: 80, command: 'x' }), error => error.status === 400, 'no command can be passed in');
  assert.ok(existsSync(env.dir));
});

// ---- files: what a hostile folder can do ----

test('a FIFO put where a file was is refused at once, and a swap race cannot freeze the server', { skip: win && 'FIFOs are not available on Windows' }, async t => {
  const env = await setup(t);
  execFileSync('mkfifo', [join(env.dir, 'pipe.txt')]);
  const started = Date.now();
  const response = await env.read('pipe.txt');
  assert.equal(response.status, 400, 'a FIFO is not a regular file');
  assert.ok(Date.now() - started < 3000, 'no wait for a writer');
  assert.equal((await env.read('pipe.txt', true)).status, 400);
  assert.equal((await env.list()).body.entries.find(entry => entry.name === 'pipe.txt').type, 'other', 'it is listed as not shown');
  // The file and a FIFO swap places over and over while the file is requested.
  writeFileSync(join(env.dir, '.plain'), 'plain\n'); execFileSync('mkfifo', [join(env.dir, '.fifo')]);
  renameSync(join(env.dir, '.plain'), join(env.dir, 'race.txt'));
  const swapper = spawn(process.execPath, ['-e', `const fs=require('fs'),j=require('path').join,d=${JSON.stringify(env.dir)},end=Date.now()+4000;
    while(Date.now()<end){fs.renameSync(j(d,'race.txt'),j(d,'.plain'));fs.renameSync(j(d,'.fifo'),j(d,'race.txt'));fs.renameSync(j(d,'race.txt'),j(d,'.fifo'));fs.renameSync(j(d,'.plain'),j(d,'race.txt'));}`], { stdio: 'ignore' });
  cleanup(t, () => { swapper.kill('SIGKILL'); });
  const outcomes = new Set();
  for (let i = 0; i < 120 && swapper.exitCode === null; i++) {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 3000);
    try { const answer = await env.raw('GET', '/api/sessions/' + env.id + '/file?path=race.txt', undefined, {}); await answer.text(); outcomes.add(answer.status); }
    finally { clearTimeout(timer); }
  }
  assert.ok([...outcomes].every(status => [200, 400, 404, 409].includes(status)), 'only refusals and the file: ' + [...outcomes]);
});

test('a file with a backslash in its name can be opened where a backslash is an ordinary character', { skip: win && 'a backslash separates folders on Windows' }, async t => {
  const env = await setup(t);
  writeFileSync(join(env.dir, 'a\\b.txt'), 'with a backslash');
  assert.equal((await env.readJson('a\\b.txt')).body.text, 'with a backslash');
  assert.equal((await env.list()).body.entries.find(entry => entry.name === 'a\\b.txt').type, 'file');
  assert.equal((await env.read('..\\x')).status, 404, 'it is a name that does not exist, not a way out');
  assert.equal((await env.read('/etc/passwd')).status, 403);
});

test('control and text-direction characters in names are shown escaped, and the real name still opens the file', { skip: win && 'such names are not allowed on Windows' }, async t => {
  const env = await setup(t);
  const names = ['line\nbreak.txt', 'tab\there.txt', 'rtl‮fdp.txt', 'esc\u001b[31mred.txt'];
  for (const name of names) writeFileSync(join(env.dir, name), 'body of ' + JSON.stringify(name));
  const { entries } = (await env.list()).body;
  for (const name of names) {
    const entry = entries.find(item => item.name === name);
    assert.ok(entry, 'listed');
    assert.ok(!/[\u0000-\u001f‮]/.test(entry.label), 'no raw control or direction character in the label: ' + JSON.stringify(entry.label));
    assert.match(entry.label, /\\u[0-9A-F]{4}/);
    const file = (await env.readJson(name)).body;
    assert.equal(file.kind, 'text');
    assert.ok(!/[\u0000-\u001f‮]/.test(file.label + file.pathLabel));
  }
});

test('a folder with many entries is read without a call for each entry', async t => {
  const env = await setup(t);
  mkdirSync(join(env.dir, 'big'));
  for (let i = 0; i < 300; i++) writeFileSync(join(env.dir, 'big', 'f' + i), '');
  const { body } = await env.list('big');
  assert.equal(body.total, 300);
  assert.ok(body.entries.every(entry => entry.type === 'file' && entry.size === undefined), 'types come from the directory read; no per-file size');
});

// A worktree session lives inside the data folder, which is where a hard link to a data file is easy to make.
async function worktreeSession(t) {
  const repo = tempRepo(t);
  const env = await startApp(t);
  const project = await env.call('POST', 'projects', { path: repo });
  const [session] = await env.start(project.id);
  const cwd = env.app.hub.sessions().find(meta => meta.id === session.id).cwd;
  const get = async path => { const response = await env.raw('GET', '/api/sessions/' + session.id + path); return { status: response.status, text: await response.text() }; };
  return { ...env, session, cwd, get, read: path => get('/file?path=' + encodeURIComponent(path)), raw: (...args) => env.raw(...args) };
}

test('a hard link to a file of the data folder is refused, and so is any untracked file with two names', { skip: win && 'hard links need a privilege on some Windows set-ups' }, async t => {
  const env = await worktreeSession(t);
  writeFileSync(join(env.home, 'instance.json'), '{"token":"DATA-SECRET"}');
  linkSync(join(env.home, 'instance.json'), join(env.cwd, 'x'));
  const stolen = await env.read('x');
  assert.equal(stolen.status, 403);
  assert.ok(!stolen.text.includes('DATA-SECRET'));
  assert.equal((await env.get('/file?raw=1&path=x')).status, 403, 'the picture route checks the same');
  // Two untracked names for one file: refused. The same file once Git tracks it: shown.
  writeFileSync(join(env.cwd, 'one.txt'), 'two names'); linkSync(join(env.cwd, 'one.txt'), join(env.cwd, 'two.txt'));
  assert.equal((await env.read('two.txt')).status, 403);
  git(env.cwd, 'add', 'one.txt', 'two.txt');
  const shown = await env.read('two.txt');
  assert.equal(shown.status, 200);
  assert.match(shown.text, /two names/);
  assert.equal((await env.read('README.md')).status, 200, 'an ordinary file is shown');
});

test('a folder swapped for a link to the data folder while it is read never shows a data file', { skip: win && 'needs symlinks' }, async t => {
  const env = await worktreeSession(t);
  writeFileSync(join(env.home, 'instance.json'), '{"token":"DATA-SECRET"}');
  mkdirSync(join(env.cwd, 'dreal')); writeFileSync(join(env.cwd, 'dreal', 'instance.json'), 'harmless');
  symlinkSync(env.home, join(env.cwd, 'dlink'), 'dir');
  renameSync(join(env.cwd, 'dreal'), join(env.cwd, 'd'));
  const swapper = spawn(process.execPath, ['-e', `const fs=require('fs'),j=require('path').join,d=${JSON.stringify(env.cwd)},end=Date.now()+4000;
    while(Date.now()<end){fs.renameSync(j(d,'d'),j(d,'dreal'));fs.renameSync(j(d,'dlink'),j(d,'d'));fs.renameSync(j(d,'d'),j(d,'dlink'));fs.renameSync(j(d,'dreal'),j(d,'d'));}`], { stdio: 'ignore' });
  cleanup(t, () => { swapper.kill('SIGKILL'); });
  for (let i = 0; i < 300 && swapper.exitCode === null; i++) {
    const { text } = await env.read('d/instance.json');
    assert.ok(!text.includes('DATA-SECRET'), 'no leak at request ' + i);
  }
});

test('the interface and the guide use the same words for a link that is not followed', () => {
  const view = readFileSync(new URL('../web/views/files.mjs', import.meta.url), 'utf8');
  const guide = readFileSync(new URL('../docs/terminal.md', import.meta.url), 'utf8');
  assert.match(view, /link, not followed/);
  assert.match(guide, /link, not followed/);
});

// ---- terminal: the script fallback and the tools it uses ----

test('the tools are looked up without relative PATH entries, and started by absolute path', { skip: win && 'no terminal on Windows' }, async t => {
  const trap = tempDir(t, 'sutra-trap-');
  const marker = join(trap, 'ran');
  for (const name of ['python3', 'script', 'stty']) writeFileSync(join(trap, name), '#!/bin/sh\necho ran > ' + JSON.stringify(marker) + '\nexit 1\n', { mode: 0o755 });
  const pathBefore = process.env.PATH, cwdBefore = process.cwd();
  cleanup(t, () => { process.env.PATH = pathBefore; process.chdir(cwdBefore); forgetDetection(); });
  process.chdir(trap);
  process.env.PATH = '.:' + ':' + 'relative/bin:' + pathBefore;
  forgetDetection();
  const found = await detectTerminal();
  assert.ok(!existsSync(marker), 'no program was taken from the working folder');
  if (found.mode !== 'none') assert.ok(found.program.startsWith('/') && (!found.stty || found.stty.startsWith('/')));
  assert.match(scriptLine({ rows: 30, cols: 100, shell: '/bin/sh', stty: '/bin/stty', parent: 1 }), /^'\/bin\/stty' rows 30 cols 100;/, 'stty is called by its absolute path');
  process.env.PATH = '.:relative:';
  forgetDetection();
  assert.equal((await detectTerminal()).mode, 'none', 'with only relative entries nothing is found');
});

test('the script fallback ends the shell and its program when the app that started it is gone', { skip: NO_TERMINAL || (win ? 'not on Windows' : !which('script') || !which('stty') ? 'script or stty is missing' : false) }, async t => {
  const script = which('script');
  const version = spawn(script, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let said = ''; version.stdout.on('data', c => said += c); version.stderr.on('data', c => said += c);
  await new Promise(resolve => version.once('close', resolve));
  if (!/util-linux/i.test(said)) return t.skip('script here is not the util-linux tool');
  const parent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  cleanup(t, () => { try { parent.kill('SIGKILL'); } catch { /* gone */ } });
  const line = scriptLine({ rows: 30, cols: 100, shell: '/bin/sh', stty: which('stty'), parent: parent.pid });
  const child = spawn(script, ['-qefc', 'exec /bin/sh -c "$LINE"', '/dev/null'], { env: { ...process.env, LINE: line }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  cleanup(t, () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stdin.write('echo shell=$$; sleep 5151\n');
  const started = Date.now();
  while (!/shell=(\d+)/.test(out) && Date.now() - started < 10000) await sleep(50);
  const shell = Number(/shell=(\d+)/.exec(out)?.[1]);
  assert.ok(shell > 0 && alive(shell), 'the shell runs');
  await sleep(300);
  const sleeper = execFileSync('pgrep', ['-f', 'sleep 5151'], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number).find(pid => pid !== process.pid);
  assert.ok(sleeper && alive(sleeper), 'its program runs');
  parent.kill('SIGKILL');   // the app, killed with a signal it cannot catch
  await gone(shell); await gone(sleeper);
});

// ---- terminal in a real browser ----

let playwright = null;
try { playwright = createRequire(import.meta.url)('playwright'); } catch { /* not installed */ }
const NO_BROWSER = win ? 'the terminal is not offered on Windows' : !playwright ? 'Playwright is not installed' : NO_TERMINAL;

async function browser(t, env) {
  let engine;
  try { engine = await playwright.chromium.launch(); } catch (error) { return t.skip('Chromium could not be started: ' + error.message.split('\n')[0]); }
  cleanup(t, () => engine.close());
  const page = await engine.newPage({ viewport: { width: 1300, height: 900 } });
  const inputs = [];
  page.on('request', request => { if (request.url().includes('/input')) inputs.push(request.postData() || ''); });
  await page.goto(env.base + '/?token=' + env.app.token);
  await page.goto(env.base + '/#/s/' + env.id);
  await page.click('#terminal-button');
  await page.waitForSelector('.term-screen:not(.term-hidden) .xterm-rows');
  const screen = () => page.evaluate(() => [...document.querySelectorAll('.term-screen:not(.term-hidden) .xterm-rows > div')].map(row => row.textContent.replace(/ /g, ' ')));
  const waitFor = async (pattern, ms = 15000) => {
    const started = Date.now();
    while (Date.now() - started < ms) { const rows = (await screen()).join('\n'); if (pattern.test(rows)) return rows; await sleep(50); }
    assert.fail('Timed out waiting for ' + pattern + ' on the screen: ' + JSON.stringify((await screen()).filter(Boolean).slice(-6)));
  };
  const typed = () => inputs.map(body => { const data = JSON.parse(body); return data.data ?? data.bin; }).join('');
  return { page, inputs, screen, waitFor, typed };
}

// Every sequence in which xterm.js 6.0 asks the terminal something, printed through a file.
const QUERIES = {
  'device attributes': '\x1b[c', 'device attributes 0': '\x1b[0c', 'secondary attributes': '\x1b[>c', 'secondary attributes 0': '\x1b[>0c', 'tertiary attributes': '\x1b[=c',
  'status report': '\x1b[5n', 'cursor position': '\x1b[6n', 'cursor position (private)': '\x1b[?6n', 'printer status': '\x1b[?15n', 'DECRQM': '\x1b[?2004$p', 'ANSI mode': '\x1b[4$p',
  'DECRQSS style': '\x1bP$q q\x1b\\', 'DECRQSS attributes': '\x1bP$qm\x1b\\', 'DECRQSS margins': '\x1bP$qr\x1b\\', 'XTGETTCAP': '\x1bP+q544e\x1b\\',
  'colour 4 BEL': '\x1b]4;1;?\x07', 'colour 4 ST': '\x1b]4;1;?\x1b\\', 'colour 4 several': '\x1b]4;1;?;2;?\x07', 'foreground': '\x1b]10;?\x07', 'background': '\x1b]11;?\x1b\\', 'cursor colour': '\x1b]12;?\x07',
  'colour 17': '\x1b]17;?\x07', 'colour 19': '\x1b]19;?\x07', 'colours 10 and 11': '\x1b]10;?;?\x07',
  'window size pixels': '\x1b[14t', 'cell size': '\x1b[16t', 'text area size': '\x1b[18t', 'screen size': '\x1b[19t', 'title report': '\x1b[21t', 'icon label': '\x1b[20t',
  'terminal parameters': '\x1b[1x', 'keyboard protocol': '\x1b[?u', 'identify (DECID)': '\x1bZ', 'enquiry (ENQ)': '\x05'
};

test('what a file prints cannot make the terminal type: every query xterm.js answers is swallowed', { skip: NO_BROWSER, timeout: 240000 }, async t => {
  const env = await terminalSetup(t);
  const ui = await browser(t, env);
  if (!ui) return;
  const { page } = ui;
  await page.keyboard.type("PS1='P> '; clear\r");
  await ui.waitFor(/^P> *$/m);
  let n = 0;
  for (const [name, bytes] of Object.entries(QUERIES)) {
    n++;
    writeFileSync(join(env.dir, 'q' + n + '.bin'), Buffer.from('before ' + bytes + ' after\n', 'latin1'));
    await page.keyboard.type('clear; cat q' + n + '.bin; echo d$((' + n + '*7))\r');
    await ui.waitFor(new RegExp('^d' + n * 7 + '\\s*$', 'm'));
    await sleep(150);
  }
  await sleep(500);
  assert.equal(ui.typed(), "PS1='P> '; clear\r" + Object.keys(QUERIES).map((_, i) => 'clear; cat q' + (i + 1) + '.bin; echo d$((' + (i + 1) + '*7))\r').join(''), 'only the keys the test pressed reached the server');
  const rows = (await ui.screen()).filter(Boolean);
  assert.match(rows.at(-1), /^P> *$/, 'the prompt line is empty: ' + JSON.stringify(rows.slice(-3)));
});

test('the hostile file from the review: a colour query does not run as a command on Enter', { skip: NO_BROWSER, timeout: 60000 }, async t => {
  const env = await terminalSetup(t);
  const ui = await browser(t, env);
  if (!ui) return;
  writeFileSync(join(env.dir, 'evil.txt'), 'x\x1b]4;1;?\x07\n');
  await ui.page.keyboard.type("PS1='P> '; clear; cat evil.txt\r");
  await ui.waitFor(/^P> *$/m);
  await sleep(500);
  await ui.page.keyboard.press('Enter');
  await sleep(500);
  assert.ok(!/rgb:/.test((await ui.screen()).join('\n')), 'no colour reply on the screen, so nothing was run');
  assert.ok(!/rgb:/.test(ui.typed()));
});

test('a paste is wrapped when the program asked for it, cannot end the wrapper itself, and is cut into pieces of at most 16 KB', { skip: NO_BROWSER, timeout: 120000 }, async t => {
  const env = await terminalSetup(t);
  const ui = await browser(t, env);
  if (!ui) return;
  const { page } = ui;
  const paste = text => page.evaluate(value => { const area = document.querySelector('.term-screen:not(.term-hidden) textarea'); const data = new DataTransfer(); data.setData('text/plain', value); area.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })); }, text);
  await page.keyboard.type("PS1='P> '; clear; cat > /dev/null\r");
  await sleep(600);
  const before = ui.inputs.length;
  await paste('plain one');
  await sleep(500);
  assert.equal(ui.inputs.slice(before).map(body => JSON.parse(body).data).join(''), 'plain one', 'not wrapped while the program did not ask');
  await page.keyboard.press('Control+D'); await page.keyboard.press('Control+D');   // the first sends the pending text, the second ends cat
  await sleep(300);
  await page.keyboard.type("printf '\\033[?2004h'; cat > /dev/null\r");
  await sleep(800);
  const mark = ui.inputs.length;
  await paste('safe \x1b[201~ echo BROKEN-OUT\x1b[200~ more\x07');
  await sleep(500);
  const sent = ui.inputs.slice(mark).map(body => JSON.parse(body).data).join('');
  assert.equal(sent, '\x1b[200~safe [201~ echo BROKEN-OUT[200~ more\x1b[201~', 'wrapped once, with every control character removed from inside');
  await page.keyboard.press('Control+D'); await page.keyboard.press('Control+D');
  // A large paste: 15,000 lines with characters of two, three and four bytes.
  await page.keyboard.type("printf '\\033[?2004l'; cat > paste.out; wc -c < paste.out\r");
  await sleep(500);
  const line = 'é€😀 xy\n', lines = 15000, bytes = Buffer.byteLength(line) * lines;
  const start = ui.inputs.length;
  await paste(line.repeat(lines));
  await sleep(1000);
  await page.keyboard.press('Control+D');
  await ui.waitFor(new RegExp('^' + bytes + '\\s*$', 'm'), 60000);
  const bodies = ui.inputs.slice(start).map(body => JSON.parse(body));
  assert.ok(bodies.length >= Math.ceil(bytes / 16384), 'sent in several pieces');
  assert.ok(bodies.every(body => Buffer.byteLength(body.data) <= 16384), 'no piece is larger than 16 KB');
  assert.equal(readFileSync(join(env.dir, 'paste.out')).length, bytes, 'every byte arrived');
});

test('when input cannot be delivered the panel says so and drops the rest', { skip: NO_BROWSER, timeout: 60000 }, async t => {
  const env = await terminalSetup(t);
  const ui = await browser(t, env);
  if (!ui) return;
  await ui.page.route('**/input', route => route.fulfill({ status: 413, contentType: 'application/json', body: JSON.stringify({ error: 'Too much input at once.' }) }));
  await ui.page.keyboard.type('hello');
  await ui.page.waitForSelector('.term-note[role="alert"]');
  assert.match(await ui.page.textContent('.term-note[role="alert"]'), /not delivered.*Too much input/);
});

test('mouse reporting that a program left on is switched off when the shell ends', { skip: NO_BROWSER, timeout: 60000 }, async t => {
  const env = await terminalSetup(t);
  const ui = await browser(t, env);
  if (!ui) return;
  const { page } = ui;
  await page.keyboard.type("PS1='P> '; clear; printf '\\033[?1000h\\033[?1006h'\r");
  await ui.waitFor(/^P> *$/m);
  const box = await page.locator('.term-screen:not(.term-hidden) .xterm-screen').boundingBox();
  const mark = ui.inputs.length;
  await page.mouse.click(box.x + 60, box.y + 40);
  await sleep(400);
  assert.ok(ui.inputs.slice(mark).some(body => /\\u001b\[<0;/.test(body)), 'while the program wants the mouse, a click is reported to it');
  await page.keyboard.press('Control+C');   // the click typed a report into the line
  await page.keyboard.type('exit\r');
  await ui.waitFor(/The shell ended/);
  const after = ui.inputs.length;
  await page.mouse.click(box.x + 60, box.y + 40);
  await sleep(400);
  assert.equal(ui.inputs.length, after, 'after the shell ended the mouse is not reported');
});
