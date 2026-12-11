// Runs test/integration/suite.js inside a real VS Code instance.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
// when launched from a VS Code terminal this would make Electron behave as plain Node
delete process.env.ELECTRON_RUN_AS_NODE;

const { runTests } = require('@vscode/test-electron');

async function run() {
  const launchArgs = ['--disable-extensions', '--skip-welcome', '--skip-release-notes'];
  const extensionTestsEnv = {};
  let temp;
  try {
    if (process.env.REMOTEFS_TEST_CLAUDE === '1') {
      // The opt-in test registers a real MCP server with the installed Claude CLI.
      temp = fs.mkdtempSync(path.join(os.tmpdir(), 'remotefs-claude-test-'));
      const workspace = path.join(temp, 'test.code-workspace');
      fs.writeFileSync(workspace, JSON.stringify({ folders: [{ uri: 'ftp://test/' }] }));
      extensionTestsEnv.CLAUDE_CONFIG_DIR = path.join(temp, 'claude');
      fs.mkdirSync(extensionTestsEnv.CLAUDE_CONFIG_DIR);
      extensionTestsEnv.REMOTEFS_TEST_PROFILE = path.join(temp, 'vscode');
      launchArgs.push('--disable-workspace-trust', '--user-data-dir', extensionTestsEnv.REMOTEFS_TEST_PROFILE, workspace);
    }
    await runTests({
      version: process.env.VSCODE_VERSION || 'stable',
      extensionDevelopmentPath: path.resolve(__dirname, '../..'),
      extensionTestsPath: path.resolve(__dirname, 'suite.js'),
      launchArgs,
      extensionTestsEnv,
    });
  } finally {
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  }
}
run().catch(err => {
  console.error(err);
  process.exit(1);
});
