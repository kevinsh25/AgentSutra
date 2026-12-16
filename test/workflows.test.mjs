// Plain-text checks on the workflow files that publish or sign things: they cannot be run here, so what can be
// read is read. They guard against the usual slips: an unpinned action, a secret printed, a workflow that starts itself.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = name => readFileSync(new URL('../.github/workflows/' + name, import.meta.url), 'utf8');
const manual = ['publish.yml', 'desktop-release.yml'];

test('every action is pinned to a major version', () => {
  for (const name of ['ci.yml', 'desktop.yml', ...manual])
    for (const [, action] of read(name).matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)) assert.match(action, /^[\w.-]+\/[\w.-]+@v\d+$/, name + ': ' + action);
});

test('the publishing workflows start by hand only and ask for a version', () => {
  for (const name of manual) {
    const text = read(name), on = /^on:\n((?:[ ]{2,}.*\n|\n)+)/m.exec(text)?.[1] ?? '';
    assert.match(on, /^ {2}workflow_dispatch:/m, name);
    assert.deepEqual([...on.matchAll(/^ {2}(\w+):/gm)].map(m => m[1]), ['workflow_dispatch'], name + ' has another trigger');
    assert.match(on, /version:\s*\n(?:.*\n)*?\s+required: true/, name + ' needs a version input');
  }
  assert.match(read('publish.yml'), /dry_run:[\s\S]*?default: true/, 'the publish workflow defaults to a dry run');
});

test('secrets are only ever handed to environment variables, never written into a command', () => {
  for (const name of ['ci.yml', 'desktop.yml', ...manual])
    for (const line of read(name).split('\n').filter(line => /secrets\./.test(line)))
      assert.match(line, /^\s+[A-Z][A-Z0-9_]*: \$\{\{ secrets\.[A-Z][A-Z0-9_]* \}\}$/, name + ': ' + line.trim());
  for (const name of manual) assert.doesNotMatch(read(name), /echo[^\n]*\$\{?(NPM_TOKEN|NODE_AUTH_TOKEN|CSC_KEY_PASSWORD|APPLE_APP_SPECIFIC_PASSWORD|WIN_CSC_KEY_PASSWORD)/, name);
});

test('least permissions: read by default, write or id-token only on the job that needs it', () => {
  for (const name of manual) assert.match(read(name), /^permissions:\n {2}contents: read\n/m, name);
  const publish = read('publish.yml');
  assert.match(publish, /id-token: write/);
  assert.match(publish, /npm publish --provenance --access public/);
  assert.match(publish, /NODE_AUTH_TOKEN: \$\{\{ secrets\.NPM_TOKEN \}\}/);
  assert.match(publish, /The secret NPM_TOKEN is not set/);
  assert.doesNotMatch(read('desktop-release.yml'), /id-token/);
  assert.match(read('desktop-release.yml'), /--draft/, 'the desktop release is a draft');
});

test('no step runs duplicate environment keys in one block', () => {
  for (const name of manual) {
    const blocks = read(name).split(/^\s+env:\n/m).slice(1);
    for (const block of blocks) {
      const keys = [];
      for (const line of block.split('\n')) { const m = /^ {10}([A-Z][A-Z0-9_]*):/.exec(line); if (!m) break; keys.push(m[1]); }
      assert.equal(new Set(keys).size, keys.length, name + ': ' + keys);
    }
  }
});

test('the desktop release refuses to build an unsigned macOS or Windows draft unless told to', () => {
  const text = read('desktop-release.yml');
  assert.match(text, /require_signed:\n(?:\s+.*\n)*?\s+default: true\n\s+type: boolean/, 'require_signed is a boolean that defaults to true');
  const step = /- name: Require the signing certificate\n([\s\S]*?)\n      - run: npm ci/.exec(text)?.[1] ?? '';
  assert.match(step, /if: inputs\.require_signed && runner\.os != 'Linux'/);
  assert.match(step, /CSC_LINK: \$\{\{ secrets\.CSC_LINK \}\}/);
  assert.match(step, /WIN_CSC_LINK: \$\{\{ secrets\.WIN_CSC_LINK \}\}/);
  assert.match(step, /\[ "\$RUNNER_OS" = "macOS" \] && \[ -z "\$CSC_LINK" \]/);
  assert.match(step, /\[ "\$RUNNER_OS" = "Windows" \] && \[ -z "\$WIN_CSC_LINK" \]/);
  assert.equal((step.match(/::error::/g) || []).length, 2);
  assert.equal((step.match(/exit 1/g) || []).length, 2);
  assert.ok(text.indexOf('- name: Require the signing certificate') < text.indexOf('- run: npm ci'), 'it runs before the install and the build');
});
