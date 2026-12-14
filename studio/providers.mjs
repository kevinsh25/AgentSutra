import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const idPattern = /^[a-z][a-z0-9_-]{0,31}$/;
const builtins = [
  ['codex', 'Codex', 'codex', ['exec', '--sandbox', 'workspace-write', '-'], ['OPENAI_API_KEY', 'CODEX_HOME']],
  ['claude', 'Claude Code', 'claude', ['-p', '--output-format', 'text'], ['ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR']],
  ['gemini', 'Gemini CLI', 'gemini', ['-p', '{prompt}'], ['GEMINI_API_KEY', 'GOOGLE_API_KEY']],
  ['opencode', 'OpenCode', 'opencode', ['run', '{prompt}'], ['OPENCODE_CONFIG', 'OPENROUTER_API_KEY']],
  ['hermes', 'Hermes', 'hermes-agent', ['--query', '{prompt}'], ['HERMES_HOME']]
];

function executable(command) {
  const dirs = isAbsolute(command) ? [''] : (process.env.PATH || '').split(delimiter).filter(isAbsolute);
  const suffixes = process.platform === 'win32' ? ['', '.exe', '.com'] : [''];
  for (const dir of dirs) for (const suffix of suffixes) {
    const path = join(dir, command + suffix);
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile() && !/\.(cmd|bat)$/i.test(path)) return path;
    } catch { /* Missing on this PATH. */ }
  }
}

const text = v => typeof v === 'string' && !/[\0\r\n]/.test(v);
function profile(id, name, command, args, envVars) {
  if (!idPattern.test(id) || !text(name) || !name.trim() || name.length > 48 ||
      !text(command) || !(isAbsolute(command) || /^[\w.-]+$/.test(command)) ||
      !Array.isArray(args) || !args.every(text) || !Array.isArray(envVars) ||
      !envVars.every(key => text(key) && /^[A-Za-z_]\w*$/.test(key))) throw Error('Invalid profile. Check the Studio guide.');
  const path = executable(command);
  return { id, name, path, args, envVars, available: Boolean(path) };
}

export function configure({ demo, config }) {
  if (demo) {
    const script = fileURLToPath(new URL('demo-agent.mjs', import.meta.url));
    return {
      agents: ['clamp', 'guard'].map(id => profile(id, id === 'clamp' ? 'Clamp' : 'Guard clause', process.execPath, [script, id], [])),
      check: profile('verify', 'Demo tests', process.execPath, ['--test', 'price.test.mjs'], [])
    };
  }
  const agents = builtins.map(item => profile(...item));
  let check;
  if (config) {
    let doc;
    try { doc = JSON.parse(readFileSync(config, 'utf8')); }
    catch { throw Error('Cannot open the selected profile file or parse its JSON.'); }
    if (!doc || typeof doc !== 'object' || Object.keys(doc).some(k => !['agents', 'check'].includes(k)))
      throw Error('Only agents and check are accepted in a profile file.');
    for (const [id, item] of Object.entries(doc.agents ?? {})) {
      if (agents.some(a => a.id === id)) throw Error('Choose a unique custom profile ID.');
      agents.push(profile(id, item.name || id, item.command, item.args || [], item.envVars || []));
    }
    if (doc.check) {
      check = profile('verify', 'Project check', doc.check.command, doc.check.args || [], doc.check.envVars || []);
      if (!check.available || check.args.includes('{prompt}')) throw Error('Use a fixed, available check command.');
    }
  }
  return { agents, check };
}

export function environment(profile) {
  const env = Object.create(null);
  for (const key of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'USER', 'TMPDIR', 'TEMP', 'TMP', 'SHELL', 'USERPROFILE',
    'SystemRoot', 'APPDATA', 'LOCALAPPDATA', 'PATHEXT', 'ComSpec', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', ...profile.envVars]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' };
}
