import { fileText } from '../attachments.mjs';
import { redact } from '../secrets.mjs';
import { postStream, sseEvents } from '../sse.mjs';

export function openaiAvailable(settings) {
  return !!(process.env[settings.keyVar || 'OPENAI_API_KEY'] || settings.baseUrl);
}

// Any service that implements the Chat Completions streaming API with tools:
// hosted providers, gateways, and local servers such as Ollama or LM Studio.
//
// `getKey` is asked for the key on every request, so a key saved or replaced
// in the app applies to the next turn. Without it the key comes from the
// environment variable named by `keyVar`. `auth` is how the key is sent:
// 'bearer' (default), 'api-key' (Azure) or 'none' (local servers).
export function openaiBackend({ model, baseUrl, keyVar, getKey, auth = 'bearer', headers: extra = {}, light = false }) {
  if (!model) throw new Error('Choose a model for the built-in agent in Settings.');
  const root = (baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  return {
    api: 'openai', model,
    // Pictures are sent as image_url parts holding a data URL; text files are inlined as delimited text.
    userMessage: (text, parts = []) => !parts.length ? { role: 'user', content: text } : { role: 'user', content: [
      { type: 'text', text: [...parts.filter(part => part.kind === 'text').map(fileText), text].filter(Boolean).join('\n\n') || '(see the attached images)' },
      ...parts.filter(part => part.kind === 'image').map(part => ({ type: 'image_url', image_url: { url: 'data:' + part.mediaType + ';base64,' + part.data } }))] },
    toolResults: results => results.map(result => ({ role: 'tool', tool_call_id: result.id, content: (result.isError ? 'Error: ' : '') + (result.text || '(no output)') })),
    pendingToolCalls: message => message?.role === 'assistant' && Array.isArray(message.tool_calls) ? message.tool_calls.map(call => call.id) : [],

    async turn({ system, tools, messages, onText, onThinking, onToolStart, onUsage, signal }) {
      const key = auth === 'none' ? '' : getKey ? getKey() : process.env[keyVar || 'OPENAI_API_KEY'];
      // A connection without its key stops here, rather than sending the request unauthenticated.
      if (getKey && auth !== 'none' && !key) throw new Error('No key is set for this connection. Add one under Models.');
      const credential = !key ? {} : auth === 'api-key' ? { 'api-key': key } : { authorization: 'Bearer ' + key };
      const body = {
        model, stream: true, stream_options: { include_usage: true },
        ...(light ? { [light === 'completion' ? 'max_completion_tokens' : 'max_tokens']: 2000 } : {}),   // a short answer is wanted: the cap is a hard stop
        messages: [{ role: 'system', content: system }, ...messages],
        ...(tools.length ? { tools: tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.schema } })) } : {})
      };
      const hide = message => redact(message, key);
      const response = await postStream(root + '/chat/completions', { headers: { ...extra, ...credential }, body, signal, scrub: hide });
      let text = '', finish = null, finished = false, seen = 0;
      const calls = [], usage = { inputTokens: 0, outputTokens: 0 };
      // A tool name can arrive in pieces, so a call is announced once its
      // arguments begin, another call starts, or the stream ends.
      const begin = (call, index) => {
        if (call.started || !call.name) return;
        call.started = true;
        call.id ||= 'call_' + Date.now().toString(36) + index;
        onToolStart?.(call.id, call.name);
      };
      for await (const data of events(response, hide)) {
        if (data === '[DONE]') { finished = true; break; }
        let event;
        try { event = JSON.parse(data); } catch { continue; }
        seen++;
        if (event.error) throw new Error('The model API reported an error: ' + hide(event.error.message || 'unknown'));
        if (event.usage) { usage.inputTokens = event.usage.prompt_tokens || 0; usage.outputTokens = event.usage.completion_tokens || 0; if (Number.isFinite(event.usage.cost) && event.usage.cost >= 0) usage.costUsd = event.usage.cost; onUsage?.(usage); }
        const choice = event.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta || {};
        if (typeof delta.content === 'string' && delta.content) { text += delta.content; onText?.(0, delta.content); }
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === 'string' && reasoning) onThinking?.(1, reasoning);
        for (const part of delta.tool_calls || []) {
          const index = part.index ?? calls.length;
          calls.forEach((other, at) => { if (other && at !== index) begin(other, at); });
          const call = calls[index] ??= { id: '', name: '', args: '' };
          if (part.id) call.id = part.id;
          if (part.function?.name) call.name += part.function.name;
          if (part.function?.arguments) { call.args += part.function.arguments; begin(call, index); }
        }
        if (choice.finish_reason) { finish = choice.finish_reason; finished = true; }
      }
      // A reply that stops without saying it is complete may be cut short, and a cut-off tool call must not run.
      if (!seen) throw new Error('The model API sent an empty reply.');
      if (!finished) throw new Error('The model API closed the stream before finishing its reply.');
      calls.forEach((call, index) => { if (call) begin(call, index); });
      const made = calls.filter(Boolean).map((call, index) => ({ ...call, id: call.id || 'call_' + Date.now().toString(36) + index }));
      const toolCalls = made.map(call => {
        let input = {}, invalid = false;
        try { input = call.args.trim() ? JSON.parse(call.args) : {}; } catch { invalid = true; }
        if (input === null || typeof input !== 'object' || Array.isArray(input)) { input = {}; invalid = true; }
        return { id: call.id, name: call.name, input, invalid };
      });
      const message = { role: 'assistant', content: text || null,
        ...(made.length ? { tool_calls: made.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.args || '{}' } })) } : {}) };
      return { message, toolCalls, usage, servedBy: model,
        stop: toolCalls.length ? (finish === 'length' ? 'max_tokens' : 'tools') : finish === 'length' ? 'max_tokens' : finish === 'content_filter' ? 'refusal' : 'end' };
    }
  };
}

// Events of one reply. Some services answer a streaming request with a plain
// JSON body: an error, or the whole completion at once. Both are handled here.
async function* events(response, hide) {
  if (!/json/i.test(response.headers.get('content-type') || '') || /event-stream/i.test(response.headers.get('content-type'))) {
    yield* sseEvents(response);
    return;
  }
  const raw = await response.text();
  let data = null;
  try { data = JSON.parse(raw); } catch { /* not JSON */ }
  if (!data) throw new Error(raw.trim() ? 'The model API answered with something that is not a chat reply: ' + hide(raw).slice(0, 200) : 'The model API sent an empty reply.');
  if (data.error) throw new Error('The model API reported an error: ' + hide(typeof data.error === 'string' ? data.error : data.error.message || 'unknown'));
  const choice = data.choices?.[0];
  if (!choice?.message) throw new Error('The model API answered with something that is not a chat reply.');
  yield JSON.stringify({ choices: [{ index: 0, delta: choice.message, finish_reason: choice.finish_reason || 'stop' }], usage: data.usage });
  yield '[DONE]';
}
