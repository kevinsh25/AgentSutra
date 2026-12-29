// Finding a browser for the tests that drive the real page. Without one they skip, unless the environment says the run must have one:
// the CI job that installs Chrome sets AGENTSUTRA_REQUIRE_BROWSER=1, so a missing browser there fails the test instead of passing it quietly.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
export let playwright = null;
for (const name of ['playwright', 'playwright-core']) { try { playwright = require(name); break; } catch { /* try the next */ } }

export const REQUIRED = process.env.AGENTSUTRA_REQUIRE_BROWSER === '1';
// For { skip } of a test: a reason, or false when a browser is required (the test then runs and fails if it cannot get one).
export const browserSkip = (...reasons) => REQUIRED ? false : reasons.find(Boolean) || (!playwright && 'Playwright is not installed') || false;

// A started Chromium, closed when the test ends. null (and the test skipped) only when no browser is required.
export async function launch(t, cleanup) {
  try {
    if (!playwright) throw new Error('Playwright is not installed');
    const engine = await playwright.chromium.launch(process.env.AGENTSUTRA_TEST_CHROME ? { executablePath: process.env.AGENTSUTRA_TEST_CHROME } : {});
    cleanup(t, () => engine.close());
    return engine;
  } catch (error) {
    if (REQUIRED) throw new Error('A browser is required here (AGENTSUTRA_REQUIRE_BROWSER=1) and could not be started: ' + error.message.split('\n')[0]);
    t.skip('Chromium could not be started: ' + error.message.split('\n')[0]);
    return null;
  }
}
