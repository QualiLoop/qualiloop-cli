/**
 * Where the CLI keeps its sign-ins, and which QualiLoop it talks to.
 *
 * Sign-ins are stored per QualiLoop address in `credentials.json` in the
 * user's config directory, readable by the user only (0600, in a 0700
 * directory). Environment variables win over the file, so CI never needs it.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_URL = 'https://app.qualiloop.com';

export interface StoredUser {
  email: string;
  full_name: string | null;
  role: string;
  organization_id: number;
  organization_name: string | null;
}

export interface HostCredentials {
  token: string;
  expires_at?: string | null;
  user?: StoredUser | null;
  /** The project commands use when none is given (`qualiloop projects use`). */
  project?: string | null;
}

interface CredentialsFile {
  default_url?: string;
  hosts: Record<string, HostCredentials>;
}

export const configDir = (): string => {
  if (process.env.QUALILOOP_CONFIG_DIR) return process.env.QUALILOOP_CONFIG_DIR;
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'qualiloop');
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'qualiloop');
};

export const credentialsPath = (): string => path.join(configDir(), 'credentials.json');

export const normalizeUrl = (url: string): string => {
  const trimmed = url.trim().replace(/\/+$/, '');
  // The API lives under /v1 on the same address; a pasted API address works too.
  return trimmed.replace(/\/v1$/, '');
};

/**
 * Windows briefly locks a file that a virus scanner or the indexer just
 * touched, and a disk under load can refuse a read for a moment. Those errors
 * say nothing about the file, so they are tried again for about a second
 * before they count. A missing or unparsable file is answered at once.
 */
const TRANSIENT = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE', 'EAGAIN']);
const pause = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
const retryTransient = <T>(action: () => T): T => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return action();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 10 || !code || !TRANSIENT.has(code)) throw error;
      pause(25 * (attempt + 1));
    }
  }
};

const read = (): CredentialsFile => {
  const file = credentialsPath();
  if (!existsSync(file)) return { hosts: {} };
  try {
    const parsed = JSON.parse(retryTransient(() => readFileSync(file, 'utf8'))) as CredentialsFile;
    return { default_url: parsed.default_url, hosts: parsed.hosts || {} };
  } catch {
    return { hosts: {} };
  }
};

const write = (data: CredentialsFile): void => {
  const dir = configDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = credentialsPath();
  const temp = `${file}.${process.pid}.tmp`;
  // Written to a private temp file and moved into place, so a crash never
  // leaves a half-written file and the token is never world-readable.
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  retryTransient(() => renameSync(temp, file));
  try {
    chmodSync(file, 0o600);
    chmodSync(dir, 0o700);
  } catch {
    // Windows keeps the user profile private by its own ACLs.
  }
};

/** The QualiLoop address: --url, then QUALILOOP_URL, then the last one signed in to. */
export const resolveUrl = (flag?: string): string => {
  const chosen = flag || process.env.QUALILOOP_URL || read().default_url || DEFAULT_URL;
  return normalizeUrl(chosen);
};

export const storedCredentials = (url: string): HostCredentials | undefined =>
  read().hosts[normalizeUrl(url)];

export const saveCredentials = (url: string, credentials: HostCredentials): void => {
  const data = read();
  const key = normalizeUrl(url);
  data.hosts[key] = { ...data.hosts[key], ...credentials };
  data.default_url = key;
  write(data);
};

export const forgetCredentials = (url: string): boolean => {
  const data = read();
  const key = normalizeUrl(url);
  if (!data.hosts[key]) return false;
  delete data.hosts[key];
  write(data);
  return true;
};

export const setDefaultProject = (url: string, project: string | null): void => {
  const data = read();
  const key = normalizeUrl(url);
  const current = data.hosts[key];
  if (!current) throw new Error('Sign in first: qualiloop login');
  data.hosts[key] = { ...current, project };
  write(data);
};

/** The project to use: --project, then QUALILOOP_PROJECT, then the stored default. */
export const resolveProject = (url: string, flag?: string): string | undefined =>
  flag || process.env.QUALILOOP_PROJECT || storedCredentials(url)?.project || undefined;
