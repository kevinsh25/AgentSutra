// Rebuild the README terminal capture on Linux using a real pseudo-terminal.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

let y = 89;
const lines = [];
function line(text, color) {
  const safe = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  lines.push('    <text x="34" y="' + y + '" fill="' + color + '">' + safe + '</text>');
  y += 32;
}
for (const action of ['check', 'probe']) {
  const command = 'node agentsutra.mjs ' + action + ' examples/demo.json';
  line('$ ' + command, '#73e8ca');
  const output = execFileSync('script', ['-qefc', command, '/dev/null'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8'
  });
  for (const row of output.trimEnd().split(/\r?\n/)) {
    if (row === '') y += 12;
    else line(row, row.startsWith('OK ') ? '#f2f6ff' : '#b3c6dc');
  }
  y += 12;
}
const document = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 875 ${y-5}" role="img">
  <title>AgentSutra demo manifest and MCP discovery in a terminal</title>
  <rect width="100%" height="100%" fill="#0e1826" rx="15"/>
  <g fill="#60738c"><circle cx="35" cy="29" r="5"/><circle cx="53" cy="29" r="5"/><circle cx="71" cy="29" r="5"/></g>
  <path d="M0 54H875" stroke="#283547"/>
  <g font-family="DejaVu Sans Mono, monospace" font-size="20" xml:space="preserve">
    <text x="840" y="35" fill="#9db5d0" text-anchor="end" font-size="16">AgentSutra  /  terminal</text>
${lines.join('\n')}
  </g>
</svg>
`;
writeFileSync(new URL('terminal.svg', import.meta.url), document);
