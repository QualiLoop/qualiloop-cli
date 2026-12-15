/**
 * The QualiLoop MCP server (`qualiloop mcp`), over stdio, for coding agents.
 *
 * Its tools are the shared actions, built from the catalog the
 * signed-in QualiLoop serves (the actions that user may run; the bundled copy
 * before sign-in), plus what only runs on the developer's machine:
 * signing in, connecting the agent in the open codebase (writing the .env
 * file, reading a secret from it), and waiting for runs. It signs in with the
 * CLI's sign-in, so `qualiloop login` once is enough for both.
 */

import path from 'node:path';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';

import { ApiError, QualiloopClient, VERSION } from '../api.js';
import { login } from '../auth.js';
import { bundledGuide, loadCatalog, type ActionSpec } from '../catalog.js';
import { resolveProject, storedCredentials } from '../config.js';
import * as connect from '../connect.js';
import { compareBatch, waitForBatch } from '../workflows.js';

/** What only this server adds to the shared guide: the tools on this machine. */
export const LOCAL_INSTRUCTIONS = `Use these tools when the user asks to test their agent, read why a test or a release gate failed, look at the problems QualiLoop found, write or run tests, report a change to the agent, or connect an agent in this codebase to QualiLoop.

- After changing the agent's system prompts, tools or documentation in the code: connect_save_agent_context with the new texts, which records the change; after changing anything else: report_change. Then run_suite (or run_tests), then wait_for_runs, then list_problems for the runs that failed, then get_conversation to read the evidence. When a problem does not matter for this agent, or matters more or less than its tier, calibrate the judge with add_judging_instruction (Judging, in the guide above).
- To connect an agent: connect_agent with the project the user named (it writes the key into .env and returns the steps), then follow the steps; use connect_write_env for keys, never print a key. Give every connect tool the project number (connect_projects lists them); each answer names the project it acted on. With QUALILOOP_SETUP_TOKEN set, the tools use that token's own project. Once connect_check passes, go on with the steps' next steps: connect_set_limits fitted to the agent, the free first exploration, then offer to generate and run the Core suite.
- If a tool says you are not signed in, call sign_in and ask the user to approve it in the browser. Do not ask them to tell you when they are done: call qualiloop_status, which waits for the approval, until it shows them signed in.`;

/**
 * The server's instructions: the operator guide the in-app assistant works
 * from (bundled with the catalog), then what is local to this server.
 */
export const INSTRUCTIONS = [bundledGuide(), '## On this machine', LOCAL_INSTRUCTIONS]
  .filter(Boolean)
  .join('\n\n');

/** How long qualiloop_status waits for a pending sign-in by default, and at most. */
const STATUS_WAIT_SECONDS = 60;
const STATUS_WAIT_MAX_SECONDS = 300;

/** Tools that only exist here, on the developer's machine. */
const LOCAL_TOOLS: Tool[] = [
  {
    name: 'qualiloop_status',
    description:
      'Who is signed in to which QualiLoop, and the default project. Call it first if a tool says you are not signed in, and after sign_in to wait for the approval: while a sign-in waits, it waits with it (up to wait_seconds) and answers once the user has approved.',
    inputSchema: {
      type: 'object',
      properties: {
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: STATUS_WAIT_MAX_SECONDS,
          default: STATUS_WAIT_SECONDS,
          description: 'While a sign-in waits for approval, most seconds to wait for it.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'sign_in',
    description:
      "Sign this MCP server (and the qualiloop CLI) in to QualiLoop. Opens the approval page in the user's browser and returns the link and a code. Tell the user to approve it there and check the code (a new user creates an account from that page first); then call qualiloop_status, which waits for the approval, until it shows them signed in. Do not ask the user to say when they are done.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'wait_for_runs',
    description:
      'Wait until the runs one run_tests or run_suite call started have finished (judged, problems sorted), up to the given minutes, and return them. Finished runs say whether the test passed and how many major and minor problems each found. Once all have finished, comparison holds each test against its previous run (fixed, regressed, still failing, new) and the major and minor problems before and now, as compare_batch returns it. Call it again if it returns before they finish.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: ['integer', 'string'], description: 'The project number or name.' },
        batch: { type: 'string', description: 'The batch_id run_tests or run_suite returned.' },
        minutes: { type: 'integer', minimum: 1, maximum: 10, default: 5, description: 'Most minutes to wait.' },
      },
      required: ['batch'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'connect_agent',
    description:
      "Start connecting the agent in this codebase, in one call: takes the project the user named (number or name), or with none named creates one named after the codebase when the account has no project, and otherwise lists the projects so you can ask the user which. Makes it the default project, writes the project key and traces address into .env (values never returned; says whether git ignores the file), and returns the setup steps (the connect skill) to follow next.",
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: ['integer', 'string'], description: "The project's number or name, as the user gave it." },
        file: { type: 'string', default: '.env', description: 'The env file, inside this workspace.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'connect_info',
    description:
      'Everything needed to connect the agent in this codebase to a QualiLoop project: the request contract of the endpoint QualiLoop calls, the OpenTelemetry traces address, the endpoint saved so far, and the addresses QualiLoop calls from. The project key is masked; write it with connect_write_env. Follow /connect/SKILL.md on the QualiLoop address for the steps.',
    inputSchema: {
      type: 'object',
      properties: { project: { type: 'integer', description: "The project's number." } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'connect_projects',
    description:
      'The projects you can connect agents to, each with its agent name and environment (local, dev, staging, prod), and whether you may create more.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'connect_create_project',
    description:
      'Create a project for another agent in this codebase, or for another environment of an agent: one project per agent and environment, named "<agent> (<environment>)". Admins only. Ask the user before creating projects.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 2, description: "The agent's name, without the environment." },
        environment: { type: 'string', enum: ['local', 'dev', 'staging', 'prod'] },
        description: { type: 'string' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'connect_write_env',
    description:
      "Write the project's key and traces address into an env file of this codebase (QUALILOOP_PROJECT_KEY and QUALILOOP_OTLP_TRACES_URL, with a suffix for a second agent). The values are never returned. Make sure the file is git-ignored.",
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'integer', description: "The project's number." },
        file: { type: 'string', default: '.env', description: 'Path inside this workspace.' },
        suffix: { type: 'string', description: 'For a second agent: TRIAGE gives QUALILOOP_PROJECT_KEY_TRIAGE.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'connect_save_target',
    description:
      "Save how QualiLoop reaches the agent, and where it reads traces. mode: endpoint (the default when base_url is given), dify (the app's Dify preset: Dify's chat address unless base_url names a self-hosted one, its request body, the API key as auth header Authorization), async_session (a session endpoint: async_session holds the protocol, with operations init and send), browser (QualiLoop types into the chat page: browser.chat_page_url and browser.input_selector), elevenlabs (elevenlabs.api_key and agent_id; QualiLoop reads the agent's prompt and success criteria) or gohighlevel (gohighlevel.private_token and location_id). Only the endpoint mode reads a trace source. Never put a secret in the arguments: give auth_header_name and auth_header_env for the header, and <field>_env in a block for its secret (elevenlabs.api_key_env, gohighlevel.private_token_env, browser.browserbase_context_id_env, observability.secret_key_env, observability.api_key_env), the variable holding it, read here from the environment or env_file. system_prompt and grounding_documentation (async_session and browser, which carry no trace) become the project's Connection settings sources. The other fields are those of PUT /v1/setup/target in the skill. Fields left out keep what is saved; with no mode and no base_url the saved connection's settings change.",
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'integer', description: "The project's number." },
        mode: { type: 'string', enum: ['endpoint', 'dify', 'async_session', 'browser', 'elevenlabs', 'gohighlevel'] },
        base_url: { type: 'string', description: 'The full address of the endpoint, reachable from the internet.' },
        auth_header_name: { type: 'string', description: 'Such as X-Agent-Secret or Authorization.' },
        auth_header_env: { type: 'string', description: 'The variable holding the header value, such as QUALILOOP_AGENT_SECRET.' },
        auth_header_prefix: { type: 'string', description: 'Put before the value, such as "Bearer ".' },
        env_file: { type: 'string', default: '.env', description: 'Where to read a variable when the environment lacks it.' },
        response_text_path: { type: 'string' },
        payload_template: { type: 'string' },
        variables: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } },
        unique_variables: { type: 'array', items: { type: 'string' } },
        start_conversation: { type: ['object', 'null'] },
        observability: {
          type: 'object',
          description:
            'Endpoint mode only. Where traces are read: provider otel (QualiLoop tracing, the default), langfuse (host, public_key, secret_key_env), langsmith (api_key_env, host, project) or none (no traces); session_id_path optional.',
        },
        max_parallel_conversations: { type: 'integer' },
        reply_timeout_seconds: { type: 'integer' },
        name: { type: 'string', minLength: 3, description: "The agent's name, as the connection settings show it." },
        trace_fetch_delay_seconds: { type: 'integer', minimum: 0, maximum: 120 },
        trace_fetch_interval_seconds: { type: 'integer', minimum: 1, maximum: 60 },
        trace_fetch_max_wait_seconds: { type: 'integer', minimum: 0, maximum: 600 },
        async_session: { type: 'object', description: 'async_session mode: the session protocol, with operations init and send.' },
        system_prompt: { type: 'string', description: "async_session and browser modes: the agent's system prompt, verbatim." },
        grounding_documentation: { type: 'string', description: 'async_session and browser modes: the documents the agent answers from.' },
        browser: {
          type: 'object',
          description:
            'browser mode: chat_page_url, input_selector, send_button_selector, submit_method (auto, enter_key, button), wait_timeout_seconds (5 to 300), browserbase_context_id_env.',
        },
        elevenlabs: {
          type: 'object',
          description:
            'elevenlabs mode: api_key_env, agent_id, region (global, us, eu, in, sg), default_voice_id, max_reply_ms (0 turns the slow reply check off). Giving agent_id again reads the agent afresh.',
        },
        gohighlevel: {
          type: 'object',
          description:
            'gohighlevel mode: private_token_env, location_id, channel (Live_Chat, WhatsApp, SMS, Instagram, Facebook), agent_id, reply_timeout_seconds (10 to 300), poll_interval_seconds (1 to 30), observability_enabled.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'connect_set_limits',
    description:
      "Set how hard QualiLoop drives the saved endpoint, to fit what the agent can take: max_parallel_conversations, the most conversations at once (0 removes the agent's own limit; QualiLoop then runs up to its deployment's default), and reply_timeout_seconds, the most seconds one reply may take. Give one or both; every other setting of the endpoint stays. Give neither to read the saved values. Set them before the first exploration or tests.",
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'integer', description: "The project's number." },
        max_parallel_conversations: { type: 'integer', minimum: 0, maximum: 100 },
        reply_timeout_seconds: { type: 'integer', minimum: 1, maximum: 600 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'connect_set_traces',
    description:
      "Whether scoring uses the agent's traces, and how long QualiLoop waits for a conversation's traces once its last turn is done. enabled false scores without traces (admins). The timing changes the saved endpoint only: the first look after delay_seconds, then one every interval_seconds, stopping after max_wait_seconds. Give any of them; the rest stays.",
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'integer', description: "The project's number." },
        enabled: { type: 'boolean' },
        delay_seconds: { type: 'integer', minimum: 0, maximum: 120 },
        interval_seconds: { type: 'integer', minimum: 1, maximum: 60 },
        max_wait_seconds: { type: 'integer', minimum: 0, maximum: 600 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'connect_save_agent_context',
    description:
      "Fill the agent's system knowledge from the code: its system prompts, tools and documentation, verbatim, become the sources QualiLoop reads and judges against, and General describes the agent. Give them inline, or as `file`, a JSON file in this workspace with the same fields (better for long prompts). The answer lists each source as new, unchanged or a new version, the ones retired, the ones a person keeps, and the General fields written or kept. Send it again after changing a prompt, a tool or a document. Set overwrite only when the user asked to replace General.",
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'integer', description: "The project's number." },
        file: { type: 'string', description: 'A JSON file in this workspace with the body.' },
        system_prompts: {
          type: 'array',
          description: 'Every system prompt, verbatim; a template as written.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Where it is in the code, such as a path and a variable.' },
              text: { type: 'string' },
              placeholders: {
                type: 'array',
                items: { type: 'string' },
                description: 'Every part filled at run time, exactly as it appears in the text.',
              },
              agent: { type: 'string', description: 'The agent or subagent this prompt instructs, as the code names it.' },
            },
            required: ['name', 'text'],
          },
        },
        tools: {
          type: 'array',
          description: "Every tool the agent can call, with its description and argument schema.",
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, description: { type: 'string' }, parameters: { type: 'object' } },
            required: ['name'],
          },
        },
        documentation: {
          type: 'array',
          description: 'One entry per document in the repository the agent answers from, named by its path, verbatim.',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, text: { type: 'string' } },
            required: ['name', 'text'],
          },
        },
        ui_tools: { type: 'array', items: { type: 'string' } },
        general: {
          type: 'object',
          description: 'From the code and README only: the agent\'s name, a one-sentence summary, and a description of what it is, who uses it and what matters most.',
          properties: { name: { type: 'string' }, summary: { type: 'string' }, description: { type: 'string' } },
          additionalProperties: false,
        },
        overwrite: {
          type: 'boolean',
          description: 'Write General over what is there. Only when the user explicitly asked; otherwise only empty fields are filled.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'connect_save_judging_instructions',
    description:
      "Send a first, short version of the project's custom judging instructions, written from what you know of the agent: markdown with the sections '## Always flag as Major', '## Always flag as Minor', '## Do Not Flag' and '## Other Custom Judging Instructions', one short line each under them. The judge already checks every conversation widely and completely; these lines only steer it: the agent's known intended quirks (Do Not Flag) and a few tweaks of what matters more or less, never a list of checks. Keep it to a few lines that the code, its prompts or the README clearly support. Later, calibrate with add_judging_instruction as results show what matters. Saved only while the project has none: the answer says saved or kept.",
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'integer', description: "The project's number." },
        text: { type: 'string', description: 'The markdown text.' },
        file: { type: 'string', description: 'Or a markdown file in this workspace with the text.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'connect_check_traces',
    description:
      "Check QualiLoop tracing from one session you produced yourself on this machine (a request marked as a QualiLoop test, with your own session id): whether its spans arrived and what they carry. Calls nothing and records nothing.",
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'integer', description: "The project's number." },
        session_id: { type: 'string' },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'connect_check',
    description:
      'Send one real test message to the saved endpoint and report, item by item, what arrived (endpoint reached, reply found, trace matched, spans, model, tokens, steps). Takes up to a minute. Only once the address runs the changes: never against an address that is not deployed yet.',
    inputSchema: {
      type: 'object',
      properties: { project: { type: 'integer', description: "The project's number." } },
      additionalProperties: false,
    },
  },
  {
    name: 'connect_set_live',
    description:
      "Turn the project's live traffic on or off: real users' conversations, sent through QualiLoop tracing, recorded and judged. Ask the user first; it sends real users' data. Admins only. Only when the user asks about how much is stored or scored: collect_percent, scoring_enabled, score_percent, and limits per day, week or month (turn_limit for stored turns, score_limit for scored conversations; null removes a limit). Left out, what is saved stays.",
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'integer', description: "The project's number." },
        enabled: { type: 'boolean' },
        collect_percent: { type: 'integer', minimum: 0, maximum: 100, description: 'Share of new live conversations stored.' },
        scoring_enabled: { type: 'boolean', description: 'Score stored live conversations.' },
        score_percent: { type: 'integer', minimum: 0, maximum: 100, description: 'Share of stored live conversations scored.' },
        turn_limit: { type: ['integer', 'null'], minimum: 0, description: 'The most live turns stored per period; null removes the limit.' },
        turn_limit_period: { type: 'string', enum: ['day', 'week', 'month'] },
        score_limit: { type: ['integer', 'null'], minimum: 0, description: 'The most live conversations scored per period; null removes the limit.' },
        score_limit_period: { type: 'string', enum: ['day', 'week', 'month'] },
      },
      required: ['enabled'],
      additionalProperties: false,
    },
  },
];

/** The workspace files tools may read or write: inside it, nowhere else. */
const workspaceRoot = (): string => path.resolve(process.env.QUALILOOP_WORKSPACE || process.cwd());

export const insideWorkspace = (file: string, root = workspaceRoot()): string => {
  const resolved = path.resolve(root, file);
  const relative = path.relative(root, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new ApiError(`${file} is outside the workspace ${root}.`, 400, 2);
  }
  return resolved;
};

/**
 * An action as an MCP tool. An action that deletes carries the rule to ask the
 * user in the conversation first in its own description, and is
 * marked destructive, so a client that confirms destructive tools asks too. So is
 * one that changes what the judge flags: its first call returns a
 * preview and a confirm token, passed to the agent as the result to show the user.
 */
export const actionTool = (spec: ActionSpec): Tool => ({
  name: spec.name,
  description: spec.description,
  inputSchema: spec.input_schema as Tool['inputSchema'],
  annotations: {
    title: spec.title,
    readOnlyHint: spec.read_only,
    destructiveHint: !spec.read_only && (spec.confirm === 'always' || spec.guarded === true),
    openWorldHint: spec.launches_work,
  },
});

const text = (value: unknown) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
});

const failure = (message: string) => ({ ...text(message), isError: true });

interface Pending {
  url?: string;
  code?: string;
  error?: string;
  /** Settles when the sign-in is approved, denied or expires. */
  settled?: Promise<void>;
}

export const createServer = (client = new QualiloopClient()) => {
  const server = new Server(
    { name: 'qualiloop', version: VERSION },
    { capabilities: { tools: { listChanged: true } }, instructions: INSTRUCTIONS },
  );
  let catalog: ActionSpec[] | undefined;
  let pendingSignIn: Pending | undefined;

  const actions = async (): Promise<ActionSpec[]> => {
    catalog = catalog ?? (await loadCatalog(client));
    return catalog;
  };

  /** After a sign-in the tools are that user's own: drop the list and tell the client. */
  const reloadTools = () => {
    catalog = undefined;
    server.sendToolListChanged().catch(() => undefined);
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const specs = await actions();
    const tools = specs
      .filter((spec) => spec.available)
      .map(actionTool);
    return { tools: [...tools, ...LOCAL_TOOLS] };
  });

  /** The default project (`qualiloop projects use`) for actions that take one. */
  const withProject = (args: Record<string, unknown>, spec?: ActionSpec) => {
    const properties = (spec?.input_schema.properties ?? { project: {} }) as Record<string, unknown>;
    if (!('project' in properties) || args.project !== undefined) return args;
    const project = resolveProject(client.url);
    return project === undefined ? args : { ...args, project };
  };

  const local = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    const project = (args.project ?? resolveProject(client.url)) as string | number | undefined;
    // Connect tools take the default project themselves, and none with a setup token.
    const named = args.project as string | number | undefined;
    switch (name) {
      case 'qualiloop_status': {
        // While a sign-in waits for approval, wait with it, so the agent need not
        // ask the user to say when they have approved.
        const waiting = pendingSignIn;
        if (!client.isSignedIn() && waiting?.settled && !waiting.error) {
          const seconds = Math.min(
            STATUS_WAIT_MAX_SECONDS,
            Math.max(0, Number(args.wait_seconds ?? STATUS_WAIT_SECONDS)),
          );
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([
            waiting.settled,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, seconds * 1000);
            }),
          ]);
          clearTimeout(timer);
        }
        const stored = storedCredentials(client.url);
        if (!client.isSignedIn()) {
          return {
            signed_in: false,
            url: client.url,
            sign_in: pendingSignIn?.error
              ? `The last sign-in failed: ${pendingSignIn.error}`
              : pendingSignIn
                ? `Waiting for approval at ${pendingSignIn.url} (code ${pendingSignIn.code}). Call qualiloop_status again; do not ask the user to say when they are done.`
                : 'Call sign_in.',
          };
        }
        const me = await client.request<Record<string, unknown>>('GET', '/v1/auth/me');
        reloadTools(); // a new sign-in may be another user or QualiLoop version
        return {
          signed_in: true,
          url: client.url,
          email: me.email,
          role: me.role,
          organization: stored?.user?.organization_name ?? null,
          default_project: resolveProject(client.url) ?? null,
        };
      }
      case 'sign_in': {
        if (client.isSignedIn()) return { signed_in: true, url: client.url };
        pendingSignIn = {};
        let settled: Promise<void> = Promise.resolve();
        const started = new Promise<Pending>((resolve) => {
          settled = login(client, {
            client: 'mcp',
            again: 'Call sign_in again.',
            onStarted: ({ url, code }) => {
              pendingSignIn = { url, code, settled };
              resolve(pendingSignIn);
            },
          }).then(
            () => {
              pendingSignIn = undefined;
              reloadTools();
            },
            (error: unknown) => {
              pendingSignIn = { error: error instanceof Error ? error.message : String(error) };
              resolve(pendingSignIn);
            },
          );
        });
        const pending = await started;
        if (pending.error) throw new Error(pending.error);
        return {
          approve_at: pending.url,
          code: pending.code,
          next_step:
            'Tell the user to open the link (it opened in their browser if one is available), check that the page shows this code, and approve; with no account yet, they create one from that page. Do not ask them to tell you when they are done: call qualiloop_status now, which waits up to a minute for the approval, and again each time it answers signed_in false.',
        };
      }
      case 'wait_for_runs': {
        const minutes = Math.min(10, Math.max(1, Number(args.minutes ?? 5)));
        try {
          const runs = await waitForBatch(client, project as string | undefined, String(args.batch), {
            timeoutMinutes: minutes,
          });
          // Each test against its previous run, so the agent can say what the change fixed or broke.
          const comparison = await compareBatch(client, project as string | undefined, String(args.batch)).catch(
            (error: Error) => ({ error: `Could not compare with the previous runs: ${error.message}` }),
          );
          return { all_finished: true, runs, comparison };
        } catch (error) {
          if (error instanceof ApiError && error.exitCode === 5) {
            const listed = await client.action('list_runs', { project, batch: args.batch, limit: 500 });
            return { ...listed, note: `Not finished after ${minutes} minutes. Call wait_for_runs again.` };
          }
          throw error;
        }
      }
      case 'connect_agent': {
        const started = await connect.start(client, {
          project: named === undefined ? undefined : String(named),
          dir: workspaceRoot(),
          file: insideWorkspace(String(args.file ?? '.env')),
          ask: (projects) =>
            `Ask the user which project to connect, then call connect_agent with its number: ${projects
              .map((item) => `#${item.number} ${item.name}`)
              .join(', ')}.`,
        });
        let steps: string;
        try {
          steps = (await connect.skill(client)).text;
        } catch (error) {
          steps = `${error instanceof Error ? error.message : String(error)} Read ${client.url}/connect/SKILL.md for the steps.`;
        }
        return { ...started, git_note: connect.gitNote(started.env.file, started.env.git_ignored) || null, steps };
      }
      case 'connect_info':
        return connect.info(client, { project: named });
      case 'connect_projects':
        return connect.projects(client);
      case 'connect_create_project':
        return connect.createProject(client, {
          name: String(args.name),
          environment: args.environment as string | undefined,
          description: args.description as string | undefined,
        });
      case 'connect_write_env':
        return connect.writeEnv(client, {
          project: named,
          file: insideWorkspace(String(args.file ?? '.env')),
          suffix: args.suffix as string | undefined,
        });
      case 'connect_save_target': {
        const { project: _ignored, env_file, ...rest } = args;
        return connect.saveTarget(client, { project: named }, {
          ...(rest as connect.TargetInput),
          env_file: insideWorkspace(String(env_file ?? '.env')),
        });
      }
      case 'connect_set_limits':
        return connect.setLimits(client, { project: named }, {
          max_parallel_conversations: args.max_parallel_conversations as number | undefined,
          reply_timeout_seconds: args.reply_timeout_seconds as number | undefined,
        });
      case 'connect_save_agent_context': {
        const { project: _ignored, file, overwrite, ...inline } = args;
        const body = file ? connect.readJson(insideWorkspace(String(file))) : inline;
        return connect.saveKnowledge(client, { project: named }, body, Boolean(overwrite));
      }
      case 'connect_save_judging_instructions': {
        const text = args.file ? connect.readText(insideWorkspace(String(args.file))) : String(args.text ?? '');
        return connect.saveJudgingInstructions(client, { project: named }, text);
      }
      case 'connect_check_traces':
        return connect.checkTraces(client, { project: named }, String(args.session_id));
      case 'connect_check':
        return connect.check(client, { project: named });
      case 'connect_set_live': {
        const { project: _ignored, enabled, ...limits } = args;
        return connect.setLive(client, { project: named }, {
          ...(limits as Omit<connect.LiveSettings, 'enabled'>),
          enabled: Boolean(enabled),
        });
      }
      case 'connect_set_traces':
        return connect.setTraces(client, { project: named }, {
          enabled: args.enabled as boolean | undefined,
          delay_seconds: args.delay_seconds as number | undefined,
          interval_seconds: args.interval_seconds as number | undefined,
          max_wait_seconds: args.max_wait_seconds as number | undefined,
        });
      default:
        throw new Error(`Unknown tool ${name}.`);
    }
  };

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    try {
      if (LOCAL_TOOLS.some((tool) => tool.name === name)) return text(await local(name, args));
      const spec = (await actions()).find((item) => item.name === name);
      if (!spec) return failure(`Unknown tool ${name}.`);
      return text(await client.action(name, withProject(args, spec)));
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    }
  });

  return server;
};

/** `qualiloop mcp`: serve over stdio until the client goes away. */
export const serveStdio = async (client = new QualiloopClient()): Promise<void> => {
  const server = createServer(client);
  await server.connect(new StdioServerTransport());
};
