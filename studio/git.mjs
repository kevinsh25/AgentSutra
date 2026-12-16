import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { rmSync, writeFileSync } from 'node:fs';

export function git(cwd, argv, extra = {}) {
  // Do not inherit a caller's alternate Git index or staging directory.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) delete env[key];
  return execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'color.ui=false', ...argv], {
    cwd, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 30000, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, ...extra }
  });
}

export const revision = root => git(root, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
export function addTree(root, path, base) {
  git(root, ['worktree', 'add', '--detach', '--quiet', path, base]);
}

export function snapshot(path, base, state) {
  // A temporary intent-to-add index includes new files without staging anything
  // in the working tree or copying untracked file contents into Git's index.
  const index = join(state, 'index-' + randomUUID());
  const exec = args => git(path, args, { GIT_INDEX_FILE: index });
  try {
    exec(['read-tree', 'HEAD']);
    exec(['add', '--intent-to-add', '--all', '--', '.']);
    const flags = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames'];
    const raw = exec([...flags, '--numstat', '-z', base, '--']);
    const changes = raw.split('\0').filter(Boolean).map(line => {
      const [plus, minus, ...name] = line.split('\t');
      return { path: name.join('\t'), added: Number(plus) || 0, removed: Number(minus) || 0, binary: plus === '-' };
    });
    if (changes.length > 500) throw Error('Too many changes for a browser preview. Inspect the worktree locally.');
    if (changes.some(f => /(^|\/)(\.env($|\.)|id_(rsa|ed25519)$|[^/]*\.(key|pem|p12)$)/i.test(f.path))) {
      throw Error('A private-looking file changed. Inspect the worktree locally. No preview was saved.');
    }
    const patch = exec([...flags, '--binary', '--full-index', base, '--']);
    if (!Buffer.from(patch).toString('utf8').includes('\uFFFD')) return { changes, patch };
    throw Error('Non-UTF-8 content. Inspect the worktree locally.');
  } catch (e) {
    if (e.code || e.status != null) throw Error('Git could not capture the changes within the 2 MiB preview limit. Inspect the worktree.');
    throw e;
  } finally {
    for (const f of [index, index + '.lock']) rmSync(f, { force: true });
  }
}

export function seedDemo(root) {
  git(root, ['init', '--quiet']);
  git(root, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, 'price.mjs'), 'export function finalPrice(price, discount) {\n  return price - discount;\n}\n');
  writeFileSync(join(root, 'price.test.mjs'), [
    "import { finalPrice } from './price.mjs';",
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "test('regular discount', () => assert.equal(finalPrice(120, 20), 100));",
    "test('full discount', () => assert.equal(finalPrice(120, 120), 0));",
    "test('large discount', () => assert.equal(finalPrice(120, 200), 0));", ''
  ].join('\n'));
  git(root, ['add', 'price.mjs', 'price.test.mjs']);
  git(root, ['-c', 'user.name=AgentSutra Demo', '-c', 'user.email=demo@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Sample storefront']);
}
