import { html, useEffect, useState } from '/vendor/preact-htm.mjs';
import { api, attempt, useStore } from '/store.mjs';
import { Button, Confirm, Empty, Icon } from '/ui.mjs';
import { ReviewRows, ReviewTop, useReview } from '/views/review.mjs';
import { UpdatePanel } from '/views/update.mjs';

// Line diff of two texts as rows of { type: ' ' | '+' | '-', text }.
export function lineDiff(before, after) {
  const a = before === '' ? [] : before.replace(/\n$/, '').split('\n');
  const b = after === '' ? [] : after.replace(/\n$/, '').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const midA = a.slice(start, endA), midB = b.slice(start, endB);
  const rows = [];
  const context = 3;
  for (let i = Math.max(0, start - context); i < start; i++) rows.push({ type: ' ', text: a[i], a: i + 1, b: i + 1 });
  if (midA.length * midB.length > 250000) {
    midA.forEach((text, i) => rows.push({ type: '-', text, a: start + i + 1 }));
    midB.forEach((text, i) => rows.push({ type: '+', text, b: start + i + 1 }));
  } else {
    const n = midA.length, m = midB.length;
    const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
      table[i][j] = midA[i] === midB[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) { rows.push({ type: ' ', text: midA[i], a: start + i + 1, b: start + j + 1 }); i++; j++; }
      else if (i < n && (j >= m || table[i + 1][j] >= table[i][j + 1])) { rows.push({ type: '-', text: midA[i], a: start + i + 1 }); i++; }
      else { rows.push({ type: '+', text: midB[j], b: start + j + 1 }); j++; }
    }
  }
  for (let i = endA, k = 0; i < a.length && k < context; i++, k++) rows.push({ type: ' ', text: a[i], a: i + 1, b: endB + k + 1 });
  return rows;
}
export function diffStats(diffs) {
  let additions = 0, deletions = 0;
  for (const diff of diffs || []) for (const row of lineDiff(diff.oldText || '', diff.newText || '')) {
    if (row.type === '+') additions++; else if (row.type === '-') deletions++;
  }
  return { additions, deletions };
}

function Rows({ rows }) {
  return html`<table class="diff"><tbody>${rows.map(row => row.type === '@'
    ? html`<tr class="hunk"><td class="ln" colspan="2"></td><td>${row.text}</td></tr>`
    : html`<tr class=${row.type === '+' ? 'add' : row.type === '-' ? 'del' : ''}>
        <td class="ln">${row.a ?? ''}</td><td class="ln">${row.b ?? ''}</td>
        <td><span class="sign">${row.type}</span>${row.text}</td></tr>`)}</tbody></table>`;
}

export function InlineDiff({ diffs }) {
  return html`<div class="inline-diffs">${diffs.map(diff => {
    const rows = lineDiff(diff.oldText || '', diff.newText || '');
    const limited = rows.length > 400 ? rows.slice(0, 400) : rows;
    return html`<div class="diff-wrap"><${Rows} rows=${limited} />
      ${rows.length > 400 && html`<div class="diff-more">${rows.length - 400} more lines. Open Changes to see the full diff.</div>`}</div>`;
  })}</div>`;
}

// Parse one file's unified patch from git into display rows.
function patchRows(patch) {
  const rows = [];
  let a = 0, b = 0, inHunk = false;
  for (const line of patch.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (hunk) { a = +hunk[1]; b = +hunk[2]; inHunk = true; rows.push({ type: '@', text: line }); continue; }
    if (!inHunk || line.startsWith('\\')) continue;
    if (line.startsWith('+')) rows.push({ type: '+', text: line.slice(1), b: b++ });
    else if (line.startsWith('-')) rows.push({ type: '-', text: line.slice(1), a: a++ });
    else if (line.startsWith(' ') || line === '') { if (line === '' && rows.at(-1)?.type === '@') continue; rows.push({ type: ' ', text: line.slice(1), a: a++, b: b++ }); }
  }
  while (rows.length && rows.at(-1).type === ' ' && rows.at(-1).text === '') rows.pop();
  return rows;
}

// The files panel asks for one file's diff to be shown: the path waits here until the changes panel has it listed.
let wanted = null;
export const showDiff = path => { wanted = path; dispatchEvent(new Event('sutra-show-diff')); };

export function FileDiff({ file, open, onToggle, review }) {
  const label = { added: 'A', deleted: 'D', renamed: 'R', modified: 'M' }[file.status] || 'M';
  return html`<section class="file" data-path=${file.path}>
    <button class="file-head" onClick=${onToggle} aria-expanded=${open}>
      <${Icon} name="chevron" size=${14} class=${open ? 'turn' : ''} />
      <span class=${'badge badge-' + file.status}>${label}</span>
      <span class="file-path mono">${file.path}</span>
      <span class="stat"><span class="plus">+${file.additions}</span> <span class="minus">−${file.deletions}</span></span>
    </button>
    ${open && (file.binary ? html`<p class="muted pad">Binary file.</p>`
      : file.linked ? html`<p class="muted pad">This file has more than one name (a hard link), so it is not shown.</p>`
      : file.truncated || !file.patch ? html`<p class="muted pad">Too large to show here.</p>`
      : html`<div class="diff-wrap"><${review ? ReviewRows : Rows} rows=${patchRows(file.patch)} path=${file.path} review=${review} /></div>`)}
  </section>`;
}

// Commit, merge or discard. The Changes panel's buttons and the command palette both call this.
export const gitAction = (sessionId, action, message = '', success) => attempt(() => api('POST', 'sessions/' + sessionId + '/git', { action, message }), success);

export function ChangesPanel({ session, edits, onClose }) {
  const turn = useStore(s => s.turns[session.id] || 0);
  const [data, setData] = useState(null);
  const [closed, setClosed] = useState({});
  const [dialog, setDialog] = useState(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState('');
  const review = useReview(session, data);
  const [look, setLook] = useState(0);
  useEffect(() => { const ask = () => setLook(n => n + 1); addEventListener('sutra-show-diff', ask); return () => removeEventListener('sutra-show-diff', ask); }, []);
  useEffect(() => {   // open the file asked for and bring it into view, once the list has it
    if (!wanted || !data?.files) return;
    const path = wanted;
    if (!data.files.some(file => file.path === path)) { wanted = null; return; }
    wanted = null;
    setClosed(current => ({ ...current, [path]: false }));
    setTimeout(() => [...document.querySelectorAll('.changes .file')].find(node => node.dataset.path === path)?.scrollIntoView({ block: 'start' }), 50);
  }, [look, data]);
  const load = () => api('GET', 'sessions/' + session.id + '/diff').then(setData, () => setData({ git: false, files: [] }));
  // Reload when a turn ends, when the worktree changes state, and shortly after each finished tool call.
  useEffect(() => { load(); }, [session.id, turn, session.worktree?.merged, session.worktree?.removed, session.worktree?.base]);
  useEffect(() => {
    if (!edits) return;
    const timer = setTimeout(load, 300);
    return () => clearTimeout(timer);
  }, [edits]);

  const act = async (action, success) => {
    setBusy(action);
    await gitAction(session.id, action, message, success);
    setBusy('');
    setMessage('');
    load();
  };
  const tree = session.worktree;
  const working = session.status === 'running' || session.status === 'waiting';
  const hasChanges = data?.files?.length > 0;

  return html`<aside class="changes" aria-label="Changes">
    <header>
      <div><h2>Changes</h2>
        ${data?.git && html`<span class="stat"><span class="plus">+${data.additions}</span> <span class="minus">−${data.deletions}</span> · ${data.files.length} ${data.files.length === 1 ? 'file' : 'files'}</span>`}</div>
      <div class="row">
        <button class="icon-btn" onClick=${load} title="Refresh" aria-label="Refresh"><${Icon} name="refresh" /></button>
        <button class="icon-btn" onClick=${onClose} title="Close" aria-label="Close changes"><${Icon} name="x" /></button>
      </div>
    </header>
    ${tree && !tree.removed && html`<div class="tree-info"><${Icon} name="branch" size=${14} />
      <span class="mono">${tree.branch}</span><span class="muted">from ${tree.baseBranch || 'HEAD'}</span>
      ${tree.merged && html`<span class="chip chip-ok">merged</span>`}</div>`}
    ${tree && !tree.removed && html`<${UpdatePanel} session=${session} data=${data} onChange=${load} />`}
    <div class="changes-body">
      <${ReviewTop} session=${session} review=${review} />
      ${!data ? html`<p class="muted pad">Loading…</p>`
        : data.removed ? html`<${Empty} icon="archive" title="Worktree removed">This session's files are gone. The transcript is kept.<//>`
        : !data.git ? html`<${Empty} icon="diff" title="Not a Git repository">${data.note || html`Changes are tracked through Git. To see diffs here, run <code>git init</code> in the project, then remove the project and add it again.`}<//>`
        : !hasChanges ? html`<${Empty} icon="diff" title="No changes yet">Edits the agent makes will show up here as a diff.<//>`
        : data.files.map(file => html`<${FileDiff} key=${file.path} file=${file} open=${!closed[file.path]}
            onToggle=${() => setClosed({ ...closed, [file.path]: !closed[file.path] })} review=${review} />`)}
    </div>
    ${data?.git && !data.removed && html`<footer>
      <input class="input" placeholder=${'Commit message (default: session title)'} value=${message} onInput=${event => setMessage(event.target.value)} aria-label="Commit message" />
      <div class="row wrap">
        <${Button} icon="check" busy=${busy === 'commit'} disabled=${working || !hasChanges} onClick=${() => act('commit')}>Commit<//>
        ${tree && !tree.removed && html`
          <${Button} kind="primary" icon="branch" busy=${busy === 'merge'} disabled=${working || tree.merged || !hasChanges}
            title=${'Commit, then merge ' + tree.branch + ' into ' + (tree.baseBranch || 'the project')} onClick=${() => act('merge', 'Merged into ' + (tree.baseBranch || 'the project') + '.')}>
            Merge into ${tree.baseBranch || 'project'}<//>
          <${Button} kind="ghost-danger" icon="trash" disabled=${working} onClick=${() => setDialog('discard')}>Discard<//>`}
      </div>
      ${working && html`<p class="hint">Wait for the agent to finish, or stop it, before committing.</p>`}
    </footer>`}
    ${dialog === 'discard' && html`<${Confirm} title="Discard this worktree?" danger action="Discard worktree"
      body=${tree.merged ? 'The worktree folder is removed. The branch ' + tree.branch + ' is already merged and is kept.'
        : 'The worktree folder and the branch ' + tree.branch + ' are deleted, including any commits that were not merged. The transcript is kept. This cannot be undone.'}
      onConfirm=${() => act('discard')} onClose=${() => setDialog(null)} />`}
  </aside>`;
}
