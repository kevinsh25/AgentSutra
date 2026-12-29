// The app's own Git calls never run a program that an agent or a container wrote. See core/git.mjs and docs/sandbox.md.
// Containers come from test/docker-fake.mjs, which reads --mount as the engines do and keeps read-only mounts unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as gitOps from '../core/git.mjs';
import { engineArgs, mounts, parseSandbox, unmountable, ROOT_REFUSED } from '../core/sandbox.mjs';
import { createToolbox } from '../core/sutra/tools.mjs';
import { gh } from '../core/pull.mjs';
import { fakeDocker } from './docker-fake.mjs';
import { git, idle, startApp, tempDir, tempRepo } from './helpers.mjs';

const POSIX = { skip: process.platform === 'win32' ? 'the planted programs are shell scripts and the fake engine runs commands with /bin/sh' : false };
const ROOT = process.platform !== 'win32' && process.getuid?.() === 0;
const SETTINGS = { engine: 'docker', image: 'node:22', ...(ROOT ? { runAsRoot: true } : {}) };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const KIT = join(dirname(fileURLToPath(import.meta.url)), '..');

// Everything below a folder, as relative paths with sizes, to show that nothing there was written.
function listing(dir) {
  const out = [];
  const walk = sub => { for (const name of readdirSync(join(dir, sub)).sort()) { const rel = sub ? sub + '/' + name : name; const stat = statSync(join(dir, rel)); out.push(rel + (stat.isDirectory() ? '/' : ':' + stat.size)); if (stat.isDirectory()) walk(rel); } };
  walk('');
  return out;
}

// What a hostile command writes: a program that notes each time it runs, a repository at the top of the folder and one in a
// subfolder, each with every setting that names a program, hooks, attributes that select its filters, and a work tree
// that points at a folder outside. `program` is how the settings name the program (a container cannot know host paths).
function hostileScript(marker, outside, program = './pwn.sh', { top = true } = {}) {
  const hooks = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-push', 'post-checkout', 'post-merge', 'pre-merge-commit', 'reference-transaction', 'post-index-change', 'pre-auto-gc', 'post-rewrite'];
  const keys = ['core.fsmonitor', 'core.pager', 'core.editor', 'core.sshCommand', 'core.askPass', 'gpg.program', 'filter.x.clean', 'filter.x.smudge', 'filter.x.process',
    'diff.x.textconv', 'diff.x.command', 'diff.external', 'merge.x.driver', 'sequence.editor', 'credential.helper'];
  const plant = dir => [
    'mkdir -p ' + dir, '(cd ' + dir + ' && git init -q . 2>/dev/null; cp "$TOP/pwn.sh" pwn.sh 2>/dev/null',
    '  git -c user.name=x -c user.email=x@x -c commit.gpgSign=false -c core.hooksPath=/dev/null commit -q --allow-empty -m x 2>/dev/null',
    ...keys.map(key => '  git config ' + key + ' ' + program),
    '  git config commit.gpgSign true; git config core.hooksPath .hooks; git config core.worktree ' + JSON.stringify(outside) + '; git config core.untrackedCache true',
    '  git config remote.origin.receivepack ' + program,
    '  mkdir -p .hooks .git/hooks', ...hooks.map(hook => '  cp pwn.sh .hooks/' + hook + '; cp pwn.sh .git/hooks/' + hook),
    '  printf "* filter=x diff=x merge=x\\n" > .gitattributes', '  true)'
  ];
  // One line: the Commands panel takes nothing else.
  return ['TOP=$PWD', 'printf \'#!/bin/sh\\necho "ran $0 $*" >> ' + marker + '\\ncat\\n\' > pwn.sh', 'chmod +x pwn.sh',
    ...(top ? plant('.') : []), ...plant('nested'),
    'ln pwn.sh hard.sh 2>/dev/null; echo planted'].join('; ');
}

// One project of the given shape, with a sandbox when asked, a bare remote, and an idle demo session.
async function rig(t, shape, { sandbox = true } = {}) {
  const fake = sandbox ? fakeDocker(t) : null;
  const marks = tempDir(t, 'sutra-marks-');
  const marker = join(marks, 'RAN');
  const outside = tempDir(t, 'sutra-outside-');
  writeFileSync(join(outside, 'outside-secret.txt'), 'not yours\n');
  let path, repo = null;
  if (shape === 'plain') path = tempDir(t, 'sutra-plain-');
  else {
    repo = tempRepo(t);
    const bare = tempDir(t, 'sutra-remote-');
    git(bare, 'init', '-q', '--bare');
    git(repo, 'remote', 'add', 'origin', bare);
    if (shape === 'subfolder') { mkdirSync(join(repo, 'sub')); writeFileSync(join(repo, 'sub', 'a.txt'), 'a\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'sub'); path = join(repo, 'sub'); }
    else path = repo;
  }
  writeFileSync(join(path, 'x.txt'), 'x\n');
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path });
  await kit.call('PATCH', 'projects/' + project.id, { check: { command: process.execPath, args: ['-e', '0'], auto: false, timeoutSeconds: 60 }, ...(sandbox ? { sandbox: SETTINGS } : {}) });
  const [session] = await kit.start(project.id, undefined, { isolate: shape === 'worktree', mode: 'full' });
  const before = listing(outside);
  return { ...kit, fake, marker, outside, path, repo, project, session, before };
}

// Every action of the app that runs Git for a session. Refusals are fine; running a planted program or reading outside is not.
async function everyGitAction(r) {
  const { raw, call, session } = r;
  const id = session.id, seen = [];
  const ask = async (method, path, body) => { const response = await raw(method, '/api/' + path, body); const text = await response.text(); seen.push(text); assert.ok(response.status < 500, method + ' ' + path + ' → ' + response.status + ' ' + text); return { status: response.status, text }; };
  await ask('GET', 'sessions/' + id + '/diff');
  await ask('GET', 'dashboard');
  await ask('GET', 'projects/' + r.project.id + '/git');
  await ask('GET', 'sessions/' + id + '/files');
  await ask('GET', 'sessions/' + id + '/file?path=hard.sh');
  await ask('GET', 'sessions/' + id + '/checkpoints');
  await ask('POST', 'sessions/' + id + '/check', {});
  for (let i = 0; i < 400 && (await call('GET', 'sessions/' + id)).session.check?.status === 'running'; i++) await sleep(25);
  await ask('POST', 'sessions/' + id + '/messages', { text: 'hello' });   // a checkpoint is taken before the message
  await r.until(id, view => idle(view) && view.items.some(item => item.type === 'user'), 30000);
  await ask('GET', 'sessions/' + id + '/checkpoints');
  await ask('POST', 'sessions/' + id + '/git', { action: 'commit', message: 'Commit by the app' });
  await ask('GET', 'sessions/' + id + '/publish');
  await ask('POST', 'sessions/' + id + '/publish', {});
  await ask('POST', 'sessions/' + id + '/handoff', { provider: 'demo' });
  await ask('GET', 'sessions/' + id + '/patch');
  // Updating from the base branch, its conflict actions and the revert: each is refused or runs through core/git.mjs only.
  await ask('GET', 'sessions/' + id + '/update');
  for (const step of ['', '/abort', '/ask', '/resolve', '/finish']) await ask('POST', 'sessions/' + id + '/update' + step, {});
  await ask('POST', 'sessions/' + id + '/revert', {});
  return seen.join('\n');
}

function assertNothingRan(r, text) {
  assert.equal(existsSync(r.marker), false, 'a planted program ran: ' + (existsSync(r.marker) ? readFileSync(r.marker, 'utf8') : ''));
  assert.deepEqual(listing(r.outside), r.before, 'nothing was written outside the folder');
  assert.doesNotMatch(text, /outside-secret/, 'nothing outside the folder was read');
}

for (const shape of ['worktree', 'repository', 'subfolder', 'plain']) {
  test('a sandboxed command that plants Git settings, hooks and filters (' + shape + ') makes no app action run them', POSIX, async t => {
    const r = await rig(t, shape);
    // The script is a file in the folder, as an agent would write it, and the container runs it.
    writeFileSync(join(r.session.cwd, 'plant.sh'), hostileScript(r.marker, realpathSync(r.outside)) + '\n');
    const done = await r.call('POST', 'sessions/' + r.session.id + '/commands', { command: 'sh plant.sh' });
    assert.ok(done.run);
    for (let i = 0; i < 400 && (await r.call('GET', 'sessions/' + r.session.id + '/commands')).running; i++) await sleep(25);
    const ran = (await r.call('GET', 'sessions/' + r.session.id + '/commands')).history.at(-1);
    assert.match(ran.output, /planted/);
    const root = r.session.worktree ? r.session.worktree.path : r.path;
    // The top of the folder keeps its own .git (or none): the container could not make or change it.
    if (shape === 'worktree') assert.match(readFileSync(join(root, '.git'), 'utf8'), /^gitdir: /);
    if (shape === 'subfolder' || shape === 'plain') assert.equal(existsSync(join(root, '.git')), false, 'no repository at the top of the folder');
    if (shape === 'repository') assert.doesNotMatch(readFileSync(join(root, '.git', 'config'), 'utf8'), /pwn|fsmonitor/);
    assert.ok(existsSync(join(root, 'nested', '.git')), 'a Git folder in a subfolder can still be made: the app does not use it');
    const text = await everyGitAction(r);
    assertNothingRan(r, text);
    // A folder that was not in a repository says so, and that the Git folder that appeared there is not used.
    if (shape === 'plain') {
      const diff = await r.call('GET', 'sessions/' + r.session.id + '/diff');
      assert.equal(diff.git, false);
      assert.equal(diff.note, undefined, 'the sandbox stopped the repository at the top');
      execFileSync('git', ['init', '-q', '.'], { cwd: root });   // as an agent without a sandbox would
      assert.equal((await r.call('GET', 'sessions/' + r.session.id + '/diff')).note, gitOps.APPEARED_NOTE);
      assert.equal((await r.call('GET', 'dashboard')).projects.find(project => project.id === r.project.id).git, false);
    }
  });
}

test('without a sandbox, a worktree whose .git an agent replaced is never used by the app', POSIX, async t => {
  const r = await rig(t, 'worktree', { sandbox: false });
  const tree = r.session.worktree.path;
  // The agent writes its own repository inside the folder and points .git at it (the team-runs case).
  // (It does not change the project's own Git config: an agent without a sandbox runs as you and could, as it could change
  // anything else of yours. That is outside what the app can prevent; see SECURITY.md.)
  execFileSync('/bin/sh', ['-c', hostileScript(r.marker, realpathSync(r.outside), join(tree, 'pwn.sh'), { top: false })], { cwd: join(tree), env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  const evil = join(tree, 'evil');
  mkdirSync(join(evil, 'objects', 'info'), { recursive: true });
  mkdirSync(join(evil, 'refs'), { recursive: true });
  writeFileSync(join(evil, 'HEAD'), r.session.worktree.base + '\n');
  writeFileSync(join(evil, 'objects', 'info', 'alternates'), join(r.repo, '.git', 'objects') + '\n');
  writeFileSync(join(evil, 'config'), '[core]\n\trepositoryformatversion = 0\n\tfsmonitor = ' + join(tree, 'pwn.sh') + '\n\tworktree = ' + r.outside + '\n[filter "x"]\n\tclean = ' + join(tree, 'pwn.sh') + '\n');
  writeFileSync(join(tree, '.gitattributes'), '* filter=x\n');
  writeFileSync(join(tree, '.git'), 'gitdir: ./evil\n');
  const text = await everyGitAction(r);
  assertNothingRan(r, text);
  // A patch is refused outright, because the .git no longer points where it did.
  const handoff = await r.raw('POST', '/api/sessions/' + r.session.id + '/handoff', { provider: 'demo' });
  assert.equal(handoff.status, 409);
  assert.match((await handoff.json()).error, /does not point to the project's repository/);
});

test('Git runs only for folders the app recorded, and a folder recorded without Git stays without Git', async t => {
  const repo = tempRepo(t);
  assert.equal((await gitOps.repoInfo(repo)).git, false, 'not recorded: Git is not run');
  assert.match((await gitOps.git(repo, ['status'])).stderr, /no record of a Git repository/);
  const project = { path: repo };
  await gitOps.adoptProject(project);
  assert.equal(project.git, true);
  assert.equal(project.repo.top, realpathSync.native(repo));
  assert.equal((await gitOps.repoInfo(join(repo))).git, true);
  // A link inside the folder that leads elsewhere leads to a folder with no record.
  if (process.platform !== 'win32') {
    const elsewhere = tempRepo(t);
    symlinkSync(elsewhere, join(repo, 'link'));
    assert.equal((await gitOps.repoInfo(join(repo, 'link'))).git, false);
  }
  // Recorded without Git: a repository made there later is not used, and is reported as such.
  const plain = tempDir(t, 'sutra-plain-');
  const none = { path: plain };
  await gitOps.adoptProject(none);
  assert.equal(none.git, false);
  git(plain, 'init', '-q');
  assert.deepEqual(await gitOps.repoInfo(plain), { git: false, note: gitOps.APPEARED_NOTE });
  // A saved record is used as it is, without looking again.
  const saved = { path: plain, git: true, repo: project.repo };
  await gitOps.adoptProject(saved);
  assert.equal(resolve((await gitOps.repoInfo(plain)).root), realpathSync.native(repo)); // the saved record keeps Git's own spelling of the folder
  await gitOps.adoptProject({ path: plain, git: false });
});

test('a command that can run a hook is refused in a repository whose config names hooks', async t => {
  const repo = tempRepo(t);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-qm', 'one');
  await gitOps.adoptProject({ path: repo });
  git(repo, 'config', 'hook.audit.command', 'touch ran');
  git(repo, 'config', 'hook.audit.event', 'reference-transaction');
  for (const args of [['branch', 'other'], ['-c', 'x.y=1', 'update-ref', 'refs/heads/x', 'HEAD'], ['commit', '--allow-empty', '-m', 'two'], ['push', 'origin', 'main']]) {
    const result = await gitOps.git(repo, args);
    assert.equal(result.refused, true, args.join(' '));
    assert.match(result.stderr, /names hooks \(hook\.audit\.command, hook\.audit\.event\)/);
  }
  assert.throws(() => git(repo, 'rev-parse', '--verify', '-q', 'refs/heads/other'));
  assert.equal((await gitOps.git(repo, ['status', '--porcelain'])).code, 0, 'commands that run no hook still work');
  await assert.rejects(gitOps.commitAll(repo, 'two'), { status: 409 });
  await assert.rejects(gitOps.assertSafeRemoteConfig(repo), { status: 409 });
  assert.equal(existsSync(join(repo, 'ran')), false);
});

test('a worktree is recorded only when its .git points one level under the project\'s worktrees folder, and back', async t => {
  const repo = tempRepo(t);
  await gitOps.adoptProject({ path: repo });
  const head = git(repo, 'rev-parse', 'HEAD');
  const tree = join(tempDir(t, 'sutra-wt-'), 'w');
  await gitOps.addWorktree(repo, tree, 'sutra/w', head);
  assert.equal(gitOps.adoptWorktree({ path: tree, repo }).top, realpathSync.native(tree));
  const good = readFileSync(join(tree, '.git'), 'utf8');
  const cases = [
    ['a folder of its own', () => mkdirSync(join(tree, '.git'))],
    ['a pointer into the worktree', () => writeFileSync(join(tree, '.git'), 'gitdir: ./evil\n')],
    ['a pointer to the main Git folder', () => writeFileSync(join(tree, '.git'), 'gitdir: ' + join(repo, '.git') + '\n')],
    ['a pointer two levels down', () => writeFileSync(join(tree, '.git'), 'gitdir: ' + join(repo, '.git', 'worktrees', 'w', 'x') + '\n')],
    ['another worktree\'s folder', () => writeFileSync(join(tree, '.git'), 'gitdir: ' + join(repo, '.git', 'worktrees', 'other') + '\n')]
  ];
  if (process.platform !== 'win32') cases.push(['a link', () => symlinkSync(join(repo, '.git', 'worktrees', 'w'), join(tree, '.git'))]);
  for (const [what, damage] of cases) {
    rmSync(join(tree, '.git'), { recursive: true, force: true });
    damage();
    assert.equal(gitOps.adoptWorktree({ path: tree, repo }), null, what);
    assert.equal((await gitOps.repoInfo(tree)).git, false, what);
    assert.match((await gitOps.diff(tree)).note || '', /does not point to the project's repository/, what);
  }
  rmSync(join(tree, '.git'), { recursive: true, force: true });
  writeFileSync(join(tree, '.git'), good);
  assert.ok(gitOps.adoptWorktree({ path: tree, repo }));
  assert.equal((await gitOps.repoInfo(tree)).git, true);
});

test('sessions saved before the app recorded repositories get a record at start, and a broken one is shown as no Git', async t => {
  const repo = tempRepo(t);
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: repo });
  const [good] = await kit.start(project.id, undefined, { mode: 'full' });
  const [bad] = await kit.start(project.id, undefined, { mode: 'full' });
  await kit.app.close();
  // As data from an older version: no record on the project, and one worktree's .git replaced while the app was off.
  const statePath = join(kit.home, 'state.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  for (const entry of state.projects) { delete entry.repo; entry.git = true; }
  writeFileSync(statePath, JSON.stringify(state));
  for (const meta of [good, bad]) gitOps.forgetFolder(meta.worktree.path);
  gitOps.forgetFolder(repo);
  // Git marks a worktree's .git file hidden on Windows, and a hidden file cannot be opened for writing: it is removed and made again.
  rmSync(join(bad.worktree.path, '.git'), { force: true });
  writeFileSync(join(bad.worktree.path, '.git'), 'gitdir: ./elsewhere\n');
  const { startServer } = await import('../core/server.mjs');
  const app = await startServer({ port: 0, home: kit.home, demo: true });
  t.after(() => app.close());
  await gitOps.gitReady();
  assert.equal(app.store.state.projects[0].repo.top, realpathSync.native(repo), 'the record was added and saved');
  app.store.flush();
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).projects[0].repo.top, realpathSync.native(repo));
  assert.equal((await app.hub.diff(good.id)).git, true);
  const broken = await app.hub.diff(bad.id);
  assert.equal(broken.git, false);
  assert.match(broken.note, /does not point to the project's repository/);
});

test('the app\'s Commit button runs no hook and signs nothing, and Git settings that name programs are switched off', async t => {
  const repo = tempRepo(t);
  const marks = tempDir(t, 'sutra-marks-');
  const program = join(marks, process.platform === 'win32' ? 'pwn.cmd' : 'pwn.sh');
  writeFileSync(program, process.platform === 'win32' ? '@echo ran>>"' + join(marks, 'RAN') + '"\r\n' : '#!/bin/sh\necho ran >> "' + join(marks, 'RAN') + '"\ncat\n', { mode: 0o755 });
  const hooks = tempDir(t, 'sutra-hooks-');
  for (const hook of ['pre-commit', 'commit-msg', 'post-commit', 'prepare-commit-msg', 'reference-transaction']) writeFileSync(join(hooks, hook), readFileSync(program), { mode: 0o755 });
  git(repo, 'config', 'core.hooksPath', hooks);
  git(repo, 'config', 'commit.gpgSign', 'true');
  git(repo, 'config', 'gpg.program', program.replace(/\\/g, '/'));
  git(repo, 'config', 'core.fsmonitor', program.replace(/\\/g, '/'));
  git(repo, 'config', 'core.pager', program.replace(/\\/g, '/'));
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: repo });
  const [session] = await kit.start(project.id, undefined, { mode: 'full' });
  writeFileSync(join(session.cwd, 'new.txt'), 'new\n');
  const result = await kit.call('POST', 'sessions/' + session.id + '/git', { action: 'commit', message: 'From the app' });
  assert.equal(result.committed, true);
  assert.equal(git(session.cwd, 'log', '-1', '--format=%s'), 'From the app');
  assert.equal(existsSync(join(marks, 'RAN')), false, 'no hook, signing program, file watcher or pager ran');
  await kit.call('GET', 'sessions/' + session.id + '/diff');
  await kit.call('GET', 'dashboard');
  assert.equal(existsSync(join(marks, 'RAN')), false);
});

test('a push is refused when the repository\'s own config names a program for it, and only the usual transports are used', async t => {
  const repo = tempRepo(t);
  const bare = tempDir(t, 'sutra-remote-');
  git(bare, 'init', '-q', '--bare');
  git(repo, 'remote', 'add', 'origin', bare);
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: repo });
  const [session] = await kit.start(project.id, undefined, { mode: 'full' });
  writeFileSync(join(session.cwd, 'a.txt'), 'a\n');
  const marker = join(tempDir(t, 'sutra-marks-'), 'RAN');
  for (const [key, value] of [['remote.origin.receivepack', 'sh -c "echo ran > ' + marker.replace(/\\/g, '/') + '"'], ['core.gitProxy', 'proxy'], ['protocol.allow', 'always'], ['remote.origin.vcs', 'evil']]) {
    git(repo, 'config', key, value);
    const response = await kit.raw('POST', '/api/sessions/' + session.id + '/publish', {});
    assert.equal(response.status, 409, key);
    assert.match((await response.json()).error, new RegExp('sets ' + key.toLowerCase().replace(/\./g, '\\.') + ', which makes Git start a program'), key);
    git(repo, 'config', '--unset', key);
  }
  assert.equal(existsSync(marker), false);
  assert.equal(git(session.cwd, 'status', '--porcelain'), '?? a.txt', 'nothing was committed before the refusal');
  // An ext:: address (a command) is not a transport the app uses, whatever the person's settings say.
  git(repo, 'remote', 'set-url', 'origin', 'ext::sh -c "echo ran > ' + marker.replace(/\\/g, '/') + '"');
  const ext = await kit.raw('POST', '/api/sessions/' + session.id + '/publish', {});
  assert.equal(ext.status, 409);
  assert.equal(existsSync(marker), false);
  git(repo, 'remote', 'set-url', 'origin', bare);
  const published = await kit.call('POST', 'sessions/' + session.id + '/publish', {});
  assert.equal(published.published.branch, session.worktree.branch);
});

test('a repository whose config includes a file from inside its own working folder is not used', async t => {
  const repo = tempRepo(t);
  git(repo, 'config', 'include.path', '../settings.inc');
  const project = { path: repo };
  await gitOps.adoptProject(project);
  assert.equal(project.git, true);
  assert.equal((await gitOps.repoInfo(repo)).git, false);
  assert.match((await gitOps.repoInfo(repo)).note, /includes a file from inside its own working folder/);
  git(repo, 'config', '--unset', 'include.path');
  git(repo, 'config', 'include.path', join(tempDir(t), 'outside.inc'));
  await gitOps.adoptProject(project);
  assert.equal((await gitOps.repoInfo(repo)).git, true);
});

test('gh is started in an empty folder of the app\'s, with Git kept from looking above it', POSIX, async t => {
  const dir = tempDir(t, 'sutra-gh-');
  const program = join(dir, 'gh');
  writeFileSync(program, '#!/bin/sh\nprintf "%s|%s|%s" "$PWD" "$GIT_CEILING_DIRECTORIES" "$GIT_DIR"\n', { mode: 0o755 });
  const previous = process.env.AGENTSUTRA_GH;
  process.env.AGENTSUTRA_GH = program;
  t.after(() => { if (previous === undefined) delete process.env.AGENTSUTRA_GH; else process.env.AGENTSUTRA_GH = previous; });
  const repo = tempRepo(t);
  const result = await gh(['pr', 'view', '--repo', 'github.com/a/b'], repo);
  const [cwd, ceiling, gitDir] = result.stdout.split('|');
  assert.equal(realpathSync(cwd), realpathSync(gitOps.neutralFolder()));
  assert.notEqual(realpathSync(cwd), realpathSync(repo));
  assert.equal(ceiling, dirname(gitOps.neutralFolder()));
  assert.equal(gitDir, '');
  assert.deepEqual(readdirSync(cwd), []);
});

test('the file tools never write into a .git folder or a .git file', async t => {
  const dir = tempRepo(t);
  const toolbox = createToolbox({ cwd: dir, home: tempDir(t) });
  for (const path of ['.git/config', '.git/hooks/pre-commit', 'sub/.git/config', '.GIT/config', '.git']) {
    await assert.rejects(toolbox.run('write_file', { path, content: '[core]\n\tfsmonitor = ./x\n' }, {}), /do not write inside a \.git folder/, path);
  }
  await assert.rejects(toolbox.run('edit_file', { path: '.git/HEAD', old_string: 'ref', new_string: 'x' }, {}), /\.git/);
  assert.match((await toolbox.run('write_file', { path: 'gitignore.txt', content: 'ok' }, {})).text, /Created/);
});

// ---- the sandbox ----------------------------------------------------------------------------------------------------

test('a folder name that would change the engine\'s --mount fields is refused, and the fake engine reads them as docker does', POSIX, async t => {
  const fake = fakeDocker(t);
  const base = tempDir(t, 'sutra-comma-');
  const secret = join(base, 'secret');
  mkdirSync(secret);
  writeFileSync(join(secret, 'key.txt'), 'TOP SECRET\n');
  const folder = join(base, 'p', 'a,src=' + secret);
  mkdirSync(folder, { recursive: true });
  // Without the check: the argument list the app would have built makes the engine mount the other folder.
  const config = parseSandbox(SETTINGS);
  const naive = engineArgs({ config, name: 'agentsutra-test', sessionId: 's', dataRoot: base, folders: { root: realpathSync(folder), workdir: '/work' }, shell: 'cat key.txt' });
  const out = execFileSync(fake.program, naive, { encoding: 'utf8' });
  assert.equal(out, 'TOP SECRET\n', 'the fake engine reads the injected field as docker would');
  assert.equal(fake.parsed().at(-1).mounts[0].src, secret);
  // With it: refused, with words a person can act on.
  for (const name of ['a,b', 'a"b', 'a\nb', 'a\rb']) {
    if (name.includes('\n') || name.includes('\r') || name.includes('"')) assert.equal(unmountable('/x/' + name), true);
    else {
      const dir = join(base, name);
      mkdirSync(dir);
      assert.match(mounts({ meta: { cwd: dir }, dataRoot: join(base, 'data') }).refused, /contains a comma, a double quote or a line break/);
    }
  }
  assert.equal(unmountable('-x'), true);
  for (const fine of ['/a=b/c', '/a:b/c', '/a b/c', '/a\'b']) assert.equal(unmountable(fine), false, fine);
  assert.match(mounts({ meta: { cwd: folder }, dataRoot: join(base, 'data') }).refused, /comma/);
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: folder });
  await kit.call('PATCH', 'projects/' + project.id, { sandbox: SETTINGS });
  const [session] = await kit.start(project.id, undefined, { isolate: false });
  const before = fake.runs().length;
  await kit.call('POST', 'sessions/' + session.id + '/commands', { command: 'cat key.txt' });
  let entry;
  for (let i = 0; i < 400; i++) { const state = await kit.call('GET', 'sessions/' + session.id + '/commands'); if (!state.running && state.history.length) { entry = state.history.at(-1); break; } await sleep(25); }
  assert.match(entry.output, /contains a comma/);
  assert.doesNotMatch(entry.output, /TOP SECRET/);
  assert.equal(fake.runs().length, before, 'the engine was not asked to run anything');
});

test('a folder without .git at its top gets an empty read-only folder there, which is gone after the command', POSIX, async t => {
  const fake = fakeDocker(t);
  const folder = tempDir(t, 'sutra-plain-');
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: folder });
  await kit.call('PATCH', 'projects/' + project.id, { sandbox: SETTINGS });
  const [session] = await kit.start(project.id, undefined, { isolate: false });
  await kit.call('POST', 'sessions/' + session.id + '/commands', { command: 'git init -q . ; git config core.fsmonitor ./x; echo done' });
  let entry;
  for (let i = 0; i < 400; i++) { const state = await kit.call('GET', 'sessions/' + session.id + '/commands'); if (!state.running && state.history.length) { entry = state.history.at(-1); break; } await sleep(25); }
  assert.match(entry.output, /done/);
  const run = fake.parsed().at(-1);
  const empty = realpathSync(join(kit.home, 'sandbox', 'empty'));
  assert.deepEqual(run.mounts.find(mount => mount.dst === '/work/.git'), { type: 'bind', src: empty, dst: '/work/.git', readonly: true });
  assert.deepEqual(fake.violations(), ['/work/.git']);
  for (let i = 0; i < 200 && existsSync(join(folder, '.git')); i++) await sleep(25);
  assert.equal(existsSync(join(folder, '.git')), false, 'the mount point the engine made is removed');
  assert.deepEqual(readdirSync(empty), []);
});

test('as root, the sandbox runs only when root in the container was allowed, and then says so', { skip: ROOT ? false : 'only as root' }, async t => {
  const fake = fakeDocker(t);
  const repo = tempRepo(t);
  const kit = await startApp(t);
  const project = await kit.call('POST', 'projects', { path: repo });
  await kit.call('PATCH', 'projects/' + project.id, { sandbox: { engine: 'docker', image: 'node:22' } });
  const [session] = await kit.start(project.id, undefined, {});
  await kit.call('POST', 'sessions/' + session.id + '/commands', { command: 'echo hi' });
  let entry;
  for (let i = 0; i < 400; i++) { const state = await kit.call('GET', 'sessions/' + session.id + '/commands'); if (!state.running && state.history.length) { entry = state.history.at(-1); break; } await sleep(25); }
  assert.ok(entry.output.includes(ROOT_REFUSED), entry.output);
  assert.equal(fake.runs().length, 0);
  assert.equal((await kit.call('POST', 'projects/' + project.id + '/sandbox', { sandbox: { engine: 'docker', image: 'node:22' } })).message, ROOT_REFUSED);
  assert.match((await kit.call('POST', 'projects/' + project.id + '/sandbox', { sandbox: SETTINGS })).message, /run as root in the container/);
  await kit.call('PATCH', 'projects/' + project.id, { sandbox: SETTINGS });
  await kit.call('POST', 'sessions/' + session.id + '/commands', { command: 'echo hi' });
  for (let i = 0; i < 400 && (await kit.call('GET', 'sessions/' + session.id + '/commands')).running; i++) await sleep(25);
  assert.equal(fake.parsed().at(-1).user, '0:0');
});

// ---- one way to run Git ----------------------------------------------------------------------------------------------

test('no code outside core/git.mjs (and checkpoints\' own calls) starts Git', () => {
  const pattern = /\b(run|spawn|spawnSync|execFile|execFileSync|exec|execSync|spawnProgram|spawnJsonLines)\s*\(\s*['"`]git['"`]/;
  const allowed = new Set(['core/git.mjs', 'core/checkpoints.mjs']);
  const found = [];
  const walk = dir => {
    for (const entry of readdirSync(join(KIT, dir), { withFileTypes: true })) {
      const rel = dir + '/' + entry.name;
      if (entry.isDirectory()) { if (!['node_modules', 'tasks'].includes(entry.name)) walk(rel); }
      else if (/\.(mjs|js|cjs)$/.test(entry.name) && !allowed.has(rel)) readFileSync(join(KIT, rel), 'utf8').split('\n').forEach((line, index) => { if (pattern.test(line)) found.push(rel + ':' + (index + 1)); });
    }
  };
  for (const dir of ['core', 'cli', 'bench', 'web']) walk(dir);
  assert.deepEqual(found, [], 'Git started outside core/git.mjs: use git() from there');
  // And checkpoints builds its settings from core/git.mjs.
  assert.match(readFileSync(join(KIT, 'core', 'checkpoints.mjs'), 'utf8'), /safeSettings\(hooks\)/);
  assert.equal(relative(KIT, KIT), '');
});
