// The team lead's MCP server: `node agentsutra.mjs team-mcp`. The app starts it for the lead of a team, and only
// for the lead (see core/team.mjs). It speaks MCP over stdio and turns each tool call into one request to the app
// over loopback, carrying the team's capability. It holds nothing else: no launch token, no key, no settings.
//
//   AGENTSUTRA_TEAM_URL   http://127.0.0.1:<port> of the running app (loopback only)
//   AGENTSUTRA_TEAM_ID    the team
//   AGENTSUTRA_TEAM_KEY   the capability, which opens /api/team-mcp/<team>/... and nothing else
import { request as httpRequest } from 'node:http';
import { createInterface } from 'node:readline';
import { VERSION } from '../core/util.mjs';

const ids = { type: 'array', items: { type: 'string' } };
export const TOOLS = [
  { name: 'start_worker',
    description: 'Start a worker: a separate agent session in its own Git worktree, started from the same commit as your folder. It does not see your folder, your conversation or other workers, so give it a self-contained prompt: the goal, the files involved, and what "done" means. Use `after` to start it once the named workers have finished, with their changes applied to its folder. The person chose which agents may be used and how many workers may run; the tool says when a limit is reached. Returns the worker\'s id.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['title', 'prompt'], properties: {
      title: { type: 'string', description: 'A short name for the worker, shown to the person.' },
      prompt: { type: 'string', description: 'The complete task for the worker.' },
      agent: { type: 'string', description: 'Which agent runs the worker, by id. Optional: one the person allowed; the default is your own agent if allowed.' },
      after: { ...ids, description: 'Worker ids that must finish first. Their changes are applied to this worker\'s folder, in this order.' } } } },
  { name: 'list_workers',
    description: 'List this team\'s workers: id, title, agent, state (waiting_to_start, working, needs_person, finished, failed, stopped) and the number of files changed.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} } },
  { name: 'read_worker',
    description: 'Read one worker: its state, its last message (cut to a few thousand characters), the files it changed with line counts, and the result of the project\'s check if there is one. Paths are relative to the worker\'s folder.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } } },
  { name: 'message_worker',
    description: 'Send a follow-up message to a worker that has finished its turn (finished, failed or stopped). Refused while it is working.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'text'], properties: { id: { type: 'string' }, text: { type: 'string' } } } },
  { name: 'wait',
    description: 'Wait until any of the named workers (all workers if none are named) changes state, or until the time runs out (at most 100 seconds). Use this instead of calling list_workers in a loop.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { ids, seconds: { type: 'number', description: 'How long to wait, at most 100.' } } } },
  { name: 'stop_worker',
    description: 'Stop a worker. A worker waiting to start is never started; a working one stops its current turn and keeps its changes.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } } }
];
const PREFACE = 'You lead this team, and you can only read and propose: you cannot merge, commit to the project, publish or pick a result. The person reviews each worker and decides.';

function target() {
  const raw = process.env.AGENTSUTRA_TEAM_URL || '', team = process.env.AGENTSUTRA_TEAM_ID || '', key = process.env.AGENTSUTRA_TEAM_KEY || '';
  delete process.env.AGENTSUTRA_TEAM_KEY;
  let url;
  try { url = new URL(raw); } catch { /* checked below */ }
  // The capability goes only to the app on this computer.
  if (!url || url.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || !/^t_[a-f0-9]{12}$/.test(team) || !key) return null;
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) || 80, team, key };
}

function post(app, action, body, timeoutMs) {
  return new Promise(resolve => {
    const data = JSON.stringify(body ?? {});
    const req = httpRequest({ host: app.host, port: app.port, path: '/api/team-mcp/' + app.team + '/' + action, method: 'POST',
      headers: { host: (app.host.includes(':') ? '[' + app.host + ']' : app.host) + ':' + app.port, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), authorization: 'Bearer ' + app.key } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not JSON */ }
        resolve(response.statusCode === 200 ? { ok: true, value: json } : { ok: false, text: json?.error || 'AgentSutra answered ' + response.statusCode + '.' });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timed out')));
    req.on('error', error => resolve({ ok: false, text: 'Could not reach AgentSutra: ' + error.message + '. Is it still running?' }));
    req.end(data);
  });
}

export async function main() {
  const app = target();
  const out = message => process.stdout.write(JSON.stringify(message) + '\n');
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    const { id, method, params } = message || {};
    if (id === undefined) continue;   // notifications need no answer
    const reply = result => out({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') {
      reply({ protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: 'agentsutra-team', version: VERSION }, instructions: PREFACE });
    } else if (method === 'ping') reply({});
    else if (method === 'tools/list') reply({ tools: TOOLS });
    else if (method === 'tools/call') {
      const tool = TOOLS.find(entry => entry.name === params?.name);
      if (!tool) { reply({ content: [{ type: 'text', text: 'Unknown tool.' }], isError: true }); continue; }
      if (!app) { reply({ content: [{ type: 'text', text: 'This team tool was started without a valid team. Ask the person to start the team again from AgentSutra.' }], isError: true }); continue; }
      const seconds = typeof params.arguments?.seconds === 'number' ? Math.min(Math.max(params.arguments.seconds, 0), 100) : 30;
      // Answer each call when it is done, so a long wait does not hold up the others.
      post(app, tool.name, params.arguments ?? {}, (tool.name === 'wait' ? seconds + 30 : 150) * 1000).then(result =>
        reply(result.ok ? { content: [{ type: 'text', text: JSON.stringify(result.value, null, 2) }] } : { content: [{ type: 'text', text: result.text }], isError: true }));
    } else out({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }
}
