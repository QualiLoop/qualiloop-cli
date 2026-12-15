/**
 * Connecting an agent to a project: the setup API from the CLI and
 * the MCP server.
 *
 * A setup token in QUALILOOP_SETUP_TOKEN wins when it is set: it names exactly
 * one project (and the ones it created, by number). Without one, the calls act
 * as the signed-in user, on the project named by --project, QUALILOOP_PROJECT
 * or `qualiloop projects use`; with none named they stop, so nothing is written
 * to a project nobody chose. Secrets never pass through here into the output:
 * the project key and a header value are written to the .env file or read from
 * the environment, never printed.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { ApiError, EXIT, type QualiloopClient } from './api.js';
import { resolveProject, setDefaultProject, storedCredentials } from './config.js';

export interface ConnectOptions {
  /** The project named for this call (--project, a tool's project argument), by number. */
  project?: string | number;
}

/** The project a setup answer says it acted on. */
export interface ActedOn {
  project?: { number: number; name: string };
}

const projectHeader = (project: string | number | undefined): Record<string, string> => {
  if (project === undefined || project === '') return {};
  const number = String(project).replace(/^#/, '').trim();
  if (!/^\d+$/.test(number)) {
    throw new ApiError(
      'Name the project by its number here (qualiloop projects shows them).',
      400,
      EXIT.usage,
    );
  }
  return { 'X-Qualiloop-Project': number };
};

/** The credential for a setup call and the project it names, if any. */
const credential = (
  client: QualiloopClient,
  options: ConnectOptions,
  forProject: boolean,
): { token: string; project?: string | number } => {
  const setupToken = process.env.QUALILOOP_SETUP_TOKEN;
  // The token's own project, unless the call names one the token created.
  if (setupToken) return { token: setupToken, project: forProject ? options.project : undefined };
  const token = client.token();
  if (!token) {
    throw new ApiError(
      client.kind === 'cli'
        ? 'Sign in with `qualiloop login`, or set QUALILOOP_SETUP_TOKEN from the project\'s Coding agent settings.'
        : 'Not signed in: call sign_in, then qualiloop_status until it shows the user signed in. Or set QUALILOOP_SETUP_TOKEN from the project\'s Coding agent settings.',
      401,
      EXIT.auth,
    );
  }
  if (!forProject) return { token };
  const project = options.project ?? resolveProject(client.url);
  if (project === undefined || project === '') {
    throw new ApiError(
      client.kind === 'cli'
        ? 'Name the project: -p <number>, QUALILOOP_PROJECT, or `qualiloop projects use <number>` (`qualiloop connect projects` lists them).'
        : 'Name the project by its number in the project argument (connect_projects lists them).',
      400,
      EXIT.usage,
    );
  }
  return { token, project };
};

const call = <T>(
  client: QualiloopClient,
  method: string,
  path: string,
  options: ConnectOptions & { body?: unknown } = {},
): Promise<T> => {
  // Listing and creating projects act on no project.
  const { token, project } = credential(client, options, !path.startsWith('/projects'));
  return client.request<T>(method, `/v1/setup${path}`, {
    token,
    body: options.body,
    headers: projectHeader(project),
  });
};

const mask = (value: unknown): string =>
  typeof value === 'string' && value.length > 8 ? `${value.slice(0, 4)}…${value.slice(-4)}` : '***';

export interface SetupProject {
  project: { name: string; number: number; live_data_enabled: boolean; traces_disabled?: boolean };
  tracing: Record<string, unknown> & { project_key?: string; traces_url?: string };
  request_contract: Record<string, unknown>;
  target: Record<string, unknown> | null;
  outbound_addresses: string[];
}

/** What a coding agent needs to connect the agent, with the project key masked. */
export const info = async (client: QualiloopClient, options: ConnectOptions) => {
  const body = await call<SetupProject>(client, 'GET', '/project', options);
  return {
    ...body,
    tracing: { ...body.tracing, project_key: mask(body.tracing.project_key) },
    note: 'The project key is masked. Write it to the .env file with `qualiloop connect env`.',
  };
};

export const projects = (client: QualiloopClient) => call<Record<string, unknown>>(client, 'GET', '/projects');

export const createProject = (
  client: QualiloopClient,
  body: { name: string; environment?: string; description?: string },
) =>
  call<{ project: { name: string; number: number }; tracing: Record<string, unknown> }>(
    client,
    'POST',
    '/projects',
    { body },
  ).then((created) => ({
    ...created,
    tracing: { ...created.tracing, project_key: mask(created.tracing.project_key) },
  }));

export const updateProject = (
  client: QualiloopClient,
  options: ConnectOptions,
  body: { name?: string; environment?: string; description?: string; traces_disabled?: boolean },
) => call<ActedOn & Record<string, unknown>>(client, 'PATCH', '/project', { ...options, body });

/** Set or replace `NAME=value` lines in an env file, keeping everything else. */
export const upsertEnv = (file: string, values: Record<string, string>): string[] => {
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : [];
  const written: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    const line = `${name}=${value}`;
    const index = lines.findIndex((item) => item.replace(/^export\s+/, '').startsWith(`${name}=`));
    if (index >= 0) lines[index] = line;
    else {
      if (lines.length && lines[lines.length - 1] === '') lines.pop();
      lines.push(line);
    }
    written.push(name);
  }
  writeFileSync(file, `${lines.join('\n').replace(/\n+$/, '')}\n`, { mode: 0o600 });
  return written;
};

/** Read one variable from the environment or an env file, without exposing it. */
export const readEnvValue = (name: string, file?: string): string | undefined => {
  if (process.env[name]) return process.env[name];
  if (file && existsSync(file)) {
    for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = raw.replace(/^export\s+/, '');
      if (line.startsWith(`${name}=`)) {
        return line.slice(name.length + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
      }
    }
  }
  return undefined;
};

/** Whether git ignores the file: null outside a repository or without git. */
export const gitIgnored = (file: string): boolean | null => {
  const absolute = path.resolve(file);
  const checked = spawnSync('git', ['check-ignore', '-q', absolute], {
    cwd: path.dirname(absolute),
    stdio: 'ignore',
  });
  if (checked.status === 0) return true;
  if (checked.status === 1) return false;
  return null;
};

/** What to say about keeping the env file out of git. */
export const gitNote = (file: string, ignored: boolean | null): string =>
  ignored === false
    ? `${file} is not git-ignored. Add it to .gitignore before you commit.`
    : ignored === null
      ? 'Keep the file out of git.'
      : '';

/**
 * Write the project key and the traces address into the agent's env file, as
 * QUALILOOP_PROJECT_KEY and QUALILOOP_OTLP_TRACES_URL (or with a suffix, for
 * a second agent: QUALILOOP_PROJECT_KEY_TRIAGE). Returns the names only, and
 * whether git ignores the file.
 */
export const writeEnv = async (
  client: QualiloopClient,
  options: ConnectOptions & { file: string; suffix?: string },
) => {
  const body = await call<SetupProject>(client, 'GET', '/project', options);
  const suffix = options.suffix ? `_${options.suffix.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}` : '';
  const values: Record<string, string> = {};
  if (body.tracing.project_key) values[`QUALILOOP_PROJECT_KEY${suffix}`] = String(body.tracing.project_key);
  if (body.tracing.traces_url) values[`QUALILOOP_OTLP_TRACES_URL${suffix}`] = String(body.tracing.traces_url);
  const written = upsertEnv(options.file, values);
  return { file: options.file, written, git_ignored: gitIgnored(options.file), project: body.project };
};

/** The name for a new project: the codebase's package name, else its folder's. */
export const codebaseName = (dir: string): string => {
  const read = (file: string): string | undefined => {
    try {
      return readFileSync(path.join(dir, file), 'utf8');
    } catch {
      return undefined;
    }
  };
  let name: string | undefined;
  try {
    const parsed = JSON.parse(read('package.json') ?? 'null') as { name?: unknown } | null;
    if (typeof parsed?.name === 'string') name = parsed.name;
  } catch {
    // Not JSON: try the next.
  }
  name ??= read('pyproject.toml')?.match(/^\s*name\s*=\s*["']([^"']+)["']/m)?.[1];
  const cleaned = (name ?? path.basename(path.resolve(dir))).replace(/^@[^/]+\//, '').trim().slice(0, 240);
  return cleaned.length >= 2 ? cleaned : 'My agent';
};

export interface StartOptions {
  /** The project named for this call: its number or name. */
  project?: string;
  /** The codebase: where the project's name comes from when one is created. */
  dir: string;
  /** The env file to write. */
  file: string;
  /** How the next step is worded: a command to run, or a tool to call. */
  ask: (projects: { number: number; name: string }[]) => string;
}

export interface StartResult {
  project: { number: number; name: string };
  /** True when the account had no project and this one was made for the codebase. */
  created: boolean;
  /** True when the project became the default for this address. */
  default_set: boolean;
  env: { file: string; written: string[]; git_ignored: boolean | null };
}

/**
 * `qualiloop connect [project]`: the project named (or a setup token's own),
 * or a new one when the account has none; never a guess. Makes it the
 * default, and writes the project key and the traces address into the env file.
 */
export const start = async (client: QualiloopClient, options: StartOptions): Promise<StartResult> => {
  if (process.env.QUALILOOP_SETUP_TOKEN) {
    const env = await writeEnv(client, { project: options.project, file: options.file });
    return { project: env.project, created: false, default_set: false, env };
  }
  const named = options.project || resolveProject(client.url);
  let project: { number: number; name: string };
  let created = false;
  if (named) {
    const found = await client.action<{ number: number; name: string }>('get_project', { project: named, window_days: 1 });
    project = { number: found.number, name: found.name };
  } else {
    const listed = await client.action<{ total: number; projects: { number: number; name: string }[] }>(
      'list_projects',
      { limit: 500 },
    );
    if (listed.total > 0) throw new ApiError(options.ask(listed.projects), 400, EXIT.usage);
    const made = await client.action<{ project_number: number; name: string }>('create_project', {
      name: codebaseName(options.dir),
    });
    project = { number: made.project_number, name: made.name };
    created = true;
  }
  // A sign-in from QUALILOOP_TOKEN (CI) has nothing stored to keep a default in.
  const default_set = Boolean(storedCredentials(client.url));
  if (default_set) setDefaultProject(client.url, String(project.number));
  const env = await writeEnv(client, { project: project.number, file: options.file });
  return { project, created, default_set, env };
};

/** The connection modes of PUT /v1/setup/target. */
export const MODES = ['endpoint', 'dify', 'async_session', 'browser', 'elevenlabs', 'gohighlevel'] as const;

/**
 * The secrets a mode block can name a variable for, as `<field>_env`: the
 * value is read here from the environment or the env file, so it never shows
 * in a chat or a command line.
 */
export const SECRET_FIELDS: Record<string, string[]> = {
  observability: ['public_key', 'secret_key', 'api_key'],
  elevenlabs: ['api_key'],
  gohighlevel: ['private_token'],
  browser: ['browserbase_context_id'],
};

/** Put the value of each `<field>_env` variable in a mode block into `<field>`. */
export const resolveSecrets = (body: Record<string, unknown>, envFile?: string): void => {
  for (const [block, names] of Object.entries(SECRET_FIELDS)) {
    const section = body[block];
    if (!section || typeof section !== 'object') continue;
    const fields = section as Record<string, unknown>;
    for (const name of names) {
      const variable = fields[`${name}_env`];
      if (variable === undefined) continue;
      delete fields[`${name}_env`];
      if (typeof variable !== 'string' || !variable) {
        throw new ApiError(`${block}.${name}_env names the variable that holds ${block}.${name}.`, 400, EXIT.usage);
      }
      const value = readEnvValue(variable, envFile);
      if (!value) {
        throw new ApiError(
          `${variable} is not set in the environment${envFile ? ` or in ${envFile}` : ''}.`,
          400,
          EXIT.usage,
        );
      }
      fields[name] = value;
    }
  }
};

export interface TargetInput {
  /** endpoint (the default with base_url), dify, async_session, browser, elevenlabs or gohighlevel. */
  mode?: (typeof MODES)[number];
  /** The endpoint's address; for Dify, a self-hosted Dify's. Left out with a saved connection, it stays. */
  base_url?: string;
  /** `Header-Name: value`. Prefer auth_header_name with auth_header_env. */
  auth_header?: string;
  /** The header's name, with its value read from auth_header_env. */
  auth_header_name?: string;
  /** The variable holding the header's value, read from the environment or env_file. */
  auth_header_env?: string;
  /** A prefix for the value, such as "Bearer ". */
  auth_header_prefix?: string;
  env_file?: string;
  [key: string]: unknown;
}

/**
 * Save how QualiLoop reaches the agent. A header value and a mode's secrets
 * (`elevenlabs.api_key_env`, `gohighlevel.private_token_env`, ...) can come
 * from env variables, so they never show in a chat.
 */
export const saveTarget = async (client: QualiloopClient, options: ConnectOptions, input: TargetInput) => {
  const { auth_header_name, auth_header_env, auth_header_prefix, env_file, ...body } = input;
  resolveSecrets(body, env_file);
  if (auth_header_name && auth_header_env) {
    const value = readEnvValue(auth_header_env, env_file);
    if (!value) {
      throw new ApiError(
        `${auth_header_env} is not set in the environment${env_file ? ` or in ${env_file}` : ''}.`,
        400,
        EXIT.usage,
      );
    }
    body.auth_header = `${auth_header_name}: ${auth_header_prefix ?? ''}${value}`;
  }
  const saved = await call<ActedOn & { target: Record<string, unknown> | null }>(client, 'PUT', '/target', {
    ...options,
    body,
  });
  return saved;
};

export interface Limits {
  /** The most conversations QualiLoop runs against the agent at once; 0 removes it, and QualiLoop runs up to its deployment's default. */
  max_parallel_conversations?: number;
  /** Seconds one reply may take before QualiLoop gives up on the turn. */
  reply_timeout_seconds?: number;
}

/** Settings of the saved endpoint that can change on their own, without the rest. */
export interface TargetSettings extends Limits {
  /** The agent's name, as the connection settings show it. */
  name?: string;
  /** Seconds before the first look for a conversation's traces. */
  trace_fetch_delay_seconds?: number;
  /** Seconds between looks. */
  trace_fetch_interval_seconds?: number;
  /** Seconds after which QualiLoop stops looking. */
  trace_fetch_max_wait_seconds?: number;
}

type TargetAnswer = ActedOn & { target: Record<string, unknown> | null };

/**
 * Change some settings of the saved connection, whatever its mode. Sent
 * without a mode or an address, a save keeps the saved connection and changes
 * only the settings given.
 */
export const updateTarget = async (
  client: QualiloopClient,
  options: ConnectOptions,
  settings: TargetSettings,
  nothingGiven = 'Give at least one setting to change.',
): Promise<TargetAnswer> => {
  const body = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
  if (!Object.keys(body).length) throw new ApiError(nothingGiven, 400, EXIT.usage);
  const current = await call<{ target?: Record<string, unknown> | null }>(client, 'GET', '/project', options);
  if (!current.target) {
    throw new ApiError(
      'No connection is saved for this project yet. Save it first, with these settings in the same request if you like.',
      400,
      EXIT.usage,
    );
  }
  return call<TargetAnswer>(client, 'PUT', '/target', { ...options, body });
};

/** Where the saved connection reaches the agent, in a few words. */
export const targetAddress = (target: Record<string, unknown> | null | undefined): string => {
  if (!target) return 'none yet';
  const block = (name: string) => (target[name] ?? {}) as Record<string, unknown>;
  switch (target.mode) {
    case 'browser':
      return `browser, ${String(block('browser').chat_page_url ?? '')}`;
    case 'elevenlabs': {
      const agent = block('elevenlabs');
      return `ElevenLabs agent ${String(agent.agent_name || agent.agent_id || '')}`.trim();
    }
    case 'gohighlevel':
      return `GoHighLevel location ${String(block('gohighlevel').location_id ?? '')}`;
    case 'async_session':
      return 'session endpoint';
    case 'dify':
      return `Dify, ${String(target.base_url ?? '')}`;
    default:
      return String(target.base_url ?? '');
  }
};

/** Set how hard QualiLoop drives the saved endpoint: conversations at once and the seconds a reply may take. */
export const setLimits = async (
  client: QualiloopClient,
  options: ConnectOptions,
  limits: Limits,
): Promise<TargetAnswer> => {
  // Nothing given: read the saved limits instead of saving.
  if (limits.max_parallel_conversations === undefined && limits.reply_timeout_seconds === undefined) {
    const current = await call<ActedOn & { target?: Record<string, unknown> | null }>(client, 'GET', '/project', options);
    return { project: current.project, target: current.target ?? null };
  }
  return updateTarget(
    client,
    options,
    { max_parallel_conversations: limits.max_parallel_conversations, reply_timeout_seconds: limits.reply_timeout_seconds },
    'Give the conversations at once, the reply timeout, or both.',
  );
};

export interface TraceSettings {
  /** False scores without traces (the project's "Use traces when scoring"). */
  enabled?: boolean;
  delay_seconds?: number;
  interval_seconds?: number;
  max_wait_seconds?: number;
}

/**
 * Whether scoring uses traces (a project setting, admins) and how long
 * QualiLoop waits for them (a setting of the saved endpoint).
 */
export const setTraces = async (client: QualiloopClient, options: ConnectOptions, settings: TraceSettings) => {
  const timing: TargetSettings = {
    trace_fetch_delay_seconds: settings.delay_seconds,
    trace_fetch_interval_seconds: settings.interval_seconds,
    trace_fetch_max_wait_seconds: settings.max_wait_seconds,
  };
  const timingGiven = Object.values(timing).some((value) => value !== undefined);
  if (settings.enabled === undefined && !timingGiven) {
    throw new ApiError('Say on or off, or give the delay, the interval or the max wait.', 400, EXIT.usage);
  }
  const result: ActedOn & { traces_disabled?: boolean; target?: Record<string, unknown> | null } = {};
  if (settings.enabled !== undefined) {
    const updated = await updateProject(client, options, { traces_disabled: !settings.enabled });
    const project = updated.project as { number: number; name: string; traces_disabled?: boolean };
    result.project = { number: project.number, name: project.name };
    result.traces_disabled = project.traces_disabled ?? !settings.enabled;
  }
  if (timingGiven) {
    const saved = await updateTarget(client, options, timing);
    result.project = saved.project;
    result.target = saved.target;
  }
  return result;
};

/** Live traffic: on or off, and optionally how much is stored and scored. */
export interface LiveSettings {
  enabled: boolean;
  /** Share of new live conversations stored, 0 to 100. */
  collect_percent?: number;
  scoring_enabled?: boolean;
  /** Share of stored live conversations scored, 0 to 100. */
  score_percent?: number;
  /** Most live turns stored per period; null removes the limit. */
  turn_limit?: number | null;
  turn_limit_period?: 'day' | 'week' | 'month';
  /** Most live conversations scored per period; null removes the limit. */
  score_limit?: number | null;
  score_limit_period?: 'day' | 'week' | 'month';
}

/** What PUT /v1/setup/knowledge answers. */
export interface KnowledgeAnswer extends ActedOn {
  sources?: { kind: string; name: string; outcome: string; version?: number | null }[];
  retired?: { kind: string; name: string }[];
  kept?: { kind: string; name: string; origin?: string }[];
  skipped?: { kind: string; name: string; reason?: string }[];
  general?: Record<string, string>;
  ui_tools?: string[];
  fill_queued?: boolean;
  change_queued?: boolean;
  change_id?: number | null;
  [key: string]: unknown;
}

/**
 * Fill the agent's system knowledge: its system prompts, tools and
 * documentation as sources, and General. `overwrite` writes General over what
 * is there; only when the user asked for it.
 */
export const saveKnowledge = (
  client: QualiloopClient,
  options: ConnectOptions,
  body: unknown,
  overwrite?: boolean,
) => {
  const payload =
    overwrite && body && typeof body === 'object' ? { ...(body as Record<string, unknown>), overwrite: true } : body;
  return call<KnowledgeAnswer>(client, 'PUT', '/knowledge', { ...options, body: payload });
};

const KIND_LABEL: Record<string, string> = {
  system_prompt: 'system prompt',
  tools: 'tools',
  documentation: 'document',
};

const OUTCOME_LABEL: Record<string, string> = {
  new: 'new',
  unchanged: 'unchanged',
  new_version: 'new version',
  restored: 'restored',
};

/** The answer of a knowledge setup, for a person reading the terminal. */
export const knowledgeRender = (result: KnowledgeAnswer): string => {
  const named = (item: { kind: string; name: string }) => `${KIND_LABEL[item.kind] ?? item.kind}: ${item.name}`;
  const lines: string[] = [];
  const sources = result.sources ?? [];
  lines.push(sources.length ? 'Sources:' : 'No sources sent.');
  for (const item of sources) {
    const version = item.version ? ` (version ${item.version})` : '';
    lines.push(`  ${(OUTCOME_LABEL[item.outcome] ?? item.outcome).padEnd(12)}${named(item)}${version}`);
  }
  if (result.retired?.length) {
    lines.push('Retired, no longer in the code:', ...result.retired.map((item) => `  ${named(item)}`));
  }
  if (result.kept?.length) {
    lines.push(
      'Kept, added by a person (review them in System Knowledge, Sources):',
      ...result.kept.map((item) => `  ${named(item)}`),
    );
  }
  if (result.skipped?.length) {
    lines.push('Skipped:', ...result.skipped.map((item) => `  ${named(item)}${item.reason ? `: ${item.reason}` : ''}`));
  }
  const general = Object.entries(result.general ?? {});
  if (general.length) {
    lines.push(`General: ${general.map(([field, state]) => `${field} ${state}`).join(', ')}`);
  }
  if (result.ui_tools?.length) lines.push(`UI tools: ${result.ui_tools.join(', ')}`);
  lines.push(
    result.fill_queued
      ? 'QualiLoop reads them into the system knowledge now.'
      : result.change_queued
        ? `Recorded as one change${result.change_id ? ` (${result.change_id})` : ''}; QualiLoop reads what changed into the system knowledge. It starts no exploration; to explore the agent again, run qualiloop knowledge explore.`
        : 'Nothing changed in the system knowledge.',
  );
  return lines.join('\n');
};

/** What PUT /v1/setup/judging-instructions answers. */
export interface JudgingInstructionsAnswer extends ActedOn {
  outcome?: 'saved' | 'kept';
  sections?: { section: string; lines: number }[];
  [key: string]: unknown;
}

/**
 * A first, short version of the custom judging instructions, as markdown
 * sections. Saved only while the project has none: a person's text is never
 * replaced.
 */
export const saveJudgingInstructions = (client: QualiloopClient, options: ConnectOptions, text: string) =>
  call<JudgingInstructionsAnswer>(client, 'PUT', '/judging-instructions', { ...options, body: { text } });

/** The answer of the judging instructions setup, for a person reading the terminal. */
export const judgingInstructionsRender = (result: JudgingInstructionsAnswer): string => {
  const sections = (result.sections ?? []).map((item) => `  ${item.section}: ${item.lines}`);
  return [
    result.outcome === 'saved'
      ? 'Saved the custom judging instructions.'
      : 'Kept the custom judging instructions the project already has; nothing was replaced.',
    ...sections,
  ].join('\n');
};

/** What `connect trace-fields` prints: it is no longer needed. */
export const TRACE_FIELDS_GONE =
  'Trace fields are no longer needed: QualiLoop reads the system prompts and tools from each trace by their role. Send the prompts with `qualiloop connect knowledge --file <json>`.';

export const setLive = (client: QualiloopClient, options: ConnectOptions, settings: LiveSettings) =>
  call<ActedOn & Record<string, unknown>>(client, 'PUT', '/live', {
    ...options,
    body: Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined)),
  });

export const checkTraces = (client: QualiloopClient, options: ConnectOptions, sessionId: string) =>
  call<ActedOn & Record<string, unknown>>(client, 'POST', '/check-traces', {
    ...options,
    body: { session_id: sessionId },
  });

export const check = (client: QualiloopClient, options: ConnectOptions) =>
  call<ActedOn & Record<string, unknown>>(client, 'POST', '/check', options);

export const disconnect = (client: QualiloopClient, options: ConnectOptions) =>
  call<ActedOn & Record<string, unknown>>(client, 'DELETE', '/target', options);

/** Read a text from a file, or from stdin with "-". */
export const readText = (file: string): string =>
  file === '-' ? readFileSync(0, 'utf8') : readFileSync(file, 'utf8');

/** Read a JSON body from a file, or from stdin with "-". */
export const readJson = (file: string): unknown => {
  const raw = file === '-' ? readFileSync(0, 'utf8') : readFileSync(file, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new ApiError(`${file} is not valid JSON: ${(error as Error).message}`, 400, EXIT.usage);
  }
};

/**
 * The connect skill, as QualiLoop serves it at /connect/SKILL.md (no sign-in
 * needed), with the address filled in where it says {QUALILOOP_URL}.
 */
export const skill = async (client: QualiloopClient) => {
  const url = `${client.url}/connect/SKILL.md`;
  const reference = `${client.url}/connect/reference.md`;
  const missing = `${url} did not return the guide. Open it in a browser, or pass the app's address with --url (the address you open QualiLoop at).`;
  let text: unknown;
  try {
    text = await client.request('GET', '/connect/SKILL.md', { anonymous: true, headers: { Accept: 'text/markdown, text/plain' } });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) throw new ApiError(missing, 404, EXIT.notFound);
    throw error;
  }
  // An address that serves the app's page for every path answers HTML here.
  if (typeof text !== 'string' || /^\s*</.test(text)) throw new ApiError(missing, 404, EXIT.notFound);
  return { url, reference_url: reference, text: text.replaceAll('{QUALILOOP_URL}', client.url) };
};
