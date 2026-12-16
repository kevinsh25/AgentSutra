import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertOwnGitdir, git as gitIn, gitReady } from './git.mjs';
import { HttpError, slug } from './util.mjs';

export const MAX_PATCH_BYTES = 20 * 1024 * 1024;

// Before a patch is made from a worktree, its `.git` must still point where it pointed when the app recorded the worktree.
// Git would not read another one (core/git.mjs names the repository on every call), but a changed `.git` is refused.
export { assertOwnGitdir };

// Everything a worktree changed since `base`, as one patch that applies to a fresh checkout of `base`:
// commits, uncommitted edits, deletions, binary files and new files that are not ignored.
// The files are staged into a private index, so the session's own index and files are never touched.
export async function snapshotPatch(tree, base, repo) {
  await gitReady();
  if (repo) assertOwnGitdir(repo, tree);
  const dir = await mkdtemp(join(tmpdir(), 'sutra-index-'));
  const env = { GIT_INDEX_FILE: join(dir, 'index') };
  // The person's own Git settings must not change the patch: a different prefix or a text
  // conversion filter would make it apply to the wrong place or carry different content.
  const pinned = ['-c', 'core.quotepath=off', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.submodule=short'];
  const git = (args, options) => gitIn(tree, [...pinned, ...args], { env, ...options });
  try {
    for (const args of [['read-tree', 'HEAD'], ['add', '-A']]) {
      const step = await git(args, { timeout: 120000 });
      if (step.code !== 0) throw new HttpError(409, 'Git could not read the changes in this session: ' + (step.stderr.trim().split('\n')[0] || 'unknown error') + '.');
    }
    const diff = ['diff', '--cached', '--binary', '--full-index', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', base];
    // A folder with its own .git is recorded as a link to a commit, not as files, so a patch would silently leave it out.
    const raw = await git([...diff, '--raw', '-z'], { timeout: 120000 });
    const nested = raw.code === 0 && raw.stdout.split('\0').some(field => /^:\d{6} 160000 /.test(field));
    if (nested) throw new HttpError(409, 'This session contains a folder that is a Git repository of its own, which a patch cannot carry. Remove that folder\'s .git folder, or the folder, then try again.');
    const [patch, numstat] = await Promise.all([
      git(diff, { binary: true, maxBuffer: MAX_PATCH_BYTES + 1, timeout: 120000 }),
      git([...diff, '--numstat'], { timeout: 120000 })
    ]);
    if (patch.truncated || patch.stdout.length > MAX_PATCH_BYTES) throw new HttpError(413, 'The changes in this session are larger than 20 MB, which is too big to hand over as one patch.');
    if (patch.code !== 0) throw new HttpError(409, 'Git could not build the patch: ' + (patch.stderr.trim().split('\n')[0] || 'unknown error') + '.');
    let files = 0, additions = 0, deletions = 0;
    for (const line of numstat.stdout.split('\n')) {
      const match = /^(\d+|-)\t(\d+|-)\t/.exec(line);
      if (!match) continue;
      files++;
      if (match[1] !== '-') { additions += +match[1]; deletions += +match[2]; }
    }
    return { bytes: patch.stdout, files, additions, deletions };
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// An ASCII file name from the title and id, safe in a header and on every file system.
export const patchName = meta => slug(meta.title, 40) + '-' + String(meta.id).replace(/[^A-Za-z0-9_-]/g, '') + '.patch';

// Put a patch onto a checkout without staging it, so it shows up as uncommitted work.
export async function applyPatch(tree, bytes) {
  const result = await gitIn(tree, ['apply', '--binary', '--whitespace=nowarn', '-'], { input: bytes, timeout: 120000, maxBuffer: 1024 * 1024 });
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || 'git apply failed').toString().trim().split('\n').slice(-3).join(' '));
}
