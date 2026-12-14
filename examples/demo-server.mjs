// Two offline fixtures. The text server supports per-request MCP metadata.
// The digest server uses the older initialize/initialized handshake.
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';

const text = process.argv[2] === 'text';
const modern = '2026-07-28';
const info = { name: text ? 'local-text' : 'local-digest', version: '1.0.0' };
const tools = text ? { word_count: 'Count whitespace-separated words.', uppercase: 'Convert text to uppercase.' }
                   : { sha256: 'Return the SHA-256 digest of UTF-8 text.' };
const inputSchema = { type: 'object', required: ['text'], properties: { text: { type: 'string' } }, additionalProperties: false };
const capabilities = { tools: {} };
let version, ready = false;
function handle({ id, method, params = {} }) {
  const send = body => console.log(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
  const fail = (code, message, data) => send({ error: { code, message, data } });
  const requested = params?._meta?.['io.modelcontextprotocol/protocolVersion'];
  const modernRequest = text && requested !== undefined;
  const result = fields => send({ result: modernRequest ? {
    resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': info }, ...fields
  } : fields });
  if (id == null) {
    if (method === 'notifications/initialized' && version) ready = true;
    return;
  }
  if (modernRequest && requested !== modern) return fail(-32022, 'Unsupported version', { supported: [modern] });
  if (modernRequest && !params._meta['io.modelcontextprotocol/clientCapabilities']) return fail(-32602, 'Missing capabilities');
  if (method === 'server/discover' && modernRequest) return result({ supportedVersions: [modern], capabilities, serverInfo: info });
  if (method === 'initialize') {
    version = ['2025-11-25','2025-06-18','2025-03-26','2024-11-05'].includes(params.protocolVersion)
      ? params.protocolVersion : '2025-11-25';
    return result({ protocolVersion: version, capabilities, serverInfo: info });
  }
  if (method === 'ping') return result({});
  if (!ready && !modernRequest) return fail(-32601, 'Expected initialize');
  if (method === 'tools/list') {
    const names = Object.keys(tools);
    const index = params.cursor === undefined ? 0 : Number(params.cursor);
    if (!Number.isInteger(index) || !names[index]) return fail(-32602, 'Invalid cursor');
    const name = names[index];
    return result({ tools: [{ name, description: tools[name], inputSchema }],
      nextCursor: names[index + 1] ? String(index + 1) : undefined });
  }
  if (method !== 'tools/call') return fail(-32601, 'Unknown method');
  const value = params.arguments?.text;
  if (!Object.hasOwn(tools, params.name) || typeof value !== 'string' || Object.keys(params.arguments).length !== 1) {
    return fail(-32602, 'Expected a known tool and one text argument');
  }
  const output = params.name === 'sha256' ? createHash('sha256').update(value).digest('hex')
    : params.name === 'uppercase' ? value.toUpperCase() : String(value.match(/\S+/gu)?.length ?? 0);
  return result({ content: [{ type: 'text', text: output }] });
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  try { handle(JSON.parse(line)); }
  catch { console.log(JSON.stringify({ id: null, jsonrpc: '2.0', error: { code: -32700, message: 'Invalid request' } })); }
}
