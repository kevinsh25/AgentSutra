// Opt-in integration check. Use the desktop executable, not a running editor profile.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const editor = process.argv[2];
if (!editor || process.argv.length !== 3) throw new Error('Pass the path to the VS Code desktop executable.');
const files = path => fileURLToPath(new URL(path, import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'agentsutra-editor-'));
try {
  const folder = join(root, 'workspace');
  const profile = join(root, 'profile');
  mkdirSync(join(folder, '.vscode'), { recursive: true });
  mkdirSync(join(profile, 'User'), { recursive: true });
  const exported = execFileSync(process.execPath, [files('../agentsutra.mjs'), 'export', files('../examples/demo.json'), 'vscode']);
  writeFileSync(join(folder, '.vscode', 'mcp.json'), exported);
  writeFileSync(join(profile, 'User', 'settings.json'), JSON.stringify({
    'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'extensions.autoUpdate': false,
    'workbench.startupEditor': 'none', 'chat.mcp.discovery.enabled': {}, 'chat.mcp.autostart': 'newAndOutdated'
  }));
  console.log('AgentSutra launcher', process.version, process.platform, process.arch);
  // Workspace trust is disabled only for the scratch folder above. No other project or manifest is accepted.
  execFileSync(editor, [
    '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes',
    '--user-data-dir=' + profile, '--extensions-dir=' + join(root, 'extensions'),
    '--extensionDevelopmentPath=' + files('./vscode-smoke'), '--extensionTestsPath=' + files('./vscode-smoke/index.cjs'), folder
  ], { stdio: 'inherit', timeout: 90000 });
  if (!existsSync(join(folder, 'verified'))) throw new Error('VS Code exited without verifying the tools.');
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
