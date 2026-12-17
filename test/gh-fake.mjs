// A stand-in for `gh` that answers from a scenario file and writes down how it was called. No network, no account.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, git, tempDir } from './helpers.mjs';

export function fakeGh(t) {
  const dir = tempDir(t, 'sutra-gh-');
  const script = join(dir, 'gh.cjs');
  writeFileSync(script, `
const fs = require('fs'), path = require('path');
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify(args) + '\\n');
const scenario = JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8'));
if (scenario.mode === 'auth') { process.stderr.write('To get started with GitHub CLI, please run:  gh auth login\\n'); process.exit(4); }
if (scenario.mode === 'broken') { process.stdout.write('not json'); process.exit(0); }
// The fields the real gh offers for "issue list --json". It refuses any other, as the real one does, so a request for a field that does not exist
// (authorAssociation, for one) fails here as it does for a person.
const ISSUE_FIELDS = new Set(['assignees', 'author', 'body', 'closed', 'closedAt', 'comments', 'createdAt', 'id', 'isPinned', 'labels', 'milestone', 'number', 'projectCards', 'projectItems', 'reactionGroups', 'state', 'stateReason', 'title', 'updatedAt', 'url']);
const json = args.indexOf('--json');
if (args[0] === 'issue' && json >= 0) {
  const unknown = String(args[json + 1] || '').split(',').filter(field => !ISSUE_FIELDS.has(field));
  if (unknown.length) { process.stderr.write('Unknown JSON field: ' + JSON.stringify(unknown[0]) + '\\n'); process.exit(1); }
}
// "gh api repos/<owner>/<repo>/issues?...": the REST shape, newest first, a page at a time. The scenario lists issues in the shape this file
// has always used (authorAssociation, author.login, url); they are served in the REST shape (author_association, user.login, html_url).
const issuesCall = args[0] === 'api' && /^repos\\/[^/]+\\/[^/]+\\/issues\\?/.exec(args[1] || '');
if (issuesCall) {
  const query = new URLSearchParams(args[1].split('?')[1]);
  const per = Math.min(100, Number(query.get('per_page') || 30)), page = Math.max(1, Number(query.get('page') || 1));
  const all = (scenario.issues || []).filter(issue => issue && typeof issue === 'object').slice().sort((a, b) => (Number(b.number) || 0) - (Number(a.number) || 0));
  const out = all.slice((page - 1) * per, page * per).map(issue => ({
    number: issue.number, title: issue.title, body: issue.body, user: issue.author === null ? null : issue.author ? { login: issue.author.login } : undefined,
    author_association: issue.authorAssociation, labels: issue.labels, html_url: issue.url, state: 'open', ...(issue.pullRequest ? { pull_request: { url: 'x' } } : {}) }));
  process.stdout.write(JSON.stringify(out));
}
else if (args[0] === 'issue' && args[1] === 'list') process.stdout.write(JSON.stringify(scenario.issues || []));
else if (args[0] === 'api' && /\\/check-runs/.test(args[1])) process.stdout.write(JSON.stringify({ total_count: (scenario.checks || []).length, check_runs: scenario.checks || [] }));
else if (args[0] === 'api') process.stdout.write(JSON.stringify({ default_branch: scenario.defaultBranch || 'main' }));
else { process.stderr.write('unknown command'); process.exit(2); }
`);
  const program = process.platform === 'win32' ? join(dir, 'gh.cmd') : join(dir, 'gh');
  if (process.platform === 'win32') writeFileSync(program, '@"' + process.execPath + '" "' + script + '" %*\r\n');
  else { writeFileSync(program, '#!' + process.execPath + '\nrequire(' + JSON.stringify(script) + ');\n'); chmodSync(program, 0o755); }
  const previous = process.env.AGENTSUTRA_GH;
  process.env.AGENTSUTRA_GH = program;
  cleanup(t, () => { if (previous === undefined) delete process.env.AGENTSUTRA_GH; else process.env.AGENTSUTRA_GH = previous; });
  const gh = {
    scenario: value => writeFileSync(join(dir, 'scenario.json'), JSON.stringify(value)),
    calls: () => existsSync(join(dir, 'calls.jsonl')) ? readFileSync(join(dir, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [],
    missing: () => { process.env.AGENTSUTRA_GH = join(dir, 'no-such-program'); }
  };
  gh.scenario({});
  return gh;
}

// A repository whose origin is on GitHub (nothing is ever fetched from it).
export const onGithub = (repo, slug = 'acme/widget') => { git(repo, 'remote', 'add', 'origin', 'https://github.com/' + slug + '.git'); return repo; };
