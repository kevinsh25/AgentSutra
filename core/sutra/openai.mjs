import { postStream, sseEvents } from '../sse.mjs';

export function openaiAvailable(settings) {
  return !!(process.env[settings.keyVar || 'OPENAI_API_KEY'] || settings.baseUrl);
}

// Any service that implements the Chat Completions streaming API with tools:
// hosted providers, gateways, and local servers such as Ollama or LM Studio.
export function openaiBackend({ model, baseUrl, keyVar }) {
  if (!model) throw new Error('Choose a model for the built-in agent in Settings.');
  const root = (baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  return {
    api: 'openai', model,
    userMessage: text => ({ role: 'user', content: text }),
    toolResults: results => results.map(result => ({ role: 'tool', tool_call_id: result.id, content: (result.isError ? 'Error: ' : '') + (result.text || '(no output)') })),
    pendingToolCalls: message => message?.role === 'assistant' && Array.isArray(message.tool_calls) ? message.tool_calls.map(call => call.id) : [],

    async turn({ system, tools, messages, onText, onThinking, onToolStart, signal }) {
      const key = process.env[keyVar || 'OPENAI_API_KEY'];
      const body = {
        model, stream: true, stream_options: { include_usage: true },
        messages: [{ role: 'system', content: system }, ...messages],
        ...(tools.length ? { tools: tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.schema } })) } : {})
      };
      const response = await postStream(root + '/chat/completions', { headers: key ? { authorization: 'Bearer ' + key } : {}, body, signal });
      let text = '', finish = null;
      const calls = [], usage = { inputTokens: 0, outputTokens: 0 };
      for await (const data of sseEvents(response)) {
        if (data === '[DONE]') break;
        let event;
        try { event = JSON.parse(data); } catch { continue; }
        if (event.error) throw new Error('The model API reported an error: ' + (event.error.message || 'unknown'));
        if (event.usage) { usage.inputTokens = event.usage.prompt_tokens || 0; usage.outputTokens = event.usage.completion_tokens || 0; }
        const choice = event.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta || {};
        if (typeof delta.content === 'string' && delta.content) { text += delta.content; onText?.(0, delta.content); }
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === 'string' && reasoning) onThinking?.(1, reasoning);
        for (const part of delta.tool_calls || []) {
          const index = part.index ?? calls.length;
          const call = calls[index] ??= { id: '', name: '', args: '' };
          if (part.id) call.id = part.id;
          if (part.function?.name) { call.name += part.function.name; if (call.id) onToolStart?.(call.id, call.name); }
          if (part.function?.arguments) call.args += part.function.arguments;
        }
        if (choice.finish_reason) finish = choice.finish_reason;
      }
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
