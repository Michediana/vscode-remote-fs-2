import { createHash } from 'crypto';
import { TextDecoder } from 'util';
import * as vscode from 'vscode';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { RemoteFileSystemProvider } from '../fileSystemProvider';

const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
const location = {
  root: z.string().describe('Mounted root URI returned by list_roots'),
  path: z.string().describe('Slash-separated path relative to the mounted root'),
};

export class MountedFiles {
  private writing = false;

  constructor(
    private readonly provider: RemoteFileSystemProvider,
    private readonly roots: () => readonly vscode.WorkspaceFolder[]
  ) {}

  private async resolve(root: string, path: string, create = false) {
    const folder = this.roots().find(folder => folder.uri.toString() === root);
    if (!folder) {
      throw new Error('Remote root is unavailable. Use list_roots to see current mounts.');
    }
    let uri = folder.uri;
    if (path === '' || path === '.') {
      return uri;
    }
    const parts = path.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || /[\\\x00-\x1f\x7f]/.test(part))) {
      throw new Error('Expected a relative path inside the mount.');
    }
    for (const [index, part] of parts.entries()) {
      // Refresh FTP listings before checking links and create-only writes.
      const entry = (await this.provider.readDirectory(uri)).find(([name]) => name === part);
      uri = vscode.Uri.joinPath(uri, part);
      if (!entry && create && index === parts.length - 1) {
        break;
      }
      if (!entry) {
        throw vscode.FileSystemError.FileNotFound(uri);
      }
      if (entry[1] & vscode.FileType.SymbolicLink) {
        throw new Error('The bridge cannot follow symbolic links.');
      }
    }
    return uri;
  }

  server() {
    const server = new McpServer({ name: 'remote-fs-2', version: '1' }, {
      instructions: 'Use list_roots to identify the mounted FTP, FTPS and SFTP folders. Use these tools for their files.',
    });
    server.registerTool('list_roots', {
      description: 'List the remote folders mounted in this VS Code workspace.',
      annotations: { readOnlyHint: true },
    }, async () => result(this.roots().map(f => ({ root: f.uri.toString(), name: f.name }))));

    server.registerTool('list_directory', {
      description: 'List entries in a remote directory. Use "." for the root.',
      inputSchema: location, annotations: { readOnlyHint: true },
    }, async ({ root, path }) => {
      const entries = await this.provider.readDirectory(await this.resolve(root, path));
      return result(entries.map(([name, type]) => ({
        name, type: type & vscode.FileType.SymbolicLink ? 'link' : type === vscode.FileType.Directory ? 'directory' : 'file',
      })));
    });

    server.registerTool('read_file', {
      description: 'Read a remote UTF-8 text file and its revision. Preserve its line endings when editing.',
      inputSchema: location, annotations: { readOnlyHint: true },
    }, async ({ root, path }) => {
      const bytes = await this.provider.readFile(await this.resolve(root, path));
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      if (text.includes('\0')) {
        throw new Error('Expected a UTF-8 text file.');
      }
      return result({ text, revision: digest(bytes) });
    });

    server.registerTool('write_file', {
      description: 'Save complete UTF-8 text directly to the server. Pass the revision from read_file to edit, or "new" to create a file in an existing directory.',
      inputSchema: { ...location, text: z.string(), revision: z.union([z.literal('new'), z.string().regex(/^[a-f0-9]{64}$/)]) },
      annotations: { readOnlyHint: false, destructiveHint: true },
    }, async ({ root, path, text, revision }) => {
      if (this.writing) {
        throw new Error('Another remote save is in progress. Retry after it completes.');
      }
      this.writing = true;
      try {
        const create = revision === 'new';
        const uri = await this.resolve(root, path, create);
        if (!create && revision !== digest(await this.provider.readFile(uri))) {
          throw new Error('File changed on the server. Read it again before saving.');
        }
        if (vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.toString() === uri.toString())) {
          throw new Error('This file has unsaved editor changes. Save or discard them before retrying.');
        }
        if (!this.roots().some(folder => folder.uri.toString() === root)) {
          throw new Error('Remote root is no longer mounted.');
        }
        const bytes = Buffer.from(text, 'utf8');
        await this.provider.writeFile(uri, bytes, { create, overwrite: !create });
        return result({ revision: digest(bytes) });
      } finally {
        this.writing = false;
      }
    });
    return server;
  }
}
