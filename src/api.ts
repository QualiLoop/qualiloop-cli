/**
 * Talking to the QualiLoop API.
 *
 * One client for the CLI and the MCP server. It sends the user's CLI sign-in
 * (or QUALILOOP_TOKEN in CI) as a bearer token, runs actions through
 * `POST /v1/actions/{name}`, and turns failures into errors with an exit code.
 */

import { resolveUrl, storedCredentials } from './config.js';

export const VERSION = '0.5.0';

/** Exit codes, documented in `qualiloop --help`. */
export const EXIT = {
  ok: 0,
  /** What was checked failed: a gate said fail, a test found a major problem. */
  failed: 1,
  usage: 2,
  /** Not signed in, the sign-in ended, or the role cannot do this. */
  auth: 3,
  notFound: 4,
  /** Waited past --timeout. */
  timeout: 5,
  /** QualiLoop could not be reached or answered with an error. */
  server: 6,
} as const;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly exitCode: number,
  ) {
    super(message);
  }
}

const exitFor = (status: number): number => {
  if (status === 401 || status === 403) return EXIT.auth;
  if (status === 404) return EXIT.notFound;
  if (status === 400 || status === 409 || status === 422) return EXIT.usage;
  return EXIT.server;
};

const detailOf = (body: unknown, fallback: string): string => {
  if (body && typeof body === 'object' && 'detail' in body) {
    const detail = (body as { detail: unknown }).detail;
    if (typeof detail === 'string') return detail;
    if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
      const nested = detail as { message?: unknown; detail?: unknown; error?: unknown };
      for (const part of [nested.message, nested.error]) {
        if (typeof part === 'string' && part) return part;
      }
      if (nested.detail !== undefined) return detailOf({ detail: nested.detail }, fallback);
    }
    if (Array.isArray(detail)) {
      return detail
        .map((item) =>
          item && typeof item === 'object' && 'msg' in item
            ? `${((item as { loc?: unknown[] }).loc || []).join('.')}: ${(item as { msg: string }).msg}`
            : String(item),
        )
        .join('; ');
    }
  }
  return fallback;
};

export interface ClientOptions {
  url?: string;
  /** A bearer credential to use instead of the stored sign-in. */
  token?: string;
  /** For tests: a fetch to use instead of the global one. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Who reads the answers: the CLI gets hints as commands, the MCP server as tool names. */
  kind?: 'cli' | 'mcp';
  /**
   * Answers a confirmation preview (a change to what the judge flags):
   * true runs the change with its confirm token. Without one, `action` returns the
   * preview as the result, for the agent to show the user (the MCP server).
   */
  confirmer?: (preview: ConfirmationPreview) => Promise<boolean>;
}

/** What the first call of a guarded action returns: nothing has changed yet. */
export interface ConfirmationPreview {
  confirmation_required: true;
  action: string;
  preview: string;
  changes: string[];
  affects: string;
  confirm_token: string;
  expires_in_seconds: number;
}

export const isConfirmationPreview = (value: unknown): value is ConfirmationPreview =>
  Boolean(
    value &&
      typeof value === 'object' &&
      (value as { confirmation_required?: unknown }).confirmation_required === true &&
      typeof (value as { confirm_token?: unknown }).confirm_token === 'string',
  );

export interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
  /** Send no credential (the login endpoints). */
  anonymous?: boolean;
  /** Use this credential for this request only. */
  token?: string;
}

export class QualiloopClient {
  readonly url: string;
  private readonly explicitToken?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  /** Who reads the answers: hints name commands for the CLI, tools for the MCP server. */
  readonly kind: 'cli' | 'mcp';
  private readonly confirmer?: (preview: ConfirmationPreview) => Promise<boolean>;

  constructor(options: ClientOptions = {}) {
    this.url = resolveUrl(options.url);
    this.explicitToken = options.token;
    this.fetchImpl = options.fetchImpl || fetch;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.kind = options.kind ?? 'mcp';
    this.confirmer = options.confirmer;
  }

  /** The credential requests carry: an explicit one, QUALILOOP_TOKEN, or the stored sign-in. */
  token(): string | undefined {
    return this.explicitToken || process.env.QUALILOOP_TOKEN || storedCredentials(this.url)?.token;
  }

  isSignedIn(): boolean {
    return Boolean(this.token());
  }

  async request<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': `qualiloop-cli/${VERSION}`,
      // Hints name commands for the CLI; the change history shows which one made a change.
      'X-Qualiloop-Client': this.kind,
      ...options.headers,
    };
    if (!options.anonymous) {
      const token = options.token || this.token();
      if (!token) {
        throw new ApiError(
          `Not signed in to ${this.url}. Run: qualiloop login${this.url === 'https://app.qualiloop.com' ? '' : ` --url ${this.url}`}`,
          401,
          EXIT.auth,
        );
      }
      headers.Authorization = `Bearer ${token}`;
    }
    let payload: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(options.body);
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.url}${path}`, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new ApiError(`Could not reach QualiLoop at ${this.url}: ${reason}`, 0, EXIT.server);
    }
    const text = await response.text();
    let body: unknown = undefined;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    if (!response.ok) {
      let message = detailOf(body, `${response.status} ${response.statusText}`);
      if (response.status === 429) {
        const retry = response.headers.get('retry-after');
        message = `${message}${retry ? ` Try again in ${retry} seconds.` : ''}`;
      }
      throw new ApiError(message, response.status, exitFor(response.status));
    }
    return body as T;
  }

  /** GET a file (a report's PDF or CSV) as bytes, with the name the server gives it. */
  async download(path: string): Promise<{ data: Buffer; filename?: string }> {
    const token = this.token();
    if (!token) {
      throw new ApiError(`Not signed in to ${this.url}. Run: qualiloop login`, 401, EXIT.auth);
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.url}${path}`, {
        method: 'GET',
        headers: {
          'User-Agent': `qualiloop-cli/${VERSION}`,
          'X-Qualiloop-Client': this.kind,
          Authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new ApiError(`Could not reach QualiLoop at ${this.url}: ${reason}`, 0, EXIT.server);
    }
    if (!response.ok) {
      const text = await response.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // Not JSON: the status says enough.
      }
      throw new ApiError(detailOf(body, `${response.status} ${response.statusText}`), response.status, exitFor(response.status));
    }
    const disposition = response.headers.get('content-disposition') || '';
    const filename = /filename="?([^";]+)"?/i.exec(disposition)?.[1];
    return { data: Buffer.from(await response.arrayBuffer()), filename };
  }

  /**
   * Run one shared action and return its result.
   *
   * A change to what the judge flags answers first with a preview and a confirm
   * token. With a `confirmer` (the CLI), the preview is answered there and, on
   * yes, the same call is sent again with the token; on no, nothing changes and
   * it fails. Without one (the MCP server), the preview is the result.
   */
  async action<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const clean = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
    const body = await this.request<{ result: T }>('POST', `/v1/actions/${name}`, { body: clean });
    if (!this.confirmer || !isConfirmationPreview(body.result)) return body.result;
    const preview = body.result;
    if (!(await this.confirmer(preview))) {
      throw new ApiError('Not confirmed. Nothing changed.', 0, EXIT.failed);
    }
    const confirmed = await this.request<{ result: T }>('POST', `/v1/actions/${name}`, {
      body: { ...clean, confirm_token: preview.confirm_token },
    });
    return confirmed.result;
  }
}
