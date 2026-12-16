import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { extraHeaders, originOf, placeholdersOf, resolveKey } from '../models.mjs';
import { serverEnv } from '../mcp.mjs';
import { agentEnv, isCmdShim } from '../proc.mjs';
import { createSecrets, redact } from '../secrets.mjs';
import { which } from '../util.mjs';

// Claude Code and Codex run on a saved model connection when the connection has
// "Also run Claude Code / Codex on this connection" turned on. The program is
// started the way it documents for another service: base address, key and model.
// The key reaches that one child process only, never a command line or a file of
// AgentSutra's: Claude Code reads it from a descriptor (so what it runs cannot inherit
// it), Codex from an environment variable that its shell commands are kept from seeing.

export const TOOLS = { anthropic: 'claude', openai: 'codex' };
export const toolFor = connection => (connection?.agentTool === true ? TOOLS[connection.api] || null : null);
export const derivedId = (connection, tool) => connection.id + '-' + tool;
// "m-deepseek-1a2b3c4d-codex" -> the connection id and the tool.
export const splitDerivedId = id => { const found = /^(m-[a-z0-9][a-z0-9-]{0,40})-(claude|codex)$/.exec(id || ''); return found ? { connectionId: found[1], tool: found[2] } : null; };

const NAMES = { claude: 'Claude Code', codex: 'Codex' };
const FORMATS = { anthropic: 'Anthropic', openai: 'OpenAI' };

export function derivedDefinition(connection, base, tool = toolFor(connection)) {
  if (!tool) return null;
  const service = connection.label || connection.preset;
  return {
    id: derivedId(connection, tool), kind: tool, derived: tool, connectionId: connection.id, models: [],
    label: NAMES[tool] + ' on ' + service + (connection.model ? ' · ' + connection.model : ''),
    command: base.command, args: base.args, appServerSetting: base.appServerSetting,
    note: NAMES[tool] + ' running on ' + service + ', through the key and address saved under Models. ' + NAMES[tool] + ' decides where its requests go.'
  };
}

// The connection a derived session runs on, checked again at every turn so a
// connection that was removed, turned off or edited takes effect before anything is sent.
export function bindConnection(ctx, definition) {
  const connection = (ctx.settings.models || []).find(entry => entry.id === definition.connectionId);
  if (!connection) throw new Error('This model connection was removed, so this session cannot continue. Start a new session with another agent.');
  if (connection.enabled === false) throw new Error('This model connection is turned off under Models. Turn it on there to continue, or start a new session with another agent.');
  const name = NAMES[definition.derived];
  if (connection.agentTool !== true) throw new Error('Running ' + name + ' on this connection is turned off under Models. Turn it on there to continue, or start a new session with another agent.');
  if (TOOLS[connection.api] !== definition.derived) {
    throw new Error('This connection now uses the ' + (FORMATS[connection.api] || connection.api) + ' format, so it can no longer run ' + name + '. Start a new session to use the new setting.');
  }
  const url = String(connection.baseUrl || '').trim();
  const open = placeholdersOf(url);
  if (!url) throw new Error('This connection has no base URL. Add one under Models.');
  if (open.length) throw new Error('Replace ' + open.join(' and ') + ' in the base URL under Models.');
  if (!originOf(url)) throw new Error('The base URL of this connection is not a valid address. Fix it under Models.');
  if (!connection.model) throw new Error('This connection has no model chosen. Choose one under Models.');
  // Only a key saved in AgentSutra or named by the connection is used. The Anthropic
  // sign-in and ANTHROPIC_AUTH_TOKEN from the environment are never handed on.
  const { key } = resolveKey(connection, createSecrets(ctx.home));
  if (connection.auth !== 'none' && !key) throw new Error('No key is set for this connection. Add one under Models.');
  return { connection, key, baseUrl: url.replace(/\/+$/, '') };
}

// What the child must not inherit: another service's credentials, the keys of every
// other connection, and anything that would point the tool somewhere else.
const SCRUB = {
  claude: [/^ANTHROPIC_/, /^CLAUDE_CODE_USE_/, /^CLAUDE_CODE_OAUTH/, /^CLAUDE_CODE_API_/, /^CLAUDE_CODE_CUSTOM_OAUTH/, /^CLAUDE_CODE_EXTRA_BODY$/,
    /^CLAUDE_CODE_CLIENT_/, /^CLAUDE_CODE_SUBAGENT_MODEL$/, /^CLAUDE_CODE_SESSION_/, /^CLAUDE_CODE_REMOTE/, /^CLAUDE_CODE_PROVIDER_/, /^CLAUDE_CODE_USE_CCR/, /^CLAUDE_SESSION_INGRESS/, /^SESSION_INGRESS_/, /^AWS_BEARER_TOKEN_BEDROCK$/, /^OPENAI_/],
  codex: [/^OPENAI_/, /^CODEX_API_KEY$/, /^CODEX_ACCESS_TOKEN$/, /^CODEX_AGENT_IDENTITY$/, /^ANTHROPIC_/, /^CLAUDE_CODE_OAUTH/]
};
// OpenTelemetry settings of the person would send what the tool reports to their collector.
const COMMON_SCRUB = [/^OTEL_/];

const loopback = host => /^(localhost|.+\.localhost|127(\.\d{1,3}){3}|\[?::1\]?)$/i.test(host);

// Windows variable names are not case sensitive: compare them upper-cased there. `platform` and `base` are for tests.
export function childEnv(tool, ctx, set, { platform = process.platform, host = '', base = agentEnv(serverEnv(ctx.mcpServers)) } = {}) {
  const norm = platform === 'win32' ? name => name.toUpperCase() : name => name;
  const env = { ...base };
  // The variable one connection names for its key must not reach a session on another.
  const keyVars = new Set((ctx.settings.models || []).map(entry => entry?.keyVar).filter(Boolean).map(norm));
  const ours = new Set(Object.keys(set).map(norm));
  for (const name of Object.keys(env)) {
    const key = norm(name);
    if ([...SCRUB[tool], ...COMMON_SCRUB].some(pattern => pattern.test(key)) || keyVars.has(key) || ours.has(key)) delete env[name];
  }
  // A system proxy would carry the request, and for a plain http address the key with it. An address on this computer goes direct.
  if (loopback(host)) {
    const kept = [];
    for (const name of Object.keys(env)) if (name.toUpperCase() === 'NO_PROXY') { if (env[name]) kept.push(env[name]); delete env[name]; }
    env.NO_PROXY = [...kept, host.replace(/^\[|\]$/g, '')].join(',');
    if (platform !== 'win32') env.no_proxy = env.NO_PROXY;
  }
  return { ...env, ...set };
}

// Where text of the connection goes into a command line, a .cmd file can be made to run what it reads. Refuse it.
const CMD_UNSAFE = /["&|<>^()%!]/;
function checkShim(command, platform, values) {
  if (!isCmdShim(which(command) || command, platform)) return false;
  if (values.some(value => CMD_UNSAFE.test(value))) {
    throw new Error('The address, model or a header of this connection contains one of " & | < > ^ ( ) % !, which Windows cannot pass safely to ' + command + ' (a .cmd file). Use the program\'s .exe, or change the connection.');
  }
  return true;
}

const fingerprint = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// The project's own instructions. --setting-sources= keeps out every settings file, which can redirect requests or
// add credentials, and CLAUDE.md goes with them. A narrower value brings back the project's apiKeyHelper and
// headers (checked with Claude Code 2.1.348), so AgentSutra reads the file itself and passes its text on as
// system prompt text. Only CLAUDE.md in the working folder or its .claude folder, with a size cap; @imports are not followed.
export const INSTRUCTIONS_CAP = 20000;
export function projectInstructions(cwd, cap = INSTRUCTIONS_CAP) {
  const parts = [];
  for (const file of ['CLAUDE.md', join('.claude', 'CLAUDE.md')]) {
    let fd;
    try {
      fd = openSync(join(cwd, file), 'r');
      if (!fstatSync(fd).isFile()) continue;
      const buffer = Buffer.alloc(cap * 4 + 4);
      const text = buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, 0)).trim();
      if (text) parts.push('# ' + file + '\n' + text);
    } catch { /* not there */ } finally { if (fd !== undefined) closeSync(fd); }
  }
  if (!parts.length) return '';
  const all = parts.join('\n\n');
  return 'The project\'s own instructions follow (read by AgentSutra from the working folder).\n\n' + (all.length > cap ? all.slice(0, cap) + '\n[cut: the instructions are longer than ' + cap + ' characters]' : all);
}

// Claude Code reads ANTHROPIC_BASE_URL and ANTHROPIC_MODEL. The key goes through a descriptor
// (CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR, read once at start-up), because a variable in its environment
// is inherited by every command the agent runs. On Windows an extra descriptor does not reach a
// program started through a .cmd file, so the variable is used there (not testable here).
// The non-secret settings are repeated in --settings, because a settings file of the
// person (or a repository's .claude/settings.json) can otherwise redirect the
// base address, and --setting-sources "" leaves those files out entirely.
export function claudeLaunch(ctx, definition, platform = process.platform) {
  const { connection, key, baseUrl } = bindConnection(ctx, definition);
  const model = ctx.session.model || connection.model;
  const shim = checkShim(definition.command, platform, [baseUrl, model]);
  const plain = {
    ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_MODEL: model, ANTHROPIC_SMALL_FAST_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    // No update checks, error reports, telemetry or beta headers: the address may be a service that knows none of them.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1', CLAUDE_CODE_ENABLE_TELEMETRY: '0'
  };
  const keyed = connection.auth !== 'none';
  const descriptor = keyed && platform !== 'win32';
  const secret = descriptor ? { CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: '3' } : { ANTHROPIC_API_KEY: keyed ? key : 'agentsutra-no-key' };
  const args = ['--setting-sources=', '--settings', JSON.stringify({ env: plain })];
  const instructions = shim ? '' : projectInstructions(ctx.cwd);
  if (instructions) args.push('--append-system-prompt', instructions);
  if (keyed) ctx.keys?.add(key);
  return {
    env: childEnv('claude', ctx, { ...plain, ...secret }, { platform, host: new URL(baseUrl).hostname }),
    args,
    keyPipe: descriptor ? key : undefined,
    secret: keyed ? key : '',
    fingerprint: fingerprint(['claude', baseUrl, model, key, definition.command])
  };
}

// Codex takes a custom provider as configuration: its address, the NAME of the
// environment variable that holds the key, and the wire format. Codex only speaks
// the Responses API to a custom provider.
export const CODEX_KEY_VAR = 'AGENTSUTRA_MODEL_KEY';
const toml = value => JSON.stringify(String(value));

export function codexLaunch(ctx, definition, platform = process.platform) {
  const { connection, key, baseUrl } = bindConnection(ctx, definition);
  const model = ctx.session.model || connection.model;
  const headers = Object.entries(extraHeaders(connection));
  checkShim(definition.command, platform, [baseUrl, model, ...headers.flat()]);
  // A name of its own for each session, not the fixed "agentsutra". The person's own ~/.codex/config.toml is merged with the
  // command line, so a [model_providers.agentsutra] table there (with env_http_headers, query_params) would add to this
  // provider. The name stays the same for the life of a session, because Codex refuses to resume a thread under another
  // provider name ("model provider ... is no longer configured", checked with Codex 0.178), which a new name per launch would cause.
  const id = 'agentsutra-' + createHash('sha256').update('provider:' + ctx.session.id).digest('hex').slice(0, 8);
  const provider = ['name=' + toml('AgentSutra connection'), 'base_url=' + toml(baseUrl), 'wire_api="responses"', 'requires_openai_auth=false'];
  if (connection.auth !== 'none') provider.push(connection.auth === 'api-key' ? 'env_http_headers={"api-key"=' + toml(CODEX_KEY_VAR) + '}' : 'env_key=' + toml(CODEX_KEY_VAR));
  if (headers.length) provider.push('http_headers={' + headers.map(([name, value]) => toml(name) + '=' + toml(value)).join(',') + '}');
  if (connection.auth !== 'none') ctx.keys?.add(key);
  return {
    env: childEnv('codex', ctx, connection.auth === 'none' ? {} : { [CODEX_KEY_VAR]: key }, { platform, host: new URL(baseUrl).hostname }),
    args: ['-c', 'model_provider=' + toml(id), '-c', 'model_providers.' + id + '={' + provider.join(',') + '}',
      // Commands Codex runs, and the shell snapshot it writes to its own folder, are made without the key.
      '-c', 'shell_environment_policy.exclude=[' + toml(CODEX_KEY_VAR) + ']',
      // The hosted web search tool is the provider's own and a compatible service rarely has it.
      '-c', 'web_search="disabled"', '-c', 'analytics.enabled=false', '-c', 'feedback.enabled=false', '--disable', 'plugins', '--disable', 'apps', '--disable', 'remote_plugin', '--disable', 'in_app_updates'],
    model,
    secret: connection.auth === 'none' ? '' : key,
    fingerprint: fingerprint(['codex', baseUrl, model, key, connection.auth, definition.command])
  };
}

// ---- keeping the key out of the transcript -----------------------------------------------
// What a session of a derived agent emits is redacted for every key it has used, whatever the tool printed
// (a command's output, a message, an error). The tool's own files are not reached by this.
export function guarded(ctx) {
  const keys = new Set();
  const hide = text => redact(text, ...keys);
  const deep = value => typeof value === 'string' ? hide(value) : Array.isArray(value) ? value.map(deep)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, deep(entry)])) : value;
  const { emit } = ctx;
  // A key can arrive in two pieces of one streamed message. The end of the text that could still become the key is held back until the next piece.
  const held = new Map();
  const forms = () => [...keys].flatMap(key => key.length < 4 ? [] : [key, JSON.stringify(key).slice(1, -1), encodeURIComponent(key)]);
  const tail = text => {
    const all = forms();
    for (let size = Math.min(text.length, Math.max(0, ...all.map(form => form.length)) - 1); size > 0; size--) {
      const end = text.slice(-size);
      if (all.some(form => form.startsWith(end))) return size;
    }
    return 0;
  };
  const stream = method => (id, delta, extra) => {
    const before = held.get(id);
    const text = hide((before?.text || '') + delta);
    const keep = tail(text);
    if (keep) held.set(id, { text: text.slice(-keep), method, extra }); else held.delete(id);
    if (text.length > keep) emit[method](id, text.slice(0, text.length - keep), extra);
  };
  const flush = id => {
    const rest = held.get(id);
    held.delete(id);
    if (rest) emit[rest.method](id, rest.text, rest.extra);
  };
  const guard = {
    keys,
    text: stream('text'), thinking: stream('thinking'),
    done(id, text) { flush(id); return emit.done(id, typeof text === 'string' ? hide(text) : text); },
    message: (id, text, extra) => { held.delete(id); return emit.message(id, hide(text), extra); },
    tool: tool => emit.tool(deep(tool)),
    plan: entries => emit.plan(deep(entries)),
    info: text => emit.info(hide(text)),
    error: text => emit.error(hide(text))
  };
  const emitter = new Proxy(guard, { get: (target, name) => name in target ? target[name] : emit[name] });
  return { ...ctx, keys, emit: emitter, requestPermission: (request, tag) => ctx.requestPermission(deep(request), tag) };
}
