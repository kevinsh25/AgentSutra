// Runs in VS Code's extension host in an empty, temporary profile. No chat request.
const vscode = require('vscode');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');

exports.run = async () => {
  const text = 'Red green blue';
  const expected = {
    'mcp_local-text_word_count': '3',
    'mcp_local-text_uppercase': text.toUpperCase(),
    'mcp_local-digest_sha256': createHash('sha256').update(text).digest('hex')
  };
  console.log('VS Code', vscode.version);
  // VS Code can finish opening the workspace before it has read mcp.json.
  for (let attempt = 0; attempt < 30; attempt++) {
    const found = vscode.lm.tools.filter(tool => Object.hasOwn(expected, tool.name));
    if (found.length === Object.keys(expected).length) {
      console.log('Discovered', found.map(t => t.name).join(', '));
      for (const { name } of found) {
        const result = await vscode.lm.invokeTool(name, { input: { text }, toolInvocationToken: undefined });
        assert.equal(result.content.map(part => part.value).join(''), expected[name], name);
        console.log('Verified', name, expected[name]);
      }
      const marker = vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, 'verified');
      await vscode.workspace.fs.writeFile(marker, Buffer.from('ok'));
      return;
    }
    if (attempt % 5 === 0) await vscode.commands.executeCommand('workbench.mcp.startServer', '*', { waitForLiveTools: true });
    await delay(750);
  }
  throw new Error('VS Code did not register all three offline tools. Check the editor version and MCP policy.');
};
