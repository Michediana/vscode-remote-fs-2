import { execFile } from 'child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import * as fs from 'fs/promises';
import { createServer, Server, Socket } from 'net';
import { tmpdir } from 'os';
import * as path from 'path';
import { promisify } from 'util';
import * as vscode from 'vscode';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { RemoteFileSystemProvider } from '../fileSystemProvider';
import { MountedFiles } from './tools';

const execute = promisify(execFile);
const stateKey = 'remotefs.claudeBridgeId';

export function registerClaudeBridge(context: vscode.ExtensionContext, provider: RemoteFileSystemProvider, schemes: Set<string>) {
  const roots = () => vscode.workspace.isTrusted
    ? (vscode.workspace.workspaceFolders ?? []).filter(f => schemes.has(f.uri.scheme))
    : [];
  const files = new MountedFiles(provider, roots);
  const clients = new Set<Socket>();
  let listener: Server | undefined;
  let operation = Promise.resolve();
  const storage = context.globalStorageUri.fsPath;
  const relay = path.join(storage, 'claude-relay.cjs');
  const record = (id: string) => path.join(storage, id + '.json');

  function stop() {
    listener?.close();
    listener = undefined;
    for (const socket of clients) {
      socket.destroy();
    }
  }

  async function start(id: string) {
    if (listener) {
      return;
    }
    await fs.mkdir(storage, { recursive: true, mode: 0o700 });
    const relayTemp = relay + '.' + randomUUID();
    await fs.copyFile(context.asAbsolutePath('resources/claude-relay.cjs'), relayTemp);
    await fs.rename(relayTemp, relay);
    const dir = process.platform === 'win32' ? undefined : await fs.mkdtemp(path.join(tmpdir(), 'rfs-'));
    const endpoint = dir ? path.join(dir, 'mcp') : '\\\\.\\pipe\\rfs-' + randomUUID();
    const token = randomBytes(32).toString('hex');
    const server = createServer(socket => {
      clients.add(socket);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => clients.delete(socket));
      socket.setTimeout(5000, () => socket.destroy());
      const authenticate = () => {
        const supplied: Buffer | null = socket.read(token.length);
        if (!supplied) {
          return;
        }
        socket.off('readable', authenticate);
        if (!timingSafeEqual(supplied, Buffer.from(token))) {
          socket.destroy();
          return;
        }
        socket.setTimeout(0);
        const mcp = files.server();
        socket.once('close', () => { void mcp.close(); });
        void mcp.connect(new StdioServerTransport(socket, socket)).catch(() => socket.destroy());
      };
      socket.on('readable', authenticate);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(endpoint, () => { server.off('error', reject); resolve(); });
      });
      const temp = record(id) + '.' + randomUUID();
      await fs.writeFile(temp, JSON.stringify({ endpoint, token }), { mode: 0o600 });
      await fs.rename(temp, record(id));
      listener = server;
    } catch (error) {
      if (server.listening) { server.close(); }
      throw error;
    } finally {
      if (dir) {
        const cleanup = () => { void fs.rmdir(dir).catch(() => undefined); };
        if (server.listening) { server.once('close', cleanup); } else { cleanup(); }
      }
    }
  }

  async function claude(args: string[]) {
    const extension = vscode.extensions.getExtension('anthropic.claude-code');
    const binary = process.platform === 'win32' ? 'claude.exe' : 'claude';
    const bundled = extension && path.join(extension.extensionPath, 'resources', 'native-binary', binary);
    const useBundled = bundled && await fs.stat(bundled).then(st => st.isFile(), () => false);
    await execute(useBundled ? bundled! : binary, ['mcp', ...args], { cwd: storage, timeout: 30000, windowsHide: true });
  }

  async function enable() {
    if (!roots().length || vscode.env.remoteName) {
      throw new Error('Open a trusted local VS Code window with a mounted Remote FS 2 folder first.');
    }
    const current = context.workspaceState.get<string>(stateKey);
    const id = current ?? 'remotefs-' + randomUUID().slice(0, 12);
    await start(id);
    if (!current) {
      try {
        await claude(['add', '--scope', 'user', id, '--', 'node', relay, record(id)]);
        await context.workspaceState.update(stateKey, id);
      } catch (error) {
        stop();
        throw error;
      }
    }
    void vscode.window.showInformationMessage('Remote FS 2 connected. Open a new Claude Code chat and use ' + id + ' to list the remote roots.');
  }

  async function disable() {
    const id = context.workspaceState.get<string>(stateKey);
    if (!id) { return; }
    stop();
    await context.workspaceState.update(stateKey, undefined);
    await fs.rm(record(id), { force: true });
    await claude(['remove', '--scope', 'user', id]);
    void vscode.window.showInformationMessage('Claude Code disconnected from this workspace.');
  }

  function run(action: () => Promise<void>) {
    operation = operation.then(action).catch(error => {
      void vscode.window.showErrorMessage('Remote FS 2: ' + (error instanceof Error ? error.message : String(error)));
    });
    return operation;
  }
  context.subscriptions.push({ dispose: stop },
    vscode.commands.registerCommand('remotefs.connectClaude', () => run(enable)),
    vscode.commands.registerCommand('remotefs.disconnectClaude', () => run(disable))
  );
  const id = context.workspaceState.get<string>(stateKey);
  if (id && vscode.workspace.isTrusted && !vscode.env.remoteName) {
    void run(() => start(id));
  }
}
