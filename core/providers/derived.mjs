import { createHash } from 'node:crypto';
import { extraHeaders, originOf, placeholdersOf, resolveKey } from '../models.mjs';
import { agentEnv } from '../proc.mjs';
import { createSecrets } from '../secrets.mjs';

// Claude Code and Codex run on a saved model connection when the connection has
// "Also run Claude Code / Codex on this connection" turned on. The program is
// started the way it documents for another service: base address, key and model
// in its environment. The key reaches that one child process through its
// environment only. It is never put on a command line or in a file.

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

function childEnv(tool, ctx, set) {
  const env = agentEnv();
  for (const name of Object.keys(env)) if (SCRUB[tool].some(pattern => pattern.test(name))) delete env[name];
  // The variable one connection names for its key must not reach a session on another.
  for (const entry of ctx.settings.models || []) if (entry?.keyVar && Object.hasOwn(env, entry.keyVar)) delete env[entry.keyVar];
  return { ...env, ...set };
}

const fingerprint = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// Claude Code reads ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY and ANTHROPIC_MODEL. The
// non-secret settings are repeated in --settings, because a settings file of the
// person (or a repository's .claude/settings.json) can otherwise redirect the
// base address, and --setting-sources "" leaves those files out entirely.
export function claudeLaunch(ctx, definition) {
  const { connection, key, baseUrl } = bindConnection(ctx, definition);
  const model = ctx.session.model || connection.model;
  const plain = {
    ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_MODEL: model, ANTHROPIC_SMALL_FAST_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    // No update checks, error reports, telemetry or beta headers: the address may be a service that knows none of them.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1'
  };
  const secret = { ANTHROPIC_API_KEY: connection.auth === 'none' ? 'agentsutra-no-key' : key };
  return {
    env: childEnv('claude', ctx, { ...plain, ...secret }),
    args: ['--setting-sources=', '--settings', JSON.stringify({ env: plain })],
    secret: connection.auth === 'none' ? '' : key,
    fingerprint: fingerprint(['claude', baseUrl, model, key, definition.command])
  };
}

// Codex takes a custom provider as configuration: its address, the NAME of the
// environment variable that holds the key, and the wire format. Codex only speaks
// the Responses API to a custom provider.
export const CODEX_KEY_VAR = 'AGENTSUTRA_MODEL_KEY';
const toml = value => JSON.stringify(String(value));

export function codexLaunch(ctx, definition) {
  const { connection, key, baseUrl } = bindConnection(ctx, definition);
  const model = ctx.session.model || connection.model;
  const provider = ['name=' + toml('AgentSutra connection'), 'base_url=' + toml(baseUrl), 'wire_api="responses"', 'requires_openai_auth=false'];
  if (connection.auth !== 'none') provider.push(connection.auth === 'api-key' ? 'env_http_headers={"api-key"=' + toml(CODEX_KEY_VAR) + '}' : 'env_key=' + toml(CODEX_KEY_VAR));
  const headers = Object.entries(extraHeaders(connection)).map(([name, value]) => toml(name) + '=' + toml(value));
  if (headers.length) provider.push('http_headers={' + headers.join(',') + '}');
  return {
    env: childEnv('codex', ctx, connection.auth === 'none' ? {} : { [CODEX_KEY_VAR]: key }),
    // The hosted web search tool is the provider's own and a compatible service rarely has it.
    args: ['-c', 'model_provider="agentsutra"', '-c', 'model_providers.agentsutra={' + provider.join(',') + '}', '-c', 'web_search="disabled"', '-c', 'analytics.enabled=false', '-c', 'feedback.enabled=false', '--disable', 'plugins', '--disable', 'apps', '--disable', 'remote_plugin', '--disable', 'in_app_updates'],
    model,
    secret: connection.auth === 'none' ? '' : key,
    fingerprint: fingerprint(['codex', baseUrl, model, key, connection.auth, definition.command])
  };
}
