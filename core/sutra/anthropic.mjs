import { run } from '../proc.mjs';
import { postStream, sseEvents } from '../sse.mjs';
import { which } from '../util.mjs';

export const DEFAULT_MODEL = 'claude-opus-5-5';
const API_VERSION = '2026-10-21';
const FIRST_PARTY = 'https://api.anthropic.com';
// Models that take adaptive thinking and an effort level.
const ADAPTIVE = /claude-(fable|mythos|opus-(5|4-[6-9])|sonnet-(5|4-6)|haiku-5)/;
// Models where a declined request can be re-run on a fallback model by the API.
const FALLBACK = /^claude-(fable-5-[12]|opus-5(-5)?|sonnet-5-5)$/;

async function credentials(keyVar) {
  const key = process.env[keyVar || 'ANTHROPIC_API_KEY'];
  if (key) return { 'x-api-key': key };
  if (process.env.ANTHROPIC_AUTH_TOKEN) return { authorization: 'Bearer ' + process.env.ANTHROPIC_AUTH_TOKEN };
  const ant = which('ant');
  if (ant) {
    const result = await run(ant, ['auth', 'print-credentials', '--access-token'], { timeout: 10000 });
    const token = result.stdout.trim();
    if (result.code === 0 && token) return { authorization: 'Bearer ' + token };
  }
  throw new Error('No Anthropic credentials found. Run `ant auth login`, or set ANTHROPIC_API_KEY, then restart AgentSutra.');
}

export function anthropicAvailable(settings) {
  return !!(process.env[settings.keyVar || 'ANTHROPIC_API_KEY'] || process.env.ANTHROPIC_AUTH_TOKEN || which('ant'));
}

// Claude through the Messages API, streamed. The assistant message is rebuilt
// block by block and returned unchanged so thinking blocks replay correctly.
export function anthropicBackend({ model, baseUrl, keyVar }) {
  const name = model || DEFAULT_MODEL;
  const root = (baseUrl || FIRST_PARTY).replace(/\/+$/, '');
  return {
    api: 'anthropic', model: name,
    userMessage: text => ({ role: 'user', content: text }),
    toolResults: results => ({ role: 'user', content: results.map(result => ({
      type: 'tool_result', tool_use_id: result.id, content: result.text || '(no output)', ...(result.isError ? { is_error: true } : {})
    })) }),
    pendingToolCalls(message) {
      return message?.role === 'assistant' && Array.isArray(message.content)
        ? message.content.filter(block => block.type === 'tool_use').map(block => block.id) : [];
    },

    async turn({ system, tools, messages, onText, onThinking, onToolStart, signal }) {
      const headers = { 'anthropic-version': API_VERSION, ...(await credentials(keyVar)) };
      const body = {
        model: name, max_tokens: 64000, stream: true,
        cache_control: { type: 'ephemeral' },
        system: [{ type: 'text', text: system }],
        tools: tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.schema, eager_input_streaming: true })),
        messages
      };
      if (ADAPTIVE.test(name)) {
        body.thinking = { type: 'adaptive', display: 'summarized' };
        body.output_config = { effort: 'high' };
      }
      if (root === FIRST_PARTY && FALLBACK.test(name)) {
        headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
        body.fallbacks = 'default';
      }
      const response = await postStream(root + '/v1/messages', { headers, body, signal });

      const blocks = [], partial = new Map();
      const usage = { inputTokens: 0, outputTokens: 0 };
      let stop = null, servedBy = name;
      for await (const data of sseEvents(response)) {
        let event;
        try { event = JSON.parse(data); } catch { continue; }
        switch (event.type) {
          case 'message_start': {
            const u = event.message?.usage || {};
            usage.inputTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
            servedBy = event.message?.model || servedBy;
            break;
          }
          case 'content_block_start':
            blocks[event.index] = { ...event.content_block };
            if (event.content_block.type === 'tool_use') {
              partial.set(event.index, '');
              onToolStart?.(event.content_block.id, event.content_block.name);
            }
            break;
          case 'content_block_delta': {
            const block = blocks[event.index], delta = event.delta;
            if (!block) break;
            if (delta.type === 'text_delta') { block.text = (block.text || '') + delta.text; onText?.(event.index, delta.text); }
            else if (delta.type === 'thinking_delta') { block.thinking = (block.thinking || '') + delta.thinking; onThinking?.(event.index, delta.thinking); }
            else if (delta.type === 'signature_delta') block.signature = (block.signature || '') + delta.signature;
            else if (delta.type === 'input_json_delta') partial.set(event.index, partial.get(event.index) + delta.partial_json);
            else if (delta.type === 'citations_delta') (block.citations ??= []).push(delta.citation);
            break;
          }
          case 'message_delta':
            stop = event.delta?.stop_reason ?? stop;
            if (event.usage?.output_tokens != null) usage.outputTokens = event.usage.output_tokens;
            break;
          case 'error':
            throw new Error('The model API reported an error: ' + (event.error?.message || 'unknown'));
          default: break;
        }
      }
      if (stop === null) throw new Error('The model API closed the stream before finishing its reply.');

      // Eager input streaming skips server-side validation, so parse strictly here.
      const toolCalls = [];
      for (const [index, json] of partial) {
        const block = blocks[index];
        let input = {}, invalid = false;
        try { input = json.trim() ? JSON.parse(json) : {}; } catch { invalid = true; }
        if (input === null || typeof input !== 'object' || Array.isArray(input)) { input = {}; invalid = true; }
        block.input = input;
        toolCalls.push({ id: block.id, name: block.name, input, invalid });
      }
      const content = blocks.filter(Boolean);
      return {
        message: { role: 'assistant', content },
        toolCalls, usage, servedBy,
        stop: stop === 'tool_use' ? 'tools' : stop === 'max_tokens' ? 'max_tokens' : stop === 'refusal' ? 'refusal'
          : stop === 'model_context_window_exceeded' ? 'context' : 'end'
      };
    }
  };
}
