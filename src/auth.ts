/**
 * Signing in by approving the CLI in the browser.
 *
 * The CLI asks QualiLoop for a login, opens the approval page, and polls until
 * the user approves it there. The token comes back once and is stored in the
 * config directory. The same flow signs in the MCP server.
 */

import { spawn } from 'node:child_process';
import os from 'node:os';

import { ApiError, EXIT, QualiloopClient } from './api.js';
import { saveCredentials, type StoredUser } from './config.js';

interface LoginStarted {
  device_code: string;
  user_code: string;
  verification_url: string;
  verification_url_complete: string;
  expires_in: number;
  interval: number;
}

interface LoginPolled {
  status: 'pending' | 'slow_down' | 'approved' | 'denied' | 'expired';
  token?: string | null;
  expires_at?: string | null;
  user?: StoredUser | null;
}

export interface LoginProgress {
  /** Called once with the link and the code, before waiting. */
  onStarted?: (started: { url: string; code: string; opened: boolean; expiresIn: number }) => void;
}

/** Open a link in the user's browser. False when there is no browser to open. */
export const openBrowser = (url: string): boolean => {
  if (process.env.QUALILOOP_NO_BROWSER || (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)) {
    return false;
  }
  try {
    const [command, args] =
      process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : process.platform === 'darwin'
          ? ['open', [url]]
          : ['xdg-open', [url]];
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface LoginResult {
  url: string;
  user: StoredUser | null;
  expires_at: string | null;
}

export const login = async (
  client: QualiloopClient,
  options: {
    client?: 'cli' | 'mcp';
    browser?: boolean;
    /** What to do once the code expires; the CLI says to run the same command again. */
    again?: string;
  } & LoginProgress = {},
): Promise<LoginResult> => {
  const started = await client.request<LoginStarted>('POST', '/v1/cli/login', {
    anonymous: true,
    body: { client: options.client || 'cli', hostname: os.hostname() },
  });
  const opened = options.browser === false ? false : openBrowser(started.verification_url_complete);
  options.onStarted?.({
    url: started.verification_url_complete,
    code: started.user_code,
    opened,
    expiresIn: started.expires_in,
  });

  // Waits as long as the code lives: a new user may sign up and verify their email first.
  let interval = Math.max(1, started.interval) * 1000;
  const deadline = Date.now() + started.expires_in * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    let polled: LoginPolled;
    try {
      polled = await client.request<LoginPolled>('POST', '/v1/cli/login/poll', {
        anonymous: true,
        body: { device_code: started.device_code },
      });
    } catch (error) {
      // A dropped connection or a busy server is no answer: ask again.
      if (error instanceof ApiError && error.exitCode === EXIT.server) continue;
      throw error;
    }
    if (polled.status === 'slow_down') {
      interval += 1000;
      continue;
    }
    if (polled.status === 'pending') continue;
    if (polled.status === 'approved' && polled.token) {
      saveCredentials(client.url, {
        token: polled.token,
        expires_at: polled.expires_at ?? null,
        user: polled.user ?? null,
      });
      return { url: client.url, user: polled.user ?? null, expires_at: polled.expires_at ?? null };
    }
    if (polled.status === 'denied') {
      throw new ApiError('The sign-in was denied in the browser.', 403, EXIT.auth);
    }
    break;
  }
  throw new ApiError(
    `The sign-in expired before it was approved. ${options.again ?? 'Run the same command again.'}`,
    408,
    EXIT.timeout,
  );
};
