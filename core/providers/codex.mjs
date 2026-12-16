import { forCodex } from '../mcp.mjs';
import { agentEnv, spawnJsonLines } from '../proc.mjs';
import { redact } from '../secrets.mjs';
import { openCodexAppServer } from './codex-app.mjs';
import { codexLaunch } from './derived.mjs';

// `codex exec` cannot ask for approval, so each mode maps to one of its sandboxes.
const SANDBOX = { plan: 'read-only', ask: 'workspace-write', 'auto-edit': 'workspace-write' };

// Codex can run as an app-server that asks before edits and commands, or as one
// `codex exec` process per turn that cannot. The installed program decides: the
// probe in providers/index.mjs asks it, and a program that then fails the
// handshake is replaced by `exec` for the session.
export function openCodex(ctx, definition) {
  if (definition.appServer !== true) return openCodexExec(ctx, definition);
  const app = openCodexAppServer(ctx, definition);
  let exec = null;
  return {
    async send(text) {
      if (exec) return exec.send(text);
      try { return await app.send(text); } catch (error) {
        if (!error.unsupported) throw error;
        ctx.emit.info('Codex\'s app-server could not be used (' + error.message + '), so it cannot ask before edits and commands in this session. Using the sandbox set by the permission mode instead.');
        await app.close();
        exec = openCodexExec(ctx, definition);
        return exec.send(text);
      }
    },
    interrupt: () => (exec || app).interrupt(),
    setMode: mode => (exec || app).setMode(mode),
    setModel: model => (exec || app).setModel(model),
    close: () => Promise.all([app.close(), exec?.close()])
  };
}

// Codex runs one process per turn (`codex exec --json`) and resumes the
// thread by id on the next turn.
export function openCodexExec(ctx, definition) {
  const { emit } = ctx;
  let proc = null, turns = 0, secret = '';

  function item(prefix, event) {
    const data = event.item;
    if (!data || typeof data !== 'object') return;
    const id = prefix + (data.id || data.type);
    const done = event.type === 'item.completed';
    switch (data.type) {
      case 'agent_message':
        if (done && data.text) emit.message(id, data.text);
        return;
      case 'reasoning':
        if (done && data.text) { emit.thinking(id, data.text); emit.done(id); }
        return;
      case 'command_execution':
        return emit.tool({ id, name: 'shell', kind: 'bash', title: data.command || 'Shell command',
          status: !done ? 'running' : data.exit_code === 0 || data.status === 'completed' ? 'ok' : 'error',
          output: data.aggregated_output || '' });
      case 'file_change':
        return emit.tool({ id, name: 'apply_patch', kind: 'edit',
          title: (data.changes || []).map(change => change.path).join(', ') || 'File changes',
          files: (data.changes || []).map(change => ({ path: change.path, change: change.kind })),
          status: !done ? 'running' : data.status === 'failed' ? 'error' : 'ok' });
      case 'mcp_tool_call':
        return emit.tool({ id, name: data.tool, kind: 'mcp', title: (data.server || 'mcp') + ' · ' + (data.tool || 'tool'),
          input: data.arguments, status: !done ? 'running' : data.error || data.status === 'failed' ? 'error' : 'ok',
          output: data.error?.message || (data.result ? JSON.stringify(data.result.structured_content ?? data.result.content ?? data.result) : '') });
      case 'web_search':
        return emit.tool({ id, name: 'web_search', kind: 'web', title: data.query || 'Web search', status: done ? 'ok' : 'running' });
      case 'todo_list':
        return emit.plan((data.items || []).map(entry => ({ text: entry.text, status: entry.completed ? 'completed' : 'pending' })));
      case 'error':
        return emit.error(data.message || 'Codex reported an error.');
      default:
        return;
    }
  }

  return {
    async send(text) {
      const turn = ++turns;
      const launch = definition.derived ? codexLaunch(ctx, definition) : null;
      secret = launch?.secret || '';
      const args = [...(definition.args || []), 'exec'];
      if (ctx.session.providerSessionId) args.push('resume');
      args.push('--json', '--skip-git-repo-check');
      if (launch) args.push(...launch.args, '-m', launch.model);
      else if (ctx.session.model) args.push('-m', ctx.session.model);
      if (ctx.session.mode === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
      else args.push('-c', 'sandbox_mode=' + JSON.stringify(SANDBOX[ctx.session.mode] || 'workspace-write'));
      args.push(...forCodex(ctx.mcpServers));
      if (ctx.session.providerSessionId) args.push(ctx.session.providerSessionId);
      args.push('-');
      return new Promise((resolve, reject) => {
        let failure = null, completed = false;
        proc = spawnJsonLines(definition.command, args, {
          cwd: ctx.cwd, env: launch ? launch.env : agentEnv(),
          onMessage(event) {
            if (event.type === 'thread.started') emit.providerSession(event.thread_id);
            else if (event.type?.startsWith('item.')) item('t' + turn + ':', event);
            else if (event.type === 'turn.completed') {
              completed = true;
              emit.usage({ inputTokens: event.usage?.input_tokens || 0, outputTokens: event.usage?.output_tokens || 0 });
            } else if (event.type === 'turn.failed') failure = event.error?.message || 'The turn failed.';
            else if (event.type === 'error') failure = event.message || 'Codex reported an error.';
          },
          onClose({ code, error, stderr }) {
            proc = null;
            if (error?.code === 'ENOENT') return reject(new Error('Could not start ' + definition.command + '. Is Codex installed?'));
            if (failure) return reject(new Error(redact(failure, secret)));
            if (code !== 0 && !completed) {
              const detail = stderr.split('\n').filter(line => line.trim() && !/^(WARNING|Reading additional input)/.test(line)).slice(-3).join(' ');
              return reject(new Error(redact(detail || 'Codex exited with code ' + code + '.', secret)));
            }
            resolve();
          }
        });
        proc.child.stdin.end(text);
      });
    },
    interrupt() { proc?.stop(); },
    setMode() { /* read from the session at the start of each turn */ },
    setModel() { /* read from the session at the start of each turn */ },
    close() { return proc?.stop(); }
  };
}
