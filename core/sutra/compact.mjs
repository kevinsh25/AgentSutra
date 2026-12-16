import { clip } from '../util.mjs';

// Keeping a long conversation inside the model's context window. The oldest part
// of the stored history is replaced by a summary the same model writes. Nothing
// here touches the transcript the person sees; only what is sent to the model.

export const THRESHOLD = 0.75;      // compact when a request this full of the window has been sent
const KEEP = 0.3;                   // the recent turns kept word for word fit in this share of the window
const KEEP_PROMPTS = 2;             // and are at most this many of the person's latest requests
const MIN_WINDOW = 4096, MAX_WINDOW = 2000000;
const IMAGE = 5000;                 // characters an image counts for when sizes are estimated
const MARGIN = 0.8;                 // a summary only counts when the messages end up at most this share of their size
const GROWTH = 2;                   // after one that did not, the messages must double before the next try
const FIXED_NOTE = 0.5;             // the fixed part is "most of the window" from this share

// The window comes from the connection (or the built-in agent's settings). Without one a conservative size is used,
// because compacting a little early costs a summary, and compacting late costs the request.
export function windowOf(config, api) {
  const set = Number(config?.contextWindow);
  return Number.isInteger(set) && set >= MIN_WINDOW && set <= MAX_WINDOW ? set : api === 'openai' ? 32000 : 100000;
}
export const checkWindow = value => value === null || (Number.isInteger(value) && value >= MIN_WINDOW && value <= MAX_WINDOW);
export const WINDOW_RANGE = [MIN_WINDOW, MAX_WINDOW];

function chars(value) {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.reduce((sum, entry) => sum + chars(entry), 0);
  if (value && typeof value === 'object') {
    if (value.type === 'image' || value.type === 'image_url') return IMAGE;
    return Object.entries(value).reduce((sum, [key, entry]) => sum + key.length + chars(entry), 0);
  }
  return 4;
}
export const estimate = value => Math.ceil(chars(value) / 3.5);

// A cautious count for text that is sent as it is: characters outside ASCII (CJK, symbols) cost about a token
// each, and ASCII, which holds minified code and base64, three to a token.
export function tokensIn(text) {
  let ascii = 0, other = 0;
  for (const char of text) { if (char.charCodeAt(0) < 128) ascii++; else other++; }
  return Math.ceil(ascii / 3) + other;
}

const hasResult = message => Array.isArray(message.content) && message.content.some(block => block.type === 'tool_result');
// A message the person wrote, as opposed to one that carries tool results back to the model.
export const isPrompt = (api, message) => message.role === 'user' && (api === 'openai' || !hasResult(message));
// Where the kept part of a history may start: never on a tool result, which would be left without its call.
const isSafe = (api, message) => message.role === 'assistant' || isPrompt(api, message);

// The index where the kept part begins, or null when there is nothing worth summarising.
export function chooseCut(api, messages, window) {
  const safe = [];
  messages.forEach((message, index) => { if (index >= 2 && isSafe(api, message)) safe.push(index); });
  if (!safe.length) return null;
  const tail = new Array(messages.length + 1).fill(0);
  for (let i = messages.length - 1; i >= 0; i--) tail[i] = tail[i + 1] + estimate(messages[i]);
  const prompts = messages.flatMap((message, index) => isPrompt(api, message) ? [index] : []);
  const fits = safe.find(index => tail[index] <= window * KEEP) ?? safe.at(-1);
  let cut = Math.max(fits, prompts.length >= KEEP_PROMPTS ? prompts.at(-KEEP_PROMPTS) : 0);
  const last = prompts.at(-1) ?? 0;
  if (last >= 2 && cut > last) cut = last;   // the request being worked on stays word for word when it can
  return safe.includes(cut) ? cut : safe.find(index => index >= cut) ?? safe.at(-1);
}

// ---- the summary request -------------------------------------------------------

const SYSTEM = 'You write summaries of coding-assistant conversations so the work can continue without the original messages. You do not continue the conversation and you do not use tools.';
const ASK = 'Summarise the conversation below so that the work can continue without it. Cover: what the user asked for and why; decisions made and the reasons; files created or changed and what changed in each; commands run and what they showed; what is done and what remains to do; and the exact file paths, names, identifiers, commands and error messages that matter. If the conversation begins with an earlier summary, fold it into yours. Be specific rather than general, use short sections or bullets, and stay under 1500 words. Reply with the summary only.';
export const PREFIX = 'Earlier messages in this conversation were summarised to fit the context window. This is the summary of that earlier part:\n\n';

function lines(api, messages, text, result) {
  const out = [];
  const add = (who, body, max) => { if (body) out.push('[' + who + '] ' + clip(body, max)); };
  for (const message of messages) {
    const content = message.content;
    if (message.role === 'tool') { add('tool result', content, result); continue; }
    if (typeof content === 'string') add(message.role, content, text);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === 'text') add(message.role, block.text, text);
        else if (block.type === 'tool_result') add(block.is_error ? 'tool error' : 'tool result', typeof block.content === 'string' ? block.content : JSON.stringify(block.content), result);
        else if (block.type === 'tool_use') add('tool call', block.name + ' ' + JSON.stringify(block.input), 600);
        else if (block.type === 'image' || block.type === 'image_url') out.push('[' + message.role + ' attached an image]');
      }
    }
    for (const call of message.tool_calls || []) add('tool call', call.function?.name + ' ' + call.function?.arguments, 600);
  }
  return out.join('\n\n');
}

// The older part as plain text, shrunk until it fits. Plain text avoids replaying tool calls without their tool list.
// `share` is how much of half the window it may use.
export function transcriptOf(api, messages, window, share = 1) {
  const cap = Math.max(1700, Math.floor(window * 0.5 * share));
  let text = lines(api, messages, 6000, 1200);
  if (tokensIn(text) > cap) text = lines(api, messages, 1500, 300);
  for (let pass = 0; pass < 4 && tokensIn(text) > cap; pass++) {
    const keep = Math.max(200, Math.floor(text.length * Math.min(0.9, cap / tokensIn(text)) * 0.95));
    text = text.slice(0, Math.floor(keep * 0.15)) + '\n\n[... the middle of the conversation is omitted ...]\n\n' + text.slice(-Math.floor(keep * 0.85));
  }
  return text;
}

export const replyText = message => {
  if (typeof message?.content === 'string') return message.content;
  return (Array.isArray(message?.content) ? message.content : []).filter(block => block.type === 'text').map(block => block.text).join('\n');
};

// Asks the model behind `backend` for the summary. Throws when it cannot get a usable one. When the request itself
// is too big it is sent once more with half as much of the conversation.
export async function summarise({ backend, api, older, window, signal, guarded = run => run() }) {
  const attempt = async share => {
    const request = ASK + '\n\n<conversation>\n' + transcriptOf(api, older, window, share).split('</conversation>').join('<\\/conversation>') + '\n</conversation>';
    const result = await guarded(() => backend.turn({ system: SYSTEM, tools: [], messages: [backend.userMessage(request)], signal }));
    if (result.stop === 'refusal') throw new Error('The model declined to summarise.');
    if (result.stop === 'max_tokens') throw new Error('The summary was cut off at the output limit.');
    if (result.stop === 'context') throw Object.assign(new Error('The older messages did not fit in one request.'), { tooBig: true });
    const text = replyText(result.message).trim();
    if (!text) throw new Error('The model sent an empty summary.');
    return { text, usage: result.usage };
  };
  try { return await attempt(1); } catch (error) {
    if (signal?.aborted || !(error.tooBig || isContextError(error))) throw error;
    return attempt(0.5);
  }
}

// The summary goes first. When the kept part starts with the person's own message, the two share one user message,
// so the roles still alternate.
export function replacement(api, summary, kept) {
  const note = { role: 'user', content: PREFIX + summary };
  const [first, ...rest] = kept;
  if (!first || first.role !== 'user' || !isPrompt(api, first)) return [note, ...kept];
  if (typeof first.content === 'string') return [{ role: 'user', content: note.content + '\n\nThe conversation continues:\n\n' + first.content }, ...rest];
  const intro = { type: 'text', text: note.content + '\n\nThe conversation continues:' };
  return [{ role: 'user', content: [intro, ...first.content] }, ...rest];
}

// A request the service turned down because the conversation was too big. Only wording that names the context or
// the prompt counts: a limit on an image, a file or the output (max_tokens) is not cured by a summary.
const FULL = /prompt is too long|request_too_large|context_length_exceeded|model_context_window_exceeded|maximum context length|context (window|length|size|overflow)|reduce the length of the messages|(input|prompt|messages?).{0,30}too (long|large)|too many (input )?tokens/i;
const NOT_FULL = /max_tokens|max_completion_tokens|max_output_tokens|output tokens?|completion tokens?|\b(images?|files?|attachments?|pdfs?)\b/i;
export function isContextError(error) {
  const text = String(error?.message || '');
  return /returned (400|413|422)\b/.test(text) && !NOT_FULL.test(text) && FULL.test(text);
}

// ---- when to compact, and whether it helped ------------------------------------

// What every request carries besides the messages: system prompt, tool schemas, memory and skills. Measured as the
// last request size less what the messages account for, and never less than an estimate of the prompt and tools.
function fixedPart(history) {
  const base = estimate([history.system, history.tools]);
  const last = history.size;
  if (last?.input) history.fixed = Math.max(base, last.input - estimate(history.messages.slice(0, last.count)));
  return Math.max(base, history.fixed || 0);
}

// `full` is the size the next request is expected to have. The window less the fixed part is what the messages have.
function load(history, window, full) {
  const fixed = fixedPart(history);
  return { fixed, room: Math.max(window - fixed, Math.floor(window * 0.1)), used: Math.max(0, full - fixed) };
}
const stalled = (history, used) => history.stalled != null && used < history.stalled * GROWTH;

export function due(history, window, full) {
  if (history.compactedAt != null && history.messages.length < history.compactedAt + 4) return false;
  const { room, used } = load(history, window, full);
  return used > room * THRESHOLD && !stalled(history, used);
}

// Replaces the older part of the stored history with a summary. The transcript is untouched and so are the
// system prompt, skills and memory. Returns whether the history shrank; a failure leaves it exactly as it was.
// A summary that leaves the messages almost as long as they were is dropped, and compacting stops until they have
// doubled: the fixed part is what fills the window and another summary would only cost a request.
export async function compactHistory({ history, backend, window, signal, usage, guarded, emit, full }) {
  const { fixed, room, used } = load(history, window, full);
  if (stalled(history, used)) return false;
  const cut = chooseCut(history.api, history.messages, room);
  if (!cut) return false;
  let next;
  try {
    const made = await summarise({ backend, api: history.api, older: history.messages.slice(0, cut), window, signal, guarded });
    usage.inputTokens += made.usage.inputTokens;
    usage.outputTokens += made.usage.outputTokens;
    next = replacement(history.api, made.text, history.messages.slice(cut));
  } catch (error) {
    if (signal.aborted) throw error;
    emit.info('Could not summarise the earlier messages (' + String(error.message).replace(/\s+/g, ' ').slice(0, 300) + '). The conversation was left as it was.');
    return false;
  }
  if (estimate(next) > estimate(history.messages) * MARGIN) {
    history.stalled = used;
    emit.info(fixed >= window * FIXED_NOTE
      ? 'The system prompt, tools and memory use most of this model\'s context window (about ' + fixed + ' of ' + window + ' tokens). Earlier messages cannot be summarised further; choose a model with a larger window or reduce MCP servers and memory.'
      : 'Summarising the earlier messages would not make the conversation much shorter, so it is not tried again until the conversation has grown.');
    return false;
  }
  history.messages = next;
  history.size = null;
  history.stalled = null;
  history.compactedAt = next.length;
  emit.info('Earlier messages were summarised to keep the conversation within the model\'s context window. The full conversation stays visible here.');
  return true;
}
