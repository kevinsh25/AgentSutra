import { createSecrets, credentialValues, redact } from './secrets.mjs';
import { clip, slug } from './util.mjs';

// A session as a Markdown file. Everything that came from a person, an agent or a tool goes into a code fence
// or an inline code span that is longer than any run of backticks inside it, so it cannot break out of its place.
// The saved API keys and the variables the model settings read keys from are removed from the whole file.
const OUTPUT_PER_TOOL = 6000;
const VERB = { bash: 'Run', read: 'Read', edit: 'Edit', search: 'Search', web: 'Web', mcp: 'MCP', task: 'Subagent', other: 'Tool' };

export const savedKeys = store => credentialValues(store.state.settings, createSecrets(store.root));

const clean = value => String(value ?? '').replace(/\r\n?/g, '\n').replace(/\0/g, '');
const ticks = text => (text.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0);

export function fence(value, info = 'text') {
  const text = clean(value).replace(/\n+$/, '');
  const bar = '`'.repeat(Math.max(3, ticks(text) + 1));
  return bar + info + '\n' + text + '\n' + bar;
}
export function inline(value) {
  const text = clean(value).replace(/\s*\n\s*/g, ' ').trim() || ' ';
  const bar = '`'.repeat(ticks(text) + 1);
  return bar + (text.startsWith('`') || text.endsWith('`') ? ' ' + text + ' ' : text) + bar;
}
// Plain words in a heading or a list: the characters Markdown reads specially are escaped.
export const plain = value => clean(value).replace(/\s*\n\s*/g, ' ').trim().replace(/[\\`*_{}[\]<>|#~]/g, '\\$&').replace(/^(\d+)\./, '$1\\.');

const iso = ts => ts ? new Date(ts).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '';
const size = bytes => bytes < 1024 ? bytes + ' B' : bytes < 1048576 ? Math.round(bytes / 1024) + ' KB' : (bytes / 1048576).toFixed(1) + ' MB';
const count = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(n < 10000 ? 1 : 0) + 'k' : String(n || 0);

// Every string is redacted as it is, before it is escaped or clipped: escaping would change a key containing
// "_" or "~", and a clip could cut one in two. The pass over the whole text at the end stays as a last net.
// Deeper than any real record: a tool input nested thousands of levels would otherwise overflow the stack and fail the export.
const SCRUB_DEPTH = 64;
const scrub = (value, keys, depth = 0) => typeof value === 'string' ? redact(value, ...keys)
  : value && typeof value === 'object' && depth >= SCRUB_DEPTH ? '[nested too deeply]'
  : Array.isArray(value) ? value.map(entry => scrub(entry, keys, depth + 1))
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, scrub(entry, keys, depth + 1)])) : value;

export function exportMarkdown({ session: rawSession, items: rawItems, project: rawProject, agent: rawAgent, keys = [], thinking = false, output = false }) {
  const [session, items, project, agent] = scrub([rawSession, rawItems, rawProject, rawAgent], keys);
  const out = [];
  const model = session.activeModel || session.model || 'default';
  out.push('# ' + plain(session.title || 'Session'), '');
  out.push('- Project: ' + plain(project?.name || 'unknown'));
  out.push('- Agent: ' + plain(agent || session.provider));
  out.push('- Model: ' + plain(model));
  out.push('- Mode: ' + plain(session.mode));
  out.push('- Started: ' + iso(session.createdAt) + ' · Last activity: ' + iso(session.updatedAt));
  if (session.worktree?.branch) out.push('- Branch: ' + plain(session.worktree.branch));
  out.push('');
  for (const item of items) {
    switch (item.type) {
      case 'user':
        out.push('## You' + (item.ts ? ' · ' + iso(item.ts) : '') + (item.dropped ? ' · not sent' : ''), '', fence(item.text), '');
        for (const file of item.attachments || []) out.push('- Attached: ' + inline(file.name) + ' (' + (file.kind === 'image' ? 'image' : 'text') + ', ' + size(file.size) + ')');
        if (item.attachments?.length) out.push('');
        break;
      case 'assistant':
        if (item.text) out.push('## Agent', '', fence(item.text, 'markdown'), '');
        break;
      case 'thinking':
        if (thinking && item.text) out.push('**Thinking**', '', fence(item.text), '');
        break;
      case 'tool': {
        const title = String(item.title || item.name || 'tool').split('\n')[0];
        out.push('- ' + (VERB[item.kind] || 'Tool') + ' ' + inline(clip(title, 300)) + ' — ' + plain(item.status || 'unknown'));
        if (output && item.output) out.push('', fence(clip(item.output, OUTPUT_PER_TOOL)), '');
        break;
      }
      case 'permission': {
        const decision = { allowed: item.always ? 'always allowed' : 'allowed', denied: 'declined', cancelled: 'cancelled', pending: 'no answer yet' }[item.status] || item.status;
        out.push('- Approval for ' + inline(clip(String(item.title || item.toolName || 'an action').split('\n')[0], 300)) + ' — ' + decision);
        if (item.answers) out.push('  - Answers: ' + inline(Object.values(item.answers).join('; ')));
        if (item.kind === 'plan' && item.plan) out.push('', '**Plan proposed**', '', fence(item.plan, 'markdown'), '');
        break;
      }
      case 'plan':
        out.push('', '**Plan**', '');
        for (const entry of item.entries || []) out.push('- [' + (entry.status === 'completed' ? 'x' : ' ') + '] ' + plain(entry.text));
        out.push('');
        break;
      case 'error': out.push('', '**Error**', '', fence(item.text), ''); break;
      case 'info': out.push('', '*' + plain(item.text) + '*', ''); break;
      default: break;
    }
  }
  const usage = session.usage;
  if (usage?.turns > 0) {
    out.push('', '---', '', 'Usage: ' + count(usage.inputTokens) + ' tokens in, ' + count(usage.outputTokens) + ' out' +
      (usage.costUsd ? ', $' + usage.costUsd.toFixed(usage.costUsd < 1 ? 3 : 2) : '') + ', ' + usage.turns + (usage.turns === 1 ? ' turn' : ' turns') + '.');
  }
  // Tidy runs of blank lines left by the pieces above.
  const text = out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  return redact(text, ...keys);
}

export const exportName = session => 'agentsutra-' + slug(session.title || 'session', 40) + '.md';
