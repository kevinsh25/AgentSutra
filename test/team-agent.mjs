// A scripted Agent Client Protocol agent for test/team.test.mjs. No model is involved. Its prompt carries a
// line `SCRIPT:{...}`; it starts the MCP servers it was given the way an agent does (command, arguments and the
// env entries from session/new), calls the team tools the script lists, and writes a report to `out`:
//   { mcp: [server names], env: { the environment it gave the team MCP program }, results: [...] }
// A step is { tool, args, as } (strings "$name" in args become the id saved under that name), or
// { until: ["$a", ...], states: [...] }, which calls wait and list_workers until those workers are in one of the states.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const out = message => process.stdout.write(JSON.stringify(message) + '\n');
const sessions = new Map();

function mcpClient(server) {
  const env = { ...process.env };
  for (const { name, value } of server.env || []) env[name] = value;
  const child = spawn(server.command, server.args || [], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  let next = 0;
  (async () => {
    for await (const line of createInterface({ input: child.stdout })) {
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  })();
  const request = (method, params) => new Promise(resolve => {
    const id = ++next;
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { env, request, close: () => child.kill(), pid: child.pid };
}

async function run(session, text) {
  const match = /SCRIPT:(\{.*\})\s*$/m.exec(text);
  if (!match) return 'No script.';
  const script = JSON.parse(match[1]);
  const team = session.mcpServers.find(server => server.name === 'agentsutra_team');
  const report = { mcp: session.mcpServers.map(server => server.name), results: [] };
  if (team && script.steps) {
    const client = mcpClient(team);
    report.env = client.env;
    const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'team-agent', version: '1' } });
    report.instructions = init.result?.instructions;
    report.tools = (await client.request('tools/list', {})).result.tools.map(tool => tool.name);
    const saved = {};
    const fill = value => typeof value === 'string' && value.startsWith('$') ? saved[value.slice(1)] : Array.isArray(value) ? value.map(fill)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, fill(entry)])) : value;
    const call = async (tool, args) => {
      const reply = await client.request('tools/call', { name: tool, arguments: fill(args || {}) });
      const body = reply.result?.content?.[0]?.text || '';
      let value; try { value = JSON.parse(body); } catch { /* an error text */ }
      return { tool, ok: !reply.result?.isError, text: body, value };
    };
    for (const step of script.steps) {
      if (step.until) {
        const ids = fill(step.until);
        let last;
        for (let round = 0; round < 100; round++) {
          last = await call('list_workers');
          const states = ids.map(id => last.value?.workers.find(worker => worker.id === id)?.state);
          if (states.every(state => step.states.includes(state))) break;
          await call('wait', { ids, seconds: 5 });
        }
        report.results.push({ until: ids, workers: last.value?.workers });
        continue;
      }
      const result = await call(step.tool, step.args);
      if (step.as && result.value?.id) saved[step.as] = result.value.id;
      report.results.push(result);
    }
    client.close();
  }
  if (script.out) writeFileSync(script.out, JSON.stringify(report, null, 2));
  return 'Script finished with ' + report.results.length + ' steps.';
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let message;
  try { message = JSON.parse(line); } catch { continue; }
  const { id, method, params = {} } = message;
  const reply = result => out({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') reply({ protocolVersion: 1, agentInfo: { name: 'team-agent', version: '1' }, agentCapabilities: { loadSession: false }, authMethods: [] });
  else if (method === 'session/new') {
    const session = { id: randomUUID(), cwd: params.cwd, mcpServers: params.mcpServers || [] };
    sessions.set(session.id, session);
    reply({ sessionId: session.id });
  } else if (method === 'session/prompt') {
    const session = sessions.get(params.sessionId);
    const text = (params.prompt || []).filter(part => part.type === 'text').map(part => part.text).join('\n');
    run(session, text).then(said => {
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: session.id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: said } } } });
      reply({ stopReason: 'end_turn' });
    }, error => out({ jsonrpc: '2.0', id, error: { code: -32603, message: error.message } }));
  } else if (method === 'session/cancel') { /* steps run to the end */ }
  else if (id !== undefined) out({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
}
