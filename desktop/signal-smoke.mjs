// Checks that SIGTERM, SIGINT and File > Quit end the app within a few seconds (logout, shutdown, Ctrl+C after
// `npm start`) and that a second launch afterwards starts normally, so no instance lock is left behind.
//   xvfb-run -a node signal-smoke.mjs        (also run by `npm run smoke`)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let _electron;
try { ({ _electron } = require('playwright')); }
catch { ({ _electron } = require(join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8', shell: process.platform === 'win32' }).trim(), 'playwright'))); }
const here = fileURLToPath(new URL('.', import.meta.url));
const packaged = process.env.SMOKE_PACKAGED;
const sandbox = mkdtempSync(join(tmpdir(), 'agentsutra-signal-'));
const failures = [];
const check = (ok, message) => { console.log((ok ? 'ok   ' : 'FAIL ') + message); if (!ok) failures.push(message); };
const launch = () => _electron.launch({
  executablePath: packaged || require('electron'),
  args: [...(process.getuid?.() === 0 || process.env.SMOKE_NO_SANDBOX ? ['--no-sandbox'] : []), ...(packaged ? [] : [join(here, 'main.mjs')])],
  env: { ...process.env, AGENTSUTRA_HOME: join(sandbox, 'home'), AGENTSUTRA_USER_DATA: join(sandbox, 'user-data') },
  timeout: 60000
});

try {
  if (process.platform === 'win32') console.log('skipped: signals are not delivered like this on Windows');
  else for (const signal of ['SIGTERM', 'SIGINT', 'menu']) {
    const app = await launch();
    const page = await app.firstWindow();
    await page.waitForSelector('.shell', { timeout: 30000 });
    const child = app.process();
    const exited = new Promise(done => child.once('exit', (code, by) => done({ code, by })));
    const started = Date.now();
    // 'menu' is File > Quit; the evaluate call dies with the app, which is expected.
    if (signal === 'menu') app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.find(i => i.label === 'File').submenu.items.find(i => i.label === 'Quit').click()).catch(() => {});
    else child.kill(signal);
    const result = await Promise.race([exited, new Promise(done => setTimeout(() => done(null), 6000))]);
    check(!!result, signal + ' ended the app within 6 seconds' + (result ? ' (' + (Date.now() - started) + ' ms, code ' + result.code + ')' : ''));
    if (!result) { child.kill('SIGKILL'); continue; }
    const next = await launch();
    const again = await next.firstWindow();
    await again.waitForSelector('.shell', { timeout: 30000 }).then(() => check(true, 'a launch after ' + signal + ' started normally'), () => check(false, 'a launch after ' + signal + ' did not start'));
    await next.close().catch(() => {});
  }
} catch (error) {
  check(false, 'signal smoke crashed: ' + (error?.stack || error));
} finally {
  rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failures.length ? '\nSignal smoke FAILED' : '\nSignal smoke passed');
process.exit(failures.length ? 1 : 0);
