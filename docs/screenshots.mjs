// Rebuild the README screenshots with the offline demo agent.
// Needs Playwright with Chromium available: node docs/screenshots.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const { startServer } = await import('../core/server.mjs');
const here = fileURLToPath(new URL('.', import.meta.url));
const demoAgent = fileURLToPath(new URL('../examples/demo-agent.mjs', import.meta.url));

const scratch = mkdtempSync(join(tmpdir(), 'sutra-shots-'));
const repo = join(scratch, 'storefront');
mkdirSync(repo);
const git = (...args) => execFileSync('git', ['-c', 'user.name=Demo', '-c', 'user.email=demo@example.invalid', ...args], { cwd: repo });
git('init', '-q', '-b', 'main');
writeFileSync(join(repo, 'README.md'), '# Storefront\n\nA demo project.\n');
git('add', '.');
git('commit', '-qm', 'Initial commit');

const app = await startServer({ port: 0, home: join(scratch, 'home'), demo: true });
const api = async (method, path, body) => (await fetch('http://127.0.0.1:' + app.port + '/api/' + path, {
  method, headers: { cookie: 'agentsutra_session=' + app.token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined
})).json();
const project = await api('POST', 'projects', { path: repo });
// Three copies of the demo agent stand in for three different agents in the comparison.
await api('PUT', 'settings', { theme: 'dark', defaultProvider: 'demo', agents: Object.fromEntries(['claude', 'codex', 'gemini', 'opencode', 'goose', 'hermes', 'sutra'].map(id => [id, { enabled: false }])),
  customAgents: ['Demo two', 'Demo three'].map(label => ({ label, command: process.execPath, args: [demoAgent, 'acp'] })) });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1360, height: 850 }, deviceScaleFactor: 2, colorScheme: 'dark' });
const root = app.url.split('?')[0];
await page.goto(app.url);
await page.waitForSelector('.shell');

const { sessions: [single] } = await api('POST', 'sessions', { projectId: project.id, agents: [{ provider: 'demo' }], mode: 'ask', isolate: true, prompt: 'Add a changelog entry for the new checkout flow' });
await page.goto(root + '#/s/' + single.id);
await page.waitForSelector('.permission');
await page.click('.permission .btn-primary');
await page.waitForFunction(() => !document.querySelector('.session-head .dot-running, .session-head .dot-waiting'), null, { timeout: 30000 });
if (!(await page.$('.changes'))) await page.click('.session-head >> text=Changes');
await page.waitForSelector('.changes table.diff');
await page.waitForTimeout(400);
await page.screenshot({ path: join(here, 'session.png') });

const { sessions } = await api('POST', 'sessions', { projectId: project.id, mode: 'auto-edit', isolate: true, prompt: 'Refactor the cart totals and add tests',
  agents: [{ provider: 'demo' }, { provider: 'x-demo-two' }, { provider: 'x-demo-three' }] });
await page.goto(root + '#/g/' + sessions[0].groupId);
await page.waitForFunction(() => document.querySelectorAll('.dot-idle').length >= 3, null, { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(800);
await page.screenshot({ path: join(here, 'compare.png') });

// One more session left waiting for approval, so the dashboard has something in every section.
await api('POST', 'sessions', { projectId: project.id, agents: [{ provider: 'demo' }], mode: 'ask', isolate: true, prompt: 'Update the shipping notes' });
for (let tries = 0; tries < 100; tries++) {
  const { counts } = await api('GET', 'dashboard');
  if (!counts.working && counts['needs-you']) break;
  await new Promise(resolve => setTimeout(resolve, 300));
}
await page.goto(root + '#/home');
await page.waitForSelector('.dash');
await page.waitForFunction(() => !/measuring/i.test(document.querySelector('.dash')?.textContent || ''), null, { timeout: 30000 }).catch(() => {});
await page.waitForTimeout(600);
await page.screenshot({ path: join(here, 'dashboard.png') });

// A few model connections. The keys are made up and stay in the throwaway data folder.
for (const [preset, model, key] of [['openrouter', 'anthropic/claude-sonnet-5.5', 'sk-or-demo-0000'], ['deepseek', 'deepseek-chat', 'sk-demo-0000'],
  ['moonshot', 'kimi-k2', null], ['ollama', 'qwen3-coder', null], ['cloudflare', '@cf/meta/llama-4-scout', null]]) {
  const connection = await api('POST', 'models', { preset, model });
  if (key) await api('PUT', 'models/' + connection.id + '/key', { key });
}
await page.goto(root + '#/models');
await page.waitForSelector('text=Memory and skills');
await page.waitForTimeout(500);
await page.screenshot({ path: join(here, 'models.png') });

await browser.close();
await app.close();
rmSync(scratch, { recursive: true, force: true });
console.log('Wrote docs/session.png, docs/compare.png, docs/dashboard.png and docs/models.png');
