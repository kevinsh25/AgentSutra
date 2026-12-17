import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { commandShell, killTree } from '../proc.mjs';
import { clip } from '../util.mjs';
import { nameOf } from './subagents.mjs';

const SKIP = new Set(['.git', 'node_modules', '.next', 'dist', 'build', 'target', '__pycache__', '.venv', 'venv', '.cache', '.build']);
const str = description => ({ type: 'string', description });
const int = description => ({ type: 'integer', description });
const schema = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });

export const TOOLS = [
  { name: 'read_file', kind: 'read', description: 'Read a text file. Returns numbered lines. Use offset and limit for large files.',
    schema: schema({ path: str('File path, relative to the working folder or absolute.'), offset: int('First line to return, starting at 1.'), limit: int('Maximum number of lines to return.') }, ['path']) },
  { name: 'list_files', kind: 'search', description: 'List files under a folder, skipping dependency and build folders. Optionally filter with a glob such as "src/**/*.ts".',
    schema: schema({ path: str('Folder to list. Defaults to the working folder.'), pattern: str('Glob to filter paths.') }, []) },
  { name: 'search', kind: 'search', description: 'Search file contents with a JavaScript regular expression. Returns matching lines as path:line: text.',
    schema: schema({ pattern: str('Regular expression to search for.'), path: str('Folder or file to search. Defaults to the working folder.'), glob: str('Only search files whose path matches this glob.') }, ['pattern']) },
  { name: 'write_file', kind: 'edit', description: 'Create a file or replace its whole contents. Prefer edit_file for changes to an existing file.',
    schema: schema({ path: str('File path.'), content: str('The full new contents.') }, ['path', 'content']) },
  { name: 'edit_file', kind: 'edit', description: 'Replace one exact string in a file. old_string must match the file exactly and appear once, unless replace_all is true.',
    schema: schema({ path: str('File path.'), old_string: str('Exact text to replace.'), new_string: str('Replacement text.'), replace_all: { type: 'boolean', description: 'Replace every occurrence.' } }, ['path', 'old_string', 'new_string']) },
  { name: 'bash', kind: 'bash', description: 'Run a shell command in the working folder and return its output and exit code. Use it for builds, tests, git and anything the other tools do not cover.',
    schema: schema({ command: str('The command to run.'), timeout_seconds: int('Stop the command after this many seconds. Default 120, maximum 600.') }, ['command']) },
  { name: 'remember', kind: 'other', description: 'Save a short note to long-term memory. Notes are shown to you at the start of every future session, so store durable facts and user preferences, not task progress.',
    schema: schema({ note: str('One or two sentences to remember.') }, ['note']) },
  { name: 'task', kind: 'task', description: 'Hand a self-contained piece of work to a fresh sub-agent and get back its final answer. It starts with an empty conversation, so the prompt must hold everything it needs. Several task calls in one reply run at the same time (three at once). Use it for independent searches or sub-problems whose details you do not need in this conversation, not for a single quick lookup.',
    schema: schema({ description: str('Three to six words naming the work, shown to the user.'), prompt: str('Complete instructions for the sub-agent, including what to report back.'),
      tools: { type: 'string', enum: ['read', 'all'], description: '"read" (default): it can only read, list and search files. "all": it can also edit files and run commands, each asked about like yours, but cannot start sub-agents.' } }, ['description', 'prompt']) }
];

// Check required fields and primitive types before running a tool.
export function validateInput(tool, input) {
  for (const key of tool.schema.required || []) if (input[key] === undefined) return 'Missing required field "' + key + '".';
  for (const [key, value] of Object.entries(input)) {
    const expected = tool.schema.properties?.[key]?.type;
    if (!expected) { if (tool.schema.additionalProperties === false) return 'Unknown field "' + key + '".'; continue; }
    const actual = Number.isInteger(value) ? 'integer' : Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
    if (actual !== expected && !(expected === 'number' && actual === 'integer') && !(expected === 'object' && actual === 'object')) {
      return 'Field "' + key + '" must be ' + expected + ', got ' + actual + '.';
    }
  }
  return null;
}

function globToRegex(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { out += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += glob[i + 2] === '/' ? 2 : 1; }
      else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if (c === '{') { const end = glob.indexOf('}', i); if (end < 0) out += '\\{'; else { out += '(?:' + glob.slice(i + 1, end).split(',').map(escape).join('|') + ')'; i = end; } }
    else out += escape(c);
  }
  return new RegExp('^' + out + '$');
}
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function* walk(root, limit = 20000) {
  const stack = [root];
  let seen = 0;
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { if (!SKIP.has(entry.name)) stack.push(full); }
      else if (entry.isFile()) { yield full; if (++seen >= limit) return; }
    }
  }
}

// `sandbox` is a function that returns { image, launch(command) } while the session's project has a sandbox, else null;
// it is asked at every command, so the setting takes effect at once. See core/sandbox.mjs.
export function createToolbox({ cwd, home, sandbox }) {
  const abs = path => isAbsolute(path) ? resolve(path) : resolve(cwd, path);
  const show = path => { const rel = relative(cwd, path); return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : path; };
  // Resolve symlinks before deciding whether a path is in the working folder,
  // so a link that points elsewhere does not count as inside.
  const real = path => {
    const tail = [];
    for (let current = path; ; ) {
      try { return join(realpathSync(current), ...tail); }
      catch {
        const parent = dirname(current);
        if (parent === current) return path;
        tail.unshift(basename(current));
        current = parent;
      }
    }
  };
  const root = real(cwd);
  const inside = path => { const rel = relative(root, real(abs(path))); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)); };
  // Git's own folders and `.git` files are never written by the file tools, which run on this computer even when the
  // project has a sandbox: a setting written there could make Git run a program when the app runs Git.
  const intoGit = file => real(file).split(/[\\/]/).some(part => part.toLowerCase() === '.git');
  const refuseGit = file => { if (intoGit(file)) throw new Error('The file tools do not write inside a .git folder or to a .git file. Use git commands instead.'); };
  const running = new Set();
  // A command runs in its own process group, or on Windows its own tree, so what it started ends with it.
  const end = child => { if (child.stop) { child.stop(); return; } try { process.platform === 'win32' ? killTree(child) : process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };

  const impl = {
    read_file({ path, offset, limit }) {
      const file = abs(path);
      const size = statSync(file).size;
      if (size > 5 * 1024 * 1024) throw new Error('File is ' + Math.round(size / 1024) + ' KB. Use search or bash to inspect large files.');
      const data = readFileSync(file);
      if (data.subarray(0, 8000).includes(0)) throw new Error('This looks like a binary file.');
      const lines = data.toString('utf8').split('\n');
      const from = Math.max(1, offset || 1), count = Math.min(limit || 2000, 2000);
      const slice = lines.slice(from - 1, from - 1 + count);
      const more = lines.length > from - 1 + count ? '\n… ' + (lines.length - (from - 1 + count)) + ' more lines. Read again with offset ' + (from + count) + '.' : '';
      return clip(slice.map((line, i) => String(from + i).padStart(5) + '  ' + line).join('\n'), 120000) + more;
    },
    list_files({ path = '.', pattern }) {
      const root = abs(path);
      if (!statSync(root).isDirectory()) throw new Error('Not a folder: ' + path);
      const filter = pattern ? globToRegex(pattern) : null;
      const out = [];
      for (const file of walk(root)) {
        const rel = relative(root, file).split(sep).join('/');
        if (filter && !filter.test(rel) && !filter.test(rel.split('/').pop())) continue;
        out.push(rel);
        if (out.length >= 400) { out.push('… more files not shown. Narrow the pattern.'); break; }
      }
      return out.sort().join('\n') || 'No files found.';
    },
    // The pattern comes from the model. Its length and the part of each line that is tested are capped, and the
    // search gives way to the event loop between files and stops when the turn does. One pattern that backtracks
    // badly on one line can still hold up the process, since a running regular expression cannot be interrupted.
    async search({ pattern, path = '.', glob }, { signal } = {}) {
      if (String(pattern).length > 500) throw new Error('The pattern is longer than 500 characters. Use a shorter one.');
      let regex;
      try { regex = new RegExp(pattern); } catch (error) { throw new Error('Invalid regular expression: ' + error.message); }
      const root = abs(path);
      const filter = glob ? globToRegex(glob) : null;
      const files = statSync(root).isDirectory() ? walk(root) : [root];
      const base = statSync(root).isDirectory() ? root : dirname(root);
      const out = [];
      for (const file of files) {
        if (signal?.aborted) throw new Error('Stopped.');
        await new Promise(resolve => setImmediate(resolve));
        const rel = relative(base, file).split(sep).join('/');
        if (filter && !filter.test(rel) && !filter.test(rel.split('/').pop())) continue;
        let data;
        try { if (statSync(file).size > 1024 * 1024) continue; data = readFileSync(file); } catch { continue; }
        if (data.subarray(0, 4000).includes(0)) continue;
        const lines = data.toString('utf8').split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (!regex.test(lines[i].slice(0, 2000))) continue;
          out.push(rel + ':' + (i + 1) + ': ' + lines[i].trim().slice(0, 240));
          if (out.length >= 200) return out.join('\n') + '\n… more matches not shown. Narrow the search.';
        }
      }
      return out.join('\n') || 'No matches.';
    },
    write_file({ path, content }) {
      const file = abs(path);
      refuseGit(file);
      mkdirSync(dirname(file), { recursive: true });
      const existed = existsSync(file);
      writeFileSync(file, content);
      return (existed ? 'Replaced ' : 'Created ') + show(file) + ' (' + content.split('\n').length + ' lines).';
    },
    edit_file({ path, old_string: before, new_string: after, replace_all: all }) {
      const file = abs(path);
      refuseGit(file);
      const text = readFileSync(file, 'utf8');
      if (before === after) throw new Error('old_string and new_string are identical.');
      const count = before ? text.split(before).length - 1 : 0;
      if (count === 0) throw new Error('old_string was not found in ' + show(file) + '. Read the file and copy the text exactly.');
      if (count > 1 && !all) throw new Error('old_string appears ' + count + ' times. Add surrounding lines to make it unique, or set replace_all.');
      writeFileSync(file, all ? text.split(before).join(after) : text.replace(before, () => after));
      return 'Edited ' + show(file) + (count > 1 ? ' (' + count + ' replacements).' : '.');
    },
    bash({ command, timeout_seconds: seconds }, { signal }) {
      return new Promise(resolveRun => {
        const windows = process.platform === 'win32';
        const boxed = sandbox?.() || null;
        const child = boxed ? boxed.launch(command) : windows
          // With /s, cmd.exe removes the first and the last quote of what follows /c. The outer pair is there to be
          // removed, so a command that itself starts and ends with a quote arrives whole.
          ? spawn(commandShell(), ['/d', '/s', '/c', '"' + command + '"'], { cwd, windowsHide: true, windowsVerbatimArguments: true })
          : spawn('/bin/sh', ['-c', command], { cwd, detached: true });
        running.add(child);
        let output = '', done = false;
        const kill = () => end(child);
        const limit = Math.min(Math.max(seconds || 120, 1), 600) * 1000;
        const timer = setTimeout(() => { output += '\n[stopped after ' + limit / 1000 + ' seconds]'; kill(); }, limit);
        const onAbort = () => { output += '\n[stopped by the user]'; kill(); };
        signal?.addEventListener('abort', onAbort, { once: true });
        const collect = chunk => { if (output.length < 400000) output += chunk; };
        child.stdout.on('data', collect);
        child.stderr.on('data', collect);
        const finish = code => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          running.delete(child);
          resolveRun({ text: clip(output.trimEnd(), 30000) + (code === 0 ? '' : '\n[exit code ' + (code ?? 'unknown') + ']'), isError: code !== 0 });
        };
        child.once('error', error => { output += error.message; finish(1); });
        child.once('close', finish);
      });
    },
    remember({ note }) {
      const file = join(home, 'memory.md');
      mkdirSync(home, { recursive: true });
      appendFileSync(file, '- ' + note.replace(/\s+/g, ' ').trim() + '\n', { mode: 0o600 });
      return 'Saved to memory.';
    }
  };

  return {
    inside, show, abs,
    // What the transcript and the approval prompt show for a call.
    describe(name, input) {
      const file = typeof input.path === 'string' ? show(abs(input.path)) : '';
      if (name === 'bash') return { title: input.command || 'Shell command', ...(sandbox?.() ? { detail: 'ran in ' + sandbox().image } : {}) };
      if (name === 'write_file') {
        let before = '';
        try { before = readFileSync(abs(input.path), 'utf8'); } catch { /* new file */ }
        return { title: file, diffs: [{ path: file, oldText: clip(before, 60000), newText: clip(input.content || '', 60000) }] };
      }
      if (name === 'edit_file') return { title: file, diffs: [{ path: file, oldText: clip(input.old_string || '', 60000), newText: clip(input.new_string || '', 60000) }] };
      if (name === 'search') return { title: input.pattern || 'Search', detail: file || undefined };
      if (name === 'list_files') return { title: input.pattern || file || '.' };
      if (name === 'task') return { title: nameOf(input.description || 'Sub-agent') };
      if (name === 'remember') return { title: 'Remember: ' + String(input.note || '').slice(0, 120) };
      return { title: file || name };
    },
    async run(name, input, options) {
      const result = await impl[name](input, options);
      return typeof result === 'string' ? { text: result, isError: false } : result;
    },
    // Settles once every command has gone, so the folder they ran in can be removed.
    stop() {
      const waits = [...running].map(child => new Promise(done => child.once('close', done)));
      for (const child of running) end(child);
      return Promise.all(waits);
    }
  };
}
