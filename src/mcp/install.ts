/**
 * `qualiloop mcp install`: register the MCP server with MCP clients.
 *
 * Writes each client's own MCP configuration, keeping every other server in
 * it. The server is started as this Node and this package's cli.js, so it
 * works whether or not `qualiloop` is on the PATH.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_URL } from '../config.js';

export const CLIENTS = ['claude-code', 'cursor', 'vscode', 'windsurf', 'claude-desktop', 'codex'] as const;
export type McpClient = (typeof CLIENTS)[number];

/** A bare `qualiloop mcp install`: the chat app that cannot run commands. Coding
 * agents that can run commands use the CLI, and are reached with --client. */
export const DEFAULT_CLIENTS: McpClient[] = ['claude-desktop'];

export interface ServerCommand {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export const serverCommand = (url: string): ServerCommand => {
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.js');
  const command: ServerCommand = { command: process.execPath, args: [cli, 'mcp'] };
  if (url !== DEFAULT_URL) command.env = { QUALILOOP_URL: url };
  return command;
};

const home = os.homedir();
const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');

/** Where each client keeps its MCP servers, for the user or for this project. */
export const configFile = (client: McpClient, scope: 'user' | 'project', cwd: string): string | null => {
  switch (client) {
    case 'claude-code':
      return scope === 'project' ? path.join(cwd, '.mcp.json') : null; // user scope: `claude mcp add`
    case 'cursor':
      return scope === 'project' ? path.join(cwd, '.cursor', 'mcp.json') : path.join(home, '.cursor', 'mcp.json');
    case 'vscode':
      return path.join(cwd, '.vscode', 'mcp.json');
    case 'windsurf':
      return path.join(home, '.codeium', 'windsurf', 'mcp_config.json');
    case 'claude-desktop':
      return process.platform === 'win32'
        ? path.join(appData, 'Claude', 'claude_desktop_config.json')
        : process.platform === 'darwin'
          ? path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
          : path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
    case 'codex':
      return path.join(home, '.codex', 'config.toml');
  }
};

const readJsonFile = (file: string): Record<string, unknown> => {
  if (!existsSync(file)) return {};
  const raw = readFileSync(file, 'utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error(`${file} is not valid JSON; fix it or add the server by hand (qualiloop mcp install --print).`);
  }
};

/** The JSON entry for one client, in its own format. */
export const entryFor = (client: McpClient, command: ServerCommand): Record<string, unknown> =>
  client === 'vscode' ? { type: 'stdio', ...command } : { ...command };

const writeJsonConfig = (client: McpClient, file: string, command: ServerCommand): void => {
  const config = readJsonFile(file);
  const key = client === 'vscode' ? 'servers' : 'mcpServers';
  const servers = (config[key] as Record<string, unknown> | undefined) ?? {};
  servers.qualiloop = entryFor(client, command);
  config[key] = servers;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
};

const tomlString = (value: string) => JSON.stringify(value);

export const codexSection = (command: ServerCommand): string => {
  const lines = [
    '[mcp_servers.qualiloop]',
    `command = ${tomlString(command.command)}`,
    `args = [${command.args.map(tomlString).join(', ')}]`,
  ];
  if (command.env) {
    lines.push(
      `env = { ${Object.entries(command.env)
        .map(([key, value]) => `${key} = ${tomlString(value)}`)
        .join(', ')} }`,
    );
  }
  return lines.join('\n');
};

const writeCodex = (file: string, command: ServerCommand): void => {
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : '';
  // Replace our own section, keep every other one.
  const without = existing.replace(/\n?\[mcp_servers\.qualiloop\][\s\S]*?(?=\n\[|$)/, '').trimEnd();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${without ? `${without}\n\n` : ''}${codexSection(command)}\n`);
};

export interface InstallResult {
  client: McpClient;
  done: boolean;
  where: string;
}

export const install = (
  clients: McpClient[],
  options: { scope: 'user' | 'project'; url: string; cwd?: string },
): InstallResult[] => {
  const cwd = options.cwd ?? process.cwd();
  const command = serverCommand(options.url);
  return clients.map((client) => {
    if (client === 'claude-code' && options.scope === 'user') {
      const args = claudeAddArgs(command);
      const ran = spawnSync('claude', args, { stdio: 'pipe', shell: process.platform === 'win32' });
      if (ran.status === 0) return { client, done: true, where: 'claude mcp add --scope user' };
      const byHand = `Run: claude ${args.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')}`;
      // Only a failed start means the CLI is missing; anything else is its own answer.
      const output = `${ran.stderr ?? ''}`.trim() || `${ran.stdout ?? ''}`.trim();
      const missing = Boolean(ran.error) || ran.status === 127 || /not recognized|not found/i.test(output);
      return {
        client,
        done: false,
        where: missing
          ? `Claude Code CLI not found. ${byHand}`
          : `claude mcp add failed: ${output || `exit code ${ran.status}`}. ${byHand}`,
      };
    }
    const file = configFile(client, options.scope, cwd);
    if (!file) return { client, done: false, where: 'not supported' };
    if (client === 'codex') writeCodex(file, command);
    else writeJsonConfig(client, file, command);
    return { client, done: true, where: file };
  });
};

/** The arguments of `claude mcp add` for the user scope, the address included. */
export const claudeAddArgs = (command: ServerCommand): string[] => {
  const args = ['mcp', 'add', '--scope', 'user'];
  for (const [key, value] of Object.entries(command.env ?? {})) args.push('-e', `${key}=${value}`);
  args.push('qualiloop', '--', command.command, ...command.args);
  return args;
};

const LABELS: Record<McpClient, string> = {
  'claude-code': 'Claude Code',
  cursor: 'Cursor (~/.cursor/mcp.json)',
  windsurf: 'Windsurf (~/.codeium/windsurf/mcp_config.json)',
  'claude-desktop': 'Claude Desktop (claude_desktop_config.json)',
  vscode: 'VS Code (.vscode/mcp.json)',
  codex: 'Codex (~/.codex/config.toml)',
};

/** What to paste by hand into each client: for --print and for clients not listed. */
export const snippets = (url: string, clients: readonly McpClient[] = CLIENTS): string => {
  const command = serverCommand(url);
  const quote = (part: string) => (/^[\w./:=@-]+$/.test(part) ? part : JSON.stringify(part));
  const one = (client: McpClient): string => {
    switch (client) {
      case 'claude-code':
        return `  claude ${claudeAddArgs(command).map(quote).join(' ')}`;
      case 'vscode':
        return JSON.stringify({ servers: { qualiloop: entryFor('vscode', command) } }, null, 2);
      case 'codex':
        return codexSection(command);
      default:
        return JSON.stringify({ mcpServers: { qualiloop: entryFor(client, command) } }, null, 2);
    }
  };
  return clients.map((client) => `${LABELS[client]}:\n${one(client)}`).join('\n\n');
};
