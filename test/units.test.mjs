import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as gitOps from '../core/git.mjs';
import { spawnJsonLines } from '../core/proc.mjs';
import { enabledServers, forAcp, forClaude, forCodex, readManifest } from '../core/mcp.mjs';
import { nextRun } from '../core/scheduler.mjs';
import { TOOLS, createToolbox, validateInput } from '../core/sutra/tools.mjs';
import { sseEvents } from '../core/sse.mjs';
import { cleanup, git, launcher, startApp, tempDir, tempRepo } from './helpers.mjs';

// The browser modules import each other by site-absolute paths ("/ui.mjs").
// Point those at the web folder so the pure parts can be tested in Node.
const web = pathToFileURL(join(import.meta.dirname, '..', 'web')).href;
register('data:text/javascript,' + encodeURIComponent(
  'export function resolve(specifier, context, next) {' +
  '  return specifier.startsWith("/") && context.parentURL?.startsWith(' + JSON.stringify(web) + ')' +
  '    ? next(' + JSON.stringify(web) + ' + specifier, context) : next(specifier, context);' +
  '}'));
const { Markdown } = await import(web + '/markdown.mjs');
const { lineDiff, diffStats } = await import(web + '/diff.mjs');

// Flatten virtual nodes to HTML-like text so the tests can read the structure.
function show(node) {
  if (node == null || node === false || node === true) return '';
  if (Array.isArray(node)) return node.map(show).join('');
  if (typeof node !== 'object') return String(node).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  if (typeof node.type === 'function') return show(node.type(node.props));
  const { children, ...attrs } = node.props || {};
  const attributes = Object.entries(attrs).filter(([, value]) => value !== undefined && value !== false && value !== '').map(([key, value]) => ' ' + key + '="' + value + '"').join('');
  return '<' + node.type + attributes + '>' + show(children) + '</' + node.type + '>';
}
const md = text => show(Markdown({ text }));

test('Markdown from an agent becomes elements, never HTML', () => {
  assert.match(md('# Title\n\nSome **bold**, *soft* and `code`.'), /<div class="md-h md-h1" role="heading"[^>]*>Title<\/div>.*<strong>bold<\/strong>.*<em>soft<\/em>.*<code>code<\/code>/s);
  assert.match(md('- one\n- two\n  - nested\n\n1. first\n2. second'), /<ul><li>one<\/li><li>two<ul><li>nested<\/li><\/ul><\/li><\/ul><ol start="1"><li>first<\/li><li>second<\/li><\/ol>/);
  assert.match(md('```js\nconst a = `<b>`;\n```'), /<pre class="code"><span class="lang">js<\/span><code>const a = `&lt;b>`;<\/code><\/pre>/);
  assert.match(md('| a | b |\n|---|---|\n| 1 | 2 |'), /<table>.*<th[^>]*>a<\/th>.*<td[^>]*>2<\/td>/s);
  assert.match(md('- [x] done\n- [ ] todo'), /<input type="checkbox" checked="true" disabled="true">.*<input type="checkbox" disabled="true">/s);

  // Markup in the text is shown as text.
  const hostile = md('<img src=x onerror=alert(1)> and <script>alert(2)</script>');
  assert.doesNotMatch(hostile, /<img|<script/);
  assert.match(hostile, /&lt;img src=x/);
  // Only web links become links; other schemes stay as plain words.
  assert.match(md('[docs](https://example.com/a)'), /<a href="https:\/\/example\.com\/a" target="_blank" rel="noopener noreferrer">docs<\/a>/);
  for (const target of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'JaVaScRiPt:alert(1)']) {
    assert.doesNotMatch(md('[click](' + target + ')'), /<a /, target);
  }
  // An unclosed fence, as seen halfway through a streamed reply, still renders.
  assert.match(md('Here:\n```sh\nnpm test'), /<pre class="code">.*npm test/s);
  assert.equal(md(''), '<div class="md"></div>');
});

test('line diffs count what changed and keep a little context', () => {
  const rows = lineDiff('a\nb\nc\nd\ne\nf\ng\n', 'a\nb\nc\nD\ne\nf\ng\n');
  assert.deepEqual(rows.map(row => row.type + row.text), [' a', ' b', ' c', '-d', '+D', ' e', ' f', ' g']);
  assert.deepEqual(lineDiff('', 'x\ny\n').map(row => row.type), ['+', '+']);
  assert.deepEqual(lineDiff('x\n', '').map(row => row.type), ['-']);
  assert.deepEqual(diffStats([{ oldText: 'one\ntwo\n', newText: 'one\n2\n3\n' }]), { additions: 2, deletions: 1 });
  assert.deepEqual(lineDiff('same\n', 'same\n').filter(row => row.type !== ' '), []);
});

test('schedules compute the next run in local time', () => {
  const at = (day, hours, minutes) => new Date(2026, 5, day, hours, minutes).getTime();   // June 2026: the 1st is a Monday
  assert.equal(nextRun({ type: 'interval', minutes: 30 }, at(1, 9, 0)), at(1, 9, 30));
  assert.equal(nextRun({ type: 'interval', minutes: 1 }, at(1, 9, 0)), at(1, 9, 5), 'intervals are at least five minutes');
  assert.equal(nextRun({ type: 'daily', time: '09:30' }, at(1, 9, 0)), at(1, 9, 30));
  assert.equal(nextRun({ type: 'daily', time: '09:30' }, at(1, 9, 30)), at(2, 9, 30), 'a time that has just passed waits for tomorrow');
  assert.equal(nextRun({ type: 'daily', time: '09:30', days: [1, 3] }, at(1, 10, 0)), at(3, 9, 30), 'Monday after 09:30 skips to Wednesday');
  assert.equal(nextRun({ type: 'daily', time: '00:05', days: [6] }, at(1, 10, 0)), at(6, 0, 5));
});

test('automations are validated, saved, and start a session when run', async t => {
  const repo = tempRepo(t);
  const { call, until, home } = await startApp(t);
  const project = await call('POST', 'projects', { path: repo });
  const base = { name: 'Nightly check', prompt: 'Look for problems', projectId: project.id, provider: 'demo', mode: 'full' };
  await assert.rejects(call('POST', 'automations', { ...base, schedule: { type: 'interval', minutes: 1 } }), /400/);
  await assert.rejects(call('POST', 'automations', { ...base, schedule: { type: 'daily', time: '25:00' } }), /400/);
  await assert.rejects(call('POST', 'automations', { ...base, projectId: 'nope', schedule: { type: 'daily', time: '09:00' } }), /400/);
  await assert.rejects(call('POST', 'automations', { ...base, name: ' ', schedule: { type: 'daily', time: '09:00' } }), /400/);

  const automation = await call('POST', 'automations', { ...base, schedule: { type: 'daily', time: '09:00', days: [1, 2, 3, 4, 5] } });
  assert.ok(automation.nextRunAt > Date.now());
  await new Promise(resolve => setTimeout(resolve, 150));   // state is written shortly after a change, not on every call
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).automations.length, 1);

  const ran = await call('POST', 'automations/' + automation.id + '/run', {});
  assert.ok(ran.lastSessionId);
  const view = await until(ran.lastSessionId, v => v.session.status === 'idle');
  assert.equal(view.session.automationId, automation.id);
  assert.match(view.session.title, /^Nightly check · /);

  const paused = await call('PATCH', 'automations/' + automation.id, { enabled: false });
  assert.equal(paused.enabled, false);
  await call('DELETE', 'automations/' + automation.id);
  assert.equal((await call('GET', 'state')).automations.length, 0);
});

test('the built-in tools validate input and work inside the folder', async t => {
  const cwd = tempDir(t), home = tempDir(t), elsewhere = tempDir(t);
  const box = createToolbox({ cwd, home });
  const tool = name => TOOLS.find(entry => entry.name === name);
  const run = (name, input) => box.run(name, input, {});

  assert.match(validateInput(tool('write_file'), { path: 'a.txt' }), /Missing required field "content"/);
  assert.match(validateInput(tool('write_file'), { path: 1, content: '' }), /must be string/);
  assert.match(validateInput(tool('bash'), { command: 'ls', shell: 'zsh' }), /Unknown field/);
  assert.equal(validateInput(tool('read_file'), { path: 'a.txt', limit: 10 }), null);

  assert.match((await run('write_file', { path: 'src/a.txt', content: 'one\ntwo\none\n' })).text, /Created src\/a\.txt/);
  assert.match((await run('read_file', { path: 'src/a.txt' })).text, /^\s+1 {2}one\n\s+2 {2}two/);
  await assert.rejects(run('edit_file', { path: 'src/a.txt', old_string: 'one', new_string: '1' }), /appears 2 times/);
  await assert.rejects(run('edit_file', { path: 'src/a.txt', old_string: 'zero', new_string: '0' }), /not found/);
  await run('edit_file', { path: 'src/a.txt', old_string: 'two', new_string: '$& and $1' });
  assert.equal(readFileSync(join(cwd, 'src', 'a.txt'), 'utf8'), 'one\n$& and $1\none\n', 'replacement text is taken literally');
  await run('edit_file', { path: 'src/a.txt', old_string: 'one', new_string: '1', replace_all: true });

  mkdirSync(join(cwd, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(cwd, 'node_modules', 'pkg', 'index.js'), 'one');
  assert.equal((await run('list_files', {})).text, 'src/a.txt', 'dependency folders are skipped');
  assert.equal((await run('list_files', { pattern: '**/*.md' })).text, 'No files found.');
  assert.equal((await run('search', { pattern: '^1$' })).text, 'src/a.txt:1: 1\nsrc/a.txt:3: 1');
  await assert.rejects(run('search', { pattern: '(' }), /Invalid regular expression/);
  writeFileSync(join(cwd, 'blob.bin'), Buffer.from([1, 0, 2]));
  await assert.rejects(run('read_file', { path: 'blob.bin' }), /binary/);

  const shell = process.platform === 'win32' ? null : await run('bash', { command: 'echo out; echo err >&2; exit 3' });
  if (shell) {
    assert.equal(shell.isError, true);
    assert.match(shell.text, /out\nerr\n\[exit code 3\]/);
    const slow = await run('bash', { command: 'sleep 30', timeout_seconds: 1 });
    assert.match(slow.text, /stopped after 1 seconds/);
  }

  // What counts as "inside the working folder" follows symlinks.
  assert.equal(box.inside('src/new.txt'), true);
  assert.equal(box.inside('../x'), false);
  assert.equal(box.inside(join(elsewhere, 'x')), false);
  if (process.platform !== 'win32') {
    symlinkSync(elsewhere, join(cwd, 'link'));
    assert.equal(box.inside('link/x.txt'), false, 'a link that leaves the folder is outside');
  }

  await run('remember', { note: 'Prefers   small\ncommits' });
  assert.equal(readFileSync(join(home, 'memory.md'), 'utf8'), '- Prefers small commits\n');
  assert.deepEqual(box.describe('write_file', { path: 'src/a.txt', content: 'new\n' }).diffs[0], { path: 'src/a.txt', oldText: '1\n$& and $1\n1\n', newText: 'new\n' });
});

test('worktree diffs include new, changed and deleted files, and merges refuse a dirty project', async t => {
  const repo = tempRepo(t);
  writeFileSync(join(repo, 'old.txt'), 'bye\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'more');
  await gitOps.adoptProject({ path: repo });   // as the app does when a project is added: Git is never run in a folder it has not recorded
  const info = await gitOps.repoInfo(repo);
  assert.equal(info.branch, 'main');
  assert.equal(info.dirty, 0);

  const tree = join(tempDir(t), 'wt');
  await gitOps.addWorktree(repo, tree, 'sutra/test', info.head);
  writeFileSync(join(tree, 'README.md'), '# test\nmore\n');
  writeFileSync(join(tree, 'new file.txt'), 'hello\n');
  rmSync(join(tree, 'old.txt'));
  const diff = await gitOps.diff(tree, info.head);
  assert.deepEqual(diff.files.map(file => [file.path, file.status, file.additions, file.deletions]).sort(),
    [['README.md', 'modified', 1, 0], ['new file.txt', 'added', 1, 0], ['old.txt', 'deleted', 0, 1]]);
  assert.match(diff.files.find(file => file.path === 'new file.txt').patch, /\+hello/);

  await gitOps.commitAll(tree, 'Agent work');
  writeFileSync(join(repo, 'README.md'), 'local edit\n');
  await assert.rejects(gitOps.mergeBranch(repo, 'sutra/test'), /uncommitted/i);
  git(repo, 'checkout', '--', 'README.md');
  await gitOps.mergeBranch(repo, 'sutra/test');
  assert.equal(readFileSync(join(repo, 'new file.txt'), 'utf8'), 'hello\n');
  await gitOps.removeWorktree(repo, tree, 'sutra/test');
  assert.equal(git(repo, 'branch', '--list', 'sutra/test'), '');
  assert.equal((await gitOps.repoInfo(tempDir(t))).git, false);
});

test('removing a worktree never deletes a folder that is not one', async t => {
  const repo = tempRepo(t);
  await gitOps.adoptProject({ path: repo });
  const other = join(tempDir(t), 'notes');
  mkdirSync(other);
  writeFileSync(join(other, 'keep.txt'), 'mine\n');
  await gitOps.removeWorktree(repo, other, null);
  assert.equal(readFileSync(join(other, 'keep.txt'), 'utf8'), 'mine\n');

  // A worktree of some other repository is not this repository's to remove either.
  const elsewhere = tempRepo(t);
  await gitOps.adoptProject({ path: elsewhere });
  const tree = join(tempDir(t), 'wt');
  await gitOps.addWorktree(elsewhere, tree, 'sutra/else', (await gitOps.repoInfo(elsewhere)).head);
  await gitOps.removeWorktree(repo, tree, null);
  assert.ok(readFileSync(join(tree, 'README.md'), 'utf8'));
  await gitOps.removeWorktree(elsewhere, tree, 'sutra/else');
  assert.throws(() => readFileSync(join(tree, 'README.md')));

  // An attempt that got as far as deleting the folder's .git file can still be finished later.
  const half = join(tempDir(t), 'half');
  await gitOps.addWorktree(repo, half, 'sutra/half', (await gitOps.repoInfo(repo)).head);
  rmSync(join(half, '.git'));
  await gitOps.removeWorktree(repo, half, 'sutra/half');
  assert.throws(() => readFileSync(join(half, 'README.md')), 'the rest of the folder is removed');
  assert.equal(git(repo, 'branch', '--list', 'sutra/half'), '');
});

test('stopping a child process settles once it and what it started have gone', async t => {
  const dir = tempDir(t);
  // The child starts a second process, then both wait. Each prints its process id.
  const script = join(dir, 'parent.mjs');
  writeFileSync(script, [
    "import { spawn } from 'node:child_process';",
    "const inner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    "console.log(JSON.stringify({ pid: process.pid, inner: inner.pid }));",
    "setInterval(() => {}, 1000);"
  ].join('\n'));
  let closed = false;
  const pids = await new Promise((resolve, reject) => {
    const proc = spawnJsonLines(process.execPath, [script], { cwd: dir, onMessage: message => resolve({ ...message, proc }), onClose: () => { closed = true; reject(new Error('the child left early')); } });
  });
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.ok(alive(pids.pid));
  await pids.proc.stop();
  assert.equal(closed, true, 'the promise waits for the process to close');
  assert.equal(alive(pids.pid), false);
  // Only Windows ends the tree in one call; elsewhere an agent is expected to stop its own children.
  if (process.platform === 'win32') {
    for (let tries = 0; tries < 40 && alive(pids.inner); tries++) await new Promise(done => setTimeout(done, 50));
    assert.equal(alive(pids.inner), false, 'what the child started has gone too');
  } else if (alive(pids.inner)) process.kill(pids.inner, 'SIGKILL');
  assert.equal(await pids.proc.stop(), undefined, 'stopping again is harmless');
});

test('stopping a child does not wait for something else that kept its output open', async t => {
  const dir = tempDir(t);
  // The inner process inherits the child's output and outlives it.
  const script = join(dir, 'parent.mjs');
  writeFileSync(script, [
    "import { spawn } from 'node:child_process';",
    "const inner = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit', detached: true });",
    "console.log(JSON.stringify({ inner: inner.pid }));",
    "setInterval(() => {}, 1000);"
  ].join('\n'));
  const started = await new Promise(resolve => {
    const proc = spawnJsonLines(process.execPath, [script], { cwd: dir, onMessage: message => resolve({ ...message, proc }) });
  });
  cleanup(t, () => { try { process.kill(started.inner, 'SIGKILL'); } catch { /* Windows ended it with the tree */ } });
  const began = Date.now();
  await started.proc.stop();
  assert.ok(Date.now() - began < 8000, 'settled in ' + (Date.now() - began) + ' ms, well before the inner process ends');
});

test('every agent gets the MCP servers through the launcher, without secret values in its settings', t => {
  const dir = tempDir(t);
  const manifest = join(dir, 'mcp.json');
  writeFileSync(manifest, JSON.stringify({ servers: {
    search: { command: 'node', args: ['server.mjs'], envVars: ['SUTRA_UNIT_TOKEN'] },
    off: { command: 'node', enabled: false },
    broken: { command: 'node', env: { TOKEN: 'x' } }
  } }));
  const listed = readManifest(manifest);
  assert.deepEqual(listed.servers.map(server => [server.name, server.enabled, !!server.error]), [['search', true, false], ['off', false, false], ['broken', false, true]]);
  assert.equal(enabledServers(manifest).size, 0, 'one invalid entry stops every server from starting, the same as the CLI');

  writeFileSync(manifest, JSON.stringify({ servers: { search: { command: 'node', args: ['server.mjs'], envVars: ['SUTRA_UNIT_TOKEN'] }, off: { command: 'node', enabled: false } } }));
  const servers = enabledServers(manifest);
  assert.deepEqual([...servers.keys()], ['search']);
  process.env.SUTRA_UNIT_TOKEN = 'unit-secret';
  t.after(() => { delete process.env.SUTRA_UNIT_TOKEN; });

  const claude = forClaude(servers);
  assert.deepEqual(claude.mcpServers.search, { command: process.execPath, args: [launcher, 'run', manifest, 'search'] });
  const codex = forCodex(servers);
  assert.deepEqual(codex.filter((_, index) => index % 2 === 0), ['-c', '-c', '-c']);
  assert.ok(codex.includes('mcp_servers.search.env_vars=["SUTRA_UNIT_TOKEN"]'));
  assert.doesNotMatch(JSON.stringify(claude) + codex.join(' '), /unit-secret/);
  // ACP has no way to name a variable, so the value travels over the pipe to the local agent process.
  assert.deepEqual(forAcp(servers)[0].env, [{ name: 'SUTRA_UNIT_TOKEN', value: 'unit-secret' }]);
});

test('server-sent events are parsed across chunk boundaries', async () => {
  const encoder = new TextEncoder();
  const chunks = ['event: a\ndata: {"n"', ':1}\n\ndata: two\r\n\r\n: comment\n\ndata: line1\ndata: line2\n\ndata: tail'];
  const body = (async function* () { for (const chunk of chunks) yield encoder.encode(chunk); })();
  const seen = [];
  for await (const data of sseEvents({ body })) seen.push(data);
  assert.deepEqual(seen, ['{"n":1}', 'two', 'line1\nline2', 'tail']);
});

test('`agentsutra ui` starts, prints a private link and stops cleanly', async t => {
  const home = tempDir(t);
  const child = spawn(process.execPath, [launcher, 'ui', '--no-open', '--port', '0'], { env: { ...process.env, AGENTSUTRA_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No link printed. Output: ' + output)), 15000);
    const read = chunk => {
      output += chunk;
      const found = /http:\/\/127\.0\.0\.1:\d+\/\?token=[\w-]+/.exec(output);
      if (found) { clearTimeout(timer); resolve(found[0]); }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('exit', code => reject(new Error('Exited early with ' + code + ': ' + output)));
  });
  child.removeAllListeners('exit');
  const launch = await fetch(url, { redirect: 'manual' });
  assert.equal(launch.status, 302);
  const cookie = launch.headers.get('set-cookie').split(';')[0];
  const state = await (await fetch(new URL('/api/state', url), { headers: { cookie } })).json();
  assert.ok(Array.isArray(state.providers) && state.version);
  const page = await (await fetch(new URL('/', url), { headers: { cookie } })).text();
  assert.match(page, /<div id="app"/);

  if (process.platform !== 'win32') {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGINT');
    assert.equal(await Promise.race([exited, new Promise(resolve => setTimeout(() => resolve('timeout'), 8000))]), 0);
  }
});

test('a path inside a session folder is recognised through either spelling of the folder', async t => {
  const { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { relativeIn, shortPath } = await import('../core/util.mjs');
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'sutra-paths-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const real = join(base, 'real'), link = join(base, 'link');
  mkdirSync(join(real, 'src'), { recursive: true });
  try { symlinkSync(real, link, 'junction'); } catch { return t.skip('this system cannot create a link'); }
  // The agent reports the real path; the session was opened through the link.
  assert.equal(shortPath(link, join(real, 'src', 'a.js')), join('src', 'a.js'));
  assert.equal(shortPath(link, join(link, 'src', 'a.js')), join('src', 'a.js'));
  assert.equal(relativeIn(link, real), '');
  assert.equal(relativeIn(link, join(base, 'elsewhere.txt')), null);
  assert.equal(relativeIn(link, join(real, '..', 'elsewhere.txt')), null);
  assert.equal(shortPath(link, join(base, 'elsewhere.txt')), join(base, 'elsewhere.txt'));
  assert.equal(shortPath(link, undefined), '');
});

// Windows looks in the working directory before PATH, and that is a folder an agent writes to.
test('system tools are named by full path, and a missing program is never looked for by bare name on Windows', async () => {
  const { commandShell, programFile, systemTool } = await import('../core/proc.mjs');
  const env = { SystemRoot: 'C:\\Windows', PATH: '' };
  assert.equal(systemTool('taskkill.exe', env), 'C:\\Windows\\System32\\taskkill.exe');
  assert.equal(systemTool('cmd.exe', {}), 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(commandShell(env), 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(commandShell({ ...env, ComSpec: 'cmd.exe' }), 'C:\\Windows\\System32\\cmd.exe', 'a bare ComSpec is not trusted');
  assert.equal(commandShell({ ...env, ComSpec: 'D:\\tools\\cmd.exe' }), 'D:\\tools\\cmd.exe');
  assert.equal(programFile('no-such-agent', env, 'win32'), 'C:\\Windows\\System32\\no-such-agent');
  assert.equal(programFile('.\\local\\tool.exe', env, 'win32'), '.\\local\\tool.exe', 'a path the person wrote is used as written');
  assert.equal(programFile('no-such-agent', env, 'linux'), 'no-such-agent');
});
