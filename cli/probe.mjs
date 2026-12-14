import { spawn } from 'node:child_process';
import { options } from './manifest.mjs';

const modern = '2026-07-28';
const legacy = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const client = { name: 'agentsutra', version: '1.1.0-beta.1' };
const metadata = {
  'io.modelcontextprotocol/protocolVersion': modern,
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': client
};

// One request at a time. Match IDs and bound both time and memory even if the
// child sends unsolicited notifications or stops writing halfway through a line.
export function probe(server, { timeout = 12000, discoveryWait = 3000 } = {}) {
  const launch = options(server);
  return new Promise((resolve, reject) => {
    const child = spawn(server.command, server.args, { ...launch, stdio: ['pipe', 'pipe', 'ignore'] });
    let id = 0, method, version, pending = '', bytes = 0, done = false, fallback, closed = false;
    const tools = new Set(), cursors = new Set();
    const deadline = setTimeout(() => finish('timed out'), timeout);
    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(fallback);
      // On Windows the child keeps its working directory locked until exit.
      // Close stdin first, then bound shutdown even for an unresponsive child.
      const settle = () => {
        if (error) reject(new Error(server.name + ': ' + error));
        else resolve({ server: server.name, version, tools: [...tools] });
      };
      if (closed) return settle();
      const stop = setTimeout(() => {
        child.stdout.destroy();
        child.stdin.destroy();
        child.kill('SIGKILL');
      }, 500);
      child.once('close', () => { clearTimeout(stop); settle(); });
      child.stdin.end();
    }
    function send(msg) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    }
    function request(next, params = {}) {
      method = next;
      if (next === 'server/discover' || version === modern) params._meta = metadata;
      send({ id: ++id, method, params });
    }
    function initialize() {
      request('initialize', { protocolVersion: legacy[0], capabilities: {}, clientInfo: client });
    }
    function receive(msg) {
      if (msg?.jsonrpc !== '2.0') return finish('invalid JSON-RPC envelope');
      if (msg.method !== undefined) {
        if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: 'No client handlers' } });
        return;
      }
      if (msg.id !== id) return;
      clearTimeout(fallback);
      if (msg.error && method === 'server/discover' && ![-32021, -32022].includes(msg.error.code)) {
        return initialize();
      }
      if (msg.error) return finish(method + ' failed' + (Number.isInteger(msg.error.code) ? ' (' + msg.error.code + ')' : ''));
      const result = msg.result;
      if (!result || typeof result !== 'object') return finish('missing result');
      if (method === 'server/discover' || method === 'initialize') {
        if (method === 'server/discover') {
          if (!Array.isArray(result.supportedVersions) || !result.supportedVersions.includes(modern)) {
            return finish('no compatible modern protocol');
          }
          version = modern;
        } else {
          if (!legacy.includes(result.protocolVersion)) return finish('unsupported handshake version');
          version = result.protocolVersion;
          send({ method: 'notifications/initialized' });
        }
        if (!result.capabilities || typeof result.capabilities !== 'object') return finish('missing capabilities');
        if (!result.capabilities.tools) return finish();
        return request('tools/list');
      }
      if (!Array.isArray(result.tools)) return finish('invalid tool list');
      for (const item of result.tools) {
        if (typeof item?.name !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(item.name)) {
          return finish('invalid tool name');
        }
        if (tools.has(item.name)) return finish('duplicate tool name');
        tools.add(item.name);
      }
      const cursor = result.nextCursor;
      if (cursor == null) return finish();
      if (typeof cursor !== 'string' || cursors.has(cursor) || cursors.size >= 99) return finish('invalid or repeated cursor');
      cursors.add(cursor);
      request('tools/list', { cursor });
    }
    child.once('error', () => finish('could not launch command'));
    child.once('close', () => { closed = true; finish('server exited before responding'); });
    child.stdin.on('error', () => finish('server closed input'));
    child.stdout.on('error', () => finish('cannot read server output'));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (done) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > 8 * 1024 * 1024) return finish('discovery output exceeds 8 MiB');
      const lines = (pending + chunk).split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (done) break;
        if (!line.trim()) continue;
        let message;
        try { message = JSON.parse(line); } catch { return finish('non-JSON output on stdout'); }
        receive(message);
      }
    });
    request('server/discover');
    fallback = setTimeout(initialize, discoveryWait);
  });
}
