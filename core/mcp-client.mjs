import { options } from '../cli/manifest.mjs';
import { spawnJsonLines } from './proc.mjs';
import { VERSION } from './util.mjs';

// A small MCP client for the built-in agent: handshake, list tools, call tools.
export async function connectMcp(server, { timeout = 15000 } = {}) {
  let nextId = 0, closed = false;
  const waiting = new Map();
  const opened = options(server);
  if (server.env) Object.assign(opened.env, server.env);   // the app's own servers, see serverEnv in core/mcp.mjs
  const proc = spawnJsonLines(server.command, server.args, {
    ...opened,
    onMessage(message) {
      if (message.method !== undefined) {
        if (message.id !== undefined) proc.write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'No client handlers' } });
        return;
      }
      const pending = waiting.get(message.id);
      if (!pending) return;
      waiting.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message || 'MCP request failed'));
      else pending.resolve(message.result);
    },
    onClose() {
      closed = true;
      for (const pending of waiting.values()) { clearTimeout(pending.timer); pending.reject(new Error(server.name + ' stopped.')); }
      waiting.clear();
    }
  });
  const request = (method, params, wait = timeout) => new Promise((resolve, reject) => {
    if (closed) return reject(new Error(server.name + ' is not running.'));
    const id = ++nextId;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(server.name + ': ' + method + ' timed out.')); }, wait);
    waiting.set(id, { resolve, reject, timer });
    proc.write({ jsonrpc: '2.0', id, method, params });
  });

  try {
    const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agentsutra', version: VERSION } });
    proc.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const tools = [];
    if (init?.capabilities?.tools) {
      let cursor;
      for (let page = 0; page < 100; page++) {
        const result = await request('tools/list', cursor === undefined ? {} : { cursor });
        for (const tool of result?.tools || []) if (typeof tool?.name === 'string') tools.push(tool);
        cursor = result?.nextCursor;
        if (cursor == null) break;
      }
    }
    return {
      name: server.name, tools,
      async call(name, args) {
        const result = await request('tools/call', { name, arguments: args || {} }, 120000);
        const text = (result?.content || []).map(part => part?.type === 'text' ? part.text : '[' + (part?.type || 'content') + ']').join('\n');
        return { text: text || JSON.stringify(result?.structuredContent ?? result ?? null), isError: !!result?.isError };
      },
      close() { return proc.stop(500); }
    };
  } catch (error) {
    proc.stop(200);
    throw error;
  }
}
