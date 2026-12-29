// The command palette's action list and filtering, and dictation's browser-free logic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEVICE_ROUTES } from '../core/remote.mjs';
import { PAGES, arrange, buildActions, filterActions, wantsSearch } from '../web/palette-logic.mjs';
import { collect, dictationStatus, errorText, joinSpoken, recognitionClass } from '../web/dictation-logic.mjs';
import { readFileSync } from 'node:fs';

const ids = list => list.map(action => action.id);
const session = (extra = {}) => ({ id: 's1', status: 'idle', mode: 'ask', ...extra });

test('without a session the palette lists new session and every page', () => {
  const list = buildActions();
  assert.deepEqual(ids(list), PAGES.map(page => 'go:' + page.path));
  assert.equal(list[0].label, 'New session');
  // Every page the app routes to is in the list.
  const app = readFileSync(new URL('../web/app.mjs', import.meta.url), 'utf8');
  const routed = [...app.matchAll(/\b(\w+): html`<\$\{\w+\}/g)].map(match => match[1]).filter(view => !['s', 'g', 't'].includes(view)); // a session, a comparison and a team run open by id, not from the list
  assert.ok(routed.length >= 7, 'found the pages routed in app.mjs: ' + routed);
  for (const view of routed) assert.ok(PAGES.some(page => page.path === view), 'a page in app.mjs is missing from the palette: ' + view);
  for (const action of list) assert.ok(action.run && action.run.type === 'go');
});

test('an open session adds the actions that exist as buttons, and only those that make sense now', () => {
  const idleList = ids(buildActions({ session: session() }));
  for (const id of ['session:mode:auto-edit', 'session:mode:plan', 'session:mode:full', 'session:commit', 'session:changes', 'session:export', 'session:commands']) assert.ok(idleList.includes(id), id);
  assert.ok(!idleList.includes('session:mode:ask'), 'the current mode is not offered');
  assert.ok(!idleList.includes('session:stop'), 'nothing to stop while idle');

  const busy = ids(buildActions({ session: session({ status: 'running' }) }));
  assert.ok(busy.includes('session:stop'));
  assert.ok(!busy.includes('session:commit'), 'the commit button is disabled while the agent works');

  const closed = ids(buildActions({ session: session({ closed: true, status: 'idle' }) }));
  assert.ok(!closed.includes('session:commit') && !closed.some(id => id.startsWith('session:mode:')));
  assert.ok(closed.includes('session:export'));

  assert.ok(ids(buildActions({ session: session({ groupId: 'g1' }) })).includes('session:compare'));
  assert.ok(!ids(buildActions({ session: session() })).includes('session:compare'));
});

test('actions only name the existing code to call', () => {
  const list = buildActions({ session: session({ status: 'waiting' }) });
  const byId = Object.fromEntries(list.map(action => [action.id, action.run]));
  assert.deepEqual(byId['session:stop'], { type: 'stop', id: 's1' });
  assert.deepEqual(byId['session:mode:plan'], { type: 'mode', id: 's1', mode: 'plan' });
  assert.deepEqual(byId['session:export'], { type: 'export', id: 's1' });
  assert.deepEqual(byId['session:changes'], { type: 'panel', panel: 'changes' });
  assert.deepEqual(byId['go:settings'], { type: 'go', path: 'settings' });
  const types = new Set(list.map(action => action.run.type));
  assert.deepEqual([...types].sort(), ['go', 'mode', 'export', 'panel', 'stop'].sort());
});

test('a paired device is offered only what the server lets a device do', () => {
  const list = buildActions({ session: session({ status: 'running', groupId: 'g' }), device: true });
  assert.deepEqual(ids(list), ['go:home', 'session:stop']);
  assert.ok('POST sessions/:id/interrupt' in DEVICE_ROUTES, 'stop is a route a device may call');
  assert.ok('GET state' in DEVICE_ROUTES);
  // Nothing else the palette can do is open to a device: mode change, commit, export, commands, search.
  for (const route of ['PATCH sessions/:id', 'POST sessions/:id/git', 'GET sessions/:id/export', 'POST sessions/:id/commands', 'GET search']) {
    const rule = DEVICE_ROUTES[route];
    assert.ok(!rule || typeof rule === 'function', route + ' is closed to devices (a function rule only allows marking as read)');
  }
  assert.deepEqual(ids(buildActions({ device: true })), ['go:home']);
  assert.equal(wantsSearch('abc', true), false, 'a device never searches');
});

test('typing narrows the actions; ">" shows actions only; plain words still mean search', () => {
  const list = buildActions({ session: session() });
  assert.equal(filterActions(list, '').actions.length, list.filter(action => !action.changes).length);
  assert.equal(filterActions(list, '').only, false);
  assert.deepEqual(ids(filterActions(list, 'sett').actions), ['go:settings']);
  assert.deepEqual(ids(filterActions(list, 'EXPORT markdown').actions), ['session:export']);
  assert.deepEqual(ids(filterActions(list, 'zzzz').actions), []);
  const only = filterActions(list, '> mode');
  assert.equal(only.only, true);
  assert.deepEqual(ids(only.actions).filter(id => id.startsWith('session:mode:')).length, 3);
  assert.ok(!ids(only.actions).includes('session:export'));
  assert.equal(filterActions(list, '>').actions.length, list.length);
  // Words in the label come before words only in the keywords.
  assert.equal(filterActions(list, 'keys').actions[0].id, 'go:models');

  assert.equal(wantsSearch('>settings', false), false);
  assert.equal(wantsSearch('a', false), false);
  assert.equal(wantsSearch('fix bug', false), true);
});

test('dictation: shown only when it is on and the browser has speech recognition', () => {
  const none = {}, plain = { SpeechRecognition: class {} }, prefixed = { webkitSpeechRecognition: class {} };
  assert.equal(recognitionClass(none), null);
  assert.equal(recognitionClass(plain), plain.SpeechRecognition);
  assert.equal(recognitionClass(prefixed), prefixed.webkitSpeechRecognition);
  assert.deepEqual(dictationStatus(true, none), { supported: false, show: false });
  assert.deepEqual(dictationStatus(false, plain), { supported: true, show: false });
  assert.deepEqual(dictationStatus(true, plain), { supported: true, show: true });
  const desktop = { ...plain, navigator: { userAgent: 'Mozilla/5.0 AgentSutra/1 Electron/30.0.0 Chrome/124' } };
  assert.deepEqual(dictationStatus(true, desktop), { supported: false, show: false }, 'the desktop app has no speech service');
});

test('dictation only builds text for the box; it does not send anything', () => {
  assert.equal(joinSpoken('', ' hello there '), 'hello there');
  assert.equal(joinSpoken('Fix the bug', 'in the parser'), 'Fix the bug in the parser');
  assert.equal(joinSpoken('Fix the bug ', 'now'), 'Fix the bug now');
  assert.equal(joinSpoken('Fix', ''), 'Fix');
  const piece = (transcript, isFinal) => Object.assign([{ transcript }], { isFinal });
  assert.deepEqual(collect([piece('one ', true), piece('two ', true), piece('thr', false)]), { final: 'one two ', interim: 'thr' });
  assert.equal(errorText('no-speech'), '');
  assert.match(errorText('not-allowed'), /Allow it for this site/);
  assert.match(errorText('weird'), /stopped \(weird\)/);
  const source = readFileSync(new URL('../web/dictation.mjs', import.meta.url), 'utf8');
  assert.ok(!/fetch\(|XMLHttpRequest|sendBeacon|WebSocket|api\(|MediaRecorder|getUserMedia/.test(source), 'the dictation code records and sends nothing');
});

test('actions that change something appear only after ">", and search results come before the rest', () => {
  const list = buildActions({ session: session() });
  const plain = ids(filterActions(list, '').actions);
  for (const id of ['session:mode:full', 'session:mode:plan', 'session:commit']) assert.ok(!plain.includes(id), id + ' is not offered without ">"');
  assert.ok(plain.includes('session:export') && plain.includes('go:settings') && plain.includes('session:changes'), 'navigation stays');
  // A word typed to search must not reach a mode change, commit or stop.
  for (const word of ['full', 'save', 'git', 'mode', 'plan', 'permission']) {
    assert.ok(!ids(filterActions(list, word).actions).some(id => /mode:|commit/.test(id)), word);
  }
  assert.ok(!ids(filterActions(buildActions({ session: session({ status: 'running' }) }), 'stop').actions).includes('session:stop'));
  const withPrefix = ids(filterActions(list, '> full').actions);
  assert.deepEqual(withPrefix, ['session:mode:full']);
  assert.ok(ids(filterActions(list, '>').actions).includes('session:commit'));
  // Results first, so Enter on the first item opens a session; with ">" only actions.
  const actions = filterActions(list, 'save').actions;
  const order = arrange({ actions, results: [{ id: 'r1' }], only: false });
  assert.equal(order[0].kind, 'result');
  assert.ok(order.slice(1).every(item => item.kind === 'action'));
  const only = arrange({ actions: filterActions(list, '> full').actions, results: [{ id: 'r1' }], only: true });
  assert.ok(only.every(item => item.kind === 'action'));
});

test('the palette waits for the search before Enter runs anything, and the mode menu asks for no confirmation to compare with', () => {
  const view = readFileSync(new URL('../web/views/search.mjs', import.meta.url), 'utf8');
  assert.match(view, /if \(waiting\)/);
  // The composer's mode menu changes the mode with no dialog (web/views/session.mjs), so the palette, which calls the same function, asks for none either.
  const session_ = readFileSync(new URL('../web/views/session.mjs', import.meta.url), 'utf8');
  assert.match(session_, /<\$\{ModeSelect\} value=\$\{session.mode\} onChange=\$\{mode => setSessionMode\(id, mode\)\}/);
});
