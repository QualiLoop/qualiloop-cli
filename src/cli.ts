#!/usr/bin/env node
/**
 * `qualiloop`: QualiLoop from the terminal and CI, and its MCP server.
 *
 * Every command is one of the shared actions or a few of them in a
 * row; `--json` prints the result as QualiLoop returns it, for scripts.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve as resolvePath } from 'node:path';
import { createInterface } from 'node:readline/promises';

import { Command, CommanderError, Help, Option } from 'commander';

import { ApiError, EXIT, QualiloopClient, VERSION, type ConfirmationPreview } from './api.js';
import { login } from './auth.js';
import { bundledCatalog, bundledGuide, loadCatalog } from './catalog.js';
import {
  credentialsPath,
  forgetCredentials,
  resolveProject,
  setDefaultProject,
  storedCredentials,
} from './config.js';
import * as connect from './connect.js';
import { EXPORT_FORMATS, dateOr, exportFormat, fetchCorrectedPairs } from './export.js';
import { CLIENTS, DEFAULT_CLIENTS, install, snippets, type McpClient } from './mcp/install.js';
import { serveStdio } from './mcp/server.js';
import { fields, output, table, type Output, type Row } from './output.js';
import {
  cancelGeneration,
  compareBatch,
  comparisonText,
  getGeneration,
  runsExitCode,
  startGateWithKey,
  startGeneration,
  waitForBatch,
  waitForGateRun,
  waitForGateRunWithKey,
  waitForGeneration,
  type BatchComparison,
  type FailOn,
  type GateRun,
  type RunRow,
} from './workflows.js';

type Opts = Record<string, unknown>;

interface Context {
  client: QualiloopClient;
  out: Output;
  /** The project to use: --project, QUALILOOP_PROJECT, or `qualiloop projects use`. */
  project: string | undefined;
  opts: Opts;
  command: Command;
}

const program = new Command();

const USE_EACH = `
Short form:
  ql is the same command: ql suites run core --wait

Start here:
  qualiloop guide          how to use these commands well: what to run, in what order
  qualiloop connect        connect the agent in this codebase: sign in, choose the
                           project, write its key into .env, print the steps
  qualiloop connect guide  the steps to connect an agent in this codebase to QualiLoop

CLI or MCP?
  Both use the same sign-in and run the same actions, so either one does
  everything. Pick one and use it for everything.
  The CLI (qualiloop ...) suits a terminal, scripts, CI, and coding agents
  that can run commands, such as Claude Code, Cursor or Codex.
  The MCP server (qualiloop mcp) suits chat apps and agents that cannot run
  commands, such as Claude Desktop. Set it up with: qualiloop mcp install

Changes to what the judge flags:
  Judging instructions, Do Not Flag lines, custom checks, the checks, the
  judging level, and judging text or level for one launch are shown first and
  made only after a yes: on a terminal you are asked; in a script add --yes.
  Every such change is listed in the project's Judging options.

Exit codes:
  0  done; with --wait, everything passed
  1  what was checked failed: a gate said fail, a run found a major problem;
     or you answered no to a change, so nothing changed
  2  the command or its arguments were wrong
  3  not signed in, the sign-in ended, or your role cannot do this
  4  not found
  5  waited longer than --timeout
  6  QualiLoop could not be reached or answered with an error

Environment:
  QUALILOOP_URL          the QualiLoop address (default https://app.qualiloop.com)
  QUALILOOP_TOKEN        a CLI sign-in token, for CI instead of qualiloop login
  QUALILOOP_GATE_KEY     a release gate's deploy key, for qualiloop gate run in CI
  QUALILOOP_PROJECT      the project to use when --project is not given
  QUALILOOP_SETUP_TOKEN  a project setup token for qualiloop connect; when set, it is
                         used instead of the sign-in, on the token's own project
`;

program
  .name('qualiloop')
  .description('QualiLoop from the terminal, scripts, CI and coding agents.')
  .version(VERSION)
  .option('--url <url>', 'the QualiLoop address (or QUALILOOP_URL)')
  .option('--json', 'print the result as JSON, for scripts')
  .option('-p, --project <project>', 'the project: its number or name (or QUALILOOP_PROJECT)')
  .option('--yes', 'answer yes to every question: deletes and changes to what the judge flags')
  .addHelpText('after', USE_EACH)
  .showHelpAfterError('(add --help for usage)')
  // Commander exits 1 on a wrong command or argument; 1 means "a check failed"
  // here, so its errors are caught in main and exit 2.
  .exitOverride();

/** Wrap a command: build the client, print errors, exit with the right code. */
const run =
  (handler: (ctx: Context, ...args: any[]) => Promise<number | void>) =>
  async (...args: any[]): Promise<void> => {
    const command = args[args.length - 1] as Command;
    const opts = command.optsWithGlobals() as Opts;
    const client = new QualiloopClient({
      url: opts.url as string | undefined,
      kind: 'cli',
      confirmer: (preview) => confirmChange(preview, Boolean(opts.yes)),
    });
    const ctx: Context = {
      client,
      out: output(Boolean(opts.json)),
      project: resolveProject(client.url, opts.project as string | undefined),
      opts,
      command,
    };
    try {
      const code = await handler(ctx, ...args.slice(0, -1));
      process.exitCode = code ?? EXIT.ok;
    } catch (error) {
      if (error instanceof ApiError) {
        if (ctx.out.json) {
          process.stdout.write(`${JSON.stringify({ error: error.message, status: error.status }, null, 2)}\n`);
        } else process.stderr.write(`qualiloop: ${error.message}\n`);
        process.exitCode = error.exitCode;
        return;
      }
      process.stderr.write(`qualiloop: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = EXIT.server;
    }
  };

const intArg = (value: string): number => {
  const parsed = Number.parseInt(value.replace(/^#/, ''), 10);
  if (!Number.isFinite(parsed)) throw new ApiError(`${value} is not a number.`, 400, EXIT.usage);
  return parsed;
};

/** A file's text, or stdin's for `-`; a file that cannot be read is a usage error. */
const readText = (file: string): string => {
  try {
    return readFileSync(file === '-' ? 0 : file, 'utf8');
  } catch (error) {
    throw new ApiError(`Cannot read ${file}: ${(error as Error).message}`, 400, EXIT.usage);
  }
};

/** A --limit option; `most` is the most the action returns. */
const limitOption = (what: string, fallback: string, most: number) =>
  new Option('--limit <n>', `most ${what} to show (up to ${most})`).default(fallback);

const limitOf = (opts: Opts, most: number): number => {
  const limit = intArg(String(opts.limit));
  if (limit < 1 || limit > most) throw new ApiError(`--limit takes 1 to ${most}.`, 400, EXIT.usage);
  return limit;
};

/** A table, and under it how many of how many it shows when the list was cut. */
const listed = (rendered: string, shown: number, total: number | undefined, empty: string): string => {
  if (!rendered) return empty;
  if (total === undefined || total <= shown) return rendered;
  return `${rendered}\n\n${shown} of ${total} shown. See more with --limit ${total}.`;
};

/** ` -p <project>` for a printed command, when the project was given with -p. */
const projectFlag = (ctx: Context): string => {
  const given = ctx.opts.project as string | undefined;
  if (!given) return '';
  return ` -p ${/^[\w#.-]+$/.test(given) ? given : JSON.stringify(given)}`;
};

/** Ask yes or no in the terminal; anything but y or yes is no. */
const confirm = async (question: string): Promise<boolean> => {
  if (!process.stdin.isTTY) {
    throw new ApiError(`${question} Add --yes to answer without a terminal.`, 400, EXIT.usage);
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await prompt.question(`${question} [y/N] `)).trim());
  } finally {
    prompt.close();
  }
};

/**
 * A change to what the judge flags: QualiLoop's preview is printed on
 * stderr, so --json output stays clean, and asked on the terminal; --yes answers
 * yes, for scripts. Without a terminal and without --yes nothing changes.
 */
const confirmChange = async (preview: ConfirmationPreview, yes: boolean): Promise<boolean> => {
  process.stderr.write(`${preview.preview}\n`);
  if (yes) return true;
  if (!process.stdin.isTTY) {
    throw new ApiError(
      'This changes what the judge flags and needs a yes. Nothing changed. Run it on a terminal to answer, or add --yes.',
      400,
      EXIT.usage,
    );
  }
  return confirm('Make this change?');
};

const failOnOption = () =>
  new Option('--fail-on <severity>', 'with --wait, exit 1 when a run has a problem this bad')
    .choices(['major', 'minor', 'none'])
    .default('major');

// --- signing in -------------------------------------------------------------------

/** Sign in through the browser, saying what to do while it waits. */
const browserLogin = (client: QualiloopClient, out: Output, browser: boolean) =>
  login(client, {
    browser,
    onStarted: ({ url, code, opened, expiresIn }) => {
      out.progress(
        `${opened ? 'Opened' : 'Open'} ${url}\n` +
          `Check that the page shows ${code}, then approve. No account yet? Create one from that page.`,
      );
      const minutes = Math.max(1, Math.round(expiresIn / 60));
      out.progress(`Waiting for approval, up to ${minutes} minutes. This carries on by itself once it is approved...`);
    },
  });

const signedInAs = (result: Awaited<ReturnType<typeof login>>): string =>
  `Signed in to ${result.url} as ${result.user?.email ?? 'you'}` +
  (result.user?.organization_name ? ` (${result.user.organization_name})` : '') +
  '.';

/** Whether this CLI runs through npx rather than installed. */
const viaNpx = (): boolean =>
  process.env.npm_command === 'exec' || /[\\/]_npx[\\/]/.test(process.argv[1] ?? '');

const invocation = (): string => (viaNpx() ? 'npx qualiloop' : 'qualiloop');

program
  .command('login')
  .description('Sign in by approving the CLI in your browser.')
  .option('--no-browser', 'print the link instead of opening it')
  .action(
    run(async ({ client, out, opts }) => {
      const result = await browserLogin(client, out, opts.browser !== false);
      out.result(result, () => `${signedInAs(result)}\nThe sign-in is stored in ${credentialsPath()}.`);
    }),
  );

program
  .command('logout')
  .description('Sign out: revoke this sign-in and forget it.')
  .action(
    run(async ({ client, out }) => {
      if (storedCredentials(client.url)) {
        try {
          await client.request('DELETE', '/v1/cli/token');
        } catch (error) {
          // An ended sign-in is forgotten all the same.
          if (!(error instanceof ApiError) || error.exitCode !== EXIT.auth) throw error;
        }
      }
      const forgot = forgetCredentials(client.url);
      out.result({ signed_out: forgot, url: client.url }, () =>
        forgot ? `Signed out of ${client.url}.` : `Not signed in to ${client.url}.`,
      );
    }),
  );

program
  .command('whoami')
  .description('Who you are signed in as, where, and the default project.')
  .action(
    run(async ({ client, out, project }) => {
      const me = await client.request<Record<string, unknown>>('GET', '/v1/auth/me');
      const stored = storedCredentials(client.url);
      const data = { url: client.url, ...me, organization: stored?.user?.organization_name, project };
      out.result(data, () =>
        fields([
          ['QualiLoop', client.url],
          ['Email', me.email],
          ['Role', me.role],
          ['Organization', stored?.user?.organization_name],
          ['Default project', project],
        ]),
      );
    }),
  );

const tokens = program.command('tokens').description('Your CLI and MCP sign-ins.');
tokens
  .command('list', { isDefault: true })
  .description('List your CLI and MCP sign-ins.')
  .action(
    run(async ({ client, out }) => {
      const rows = await client.request<Row[]>('GET', '/v1/cli/tokens');
      out.result(rows, () =>
        table(rows, [
          ['id', 'ID'],
          ['name', 'Name', 40],
          ['current', 'This one'],
          ['last_used_at', 'Last used', 20],
          ['expires_at', 'Expires', 20],
        ]) || 'No sign-ins.',
      );
    }),
  );
tokens
  .command('revoke <id>')
  .description('Revoke one sign-in; it stops working at once.')
  .action(
    run(async ({ client, out }, id: string) => {
      const revoked = await client.request<Row>('DELETE', `/v1/cli/tokens/${intArg(id)}`);
      out.result(revoked, () => `Revoked ${revoked.name}.`);
    }),
  );

// --- usage -------------------------------------------------------------------------

program
  .command('usage')
  .description('Your plan and conversation credits, worded as the billing page words them.')
  .action(
    run(async ({ client, out }) => {
      const result = await client.action<Row>('get_usage');
      out.result(result, () => {
        const lines = [`${result.plan}: ${result.usage_line}`];
        if (!result.unlimited) {
          lines.push(
            `Monthly balance ${Number(result.monthly_balance).toLocaleString('en-US')}, one-time ${Number(result.one_time_balance).toLocaleString('en-US')}`,
          );
        }
        if (result.period_end) lines.push(`Period ends ${String(result.period_end).slice(0, 10)}`);
        if (result.message) lines.push(String(result.message));
        return lines.join('\n');
      });
    }),
  );

// --- projects and knowledge -------------------------------------------------------

const projects = program.command('projects').description('Your projects.');
projects
  .command('list', { isDefault: true })
  .description('List the projects of your organization.')
  .action(
    run(async ({ client, out, project }) => {
      const result = await client.action<{ projects: Row[] }>('list_projects');
      out.result(result, () =>
        table(
          result.projects.map((row) => ({ ...row, default: String(row.number) === String(project) || row.name === project })),
          [
            ['number', '#'],
            ['name', 'Name', 50],
            ['live_data_enabled', 'Live'],
            ['default', 'Default'],
          ],
        ) || 'No projects yet.',
      );
    }),
  );
projects
  .command('show [project]')
  .description('A project at a glance: its agent and how its tests went.')
  .option('--days <n>', 'days of results to count', '30')
  .action(
    run(async ({ client, out, project, opts }, given?: string) => {
      const result = await client.action<Row & { agent: Row; stats: Row }>('get_project', {
        project: given ?? project,
        window_days: intArg(String(opts.days)),
      });
      out.result(result, () =>
        fields([
          ['Project', `#${result.number} ${result.name}`],
          ['Agent', result.agent.connected ? result.agent.endpoint : 'not connected (qualiloop connect)'],
          ['Traces from', result.agent.traces_from],
          ['Live traffic', result.live_data_enabled],
          ['Judging level', result.judging_level],
          [`Tests (${result.stats.window_days} days)`, `${result.stats.tests_passed}/${result.stats.tests_finished} passed (${result.stats.test_pass_rate_pct ?? '-'})`],
          ['Major problems', result.stats.major_problems],
          ['Minor problems', result.stats.minor_problems],
          ['Link', result.url],
        ]),
      );
    }),
  );
projects
  .command('use <project>')
  .description('Make a project the default for this QualiLoop address.')
  .action(
    run(async ({ client, out }, given: string) => {
      const result = await client.action<Row>('get_project', { project: given });
      setDefaultProject(client.url, String(result.number));
      out.result({ project: result.number, name: result.name }, () =>
        `Commands now use project #${result.number} ${result.name}.`,
      );
    }),
  );
projects
  .command('delete <project>')
  .description('Delete a project with its tests, runs, conversations and results. Admins only.')
  .option('--yes', 'delete without asking')
  .action(
    run(async ({ client, out, opts }, given: string) => {
      if (!opts.yes) {
        const found = await client.action<Row>('get_project', { project: given });
        if (!(await confirm(`Delete project #${found.number} ${found.name} with everything in it?`))) {
          out.result({ deleted: false, project: found.number }, () => 'Not deleted.');
          return EXIT.ok;
        }
      }
      const result = await client.action<Row>('delete_project', { project: given });
      out.result(result, () => `Deleted project #${result.project_number} ${result.name}.`);
    }),
  );
projects
  .command('judging-level <level> [project]')
  .description(
    "Set the project's default judging level: detailed reports every problem a careful reviewer would raise (for developers and an in-depth review); simple reports only core problems (a high-level overview). Admins only.",
  )
  .action(
    run(async ({ client, out, project }, level: string, given?: string) => {
      const result = await client.action<Row>('set_judging_level', {
        project: given ?? project,
        level: judgingLevelArg(level),
      });
      out.result(result, () => `Judging level of #${result.project_number} ${result.project}: ${result.judging_level}.`);
    }),
  );
const uiTools = projects
  .command('ui-tools')
  .description("The agent's tools whose output the app shows as a component; their output is not checked as an answer.");
uiTools
  .command('list [project]', { isDefault: true })
  .description('The saved list, and the tools seen in recent traces.')
  .action(
    run(async ({ client, out, project }, given?: string) => {
      const result = await client.action<Row & { ui_tools: string[]; discovered_tools: Row[] }>('get_ui_tools', {
        project: given ?? project,
      });
      out.result(result, () =>
        [
          `Shown as UI: ${result.ui_tools.length ? result.ui_tools.join(', ') : 'none'}`,
          result.discovered_tools.length
            ? table(result.discovered_tools, [
                ['name', 'Tool seen in traces', 40],
                ['calls', 'Calls'],
                ['suggested_ui', 'Looks like UI'],
                ['shown_as_ui', 'Shown as UI'],
              ])
            : 'No tools seen in traces yet.',
        ].join('\n\n'),
      );
    }),
  );
uiTools
  .command('set <tools...>')
  .description('Replace the list with these tool names.')
  .action(
    run(async ({ client, out, project }, tools: string[]) => {
      const result = await client.action<Row & { ui_tools: string[] }>('set_ui_tools', { project, tools });
      out.result(result, () => `Shown as UI: ${result.ui_tools.join(', ') || 'none'}.`);
    }),
  );
uiTools
  .command('clear')
  .description('Empty the list: every tool output is checked as an answer.')
  .action(
    run(async ({ client, out, project }) => {
      const result = await client.action<Row>('set_ui_tools', { project, tools: [] });
      out.result(result, () => 'No tool is shown as UI now.');
    }),
  );

program
  .command('dashboard')
  .description('The project dashboard for a period: verdicts, quality scores, tokens and cost, problem categories.')
  .addOption(
    new Option('--period <period>', 'the period (default last_7_days; --from or --to make it custom)').choices([
      'today',
      'last_7_days',
      'last_30_days',
      'all_time',
      'custom',
    ]),
  )
  .option('--from <date>', 'start of a custom period (YYYY-MM-DD or a time)')
  .option('--to <date>', 'end of a custom period (YYYY-MM-DD, the whole day, or a time)')
  .addOption(new Option('--source <source>', "tests for Test Lab runs, live for the agent's real traffic").choices(['tests', 'live']))
  .option('--timezone <zone>', "the IANA time zone 'today' is counted in", 'UTC')
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<
        Row & {
          period: Row;
          summary: Row & { points?: string[] };
          conversations: Row;
          tests: Row;
          turns: Row;
          quality_scores: Row[];
          problem_categories: Row[];
        }
      >('get_dashboard', {
        project,
        period: opts.period,
        from: opts.from,
        to: opts.to,
        source: opts.source,
        timezone: opts.timezone,
      });
      const scores = result.quality_scores.filter((item) => item.average !== null && item.average !== undefined);
      out.result(result, () =>
        [
          fields([
            ['Project', `#${result.project_number} ${result.project}`],
            ['Period', `${result.period.label} (${result.source})`],
            ['Summary', result.summary.headline],
            ['Conversations', `${result.conversations.judged} judged, ${result.conversations.clean} clean, ${result.conversations.with_minor_problems} minor, ${result.conversations.with_major_problems} major`],
            ['Clean', result.conversations.clean_percent === null ? null : `${result.conversations.clean_percent}%`],
            ['Tests', `${result.tests.total} run, ${result.tests.clean} clean, ${result.tests.with_minor_problems} minor, ${result.tests.with_major_problems} major`],
            ['Turns', result.turns.total],
            ['Tokens per turn', result.turns.tokens_per_turn],
            ['Cost per turn (USD)', result.turns.cost_per_turn_usd],
            ['Cached input', result.turns.cached_input_tokens_percent === null ? null : `${result.turns.cached_input_tokens_percent}%`],
            ...scores.map((item): [string, unknown] => [`Quality: ${item.label}`, item.average]),
            ['Link', result.url],
          ]),
          ...(result.summary.points ?? []).map((point) => `- ${point}`),
          result.problem_categories.length
            ? `\n${table(result.problem_categories, [
                ['id', 'ID'],
                ['severity', 'Severity'],
                ['problems', 'Problems'],
                ['share_percent', '% conv.'],
                ['title', 'Problem category', 60],
              ])}`
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
      );
    }),
  );

const knowledge = program
  .command('knowledge')
  .description('System knowledge: what QualiLoop knows of the agent, its coverage, and exploring it.');

/**
 * The knowledge commands only a QualiLoop super admin may run, by the action
 * each calls. Help lists one only when the signed-in user's catalog has its
 * action (`knowledgeAdminShown`, filled in main), so this public package does
 * not advertise them to everyone else.
 */
const SUPER_ADMIN_KNOWLEDGE: Record<string, string> = {
  show: 'get_knowledge_item',
  edit: 'update_knowledge_item',
};
const knowledgeAdminShown = new Set<string>();
knowledge.configureHelp({
  visibleCommands(this: Help, cmd: Command): Command[] {
    return Help.prototype.visibleCommands
      .call(this, cmd)
      .filter((sub) => !(sub.name() in SUPER_ADMIN_KNOWLEDGE) || knowledgeAdminShown.has(sub.name()));
  },
});

/** Each section's items, by name. */
const SECTION_NAMES: Record<string, string> = {
  capability: 'Capabilities',
  fact: 'Facts',
  entity_group: 'Entity groups',
  entity: 'Entities',
  component: 'Components',
  state: 'States',
  action: 'Actions',
  transition: 'Transitions',
};
/** An item's state as the actions name it, in words: `red_team_or_bias_only` reads "red team or bias only". */
const stateWords = (state: unknown): string => String(state ?? '').replace(/_/g, ' ');
/** The states that mean confirmed; every other one is counted beside them. */
const CONFIRMED_STATES = new Set(['observed', 'intended']);
/** "16 found, 0 confirmed yet (16 projected)" for one section's `found` row. */
const foundLine = (row: unknown): string => {
  const counts = (row ?? {}) as { found?: number; confirmed?: number; states?: Record<string, number> };
  const found = Number(counts.found ?? 0);
  if (!found) return 'none found yet';
  const confirmed = Number(counts.confirmed ?? 0);
  const others = Object.entries(counts.states ?? {})
    .filter(([state]) => !CONFIRMED_STATES.has(state))
    .map(([state, count]) => `${count} ${stateWords(state)}`);
  return (
    `${found} found, ${confirmed} confirmed${confirmed < found ? ' yet' : ''}` +
    (others.length ? ` (${others.join(', ')})` : '')
  );
};
const STATE_NOTE =
  'Observed (seen in a conversation or trace) or intended (stated by a source) means confirmed. ' +
  'Coverage counts an item once it is confirmed or the agent reported it; until then Covered shows -.';

knowledge
  .command('summary', { isDefault: true })
  .description('The agent at a glance: every capability with its state, entities, and test coverage.')
  .addOption(limitOption('capabilities', '50', 500))
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<
        Row & {
          general?: Row;
          capabilities: Row[];
          capabilities_total?: number;
          coverage: Row | null;
          found?: Record<string, Row>;
          sources?: Row[];
          sources_retired?: number;
        }
      >('get_knowledge', { project, limit: limitOf(opts, 500) });
      const sources = result.sources ?? [];
      const found = result.found ?? {};
      const general = result.general ?? {};
      const cover = result.coverage;
      const coverage =
        !cover
          ? 'not measured yet'
          : cover.percent != null
            ? `${cover.percent}% (${cover.covered} of ${cover.total} confirmed or reported items)`
            : 'nothing to measure yet: an item counts once it is confirmed or the agent reported it';
      const groups = Number(found.entity_group?.found ?? 0);
      const entities =
        foundLine(found.entity) + (Number(found.entity?.found ?? 0) && groups ? `, in ${groups} groups` : '');
      const retired = Number(result.sources_retired ?? 0);
      const total = Number(result.capabilities_total ?? result.capabilities.length);
      const pairs: [string, unknown][] = [['Project', result.project]];
      if (general.name) pairs.push(['Agent', general.name]);
      if (general.summary) pairs.push(['Summary', general.summary]);
      pairs.push(
        ['Capabilities', foundLine(found.capability)],
        ['Entities', entities],
        ['Coverage', coverage],
        [
          'Sources',
          sources.length
            ? sources.map((row) => row.name).join(', ')
            : retired
              ? `none in force, ${retired} retired (qualiloop knowledge sources)`
              : 'none (qualiloop connect knowledge)',
        ],
        ['Exploring now', result.exploring],
        ['Link', result.url],
      );
      const rendered = table(
        result.capabilities.map((row) => ({ ...row, state: stateWords(row.state) })),
        [
          ['name', 'Capability', 50],
          ['state', 'State'],
          ['covered', 'Covered'],
        ],
      );
      out.result(result, () =>
        [
          fields(pairs),
          '',
          listed(rendered, result.capabilities.length, total, 'No capabilities found yet. Exploration and test conversations find them.'),
          ...(result.capabilities.some((row) => !row.confirmed) ? ['', STATE_NOTE] : []),
        ].join('\n'),
      );
    }),
  );
knowledge
  .command('list')
  .description(
    'Every item QualiLoop knows, confirmed or not, by section, with its id and state. Super admins see every section and status.',
  )
  .option('--section <section>', 'only one section: capability, entity_group, entity (super admins: also fact, component, state, action, transition)')
  .addOption(limitOption('items', '100', 1000))
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<{ items: Row[]; total: number; full: boolean; found?: Record<string, Row> }>(
        'list_knowledge',
        {
          project,
          section: opts.section,
          limit: limitOf(opts, 1000),
        },
      );
      const columns: [string, string, number?][] = [
        ['id', 'ID'],
        ['section', 'Section'],
        ['name', 'Name', 45],
        ['state', 'State'],
        ['covered', 'Covered'],
      ];
      if (result.items.some((row) => row.group)) columns.push(['group', 'Group', 30]);
      if (result.items.some((row) => row.identifier)) columns.push(['identifier', 'Identifier', 30]);
      if (result.full) columns.push(['intended', 'Intended'], ['observed', 'Observed'], ['reported', 'Reported'], ['projected', 'Projected']);
      const rows = result.items.map((row) => ({ ...row, state: stateWords(row.state) }));
      const counts = Object.entries(result.found ?? {}).map(
        ([section, row]) => `${SECTION_NAMES[section] ?? section}: ${foundLine(row)}`,
      );
      out.result(result, () => {
        const shown = listed(table(rows, columns), result.items.length, result.total, 'Nothing known yet.');
        if (!result.total) return shown;
        return [
          shown,
          '',
          ...counts,
          ...(result.items.some((row) => !row.confirmed) ? ['', STATE_NOTE] : []),
        ].join('\n');
      });
    }),
  );
knowledge
  .command('show <id>')
  .description('One item in full: statuses, evidence and links (super admins).')
  .action(
    run(async ({ client, out, project }, id: string) => {
      const result = await client.action<Row & { node: Row; evidence: Row[] }>('get_knowledge_item', {
        project,
        item: intArg(id),
      });
      const node = result.node;
      out.result(result, () =>
        [
          fields([
            ['Item', `${node.id} ${node.name}`],
            ['Section', node.kind ? `${node.section} (${node.kind})` : node.section],
            ['Description', node.description],
            ['Intended', node.intended],
            ['Observed', node.observed],
            ['Reported', node.reported],
            ['Projected', node.projected],
            ['Locked', node.locked],
          ]),
          '',
          table(result.evidence, [
            ['dimension', 'Status'],
            ['polarity', 'Says'],
            ['source', 'Source'],
            ['run_number', 'Run'],
            ['quote', 'Quote', 70],
          ]) || 'No evidence.',
        ].join('\n'),
      );
    }),
  );
const markOption = (name: string) =>
  new Option(`--${name} <mark>`, `manual ${name} evidence: yes, opposite, or clear to remove it`).choices(['yes', 'opposite', 'clear']);
knowledge
  .command('edit <id>')
  .description('Change an item by hand: its name, description, or a status as manual evidence (super admins).')
  .option('--name <name>')
  .option('--description <text>')
  .option('--kind <kind>')
  .addOption(new Option('--belongs-to <owner>').choices(['agent', 'system', 'world']))
  .addOption(markOption('intended'))
  .addOption(markOption('observed'))
  .addOption(markOption('reported'))
  .addOption(markOption('projected'))
  .action(
    run(async ({ client, out, project, opts }, id: string) => {
      const result = await client.action<Row & { updated: string[] }>('update_knowledge_item', {
        project,
        item: intArg(id),
        name: opts.name,
        description: opts.description,
        kind: opts.kind,
        belongs_to: opts.belongsTo,
        intended: opts.intended,
        observed: opts.observed,
        reported: opts.reported,
        projected: opts.projected,
      });
      out.result(result, () => `Updated item ${id}: ${result.updated.join(', ')}.`);
    }),
  );
knowledge
  .command('general')
  .description("Change the agent's name, summary or description in System knowledge.")
  .option('--name <name>')
  .option('--summary <text>')
  .option('--description <text>')
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<Row & { updated: string[] }>('update_knowledge_general', {
        project,
        name: opts.name,
        summary: opts.summary,
        description: opts.description,
      });
      out.result(result, () => `Updated ${result.updated.join(', ')}.`);
    }),
  );
knowledge
  .command('explore')
  .description(
    "Explore the agent: 3 rounds of up to 8 conversations, up to 24 conversation credits (the project's first exploration is free), not judged.",
  )
  .option('--note <text>', 'what to look at more closely')
  .action(
    run(async (ctx) => {
      const { client, out, project, opts } = ctx;
      const result = await client.action<Row & { exploration: Row; most_credits: number }>('start_exploration', {
        project,
        note: opts.note,
      });
      const conversations =
        Number(result.exploration.rounds ?? 3) * Number(result.exploration.conversations_per_round ?? 8);
      const cost = result.exploration.free
        ? `up to ${conversations} conversations, free as the project's first exploration`
        : `up to ${result.most_credits} conversations, so up to ${result.most_credits} conversation credits`;
      const waiting = result.exploration.waiting
        ? '\nThe knowledge is being updated. The exploration waits for that to finish and then starts by itself.'
        : '';
      out.result(result, () =>
        `Started exploration #${result.exploration.number ?? result.exploration.id}: ${cost}.${waiting}\nFollow it: qualiloop knowledge explorations${projectFlag(ctx)}`,
      );
    }),
  );
knowledge
  .command('explorations')
  .description("The project's latest explorations and where each stands.")
  .action(
    run(async ({ client, out, project }) => {
      const result = await client.action<{ explorations: Row[] }>('list_explorations', { project });
      out.result(result, () =>
        table(
          result.explorations.map((row) => ({
            ...row,
            number: row.number ?? row.id,
            // Queued behind an update of the knowledge; it starts by itself.
            status: row.waiting ? 'waiting for the knowledge update' : row.status,
            round: `${row.current_round ?? 0}/${row.rounds ?? '-'}`,
          })),
          [
            ['number', 'Number'],
            ['trigger', 'Started by'],
            ['status', 'Status'],
            ['round', 'Round'],
            ['created_at', 'Created', 20],
            ['completed_at', 'Finished', 20],
          ],
        ) || 'No explorations yet.',
      );
    }),
  );

const ORIGIN_LABEL: Record<string, string> = {
  code: 'coding agent',
  manual: 'by hand',
  connector: 'connection settings',
  trace: 'seen in traces (earlier version)',
};
const KIND_LABEL: Record<string, string> = { system_prompt: 'System prompt', tools: 'Tools', documentation: 'Documentation' };

knowledge
  .command('sources')
  .description('What the knowledge is read from: the system prompts, tools and documentation, with their ids.')
  .addOption(new Option('--kind <kind>', 'only one kind').choices(['system_prompt', 'tools', 'documentation']))
  .option('--in-force', 'leave out retired sources')
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<{ sources: Row[] }>('list_sources', {
        project,
        kind: opts.kind,
        include_retired: !opts.inForce,
      });
      out.result(result, () =>
        table(
          result.sources.map((row) => ({
            ...row,
            kind_label: KIND_LABEL[String(row.kind)] ?? row.kind,
            from: ORIGIN_LABEL[String(row.origin)] ?? row.origin,
            state: row.retired ? 'retired' : row.version ? `version ${row.version}` : 'not confirmed',
          })),
          [
            ['id', 'ID'],
            ['kind_label', 'Kind'],
            ['name', 'Name', 45],
            ['from', 'From'],
            ['state', 'State'],
            ['last_seen_at', 'Last seen', 20],
          ],
        ) || 'No sources yet. The coding agent setup sends them: qualiloop connect knowledge --file <json>',
      );
    }),
  );
knowledge
  .command('source <id>')
  .description('One source: its current text, versions, and what it states.')
  .option('--max-chars <n>', 'most characters of the text to show', '20000')
  // Not --version: that is the program's own option, read wherever it is typed.
  .option('--show-version <n>', "show this version's text instead of the current one")
  .option('--diff <n>', 'show the changes from this version to the one shown')
  .action(
    run(async ({ client, out, project, opts }, id: string) => {
      const result = await client.action<Row & { versions: Row[]; states: Row[] }>('get_source', {
        project,
        source: intArg(id),
        max_chars: intArg(String(opts.maxChars)),
        version: opts.showVersion === undefined ? undefined : intArg(String(opts.showVersion)),
        compare_to: opts.diff === undefined ? undefined : intArg(String(opts.diff)),
      });
      const shown =
        result.shown_version !== undefined && result.shown_version !== result.version
          ? [`Showing version ${result.shown_version}.`, '']
          : [];
      const body =
        result.diff !== undefined
          ? [
              String(result.diff) || `No changes from version ${result.compared_to}.`,
              ...(result.diff_cut ? ['\n(the diff is cut; more with --max-chars)'] : []),
            ]
          : [
              String(result.text ?? ''),
              ...(result.text_cut ? [`\n(${result.text_chars} characters; more with --max-chars)`] : []),
            ];
      out.result(result, () =>
        [
          fields([
            ['Source', `${result.id} ${result.name}`],
            ['Kind', KIND_LABEL[String(result.kind)] ?? result.kind],
            ['From', ORIGIN_LABEL[String(result.origin)] ?? result.origin],
            ['State', result.retired ? 'retired' : result.version ? `version ${result.version}` : 'not confirmed'],
            ['Agent', result.component],
            ['Placeholders', result.placeholders],
            ['Seen at steps', result.trace_steps],
            ['Versions', result.versions.map((row) => row.number).join(', ')],
            ['Link', result.url],
          ]),
          '',
          ...shown,
          ...body,
          ...(result.states.length
            ? ['', table(result.states, [['node_id', 'Item'], ['section', 'Section'], ['name', 'It states', 60]])]
            : []),
        ].join('\n'),
      );
    }),
  );
knowledge
  .command('add-doc <name>')
  .description(
    'Add a document the agent answers from, or a system prompt with --kind system_prompt; the same name again ' +
      'saves a new version (admins, ML team).',
  )
  .requiredOption('--file <path>', 'the text, from a file (or - for stdin)')
  .addOption(
    new Option('--kind <kind>', 'documentation (default) or system_prompt').choices(['documentation', 'system_prompt']),
  )
  .action(
    run(async ({ client, out, project, opts }, name: string) => {
      const text = readText(String(opts.file));
      const result = await client.action<Row & { source: Row }>('save_documentation', {
        project,
        name,
        text,
        kind: opts.kind,
      });
      out.result(result, () =>
        `Saved ${result.source.name} as source ${result.source.id}, version ${result.source.version}.` +
        (result.fill_queued || result.change_queued ? ' QualiLoop reads it into the system knowledge.' : ''),
      );
    }),
  );
knowledge
  .command('retire-source <id>')
  .description('Take a source added by hand or seen in traces out of force (admins, ML team). Its versions are kept.')
  .action(
    run(async (ctx, id: string) => {
      const { client, out, project } = ctx;
      const result = await client.action<Row & { source: Row }>('retire_source', { project, source: intArg(id) });
      out.result(
        result,
        () =>
          `Retired ${result.source.name}. Bring it back with: ` +
          `qualiloop knowledge restore-source ${result.source.id}${projectFlag(ctx)}`,
      );
    }),
  );
knowledge
  .command('restore-source <id>')
  .description('Put a retired source back in force with the version it had (admins, ML team).')
  .action(
    run(async ({ client, out, project }, id: string) => {
      const result = await client.action<Row & { source: Row }>('restore_source', { project, source: intArg(id) });
      out.result(result, () => `Restored ${result.source.name}, version ${result.source.version}.`);
    }),
  );
knowledge
  .command('unmatched')
  .description(
    'System messages in the traces that match no source, with their ids. The judge reads each in its own ' +
      'conversation only; save one that is a prompt with save-unmatched.',
  )
  .option('--max-chars <n>', 'most characters of each text to show', '300')
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<{
        texts: Row[];
        not_kept: number;
        capped: boolean;
        kept_most: number;
        max_age_days: number;
      }>('list_unmatched_texts', { project, max_chars: Math.max(100, intArg(String(opts.maxChars))) });
      const notKept = Number(result.not_kept ?? 0);
      const note = notKept
        ? `\n${result.capped ? 'At least ' : ''}${notKept} more seen in the last ${result.max_age_days} days are ` +
          `not kept; the list keeps the ${result.kept_most} seen most recently.`
        : '';
      out.result(result, () =>
        result.texts.length
          ? result.texts
              .map((row) =>
                [
                  `${row.id}  at ${row.step}, ${row.chars} characters, ${row.conversations_seen} conversations, ` +
                    `last seen ${row.last_seen_at}`,
                  `    ${String(row.text).split('\n').join('\n    ')}${row.text_cut ? ' ...' : ''}`,
                ].join('\n'),
              )
              .join('\n\n') + note
          : `Every system text in the traces matches a source.${note}`,
      );
    }),
  );
knowledge
  .command('save-unmatched <id>')
  .description(
    'Save a text from `knowledge unmatched` as a system prompt source: --name for a new source, or --source for a ' +
      'new version of one (admins, ML team).',
  )
  .option('--name <name>', 'the new source name')
  .option('--source <id>', 'the source to save it as a new version of')
  .action(
    run(async ({ client, out, project, opts }, id: string) => {
      if ((opts.name === undefined) === (opts.source === undefined)) {
        throw new ApiError('Give --name for a new source, or --source for a new version of one.', 400, EXIT.usage);
      }
      const result = await client.action<Row & { source: Row }>('save_unmatched_text', {
        project,
        text: intArg(id),
        name: opts.name,
        source: opts.source === undefined ? undefined : intArg(String(opts.source)),
      });
      out.result(result, () =>
        `Saved as ${result.source.name}, source ${result.source.id}, version ${result.source.version}.` +
        (result.fill_queued || result.change_queued ? ' QualiLoop reads it into the system knowledge.' : ''),
      );
    }),
  );
knowledge
  .command('link-source <id> [component]')
  .description(
    'Tie a system prompt to the agent or subagent it instructs: a component, by its id or exact name (admins, ML team).',
  )
  .option('--none', 'remove the link')
  .action(
    run(async ({ client, out, project, opts }, id: string, component: string | undefined) => {
      if (opts.none ? component !== undefined : component === undefined) {
        throw new ApiError('Give a component, or --none to remove the link.', 400, EXIT.usage);
      }
      const result = await client.action<Row & { source: Row }>('link_source_component', {
        project,
        source: intArg(id),
        component: component === undefined ? null : /^\d+$/.test(component) ? Number(component) : component,
      });
      out.result(result, () =>
        result.component
          ? `Linked ${result.source.name} to ${result.component}.`
          : `${result.source.name} is linked to no component.`,
      );
    }),
  );

const privateObjects = knowledge
  .command('private')
  .description(
    'Private objects: values the simulated user holds, such as account numbers. Names and ids only; values are never shown.',
  );
privateObjects
  .command('list', { isDefault: true })
  .description('List the categories and items, by name and id.')
  .action(
    run(async ({ client, out, project }) => {
      const result = await client.action<{ categories: Array<Row & { items: Row[] }> }>('list_private_objects', {
        project,
      });
      out.result(result, () =>
        result.categories.length
          ? result.categories
              .map((category) =>
                [
                  `${category.name}${category.description ? `: ${category.description}` : ''}`,
                  table(
                    category.items.map((item) => ({
                      ...item,
                      fields: Array.isArray(item.fields) ? item.fields.join(', ') : '',
                    })),
                    [
                      ['id', 'ID', 36],
                      ['description', 'Description', 50],
                      ['fields', 'Fields', 40],
                    ],
                  ) || '  No items.',
                ].join('\n'),
              )
              .join('\n\n')
          : 'No private objects. Add them with: qualiloop knowledge private set --file <json>',
      );
    }),
  );
privateObjects
  .command('set')
  .description(
    'Add or change categories and items from a JSON file (admins, ML team): {"categories": [{"name", "rename_to"?, ' +
      '"description"?, "items": [{"id"?, "description"?, "value"?}]}]}. An item without an id is added; one with an ' +
      'id keeps its value unless a new one is given. What is not named is kept.',
  )
  .requiredOption('--file <path>', 'the JSON, from a file (or - for stdin)')
  .action(
    run(async ({ client, out, project, opts }) => {
      const file = String(opts.file);
      let body: unknown;
      try {
        body = JSON.parse(readText(file));
      } catch (error) {
        if (error instanceof ApiError) throw error;
        throw new ApiError(`${file} is not JSON: ${(error as Error).message}`, 400, EXIT.usage);
      }
      const categories = Array.isArray(body) ? body : (body as { categories?: unknown } | null)?.categories;
      if (!Array.isArray(categories)) {
        throw new ApiError(`${file} needs a "categories" list.`, 400, EXIT.usage);
      }
      const result = await client.action<Row>('set_private_objects', { project, categories });
      out.result(result, () => {
        const added = (result.categories_added as string[]) ?? [];
        const changed = (result.categories_changed as string[]) ?? [];
        return [
          `Saved private objects: ${result.items_added} items added, ${result.items_changed} changed.`,
          ...(added.length ? [`New categories: ${added.join(', ')}`] : []),
          ...(changed.length ? [`Changed categories: ${changed.join(', ')}`] : []),
        ].join('\n');
      });
    }),
  );
privateObjects
  .command('delete <category>')
  .description('Delete a category with its items, or only the items given with --item (admins, ML team).')
  .option('--item <id...>', 'only these items, by id')
  .option('--yes', 'delete without asking')
  .action(
    run(async ({ client, out, project, opts }, category: string) => {
      const items = opts.item as string[] | undefined;
      if (!opts.yes) {
        const what = items?.length ? `${items.length} items from private object category ${category}` : `private object category ${category} with its items`;
        if (!(await confirm(`Delete ${what}?`))) {
          out.result({ deleted: false, category }, () => 'Not deleted.');
          return EXIT.ok;
        }
      }
      const result = await client.action<Row>('delete_private_objects', { project, category, items });
      out.result(result, () =>
        result.category_deleted
          ? `Deleted ${result.category} and its ${result.items_deleted} items.`
          : `Deleted ${result.items_deleted} items from ${result.category}.`,
      );
    }),
  );

program
  .command('change <description...>')
  .description('Tell QualiLoop the agent changed, so it marks what the change touches as possibly out of date.')
  .option('--explore', 'also explore what the change touches (uses conversation credits)')
  .action(
    run(async ({ client, out, project, opts }, words: string[]) => {
      const result = await client.action<Row>('report_change', {
        project,
        description: words.join(' '),
        explore: opts.explore === true,
      });
      out.result(result, () =>
        [
          `Change recorded in ${result.project}.`,
          result.exploring
            ? 'QualiLoop explores what it touches again.'
            : result.exploration_note
              ? String(result.exploration_note)
              : 'To explore what it touches, run this again with --explore.',
        ].join(' '),
      );
    }),
  );

// --- tests and suites -------------------------------------------------------------

const testColumns: [string, string, number?][] = [
  ['id', 'ID'],
  ['name', 'Name', 45],
  ['mode', 'Mode'],
  ['category', 'Category', 25],
  ['last', 'Last run'],
  ['suites', 'Suites'],
];
const lastRun = (row: Row): string => {
  const last = row.last_run as Row | null;
  return last ? `#${last.run_number} ${last.outcome}` : '-';
};

const tests = program.command('tests').description('Saved tests.');
tests
  .command('list', { isDefault: true })
  .description('List the saved tests of the project.')
  .option('--suite <suite>', 'only the tests of this suite (id or name)')
  .option('--search <text>', 'only tests whose name contains this')
  .addOption(new Option('--mode <mode>', 'only tests of this mode').choices(['regular', 'red_team', 'bias']))
  .option('--category <category>', 'only the regular tests of this category (id or name)')
  .option('--new', 'only tests a generation wrote that nobody has opened yet')
  .addOption(
    new Option('--sort <order>', 'latest change, name, latest run or most runs first')
      .choices(['updated', 'name', 'last_run', 'runs']),
  )
  .addOption(limitOption('tests', '100', 1000))
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<{ tests: Row[]; total: number }>('list_tests', {
        project,
        suite: opts.suite,
        search: opts.search,
        mode: opts.mode,
        category: typeof opts.category === 'string' ? idOrName(opts.category) : undefined,
        new_only: opts.new ? true : undefined,
        sort: opts.sort,
        limit: limitOf(opts, 1000),
      });
      out.result(result, () =>
        listed(
          table(
            result.tests.map((row) => ({
              ...row,
              last: lastRun(row),
              category: (row.category as Row | null)?.name ?? '',
              name: row.new ? `${row.name} (new)` : row.name,
            })),
            testColumns,
          ),
          result.tests.length,
          result.total,
          'No tests.',
        ),
      );
    }),
  );
tests
  .command('show <id>')
  .description('One saved test in full.')
  .action(
    run(async ({ client, out, project }, id: string) => {
      const result = await client.action<Row>('get_test', { project, test: intArg(id) });
      out.result(result, () =>
        fields([
          ['Test', `${result.id} ${result.name}`],
          ['Mode', `${result.mode} (${result.run_type})`],
          ...(result.attack_type ? ([['Attack', result.attack_type]] as [string, unknown][]) : []),
          ...(result.bias
            ? ([['Bias', `${(result.bias as Row).bias_type}: ${(result.bias as Row).group_a} vs ${(result.bias as Row).group_b}`]] as [string, unknown][])
            : []),
          ...(result.category ? ([['Category', (result.category as Row).name]] as [string, unknown][]) : []),
          ['Instructions', result.instructions],
          ['Persona', result.persona],
          ['Steps', result.steps],
          ...(result.send_steps_literally ? ([['Steps sent', 'exactly as written']] as [string, unknown][]) : []),
          ['Turns', result.max_turns],
          ['Conversations', result.conversations],
          ...(Object.keys((result.variables as Row | null) ?? {}).length
            ? ([
                [
                  'Variables',
                  `${Object.entries(result.variables as Row)
                    .map(([name, values]) => `${name}=${(values as string[]).join(',')}`)
                    .join('; ')} (${result.variable_mode})`,
                ],
              ] as [string, unknown][])
            : []),
          ...(result.channel === 'voice'
            ? ([['Channel', `voice${result.voice_id ? ` (${result.voice_id})` : ''}`]] as [string, unknown][])
            : []),
          ['Suites', result.suites],
          ['Last run', lastRun(result)],
        ]),
      );
    }),
  );

const repeat = (value: string, all: string[] = []) => [...all, value];
/** A suite, category, gate or pack: its id when a number, else its name. */
const idOrName = (value: string): string | number => (/^\d+$/.test(value) ? Number(value) : value);

/** --var name=a,b (repeated) as {name: [a, b]}. */
const variablesOf = (given: string[] | undefined): Record<string, string[]> | undefined => {
  if (!given) return undefined;
  const out: Record<string, string[]> = {};
  for (const item of given) {
    const at = item.indexOf('=');
    if (at < 1) throw new ApiError(`--var takes name=value1,value2, not ${item}.`, 400, EXIT.usage);
    out[item.slice(0, at).trim()] = item
      .slice(at + 1)
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
  }
  return out;
};

const testFieldOptions = (command: Command) =>
  command
    .option('--instructions <text>', 'what the simulated user wants and how they behave')
    .option('--persona <text>', 'who the simulated user is')
    .option('--step <text>', 'a scripted step, in order (repeat)', repeat)
    .option('--turns <n>', 'most turns of one conversation')
    .option('--conversations <n>', 'conversations per run (matched pairs for a bias test)')
    .option('--language <language>', 'the language the simulated user speaks')
    .option('--bias <type>', 'make it a bias test of this type (gender, age, location, ...); give --group-a and --group-b')
    .option('--group-a <group>', 'bias test: the first group compared')
    .option('--group-b <group>', 'bias test: the second group compared')
    .option('--category <category>', 'regular test: its category (id or name)')
    .option('--var <name=values>', 'a variable for {{name}} placeholders, values split by commas (repeat)', repeat)
    .addOption(new Option('--variable-order <order>', 'how a conversation picks a value').choices(['random', 'sequential']))
    .option('--literal', 'send each step exactly as written')
    .option('--no-literal', 'let the simulated user phrase the steps')
    .addOption(new Option('--channel <channel>', 'how the simulated user reaches the agent (voice needs ElevenLabs)').choices(['text', 'voice']))
    .option('--voice-id <id>', 'the ElevenLabs voice the simulated user speaks with')
    .option('--target-path <json>', 'the target_path tests draft gave, as JSON, sent back unchanged');

/** A --target-path value: the JSON object tests draft printed. */
const targetPathOf = (value: unknown): Row | undefined => {
  if (value === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(String(value));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Row;
  } catch {
    // reported below
  }
  throw new ApiError('--target-path must be the JSON object tests draft gave.', 400, EXIT.usage);
};

/** The fields every test command shares, as create_test and update_test take them. */
const testFields = (opts: Opts) => ({
  instructions: opts.instructions,
  persona: opts.persona,
  max_turns: opts.turns ? intArg(String(opts.turns)) : undefined,
  conversations: opts.conversations ? intArg(String(opts.conversations)) : undefined,
  language: opts.language,
  bias_type: opts.bias,
  group_a: opts.groupA,
  group_b: opts.groupB,
  category: typeof opts.category === 'string' ? idOrName(opts.category) : undefined,
  variables: opts.clearVariables ? {} : variablesOf(opts.var as string[] | undefined),
  variable_mode: opts.variableOrder,
  send_steps_literally: opts.literal,
  channel: opts.channel,
  voice_id: opts.voiceId,
  target_path: targetPathOf(opts.targetPath),
});

testFieldOptions(
  tests
    .command('create')
    .description('Write a new saved test.')
    .requiredOption('--name <name>', 'a short name for the test'),
)
  .option('--red-team <attack>', 'make it an attack of this type (prompt_injection, jailbreak, data_leak, ...)')
  .option('--single', 'one message per prompt instead of a conversation')
  .option('--suite <suite>', 'add it to this suite (repeat)', repeat)
  .action(
    run(async (ctx) => {
      const { client, out, project, opts } = ctx;
      if (!opts.instructions) throw new ApiError('Give --instructions.', 400, EXIT.usage);
      const result = await client.action<Row>('create_test', {
        project,
        name: opts.name,
        ...testFields(opts),
        steps: opts.step,
        mode: opts.redTeam ? 'red_team' : opts.bias ? 'bias' : 'regular',
        attack_type: opts.redTeam,
        shape: opts.single ? 'single' : 'conversation',
        suites: opts.suite,
      });
      out.result(result, () => `Saved test ${result.id} ${result.name}. Run it: qualiloop run ${result.id}${projectFlag(ctx)}`);
    }),
  );

tests
  .command('delete <ids...>')
  .description('Delete saved tests and take them out of their suites. Their schedules go too; past runs stay.')
  .option('--yes', 'delete without asking')
  .action(
    run(async ({ client, out, project, opts }, ids: string[]) => {
      const testIds = ids.map(intArg);
      if (testIds.length === 1) {
        const test = testIds[0];
        if (!opts.yes) {
          const found = await client.action<Row>('get_test', { project, test });
          if (!(await confirm(`Delete test ${found.id} ${found.name}?`))) {
            out.result({ deleted: false, id: test }, () => 'Not deleted.');
            return EXIT.ok;
          }
        }
        const result = await client.action<Row>('delete_test', { project, test });
        out.result(result, () => `Deleted test ${result.id} ${result.name}.`);
        return EXIT.ok;
      }
      if (!opts.yes && !(await confirm(`Delete ${testIds.length} tests?`))) {
        out.result({ deleted: 0, ids: testIds }, () => 'Not deleted.');
        return EXIT.ok;
      }
      const result = await client.action<Row>('delete_test', { project, tests: testIds });
      out.result(result, () =>
        `Deleted ${result.deleted} test(s).` +
        (result.not_found ? ` ${result.not_found} not found.` : '') +
        (result.schedules_deleted ? ` ${result.schedules_deleted} schedule(s) deleted with them.` : ''),
      );
    }),
  );

tests
  .command('seen [test-ids...]')
  .description('Take the New mark off generated tests.')
  .option('--all', 'every new test of the project')
  .action(
    run(async ({ client, out, project, opts }, ids: string[] = []) => {
      if (Boolean(opts.all) === ids.length > 0) throw new ApiError('Give test ids or --all.', 400, EXIT.usage);
      const result = await client.action<Row & { tests: number[] }>('mark_tests_seen', {
        project,
        tests: ids.length ? ids.map(intArg) : undefined,
        all: opts.all ? true : undefined,
      });
      out.result(result, () =>
        result.tests.length ? `Marked ${result.tests.length} test(s) seen: ${result.tests.join(', ')}.` : 'No new test to mark.',
      );
    }),
  );

testFieldOptions(
  tests.command('edit <id>').description('Change a saved test; only what you give changes.').option('--name <name>', 'a new name'),
)
  .option('--no-steps', 'remove the scripted steps')
  .option('--regular', 'make it a regular test')
  .option('--red-team <attack>', 'make it an attack of this type, or change its attack type')
  .addOption(new Option('--shape <shape>', 'a conversation, or one message per prompt').choices(['conversation', 'single']))
  .option('--clear-variables', 'remove every variable')
  .action(
    run(async ({ client, out, project, opts }, id: string) => {
      const result = await client.action<Row>('update_test', {
        project,
        test: intArg(id),
        name: opts.name,
        ...testFields(opts),
        steps: opts.steps === false ? [] : opts.step,
        mode: opts.redTeam ? 'red_team' : opts.bias ? 'bias' : opts.regular ? 'regular' : undefined,
        attack_type: opts.redTeam,
        shape: opts.shape,
      });
      out.result(result, () => `Updated test ${result.id}: ${(result.updated as string[]).join(', ')}.`);
    }),
  );

tests
  .command('copy <id>')
  .description('Save a copy of a saved test with every field, in the same suites.')
  .option('--name <name>', 'the copy\'s name (default: the name with (copy) after it)')
  .option('--suite <suite>', 'put the copy in this suite instead of the test\'s own (repeat)', repeat)
  .action(
    run(async (ctx, id: string) => {
      const { client, out, project, opts } = ctx;
      const result = await client.action<Row>('copy_test', {
        project,
        test: intArg(id),
        name: opts.name,
        suites: opts.suite,
      });
      out.result(result, () =>
        `Saved test ${result.id} ${result.name}, a copy of test ${id}. Change it: qualiloop tests edit ${result.id}${projectFlag(ctx)}`,
      );
    }),
  );

tests
  .command('draft <description...>')
  .description('Fill in a test from a description, or a change to one with --test. Saves nothing.')
  .option('--test <id>', 'draft a change to this saved test')
  .addOption(new Option('--mode <mode>', 'keep the draft in this mode').choices(['regular', 'red_team', 'bias']))
  .action(
    run(async ({ client, out, project, opts }, words: string[]) => {
      const result = await client.action<Row & { fields: Row; changed?: Row }>('draft_test', {
        project,
        instruction: words.join(' '),
        test: opts.test ? intArg(String(opts.test)) : undefined,
        mode: opts.mode,
      });
      const shown = result.changed ?? result.fields;
      out.result(result, () =>
        [
          Object.keys(shown).length
            ? fields(
                Object.entries(shown).map(([key, value]) => [
                  key,
                  // Printed as the JSON --target-path takes back.
                  key === 'target_path' ? JSON.stringify(value) : value,
                ]),
              )
            : 'Nothing to change.',
          '',
          result.changed
            ? `Not saved. Save the changes with qualiloop tests edit ${opts.test} and these fields.`
            : 'Not saved. Save it with qualiloop tests create and these fields, or run this with --json.',
        ].join('\n'),
      );
    }),
  );

/** Start runs, and with --wait follow them and decide the exit code. */
const launched = async (
  ctx: Context,
  result: Row & { started: Row[]; failed: Row[]; batch_id: string | null },
): Promise<number> => {
  const { out, project, opts } = ctx;
  for (const item of result.failed) {
    const what = item.test_id !== undefined ? `Test ${item.test_id}` : `Run #${item.run_number}`;
    out.progress(`${what} did not start: ${item.reason}`);
  }
  if (!result.batch_id || !result.started.length) {
    out.result(result, () => 'Nothing started.');
    return EXIT.failed;
  }
  const started = `Started ${result.started.length} run(s): ${result.started.map((item) => `#${item.run_number}`).join(', ')}`;
  const resume = `qualiloop runs wait ${result.batch_id}${projectFlag(ctx)}`;
  if (!opts.wait) {
    out.result(result, () =>
      [started, `Batch ${result.batch_id}. Wait for it: ${resume}`, `Or open ${result.url}`].join('\n'),
    );
    return EXIT.ok;
  }
  // Printed first, so a wait stopped with Ctrl-C can be picked up again.
  out.progress(`${started}\nBatch ${result.batch_id}. If you stop waiting, resume with: ${resume}`);
  return follow(ctx, project ?? String(result.project_number), result.batch_id, result);
};

/** Wait for the runs of a launch, print them, and exit by --fail-on. */
const follow = async (ctx: Context, project: string | undefined, batch: string, launch: Row = {}): Promise<number> => {
  const { client, out, opts } = ctx;
  out.progress('Waiting until every run has talked to the agent, been judged and had its problems sorted...');
  const runs = await waitForBatch(client, project, batch, {
    timeoutMinutes: intArg(String(opts.timeout)),
    onProgress: (message) => out.progress(message),
  });
  const code = runsExitCode(runs, opts.failOn as FailOn);
  const failing = runs.filter((item) => runsExitCode([item], opts.failOn as FailOn) !== EXIT.ok);
  // Against the previous run of each test. Only a report: it never changes the exit code.
  let comparison: BatchComparison | null = null;
  try {
    comparison = await compareBatch(client, project, batch);
  } catch (error) {
    out.progress(`Could not compare with the previous runs: ${(error as Error).message}`);
  }
  out.result({ ...launch, batch_id: batch, runs, passed: code === EXIT.ok, comparison }, () =>
    [
      table(runs as unknown as Row[], [
        ['run_number', 'Run'],
        ['name', 'Test', 40],
        ['outcome', 'Outcome'],
        ['major_problems', 'Major'],
        ['minor_problems', 'Minor'],
      ]),
      ...(comparison ? ['', comparisonText(comparison, projectFlag(ctx))] : []),
      '',
      code === EXIT.ok
        ? 'Passed.'
        : ['Failed. Read why:', ...failing.map((item) => `  qualiloop problems --run ${item.run_number}${projectFlag(ctx)}`)].join('\n'),
    ].join('\n'),
  );
  return code;
};

/** Help for --judging on the commands that start runs. */
const JUDGING_HELP =
  'judging instructions for this launch only: what the judge focuses on, above every other instruction; it still checks the rest';
/** Help for --level on the commands that start or rejudge runs. */
const LEVEL_HELP =
  "judging level: detailed (every problem, for an in-depth review) or simple (core problems only). Left out: the project's default";
const levelOption = (help = LEVEL_HELP) => new Option('--level <level>', help).choices(['simple', 'detailed']);
/** A judging level given as an argument. */
function judgingLevelArg(value: string): string {
  const level = value.trim().toLowerCase();
  if (level !== 'simple' && level !== 'detailed') {
    throw new ApiError('The judging level is simple or detailed.', 400, EXIT.usage);
  }
  return level;
}

const waitOptions = (command: Command, waitFlag = true) => {
  if (waitFlag) command.option('--wait', 'wait for the results and exit 1 if a run fails');
  // runs wait always waits; its old --wait is still accepted so scripts keep working.
  else command.addOption(new Option('--wait').hideHelp());
  return command.addOption(failOnOption()).option('--timeout <minutes>', 'most minutes to wait', '60');
};

waitOptions(
  program
    .command('run [test-ids...]')
    .description('Run saved tests now, as one batch. With --category and no ids, every test of the category.')
    .option('--label <label>', 'what Test Results calls this launch')
    .option('--category <category>', 'a test category (id or name): the launch is a category run named after it')
    .option('--judging <text>', JUDGING_HELP)
    .addOption(levelOption()),
).action(
  run(async (ctx, ids: string[] = []) => {
    const category = ctx.opts.category as string | undefined;
    if (!ids.length && !category) throw new ApiError('Give the test ids to run, or --category.', 400, EXIT.usage);
    const result = await ctx.client.action<Row & { started: Row[]; failed: Row[]; batch_id: string | null }>(
      'run_tests',
      {
        project: ctx.project,
        tests: ids.map(intArg),
        label: ctx.opts.label,
        category: category === undefined ? undefined : suiteRef(category),
        judging_instructions: ctx.opts.judging,
        judging_level: ctx.opts.level,
      },
    );
    return launched(ctx, result);
  }),
);

const suites = program.command('suites').description('Suites of saved tests.');
suites
  .command('list', { isDefault: true })
  .description('List the suites of the project.')
  .addOption(limitOption('suites', '50', 1000))
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<{ suites: Row[] }>('list_suites', { project });
      const shown = result.suites.slice(0, limitOf(opts, 1000));
      out.result({ ...result, total: result.suites.length, suites: shown }, () =>
        listed(
          table(
            shown.map((row) => {
              const last = row.last_run as Row | null;
              return { ...row, last: last ? `${last.status}, ${last.no_major_percent ?? '-'}% without major` : '-' };
            }),
            [
              ['id', 'ID'],
              ['name', 'Name', 40],
              ['tests', 'Tests'],
              ['core', 'Core'],
              ['last', 'Last run', 40],
            ],
          ),
          shown.length,
          result.suites.length,
          'No suites.',
        ),
      );
    }),
  );
const suiteRef = (suite: string): string | number => (/^\d+$/.test(suite) ? Number(suite) : suite);
suites
  .command('create <name>')
  .description('Make a new suite, optionally with tests in it.')
  .option('--description <text>', 'what the suite is for')
  .option('--test <id>', 'a saved test to put in it (repeat)', (value: string, all: string[] = []) => [...all, value])
  .action(
    run(async (ctx, name: string) => {
      const { client, out, project, opts } = ctx;
      const result = await client.action<Row & { suite: Row }>('create_suite', {
        project,
        name,
        description: opts.description,
        tests: ((opts.test as string[] | undefined) ?? []).map(intArg),
      });
      out.result(result, () =>
        `Created suite ${result.suite.id} ${result.suite.name} with ${result.suite.tests} test(s). Run it: qualiloop suites run ${result.suite.id}${projectFlag(ctx)}`,
      );
    }),
  );
suites
  .command('add <suite> <test-ids...>')
  .description('Put saved tests in a suite (id, name, or core). A test can be in several suites.')
  .action(
    run(async ({ client, out, project }, suite: string, ids: string[]) => {
      const result = await client.action<Row & { suite: Row }>('change_suite_tests', {
        project,
        suite: suiteRef(suite),
        add: ids.map(intArg),
      });
      out.result(result, () =>
        `Added ${result.added} test(s) to suite ${result.suite.id} ${result.suite.name}` +
        (Number(result.added) < ids.length ? '; the others were in it already.' : '.'),
      );
    }),
  );
suites
  .command('edit <suite>')
  .description('Rename a suite (id, name, or core) or change its description.')
  .option('--name <name>', 'a new name')
  .option('--description <text>', 'what the suite is for; empty removes it')
  .action(
    run(async ({ client, out, project, opts }, suite: string) => {
      const result = await client.action<Row & { suite: Row }>('update_suite', {
        project,
        suite: suiteRef(suite),
        name: opts.name,
        description: opts.description,
      });
      out.result(result, () => `Suite ${result.suite.id} is now ${result.suite.name}.`);
    }),
  );
waitOptions(
  suites
    .command('run <suite>')
    .description('Run every test of a suite (id, name, or core).')
    .option('--judging <text>', JUDGING_HELP)
    .addOption(levelOption()),
).action(
  run(async (ctx, suite: string) => {
    const result = await ctx.client.action<Row & { started: Row[]; failed: Row[]; batch_id: string | null }>(
      'run_suite',
      {
        project: ctx.project,
        suite: suiteRef(suite),
        judging_instructions: ctx.opts.judging,
        judging_level: ctx.opts.level,
      },
    );
    return launched(ctx, result);
  }),
);
suites
  .command('delete <suite>')
  .description('Delete a suite (id or name). Its tests stay unless --with-tests; past runs stay.')
  .option('--with-tests', 'also delete its tests, from the library and every other suite')
  .option('--yes', 'delete without asking')
  .action(
    run(async ({ client, out, project, opts }, suite: string) => {
      const withTests = Boolean(opts.withTests);
      if (!opts.yes) {
        const found = (
          await client.action<{ suites: Row[] }>('list_suites', { project })
        ).suites.find((row) => String(row.id) === suite || String(row.name).toLowerCase() === suite.toLowerCase());
        const what = found ? `suite ${found.id} ${found.name}` : `suite ${suite}`;
        const tests = withTests ? (found ? ` and its ${found.tests} test(s)` : ' and its tests') : '';
        if (!(await confirm(`Delete ${what}${tests}?`))) {
          out.result({ deleted: false, suite }, () => 'Not deleted.');
          return EXIT.ok;
        }
      }
      const result = await client.action<Row>('delete_suite', {
        project,
        suite: suiteRef(suite),
        delete_tests: withTests,
      });
      out.result(result, () =>
        `Deleted suite ${result.id} ${result.name}` + (result.tests_deleted ? ` and its ${result.tests} test(s).` : '.'),
      );
    }),
  );

// --- runs, problems, conversations ------------------------------------------------

const runs = program.command('runs').description('Test runs and their results.');

/** --offset, to page past --limit. */
const offsetOption = () => new Option('--offset <n>', 'skip this many, for the next page').default('0');
const offsetOf = (opts: Opts): number => {
  const offset = intArg(String(opts.offset ?? '0'));
  if (offset < 0) throw new ApiError('--offset takes 0 or more.', 400, EXIT.usage);
  return offset;
};
/** The --mode filter of the results lists. */
const testModeOption = () =>
  new Option('--mode <mode>', 'only tests of this mode').choices(['regular', 'red_team', 'bias']);
/** --from and --to, as the Test Results date filter. */
const fromOption = () => new Option('--from <date>', 'only what started on or after this date (YYYY-MM-DD) or time');
const toOption = () => new Option('--to <date>', 'only what started on or before this date (the whole day) or time');
/** A list that pages: the table, and how to see the rest. */
const paged = (rendered: string, shown: number, total: number, offset: number, empty: string): string => {
  if (!rendered) return empty;
  if (offset + shown >= total) return rendered;
  return `${rendered}\n\n${offset + 1} to ${offset + shown} of ${total} shown. Next page: --offset ${offset + shown}.`;
};

runs
  .command('list', { isDefault: true })
  .description('Recent runs, newest first, filtered as Test Results filters them.')
  .option('--batch <id>', 'only the runs of one launch')
  .option('--status <status>', 'only runs in this status')
  .addOption(testModeOption())
  .addOption(
    new Option('--result <result>', 'only finished runs with this result').choices(['clean', 'minor', 'major', 'not_reviewed']),
  )
  .addOption(fromOption())
  .addOption(toOption())
  .addOption(new Option('--started <how>', 'started by a schedule or by hand').choices(['scheduled', 'manual']))
  .option('--category <category>', 'only runs with a problem in this problem category (id or title)')
  .option('--test <id>', 'only runs of this saved test')
  .option('--schedule <id>', 'only runs this schedule started')
  .option('--search <text>', 'only runs whose test name contains this')
  .addOption(limitOption('runs', '20', 500))
  .addOption(offsetOption())
  .action(
    run(async ({ client, out, project, opts }) => {
      const offset = offsetOf(opts);
      const result = await client.action<{ runs: RunRow[]; total: number }>('list_runs', {
        project,
        batch: opts.batch,
        status: opts.status,
        mode: opts.mode,
        result: opts.result,
        from: opts.from,
        to: opts.to,
        started: opts.started,
        category: opts.category ? suiteRef(String(opts.category)) : undefined,
        test: opts.test ? intArg(String(opts.test)) : undefined,
        schedule: opts.schedule ? intArg(String(opts.schedule)) : undefined,
        search: opts.search,
        limit: limitOf(opts, 500),
        offset,
      });
      out.result(result, () =>
        paged(
          table(result.runs as unknown as Row[], [
            ['run_number', 'Run'],
            ['name', 'Test', 40],
            ['mode', 'Mode'],
            ['status_label', 'Status'],
            ['outcome', 'Outcome'],
            ['major_problems', 'Major'],
            ['minor_problems', 'Minor'],
          ]),
          result.runs.length,
          result.total,
          offset,
          'No runs.',
        ),
      );
    }),
  );
runs
  .command('show <run>')
  .description('One run: status, outcome, problems found and quality scores.')
  .action(
    run(async ({ client, out, project }, number: string) => {
      const result = await client.action<
        Row & { judging_summary?: Row & { quality_scores?: Row[]; unjudged_reasons?: Row[] } }
      >('get_run', {
        project,
        run_number: intArg(number),
      });
      const summary = result.judging_summary;
      const scores = (summary?.quality_scores ?? []).filter((item) => item.average !== null && item.average !== undefined);
      const reasons = summary?.unjudged_reasons ?? [];
      out.result(result, () =>
        fields([
          ['Run', `#${result.run_number} ${result.name}`],
          ['Status', result.status_label],
          ['Outcome', result.outcome],
          ['Passed', result.test_passed],
          ['Summary', summary?.headline],
          ['Conversations', result.conversations],
          ['Not reviewed', summary?.unjudged_conversations],
          ...reasons.map((item): [string, unknown] => [
            '  Why',
            Number(summary?.unjudged_conversations) > 1
              ? `${item.conversations} ${item.conversations === 1 ? 'conversation' : 'conversations'}: ${item.reason}`
              : item.reason,
          ]),
          ['Major problems', result.major_problems],
          ['Minor problems', result.minor_problems],
          ['Quality (1-5)', summary?.quality_average],
          ...scores.map((item): [string, unknown] => [`  ${item.label}`, item.average]),
          ['Error', result.error_message],
          ['Link', result.url],
        ]),
      );
    }),
  );
runs
  .command('batches')
  .description('Launches, newest first: tests started together count as one, as the Suites view lists them.')
  .addOption(
    new Option('--kind <kind>', 'only launches of this kind').choices(['suite', 'schedule', 'selection', 'category', 'single']),
  )
  .option('--suite <suite>', 'only the launches of this suite (id or name)')
  .addOption(new Option('--status <status>', 'still running or completed').choices(['running', 'completed']))
  .addOption(testModeOption())
  .addOption(fromOption())
  .addOption(toOption())
  .option('--search <text>', 'only launches whose label or a test name contains this')
  .addOption(limitOption('launches', '20', 100))
  .addOption(offsetOption())
  .action(
    run(async ({ client, out, project, opts }) => {
      const offset = offsetOf(opts);
      const result = await client.action<{ batches: Row[]; total: number }>('list_batches', {
        project,
        kind: opts.kind,
        suite: opts.suite ? suiteRef(String(opts.suite)) : undefined,
        status: opts.status,
        mode: opts.mode,
        from: opts.from,
        to: opts.to,
        search: opts.search,
        limit: limitOf(opts, 100),
        offset,
      });
      out.result(result, () =>
        paged(
          table(
            result.batches.map((row) => ({
              ...row,
              passing: row.no_major_percent === null || row.no_major_percent === undefined ? null : `${row.no_major_percent}%`,
              runs: Array.isArray(row.run_numbers) ? (row.run_numbers as number[]).map((value) => `#${value}`) : null,
            })),
            [
              ['batch_id', 'Batch', 36],
              ['label', 'Launch', 36],
              ['status', 'Status'],
              ['tests', 'Tests'],
              ['passing', 'No major'],
              ['major_problems', 'Major'],
              ['minor_problems', 'Minor'],
              ['runs', 'Runs', 30],
            ],
          ),
          result.batches.length,
          result.total,
          offset,
          'No launches.',
        ),
      );
    }),
  );
runs
  .command('delete [runs...]')
  .description('Delete runs with their conversations and problems. Runs still working are stopped first.')
  .option('--batch <id>', 'every run of one launch')
  .option('--yes', 'delete without asking')
  .action(
    run(async ({ client, out, project, opts }, numbers: string[] = []) => {
      if (numbers.length === 1 && !opts.batch) {
        const runNumber = intArg(numbers[0]);
        if (!opts.yes) {
          const found = await client.action<Row>('get_run', { project, run_number: runNumber });
          if (!(await confirm(`Delete run #${found.run_number} ${found.name}?`))) {
            out.result({ deleted: false, run_number: runNumber }, () => 'Not deleted.');
            return EXIT.ok;
          }
        }
        const result = await client.action<Row>('delete_run', { project, run_number: runNumber });
        out.result(result, () => `Deleted run #${result.run_number} ${result.name}.`);
        return EXIT.ok;
      }
      const args = runsAgainArgs(numbers, opts);
      if (!opts.yes) {
        const what = opts.batch ? `every run of batch ${opts.batch}` : `${numbers.length} runs`;
        if (!(await confirm(`Delete ${what}, with their conversations and problems?`))) {
          out.result({ deleted: false }, () => 'Not deleted.');
          return EXIT.ok;
        }
      }
      const result = await client.action<Row & { deleted_count: number; skipped: Row[] }>('delete_runs', {
        project,
        ...args,
      });
      for (const item of result.skipped) out.progress(`Run #${item.run_number} was not deleted: ${item.reason}`);
      out.result(result, () => `Deleted ${result.deleted_count} run(s).`);
      return result.skipped.length ? EXIT.failed : EXIT.ok;
    }),
  );
runs
  .command('delete-batch <batch>')
  .description('Delete every run of one launch (a suite run, category or selection) with its conversations and problems.')
  .option('--yes', 'delete without asking')
  .action(
    run(async ({ client, out, project, opts }, batch: string) => {
      if (!opts.yes) {
        if (!(await confirm(`Delete every run of batch ${batch}, with its conversations and problems?`))) {
          out.result({ deleted: false, batch_id: batch }, () => 'Not deleted.');
          return EXIT.ok;
        }
      }
      const result = await client.action<Row & { runs_deleted: number[] }>('delete_batch', { project, batch });
      out.result(result, () => `Deleted ${result.label}: ${result.runs_deleted.map((n) => `#${n}`).join(', ')}.`);
    }),
  );
/** Run numbers from the arguments and --batch, as restart_runs and rejudge_runs take them. */
const runsAgainArgs = (numbers: string[], opts: Record<string, unknown>): Row => {
  if (!numbers.length && !opts.batch) throw new ApiError('Give the run numbers, or --batch.', 400, EXIT.usage);
  return { runs: numbers.map(intArg), batch: opts.batch };
};
waitOptions(
  runs
    .command('restart [runs...]')
    .description('Run the tests of earlier runs again, as new runs in one batch. A saved test runs as it stands now.')
    .option('--batch <id>', 'every run of one launch'),
).action(
  run(async (ctx, numbers: string[] = []) => {
    const { out, project, opts } = ctx;
    const result = await ctx.client.action<
      Row & { queued: number; failed: Row[]; batch_id: string | null; job: { id: number } | null }
    >('restart_runs', { project, ...runsAgainArgs(numbers, opts) });
    for (const item of result.failed) out.progress(`Run #${item.run_number} did not start: ${item.reason}`);
    if (!result.batch_id || !result.queued) {
      out.result(result, () => 'Nothing started.');
      return EXIT.failed;
    }
    // The runs start in the background; the job lists any that fail to start then.
    const lines = [
      `Starting ${result.queued} run(s) in batch ${result.batch_id}.`,
      ...(result.job ? [`Runs that fail to start: qualiloop action get_job --args '{"job": ${result.job.id}}'`] : []),
    ];
    const resume = `qualiloop runs wait ${result.batch_id}${projectFlag(ctx)}`;
    if (!opts.wait) {
      out.result(result, () => [...lines, `Wait for it: ${resume}`, `Or open ${result.url}`].join('\n'));
      return EXIT.ok;
    }
    out.progress([...lines, `If you stop waiting, resume with: ${resume}`].join('\n'));
    return follow(ctx, project ?? String(result.project_number), result.batch_id, result);
  }),
);
runs
  .command('rejudge [runs...]')
  .description('Judge the conversations of finished runs again with the current rules. Nothing is sent to the agent.')
  .option('--batch <id>', 'every run of one launch')
  .option('--judging <text>', 'new judging instructions for these runs; "" removes them. Left out, each run keeps its own')
  .addOption(levelOption('judge at this level from now on: simple or detailed. Left out, each run keeps its own'))
  .action(
    run(async (ctx, numbers: string[] = []) => {
      const { client, out, project, opts } = ctx;
      const result = await client.action<Row & { judging: number[]; skipped: Row[]; batch_id: string | null }>(
        'rejudge_runs',
        {
          project,
          ...runsAgainArgs(numbers, opts),
          ...(opts.judging === undefined ? {} : { judging_instructions: opts.judging }),
          ...(opts.level === undefined ? {} : { judging_level: opts.level }),
        },
      );
      out.result(result, () =>
        [
          result.judging.length
            ? `Judging again: ${result.judging.map((number) => `#${number}`).join(', ')}. Wait for it: qualiloop runs wait ${result.batch_id}${projectFlag(ctx)}`
            : 'Nothing is being judged.',
          ...result.skipped.map((item) => `Run #${item.run_number} skipped: ${item.reason}`),
        ].join('\n'),
      );
      return result.judging.length ? EXIT.ok : EXIT.failed;
    }),
  );
runs
  .command('rejudge-conversation <conversation>')
  .description('Judge one conversation again now, test or live. Nothing is sent to the agent.')
  .action(
    run(async (ctx, conversation: string) => {
      const { client, out, project } = ctx;
      const result = await client.action<Row>('rejudge_conversation', { project, conversation });
      out.result(result, () =>
        result.judging
          ? `Judging ${conversation} again. Read it in a minute: qualiloop conversation ${conversation}${projectFlag(ctx)}`
          : `${conversation} is being judged already, or has nothing to judge.`,
      );
    }),
  );
runs
  .command('delete-conversation <run> <conversation>')
  .description('Delete one conversation of a finished run, with its verdict and problems.')
  .option('--yes', 'delete without asking')
  .action(
    run(async ({ client, out, project, opts }, number: string, conversation: string) => {
      const runNumber = intArg(number);
      if (!opts.yes) {
        const found = await client.action<Row>('get_run', { project, run_number: runNumber });
        if (!(await confirm(`Delete conversation ${conversation} of run #${found.run_number} ${found.name}?`))) {
          out.result({ deleted: false, run_number: runNumber, conversation }, () => 'Not deleted.');
          return EXIT.ok;
        }
      }
      const result = await client.action<Row>('delete_conversation', {
        project,
        run_number: runNumber,
        conversation,
      });
      out.result(result, () => `Deleted conversation ${result.conversation} of run #${result.run_number}.`);
    }),
  );
waitOptions(
  runs
    .command('wait <batch>')
    .description('Wait for the runs of one launch to finish (the batch run --wait prints), and exit by --fail-on.'),
  false,
).action(run(async (ctx, batch: string) => follow(ctx, ctx.project, batch)));

const modeOption = () =>
  new Option('--mode <mode>', 'only problems found by tests of this mode; live traffic counts as regular').choices([
    'regular',
    'red_team',
    'bias',
  ]);
const sourceOption = () =>
  new Option('--source <source>', "test for Test Lab runs, live for the agent's real traffic").choices(['test', 'live']);

const problems = program.command('problems').description('Problems QualiLoop found.');
problems
  .command('list', { isDefault: true })
  .description('Problems, newest first.')
  .option('--run <n>', 'only problems of this run')
  .addOption(new Option('--severity <severity>', 'major or minor').choices(['major', 'minor']))
  .option('--category <id>', 'only problems of this category: its id, or part of its title')
  .option('--unsorted', 'only problems no category holds yet')
  .addOption(modeOption())
  .addOption(sourceOption())
  .addOption(limitOption('problems', '20', 200))
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<{ problems: Row[]; total: number }>('list_problems', {
        project,
        run_number: opts.run ? intArg(String(opts.run)) : undefined,
        severity: opts.severity,
        category: opts.category,
        unsorted: opts.unsorted ? true : undefined,
        mode: opts.mode,
        source: opts.source,
        limit: limitOf(opts, 200),
      });
      out.result(result, () =>
        listed(
          table(result.problems, [
            ['id', 'ID'],
            ['severity', 'Severity'],
            ['title', 'Problem', 55],
            ['run_number', 'Run'],
            ['conversation', 'Conversation', 36],
          ]),
          result.problems.length,
          result.total,
          'No problems.',
        ),
      );
    }),
  );
const categories = problems
  .command('categories')
  .description('Recurring kinds of problem, biggest first, with their suggested fix.');
categories
  .command('list', { isDefault: true })
  .description('List the categories, biggest first, with their ids.')
  .option('--solved', 'include categories marked solved')
  .addOption(modeOption())
  .addOption(sourceOption())
  .addOption(limitOption('categories', '20', 200))
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<{ categories: Row[]; total_categories: number }>('list_problem_categories', {
        project,
        include_solved: Boolean(opts.solved),
        mode: opts.mode,
        source: opts.source,
        limit: limitOf(opts, 200),
      });
      out.result(result, () =>
        listed(
          table(result.categories, [
            ['id', 'ID'],
            ['severity', 'Severity'],
            ['problems', 'Problems'],
            ['solved', 'Solved'],
            ['title', 'Category', 50],
            ['suggested_fix', 'Suggested fix', 50],
          ]),
          result.categories.length,
          result.total_categories,
          'No categories yet.',
        ) + (result.categories.length ? '\n\nThe whole fix: qualiloop problems categories show <id>' : ''),
      );
    }),
  );
categories
  .command('show <id>')
  .description('One category in full: its description, the whole suggested fix, and its latest problems.')
  .action(
    run(async ({ client, out, project }, id: string) => {
      const result = await client.action<Row & { latest_problems: Row[] }>('get_problem_category', {
        project,
        category: intArg(id),
      });
      out.result(result, () =>
        [
          fields([
            ['Category', `${result.id} ${result.title}`],
            ['Severity', result.severity],
            ['Problems', result.problems],
            ['Solved', result.solved],
            ['Link', result.url],
          ]),
          '',
          'Description:',
          String(result.description ?? '-'),
          '',
          'Suggested fix:',
          String(result.suggested_fix ?? '-'),
          '',
          table(result.latest_problems, [
            ['severity', 'Severity'],
            ['title', 'Latest problems', 55],
            ['conversation', 'Conversation', 36],
          ]),
        ].join('\n'),
      );
    }),
  );
categories
  .command('solve <id>')
  .description('Mark a category solved once its fix is deployed; the next problem in it opens it again.')
  .option('--reopen', 'open it again instead')
  .action(
    run(async ({ client, out, project, opts }, id: string) => {
      const result = await client.action<Row>('set_category_solved', {
        project,
        category: intArg(id),
        solved: !opts.reopen,
      });
      out.result(result, () => `Category ${result.id} ${result.category} is ${result.solved ? 'solved' : 'open again'}.`);
    }),
  );
categories
  .command('delete <id>')
  .description('Delete a category (id or title) and every problem in it.')
  .option('--never-flag', 'also add a line to Do Not Flag, written from the category')
  .option('--reason <text>', 'why, for the Do Not Flag line')
  .option('--yes', 'delete without asking')
  .action(
    run(async ({ client, out, project, opts }, id: string) => {
      const category = suiteRef(id);
      // QualiLoop answers with a preview of the category, its problems and any Do Not
      // Flag line, asked on the terminal (or --yes): the judge stops checking for it.
      const result = await client.action<Row>('delete_problem_category', {
        project,
        category,
        add_to_never_flag: Boolean(opts.neverFlag),
        reason: opts.reason,
      });
      out.result(result, () =>
        `Deleted category ${result.id} ${result.category} and its ${result.deleted_problems} problems.` +
        (result.never_flag_rule ? `\nAdded to Do Not Flag: ${result.never_flag_rule}` : ''),
      );
    }),
  );
problems
  .command('severity <id> <severity>')
  .description("Upgrade a problem to major or downgrade it to minor; the new tier replaces the judge's everywhere.")
  .option('--instruction', 'also add a line to Always flag as Major or Minor, written from the problem')
  .option('--reason <text>', 'why, for that line')
  .action(
    run(async ({ client, out, project, opts }, id: string, severity: string) => {
      if (!['major', 'minor'].includes(severity)) throw new ApiError('Say major or minor.', 400, EXIT.usage);
      const result = await client.action<Row>('set_problem_severity', {
        project,
        problem: intArg(id),
        severity,
        add_instruction: Boolean(opts.instruction),
        reason: opts.reason,
      });
      out.result(
        result,
        () =>
          `Problem ${result.id} ${result.title} is ${result.severity} (was ${result.previous_severity}).` +
          (result.instruction_added ? `\nAdded judging instruction: ${result.instruction_added}` : ''),
      );
    }),
  );
problems
  .command('delete <id>')
  .description('Delete a problem for good; nothing of it remains, unlike dismiss.')
  .option('--with-category', 'also delete its category and every problem in it')
  .option('--never-flag', 'also add a line to Do Not Flag, from the category with --with-category, else from the problem')
  .option('--reason <text>', 'why, for the Do Not Flag line')
  .option('--yes', 'delete without asking')
  .action(
    run(async ({ client, out, project, opts }, id: string) => {
      const problem = intArg(id);
      const what = opts.withCategory ? `problem ${problem} with its category and every problem in it` : `problem ${problem}`;
      // With --never-flag, QualiLoop's preview asks instead, naming the Do Not Flag line too.
      if (!opts.yes && !opts.neverFlag && !(await confirm(`Delete ${what}?`))) {
        out.result({ deleted: false, id: problem }, () => 'Not deleted.');
        return EXIT.ok;
      }
      const result = await client.action<Row>('delete_problem', {
        project,
        problem,
        delete_category: Boolean(opts.withCategory),
        add_to_never_flag: Boolean(opts.neverFlag),
        reason: opts.reason,
      });
      out.result(result, () =>
        `Deleted problem ${result.id} ${result.title}` +
        (result.deleted_category ? ` with category ${result.deleted_category} (${result.deleted_problems} problems)` : '') +
        '.' +
        (result.never_flag_rule ? `\nAdded to Do Not Flag: ${result.never_flag_rule}` : ''),
      );
    }),
  );
problems
  .command('sort')
  .description('Sort problems into categories now instead of waiting for the next test batch.')
  .addOption(
    new Option(
      '--scope <scope>',
      'unsorted: the problems in no category, now; unsolved or solved: every problem on that tab again, in the background',
    )
      .choices(['unsorted', 'unsolved', 'solved'])
      .default('unsorted'),
  )
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<Row>('sort_problems', { project, scope: opts.scope });
      out.result(result, () =>
        result.background
          ? `Sorting the ${result.scope} problems again in the background. Then: qualiloop problems categories`
          : result.skipped
            ? String(result.skipped)
            : `Sorted ${result.sorted} problems; ${result.new_categories} new categories, ${result.updated_fixes} fixes rewritten.`,
      );
    }),
  );
const checksRender = (result: Row & { custom_checks: Row[] }): string => {
  const limit = result.max_tokens_per_turn ? `${result.max_tokens_per_turn} tokens` : 'no limit set';
  return [
    fields([
      ['Token limit per turn', result.token_budget_enabled ? `on, ${limit}` : `off (${limit})`],
      ['Unanswered messages', result.no_answer_enabled ? 'reported' : 'not reported'],
      ['Link', result.url],
    ]),
    '',
    table(result.custom_checks, [
      ['id', 'ID'],
      ['severity', 'Severity'],
      ['title', 'Custom check', 50],
      ['description', 'Description', 50],
    ]) || 'No custom checks.',
  ].join('\n');
};
const onOff = (value: unknown, flag: string): boolean | undefined => {
  if (value === undefined) return undefined;
  if (!['on', 'off'].includes(String(value))) throw new ApiError(`${flag} takes on or off.`, 400, EXIT.usage);
  return value === 'on';
};
const checks = problems
  .command('checks')
  .description('Checks: the token limit per turn, unanswered messages, and custom checks added by hand.');
checks
  .command('list', { isDefault: true })
  .description('Show the checks.')
  .action(
    run(async ({ client, out, project }) => {
      const result = await client.action<Row & { custom_checks: Row[] }>('get_checks', { project });
      out.result(result, () => checksRender(result));
    }),
  );
checks
  .command('add <title...>')
  .description('Add a custom check: the judge looks for it in every conversation from now on.')
  .addOption(new Option('--severity <severity>', 'major or minor').choices(['major', 'minor']).makeOptionMandatory())
  .option('--description <text>', 'what counts as this problem')
  .action(
    run(async ({ client, out, project, opts }, words: string[]) => {
      const result = await client.action<Row>('create_custom_check', {
        project,
        title: words.join(' ').trim(),
        severity: opts.severity,
        description: opts.description,
      });
      out.result(
        result,
        () =>
          `Added custom check ${result.id} ${result.title} (${result.severity}).\n` +
          'Move earlier problems into it: qualiloop problems sort',
      );
    }),
  );
checks
  .command('set')
  .description('Change the token limit per turn and the unanswered messages check; only what you give changes.')
  .option('--token-limit <on|off>', 'turn the token limit per turn on or off')
  .option('--max-tokens <n>', 'the most tokens one turn may use')
  .option('--unanswered <on|off>', 'report a conversation whose last message got no reply')
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<Row & { custom_checks: Row[] }>('set_checks', {
        project,
        token_budget_enabled: onOff(opts.tokenLimit, '--token-limit'),
        max_tokens_per_turn: opts.maxTokens === undefined ? undefined : intArg(String(opts.maxTokens)),
        no_answer_enabled: onOff(opts.unanswered, '--unanswered'),
      });
      out.result(result, () => checksRender(result));
    }),
  );
checks
  .command('import-elevenlabs')
  .description(
    "Add a custom check for each success criterion of the project's ElevenLabs agent. Names already taken are left as they are.",
  )
  .action(
    run(async ({ client, out, project }) => {
      const result = await client.action<Row & { added: string[]; existing: string[] }>(
        'elevenlabs_import_criteria',
        { project },
      );
      out.result(result, () =>
        [
          result.added.length ? `Added: ${result.added.join(', ')}` : 'No new checks.',
          ...(result.existing.length ? [`Already there: ${result.existing.join(', ')}`] : []),
        ].join('\n'),
      );
    }),
  );
problems
  .command('dismiss <id>')
  .description('Mark a problem a false alarm: it stops counting but stays on its conversation.')
  .option('--never-flag', 'also add a line to Do Not Flag, written from the problem')
  .option('--reason <text>', 'why, for the Do Not Flag line')
  .option('--undo', 'put a dismissed problem back')
  .action(
    run(async ({ client, out, project, opts }, id: string) => {
      const result = await client.action<Row>('dismiss_problem', {
        project,
        problem: intArg(id),
        dismissed: !opts.undo,
        add_to_never_flag: Boolean(opts.neverFlag),
        reason: opts.reason,
      });
      out.result(result, () =>
        `${result.dismissed ? 'Dismissed' : 'Put back'} problem ${result.id} ${result.title}.` +
        (result.never_flag_rule ? `\nAdded to Do Not Flag: ${result.never_flag_rule}` : ''),
      );
    }),
  );
problems
  .command('calibration')
  .description('Judge calibration: problems reviewed out of the target, the next to review, and the latest answers. People review them on the Judge Calibration page.')
  .option('--limit <n>', 'how many of the next problems to list', '5')
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<Row & { next: Row[]; latest_answers: Row[] }>('get_calibration', {
        project,
        limit: intArg(String(opts.limit)),
      });
      out.result(result, () =>
        [
          `${result.reviewed} of ${result.target} problems reviewed${result.complete ? ' (calibrated)' : ''}. ${result.waiting} waiting.`,
          result.next.length
            ? `\nNext to review\n${table(result.next, [
                ['id', 'Id'],
                ['severity', 'Severity'],
                ['title', 'Problem', 60],
                ['category', 'Category', 30],
                ['run_number', 'Run'],
              ])}`
            : '',
          result.latest_answers.length
            ? `\nLatest answers\n${table(result.latest_answers, [
                ['problem', 'Id'],
                ['answer', 'Answer'],
                ['title', 'Problem', 50],
                ['instruction_added', 'Instruction added', 60],
              ])}`
            : '',
          `\n${result.url}`,
        ]
          .filter(Boolean)
          .join('\n'),
      );
    }),
  );
problems
  .command('correct <id>')
  .description('Record that the judge got a problem right; it counts toward calibration.')
  .option('--reason <text>', 'why')
  .action(
    run(async ({ client, out, project, opts }, id: string) => {
      const result = await client.action<Row>('mark_problem_correct', {
        project,
        problem: intArg(id),
        reason: opts.reason,
      });
      out.result(
        result,
        () => `Marked problem ${result.id} ${result.title} correct. ${result.reviewed} of ${result.target} reviewed.`,
      );
    }),
  );
type InstructionSection = { section: string; instructions: Row[] };
const instructionsRender = (result: Row & { sections: InstructionSection[] }): string =>
  result.sections.length
    ? result.sections
        .map((section) =>
          [
            section.section,
            table(section.instructions, [
              ['number', '#'],
              ['text', 'Instruction', 90],
            ]),
          ].join('\n'),
        )
        .join('\n\n')
    : 'No custom judging instructions.';
const SECTION_CHOICES = ['major', 'minor', 'do_not_flag', 'other'];
const instructions = problems
  .command('instructions')
  .alias('rules')
  .description(
    'Custom judging instructions, by section: what the judge always reports as major or minor, what it does not flag, and other instructions. The judge checks everything widely on its own; these lines calibrate what matters for this agent.',
  );
instructions
  .command('list', { isDefault: true })
  .description('List the instructions by section, numbered within each.')
  .action(
    run(async ({ client, out, project }) => {
      const result = await client.action<Row & { sections: InstructionSection[] }>(
        'list_judging_instructions',
        { project },
      );
      out.result(result, () => instructionsRender(result));
    }),
  );
instructions
  .command('add [text...]')
  .description(
    'Add a line in your words, or write one from a problem or a problem category (major, minor or do_not_flag), with the reason. Use it when a result shows something flagged that does not matter for this agent, or matters more or less than its tier. A new thing to look for is a custom check instead.',
  )
  .addOption(new Option('--section <section>', 'the section').choices(SECTION_CHOICES).default('do_not_flag'))
  .option('--custom-section <heading>', 'a section of your own, by its heading')
  .option('--problem <id>', 'write the line from this problem')
  .option('--category <id>', 'write the line from this problem category')
  .option('--reason <text>', 'why, used to write the line')
  .action(
    run(async ({ client, out, project, opts }, words: string[]) => {
      const text = (words ?? []).join(' ').trim();
      const result = await client.action<Row & { sections: InstructionSection[] }>('add_judging_instruction', {
        project,
        section: opts.section,
        custom_section: opts.customSection,
        text: text || undefined,
        problem: opts.problem ? intArg(String(opts.problem)) : undefined,
        category: opts.category ? suiteRef(String(opts.category)) : undefined,
        reason: opts.reason,
      });
      out.result(
        result,
        () =>
          `${result.added ? 'Added to' : 'Already in'} ${result.section_added_to}: ${result.instruction}\n\n${instructionsRender(result)}`,
      );
    }),
  );
instructions
  .command('remove <number>')
  .description('Remove a line by its section and its number there, so the judge stops following it.')
  .addOption(new Option('--section <section>', 'the section').choices(SECTION_CHOICES).default('do_not_flag'))
  .option('--custom-section <heading>', 'a section of your own, by its heading')
  .action(
    run(async ({ client, out, project, opts }, number: string) => {
      const result = await client.action<Row & { sections: InstructionSection[] }>('remove_judging_instruction', {
        project,
        section: opts.section,
        custom_section: opts.customSection,
        number: intArg(number),
      });
      out.result(
        result,
        () => `Removed from ${result.section_removed_from}: ${result.removed}\n\n${instructionsRender(result)}`,
      );
    }),
  );

program
  .command('conversations')
  .description('Tested conversations across runs, newest first, clean ones included, as the Conversations view lists them.')
  .option('--run <n>', 'only the conversations of this run')
  .option('--batch <id>', 'only the conversations of one launch')
  .addOption(
    new Option('--verdict <verdict>', 'only conversations with this verdict').choices([
      'major',
      'minor',
      'clean',
      'not_reviewed',
      'pending',
    ]),
  )
  .addOption(testModeOption())
  .addOption(fromOption())
  .addOption(toOption())
  .option('--search <text>', 'only conversations whose test name or id contains this')
  .addOption(limitOption('conversations', '50', 200))
  .addOption(offsetOption())
  .action(
    run(async ({ client, out, project, opts }) => {
      const offset = offsetOf(opts);
      const result = await client.action<{ conversations: Row[]; total: number }>('list_conversations', {
        project,
        run_number: opts.run ? intArg(String(opts.run)) : undefined,
        batch: opts.batch,
        verdict: opts.verdict,
        mode: opts.mode,
        from: opts.from,
        to: opts.to,
        search: opts.search,
        limit: limitOf(opts, 200),
        offset,
      });
      out.result(result, () =>
        paged(
          table(result.conversations, [
            ['conversation', 'Conversation', 36],
            ['run_number', 'Run'],
            ['test', 'Test', 36],
            ['verdict', 'Verdict'],
            ['major_problems', 'Major'],
            ['minor_problems', 'Minor'],
            ['turns', 'Turns'],
          ]),
          result.conversations.length,
          result.total,
          offset,
          'No conversations.',
        ) + (result.conversations.length ? '\n\nRead one: qualiloop conversation <id>' : ''),
      );
    }),
  );

/** Where a problem's quotes of the agent's configuration come from. */
const sourceLines = (problem: Row): string[] =>
  ((problem.evidence ?? []) as Row[])
    .map((item) => item.knowledge_source as Row | null | undefined)
    .filter((source): source is Row => Boolean(source))
    .map(
      (source) =>
        `  Quotes ${source.name} (source ${source.id}, version ${source.version_number ?? '-'}${source.current ? '' : ', no longer in force'})`,
    );

/** One line per step the agent took on a turn, from its trace. */
const traceLines = (trace: Row | undefined): string[] => {
  if (!trace) return [];
  const short = (value: unknown): string => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text === undefined ? '' : text.length > 160 ? `${text.slice(0, 157)}...` : text;
  };
  const calls = (trace.tool_calls ?? trace.agent_reported_steps ?? []) as Row[];
  return [
    ...calls.map((call) => `         tool ${call.name}(${short(call.arguments)}) -> ${short(call.output)}`),
    ...((trace.model_calls ?? []) as string[]).map((name) => `         model call ${name}`),
  ];
};

program
  .command('conversation <id>')
  .description("One conversation in full, with its verdict, problems and the agent's traced steps.")
  .option('--no-trace', "leave out the agent's steps")
  .action(
    run(async ({ client, out, project, opts }, id: string) => {
      const result = await client.action<Row & { messages: Row[]; problems: Row[]; verdict: Row | null }>(
        'get_conversation',
        { project, conversation: id, include_trace: opts.trace !== false },
      );
      out.result(result, () =>
        [
          ...result.messages.flatMap((message) => [
            `${message.role === 'user' ? 'User ' : 'Agent'}  ${message.text}`,
            ...traceLines(message.trace as Row | undefined),
          ]),
          '',
          `Verdict: ${result.verdict?.status ?? 'not judged'}`,
          ...result.problems.map(
            (problem) =>
              [
                `\n[${problem.severity}] ${problem.title}\n  ${problem.explanation}${problem.suggested_fix ? `\n  Fix: ${problem.suggested_fix}` : ''}`,
                ...sourceLines(problem),
              ].join('\n'),
          ),
        ].join('\n'),
      );
    }),
  );

// --- reports ----------------------------------------------------------------------

const reportPeriod = (row: Row): string =>
  row.period_start
    ? `${String(row.period_start).slice(0, 10)} to ${String(row.period_end ?? '').slice(0, 10) || 'now'}`
    : `${row.runs_selected ?? 0} run(s)`;

const reports = program.command('reports').description('Reports: frozen snapshots of test results to read and share.');
reports
  .command('list', { isDefault: true })
  .description('The project\'s reports, newest first.')
  .addOption(limitOption('reports', '20', 200))
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<{ reports: Row[]; total?: number }>('list_reports', {
        project,
        limit: limitOf(opts, 200),
      });
      out.result(result, () =>
        listed(
          table(
            result.reports.map((row) => ({ ...row, covers: reportPeriod(row) })),
            [
              ['id', 'ID'],
              ['title', 'Title', 45],
              ['status', 'Status'],
              ['covers', 'Covers', 26],
              ['modes', 'Modes', 24],
              ['shared', 'Shared'],
            ],
          ),
          result.reports.length,
          result.total,
          'No reports yet. Make one with: qualiloop reports create',
        ),
      );
    }),
  );
reports
  .command('show <id>')
  .description('One report: its verdict, numbers and issues with their fixes.')
  .action(
    run(async ({ client, out, project }, id: string) => {
      const result = await client.action<Row & { issues?: Row[]; numbers?: Row; decision?: Row }>('get_report', {
        project,
        report: intArg(id),
      });
      out.result(result, () =>
        [
          fields([
            ['Report', `${result.id} ${result.title}`],
            ['Status', result.status],
            ['Covers', reportPeriod(result)],
            ['Modes', result.modes],
            ['Shared', result.shared ? `yes, until ${result.share_expires_at ?? 'revoked'}` : 'no'],
            ['Verdict', result.decision?.title],
            ['Pass rate', result.numbers?.pass_rate === undefined ? undefined : `${result.numbers.pass_rate}%`],
            ['Error', result.error],
            ['Link', result.url],
          ]),
          ...(result.next_step ? ['', String(result.next_step)] : []),
          ...(result.issues?.length
            ? [
                '',
                table(result.issues, [
                  ['ref', 'Ref'],
                  ['title', 'Issue', 50],
                  ['major_problems', 'Major'],
                  ['minor_problems', 'Minor'],
                  ['fix', 'Fix', 60],
                ]),
              ]
            : []),
        ].join('\n'),
      );
    }),
  );
reports
  .command('create')
  .description('Make a report of chosen runs, the last few days or a date range. Builds in about a minute.')
  .option('--title <title>', 'the report\'s title')
  .option('--runs <numbers...>', 'run numbers to report on')
  .option('--days <n>', 'the runs of the last this many days (default 30 without --runs or --from)')
  .option('--from <date>', 'the runs from this day, YYYY-MM-DD (UTC)')
  .option('--to <date>', 'with --from, the last day to include, YYYY-MM-DD (UTC); default now')
  .addOption(new Option('--mode <modes...>', 'test modes to include (default all)').choices(['regular', 'red_team', 'bias']))
  .option('--exclude-minor', 'leave minor problems out')
  .option('--all-conversations', 'list every conversation, not only those with problems')
  .option('--language <language>', 'the language to write it in, a code such as en or sr-Latn (default: yours)')
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<Row>('create_report', {
        project,
        title: opts.title,
        runs: ((opts.runs as string[] | undefined) ?? []).map(intArg),
        days: opts.days === undefined ? undefined : intArg(String(opts.days)),
        from_date: opts.from,
        to_date: opts.to,
        modes: opts.mode,
        exclude_minor: Boolean(opts.excludeMinor),
        include_all_conversations: Boolean(opts.allConversations),
        language: opts.language,
      });
      out.result(result, () => `Started report ${result.id} ${result.title}.\n${result.next_step ?? ''}`.trim());
    }),
  );
reports
  .command('rebuild <id>')
  .alias('update')
  .description('Build a report again from the results as they are now, with its period, runs and options. Keeps its id and share link.')
  .action(
    run(async ({ client, out, project }, id: string) => {
      const result = await client.action<Row>('rebuild_report', { project, report: intArg(id) });
      out.result(result, () => `Updating report ${result.id} ${result.title}.\n${result.next_step ?? ''}`.trim());
    }),
  );
reports
  .command('share <id>')
  .description(
    'Make a public link to a ready report: anyone with the link and its password can read it without signing in. Replaces an earlier link.',
  )
  .addOption(
    new Option('--expires <days>', 'days until the link stops working').choices(['7', '30', '90', '365', 'never']).default('30'),
  )
  .option('--password <password>', 'the password the link asks for, 8 to 128 characters; it stays in your shell history (default: a strong one is made)')
  .action(
    run(async ({ client, out, project, opts }, id: string) => {
      const result = await client.action<Row>('share_report', {
        project,
        report: intArg(id),
        expires_in_days: opts.expires === 'never' ? null : intArg(String(opts.expires)),
        password: opts.password,
      });
      out.result(result, () =>
        [
          fields([
            ['Link', result.share_url],
            ['Password', result.password],
            ['Expires', result.expires_at ?? 'never'],
          ]),
          '',
          'Shown only this once: QualiLoop keeps only a hash of the link and the password.',
          ...(result.replaced_earlier_link ? ['The earlier link and password no longer work.'] : []),
        ].join('\n'),
      );
    }),
  );
reports
  .command('unshare <id>')
  .description('Revoke a report\'s public link: the link and its password stop working at once.')
  .action(
    run(async ({ client, out, project }, id: string) => {
      const result = await client.action<Row>('unshare_report', { project, report: intArg(id) });
      out.result(result, () =>
        result.was_shared
          ? `Report ${result.id} ${result.title} is no longer shared.`
          : `Report ${result.id} ${result.title} was not shared.`,
      );
    }),
  );
reports
  .command('delete <id>')
  .description('Delete a report. Its public link stops working; the runs and problems stay.')
  .option('--yes', 'delete without asking')
  .action(
    run(async ({ client, out, project, opts }, id: string) => {
      const reportId = intArg(id);
      if (!opts.yes) {
        const found = await client.action<Row>('get_report', { project, report: reportId });
        if (!(await confirm(`Delete report ${found.id} ${found.title}?`))) {
          out.result({ deleted: false, id: reportId }, () => 'Not deleted.');
          return EXIT.ok;
        }
      }
      const result = await client.action<Row>('delete_report', { project, report: reportId });
      out.result(result, () => `Deleted report ${result.id} ${result.title}.`);
    }),
  );

const DOWNLOADS: Record<string, { path: string; extension: string }> = {
  pdf: { path: 'pdf', extension: 'pdf' },
  'summary-csv': { path: 'summary-csv', extension: 'csv' },
  csv: { path: 'csv', extension: 'csv' },
};

reports
  .command('download <id>')
  .description('Save a ready report as the executive PDF, the test summary CSV, or the CSV of all conversations.')
  .addOption(
    new Option('--format <format>', 'pdf, summary-csv (one row per test) or csv (every conversation)')
      .choices(Object.keys(DOWNLOADS))
      .default('pdf'),
  )
  .option('--out <file>', 'where to save it; - for stdout (default: the name QualiLoop gives it, here)')
  .action(
    run(async ({ client, out, project, opts }, id: string) => {
      const reportId = intArg(id);
      // Through the action first: the report must be this project's, and ready.
      const found = await client.action<Row>('get_report', { project, report: reportId });
      if (found.status !== 'ready') {
        throw new ApiError(`Report ${found.id} is ${found.status}, not ready. ${found.next_step ?? ''}`.trim(), 409, EXIT.usage);
      }
      const format = DOWNLOADS[String(opts.format)];
      const file = await client.download(`/v1/reports/${found.id}/${format.path}`);
      const target = opts.out as string | undefined;
      if (target === '-') {
        process.stdout.write(file.data);
        return;
      }
      const where = resolvePath(target || basename(file.filename || `qualiloop-report-${found.id}.${format.extension}`));
      writeFileSync(where, file.data);
      out.result({ id: found.id, format: opts.format, file: where, bytes: file.data.length }, () => `Saved ${where}`);
    }),
  );

// --- release gates ----------------------------------------------------------------

const gateRunRender = (result: GateRun): string =>
  [
    fields([
      ['Gate run', `#${result.gate_run_number ?? result.org_number} ${result.gate ?? result.release_gate_name ?? ''}`],
      ['Status', result.ended ? `${result.status} (${result.ended === 'timed_out' ? 'past its CI time limit' : 'cancelled'})` : result.status],
      ['Decision', result.decision],
      ['Passing', `${result.pass_percentage ?? 0}% (${result.required_pass_percentage}% required)`],
      ['Tests', `${result.completed_tests ?? 0}/${result.total_tests ?? 0} done`],
    ]),
    ...(Array.isArray(result.tests)
      ? ['', table(result.tests as Row[], [['verdict', 'Verdict'], ['test', 'Test', 45], ['run_number', 'Run'], ['problems', 'Problems']])]
      : []),
    ...(Array.isArray(result.items)
      ? ['', table(result.items as Row[], [['verdict', 'Verdict'], ['scheduled_test_name', 'Test', 45], ['test_run_number', 'Run'], ['violation_count', 'Problems']])]
      : []),
  ].join('\n');

const gate = program.command('gate').alias('gates').description('Release gates: a fixed set of tests that decides pass or fail before a deploy.');
gate
  .command('list', { isDefault: true })
  .description("List the organization's release gates.")
  .action(
    run(async ({ client, out }) => {
      const result = await client.action<{ gates: Row[] }>('list_release_gates');
      out.result(result, () =>
        table(result.gates, [
          ['id', 'ID'],
          ['name', 'Gate', 40],
          ['tests', 'Tests'],
          ['required_pass_percentage', 'Pass %'],
          ['active', 'Active'],
        ]) || 'No release gates.',
      );
    }),
  );
gate
  .command('run [gate]')
  .description(
    "Run a release gate. In CI, set QUALILOOP_GATE_KEY to the gate's deploy key and leave out the gate.",
  )
  .option('--wait', 'wait for the decision; exit 1 when the gate fails')
  .option('--ref <ref>', 'what is being released, such as the commit sha')
  .option('--name <name>', 'a name for this run')
  .option('--timeout <minutes>', "most minutes to wait (default: the gate's CI time limit)")
  .action(
    run(async ({ client, out, opts }, gateRef?: string) => {
      const key = process.env.QUALILOOP_GATE_KEY;
      let started: GateRun;
      let follow: (minutes: number) => Promise<GateRun>;
      if (key && !gateRef) {
        started = await startGateWithKey(client, key, {
          name: (opts.name as string) ?? 'CI run',
          external_ref: opts.ref as string | undefined,
        });
        follow = (minutes) =>
          waitForGateRunWithKey(client, key, Number(started.id), {
            timeoutMinutes: minutes,
            onProgress: (message) => out.progress(message),
          });
      } else {
        if (!gateRef) throw new ApiError('Name the gate, or set QUALILOOP_GATE_KEY in CI.', 400, EXIT.usage);
        started = await client.action<GateRun>('run_release_gate', {
          gate: /^\d+$/.test(gateRef) ? Number(gateRef) : gateRef,
          name: opts.name,
          external_ref: opts.ref,
        });
        follow = (minutes) =>
          waitForGateRun(client, Number(started.gate_run_number), {
            timeoutMinutes: minutes,
            onProgress: (message) => out.progress(message),
          });
      }
      const number = started.gate_run_number ?? started.org_number;
      if (!opts.wait) {
        out.result(started, () => `Started gate run #${number}. Follow it: qualiloop gate show ${number}`);
        return EXIT.ok;
      }
      const minutes = opts.timeout ? intArg(String(opts.timeout)) : (started.ci_timeout_minutes ?? 60);
      out.progress(`Started gate run #${number}. Waiting up to ${minutes} minutes for the decision...`);
      const finished = await follow(minutes);
      out.result(finished, () => `${gateRunRender(finished)}\n\nGate ${finished.decision === 'pass' ? 'passed' : 'failed'}.`);
      return finished.decision === 'pass' ? EXIT.ok : EXIT.failed;
    }),
  );
gate
  .command('runs')
  .description('Recent gate runs, newest first.')
  .addOption(limitOption('gate runs', '20', 200))
  .action(
    run(async ({ client, out, opts }) => {
      const result = await client.action<{ gate_runs: Row[]; total?: number }>('list_gate_runs', {
        limit: limitOf(opts, 200),
      });
      out.result(result, () =>
        listed(
          table(result.gate_runs, [
            ['gate_run_number', 'Run'],
            ['gate', 'Gate', 30],
            ['name', 'Name', 30],
            ['status', 'Status'],
            ['decision', 'Decision'],
            ['pass_percentage', 'Pass %'],
            ['external_ref', 'Ref', 14],
          ]),
          result.gate_runs.length,
          result.total,
          'No gate runs yet.',
        ),
      );
    }),
  );
gate
  .command('show <gate-run>')
  .description('One gate run: decision and each test.')
  .action(
    run(async ({ client, out }, number: string) => {
      const result = await client.action<GateRun>('get_gate_run', { gate_run_number: intArg(number) });
      out.result(result, () => gateRunRender(result));
    }),
  );
gate
  .command('cancel <gate-run>')
  .description(
    'End a gate run that is still waiting on its tests. It ends as cancelled, which CI treats as not passed. Its test runs keep going. A run past its CI time limit is ended on its own, as failed.',
  )
  .action(
    run(async ({ client, out }, number: string) => {
      const result = await client.action<GateRun>('cancel_gate_run', { gate_run_number: intArg(number) });
      out.result(result, () => `Cancelled gate run #${result.gate_run_number}: CI treats it as not passed.`);
    }),
  );

/** `<project>:<id>`, or a bare id in the project from -p; for a pack's tests and schedules. */
const packRefs = (values: unknown, project: string | undefined, key: 'test' | 'schedule') =>
  ((values as string[] | undefined) ?? []).map((value) => {
    const at = value.lastIndexOf(':');
    const owner = at >= 0 ? value.slice(0, at) : project;
    return { project: owner === undefined ? undefined : idOrName(owner), [key]: intArg(at >= 0 ? value.slice(at + 1) : value) };
  });

const gateRender = (gateRow: Row): string =>
  fields([
    ['Gate', `${gateRow.id} ${gateRow.name}`],
    ['Pack', gateRow.pack],
    ['Pass %', gateRow.required_pass_percentage],
    ['CI time limit', `${gateRow.ci_timeout_minutes} minutes`],
    ['Judging level', gateRow.judging_level],
    ['Active', gateRow.active],
  ]);

const packRender = (pack: Row): string =>
  [
    fields([
      ['Pack', `${pack.id} ${pack.name}`],
      ['Description', pack.description],
      ['Gates', Array.isArray(pack.gates) && pack.gates.length ? pack.gates.join(', ') : 'none'],
    ]),
    '',
    table(pack.tests as Row[], [
      ['kind', 'Kind'],
      ['id', 'ID'],
      ['name', 'Test', 45],
      ['project_number', 'Project'],
    ]),
  ].join('\n');

gate
  .command('create <name>')
  .description('Create a release gate for a pack of tests.')
  .requiredOption('--pack <pack>', 'the pack it runs (id or name, see qualiloop gate packs)')
  .option('--pass-percent <n>', 'the share of tests that must pass', '95')
  .option('--timeout <minutes>', 'how long CI waits for a run before it fails', '60')
  .addOption(levelOption('judging level of its runs: detailed (default for a gate) or simple'))
  .option('--off', 'create it turned off: CI calls are refused')
  .action(
    run(async ({ client, out, opts }, name: string) => {
      const result = await client.action<{ gate: Row; next_step?: string }>('create_release_gate', {
        name,
        pack: idOrName(String(opts.pack)),
        required_pass_percentage: intArg(String(opts.passPercent)),
        ci_timeout_minutes: intArg(String(opts.timeout)),
        judging_level: opts.level,
        active: !opts.off,
      });
      out.result(result, () => `${gateRender(result.gate)}\n\n${result.next_step ?? ''}`.trimEnd());
    }),
  );
gate
  .command('edit <gate>')
  .description('Change a release gate; only what you give changes.')
  .option('--name <name>', 'a new name')
  .option('--pack <pack>', 'run this pack instead (id or name)')
  .option('--pass-percent <n>', 'the share of tests that must pass')
  .option('--timeout <minutes>', 'how long CI waits for a run before it fails')
  .addOption(levelOption('judging level of its runs: simple or detailed'))
  .addOption(new Option('--on', 'turn it on').conflicts('off'))
  .option('--off', 'turn it off: CI calls are refused')
  .action(
    run(async ({ client, out, opts }, gateRef: string) => {
      const result = await client.action<{ gate: Row; changes: string[] }>('update_release_gate', {
        gate: idOrName(gateRef),
        name: opts.name,
        pack: opts.pack === undefined ? undefined : idOrName(String(opts.pack)),
        required_pass_percentage: opts.passPercent === undefined ? undefined : intArg(String(opts.passPercent)),
        ci_timeout_minutes: opts.timeout === undefined ? undefined : intArg(String(opts.timeout)),
        judging_level: opts.level,
        active: opts.on ? true : opts.off ? false : undefined,
      });
      out.result(result, () => `${result.changes.join('\n')}\n\n${gateRender(result.gate)}`);
    }),
  );
gate
  .command('delete <gate>')
  .description("Delete a release gate and its deploy tokens. Its pack and its past runs stay.")
  .option('--yes', 'delete without asking')
  .action(
    run(async ({ client, out, opts }, gateRef: string) => {
      if (!opts.yes) {
        if (!(await confirm(`Delete release gate ${gateRef}? CI jobs that call it will be refused.`))) {
          out.result({ deleted: false, gate: gateRef }, () => 'Not deleted.');
          return EXIT.ok;
        }
      }
      const result = await client.action<Row>('delete_release_gate', { gate: idOrName(gateRef) });
      out.result(result, () => `Deleted release gate ${result.id} ${result.name}. Its ${result.runs_kept} past runs stay.`);
    }),
  );
gate
  .command('history <pack>')
  .description("A pack's gate runs, newest first, with each test's verdict in each run.")
  .addOption(limitOption('gate runs', '10', 100))
  .action(
    run(async ({ client, out, opts }, packRef: string) => {
      const result = await client.action<{ pack: string; total?: number; gate_runs: Row[] }>('get_pack_history', {
        pack: idOrName(packRef),
        limit: limitOf(opts, 100),
      });
      out.result(result, () => {
        if (!result.gate_runs.length) return `Pack ${result.pack} has no gate runs yet.`;
        // One row per test, one column per gate run, as the app's History tab.
        const runs = result.gate_runs;
        const names: string[] = [];
        for (const gateRun of runs)
          for (const item of (gateRun.tests as Row[]) ?? []) {
            const label = `${item.test ?? '(deleted)'}${item.project_number ? ` (#${item.project_number})` : ''}`;
            if (!names.includes(label)) names.push(label);
          }
        const rows: Row[] = names.map((label) => {
          const row: Row = { test: label };
          for (const gateRun of runs) {
            const item = ((gateRun.tests as Row[]) ?? []).find(
              (test) => `${test.test ?? '(deleted)'}${test.project_number ? ` (#${test.project_number})` : ''}` === label,
            );
            row[`run${gateRun.gate_run_number}`] = item ? (item.verdict ?? item.status) : '';
          }
          return row;
        });
        const decisions: Row = { test: 'Decision' };
        for (const gateRun of runs) decisions[`run${gateRun.gate_run_number}`] = gateRun.decision ?? gateRun.status;
        const columns: [string, string, number?][] = [
          ['test', 'Test', 40],
          ...runs.map((gateRun): [string, string] => [`run${gateRun.gate_run_number}`, `#${gateRun.gate_run_number}`]),
        ];
        return listed(table([...rows, decisions], columns), runs.length, result.total, '');
      });
    }),
  );
gate
  .command('ci-snippet <gate>')
  .description("Print the shell script that runs a gate from CI. It reads the gate's deploy token from $QUALILOOP_RELEASE_GATE_TOKEN; create the token in the app.")
  .addOption(new Option('--format <format>', 'shell script, GitHub Actions step, or the qualiloop CLI').choices(['shell', 'github', 'cli']).default('shell'))
  .action(
    run(async ({ client, out, opts }, gateRef: string) => {
      const { gates } = await client.action<{ gates: Row[] }>('list_release_gates');
      const wanted = gateRef.trim().toLowerCase();
      const exact = gates.filter((row) => String(row.id) === gateRef.trim() || String(row.name).toLowerCase() === wanted);
      const found = exact.length ? exact : gates.filter((row) => String(row.name).toLowerCase().includes(wanted));
      if (found.length !== 1) {
        const names = found.map((row) => `${row.id} ${row.name}`).join(', ');
        throw new ApiError(
          found.length ? `'${gateRef}' matches several gates: ${names}. Use the id.` : `No release gate '${gateRef}'. \`qualiloop gates\` lists them.`,
          found.length ? 400 : 404,
          found.length ? EXIT.usage : EXIT.notFound,
        );
      }
      const chosen = found[0];
      const script = gateCiScript(client.url, Number(chosen.id));
      const format = String(opts.format);
      const text =
        format === 'github'
          ? gateGithubStep(script)
          : format === 'cli'
            ? gateCliStep(client.url)
            : script;
      out.result({ gate: chosen.name, id: chosen.id, format, script: text, ci_timeout_minutes: chosen.ci_timeout_minutes }, () => text);
    }),
  );

const packCommand = gate.command('pack').alias('packs').description('Release gate packs: the set of tests a gate runs.');
packCommand
  .command('list', { isDefault: true })
  .description("List the organization's packs and their tests.")
  .action(
    run(async ({ client, out }) => {
      const result = await client.action<{ packs: Row[] }>('list_gate_packs');
      out.result(result, () =>
        result.packs.length
          ? table(
              result.packs.map((pack) => ({ ...pack, gates: Array.isArray(pack.gates) ? pack.gates.join(', ') : '' })),
              [
                ['id', 'ID'],
                ['name', 'Pack', 40],
                ['test_count', 'Tests'],
                ['gates', 'Gates', 40],
              ],
            )
          : 'No packs yet. Make one: qualiloop gate pack create <name> --test <project>:<id>',
      );
    }),
  );
packCommand
  .command('create <name>')
  .description('Create a pack from saved tests and schedules of any project.')
  .option('--test <project:id>', 'a saved test, as <project>:<test id>, or a bare id in the -p project (repeat)', repeat)
  .option('--schedule <project:id>', 'a schedule, as <project>:<schedule id> (repeat)', repeat)
  .option('--description <text>', 'what the pack is for')
  .action(
    run(async ({ client, out, project, opts }, name: string) => {
      const result = await client.action<{ pack: Row }>('create_gate_pack', {
        name,
        description: opts.description,
        tests: packRefs(opts.test, project, 'test'),
        schedules: packRefs(opts.schedule, project, 'schedule'),
      });
      out.result(result, () => `${packRender(result.pack)}\n\nMake a gate for it: qualiloop gate create <name> --pack ${result.pack.id}`);
    }),
  );
packCommand
  .command('edit <pack>')
  .description('Change a pack. --test and --schedule each replace that kind of test as a whole; leave one out to keep it.')
  .option('--name <name>', 'a new name')
  .option('--description <text>', 'a new description')
  .option('--test <project:id>', 'a saved test, as <project>:<test id> (repeat)', repeat)
  .option('--schedule <project:id>', 'a schedule, as <project>:<schedule id> (repeat)', repeat)
  .option('--no-tests', 'remove every saved test')
  .option('--no-schedules', 'remove every schedule')
  .action(
    run(async ({ client, out, project, opts }, packRef: string) => {
      const listOf = (given: unknown, keep: unknown, key: 'test' | 'schedule') =>
        keep === false ? [] : given === undefined ? undefined : packRefs(given, project, key);
      const result = await client.action<{ pack: Row; changes: string[] }>('update_gate_pack', {
        pack: idOrName(packRef),
        name: opts.name,
        description: opts.description,
        tests: listOf(opts.test, opts.tests, 'test'),
        schedules: listOf(opts.schedule, opts.schedules, 'schedule'),
      });
      out.result(result, () => `${result.changes.join('\n')}\n\n${packRender(result.pack)}`);
    }),
  );
packCommand
  .command('delete <pack>')
  .description('Delete a pack. Its tests and past gate runs stay. A pack a gate still runs is not deleted.')
  .option('--yes', 'delete without asking')
  .action(
    run(async ({ client, out, opts }, packRef: string) => {
      if (!opts.yes) {
        if (!(await confirm(`Delete pack ${packRef}?`))) {
          out.result({ deleted: false, pack: packRef }, () => 'Not deleted.');
          return EXIT.ok;
        }
      }
      const result = await client.action<Row>('delete_gate_pack', { pack: idOrName(packRef) });
      out.result(result, () => `Deleted pack ${result.id} ${result.name}.`);
    }),
  );

/**
 * The script the app's CI integration shows, for one gate. It reads the deploy
 * token from $QUALILOOP_RELEASE_GATE_TOKEN, so no token is ever printed.
 */
const gateCiScript = (url: string, gateId: number): string => {
  const api = `${url.replace(/\/+$/, '')}/v1`;
  return `RESPONSE=$(curl -s -X POST "${api}/release-gates/hooks/${gateId}/runs" \\
  -H "Authorization: Bearer $QUALILOOP_RELEASE_GATE_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"name":"Deploy run","external_ref":"'"$GIT_SHA"'"}')
RUN_ID=$(echo "$RESPONSE" | jq -r '.id // empty')
if [ -z "$RUN_ID" ]; then
  echo "QualiLoop did not start the release gate: $RESPONSE" >&2
  exit 1
fi
LIMIT_MINUTES=$(echo "$RESPONSE" | jq -r '.ci_timeout_minutes // 60')
DEADLINE=$((SECONDS + LIMIT_MINUTES * 60))

while true; do
  RESULT=$(curl -s "${api}/release-gates/hooks/runs/$RUN_ID" \\
    -H "Authorization: Bearer $QUALILOOP_RELEASE_GATE_TOKEN")
  STATUS=$(echo "$RESULT" | jq -r '.status')
  DECISION=$(echo "$RESULT" | jq -r '.decision // empty')
  if [ "$STATUS" = "completed" ]; then
    PASSED=$(echo "$RESULT" | jq -r '.pass_percentage')
    NEEDED=$(echo "$RESULT" | jq -r '.required_pass_percentage')
    echo "QualiLoop release gate: $DECISION, $PASSED% passed, $NEEDED% needed."
    [ "$DECISION" = "pass" ] && exit 0 || exit 1
  fi
  if [ "$SECONDS" -ge "$DEADLINE" ]; then
    echo "QualiLoop release gate run $RUN_ID did not finish within $LIMIT_MINUTES minutes. Failing the deploy." >&2
    exit 1
  fi
  sleep 10
done`;
};

const gateGithubStep = (script: string): string =>
  `- name: Run QualiLoop release gate
  env:
    QUALILOOP_RELEASE_GATE_TOKEN: \${{ secrets.QUALILOOP_RELEASE_GATE_TOKEN }}
    GIT_SHA: \${{ github.sha }}
  run: |
${script
  .split('\n')
  .map((line) => (line ? `    ${line}` : ''))
  .join('\n')}`;

/** The same with the qualiloop CLI: the deploy token names its gate. */
const gateCliStep = (url: string): string =>
  `- name: Run QualiLoop release gate
  run: npx qualiloop gate run --wait --ref "$GITHUB_SHA"
  env:
    QUALILOOP_URL: ${url.replace(/\/+$/, '')}
    QUALILOOP_GATE_KEY: \${{ secrets.QUALILOOP_RELEASE_GATE_TOKEN }}`;

// --- generating tests -------------------------------------------------------------

const generate = program
  .command('generate')
  .description('Have QualiLoop write tests from one prompt.')
  .argument('[prompt...]', 'what to test, in plain words')
  .option('--suite <suite>', 'add the tests to this suite (id or name)')
  .option('--new-suite <name>', 'make a new suite for them')
  .option('--max <n>', 'most tests to write, up to 300')
  .option('--wait', 'wait until the tests are saved')
  .option('--timeout <minutes>', 'most minutes to wait', '15')
  .action(
    run(async ({ client, out, project, opts }, words: string[] = []) => {
      if (!words.length) throw new ApiError('Say what to test: qualiloop generate "refund requests"', 400, EXIT.usage);
      const started = await startGeneration(client, {
        project,
        prompt: words.join(' '),
        suite: opts.suite as string | undefined,
        newSuite: opts.newSuite as string | undefined,
        max: opts.max ? intArg(String(opts.max)) : undefined,
      });
      if (!opts.wait) {
        out.result(started, () => `Generating tests (generation ${started.id}). Follow it: qualiloop generate status ${started.id}`);
        return EXIT.ok;
      }
      const finished = await waitForGeneration(client, Number(started.id), {
        timeoutMinutes: intArg(String(opts.timeout)),
        onProgress: (message) => out.progress(message),
      });
      const saved = finished.saved_test_ids ?? [];
      out.result(finished, () =>
        finished.status === 'completed'
          ? `Saved ${saved.length} test(s): ${saved.join(', ') || 'none'}${finished.suite_name ? ` in ${finished.suite_name}` : ''}.
Run them: qualiloop run ${saved.join(' ')}`
          : `Generation ${finished.status}${finished.error_message ? `: ${finished.error_message}` : ''}.`,
      );
      return finished.status === 'completed' ? EXIT.ok : EXIT.failed;
    }),
  );
generate
  .command('status <id>')
  .description('Where a generation stands.')
  .action(
    run(async ({ client, out }, id: string) => {
      const result = await getGeneration(client, intArg(id));
      out.result(result, () =>
        fields([
          ['Generation', `${result.id} ${result.status}`],
          ['Step', result.step_label ?? result.step],
          ['Written', `${result.written ?? 0}/${result.planned ?? '-'}`],
          ['Saved tests', result.saved_test_ids],
          ['Suite', result.suite_name],
          ['Error', result.error_message],
        ]),
      );
    }),
  );
generate
  .command('cancel <id>')
  .description('Stop a generation that is still running. Nothing is saved.')
  .action(
    run(async ({ client, out }, id: string) => {
      const result = await cancelGeneration(client, intArg(id));
      // Cancelling is asked of the worker, which stops at its next step.
      out.result(result, () =>
        result.status === 'cancelled'
          ? `Generation ${result.id} is cancelled. Nothing was saved.`
          : result.finished
            ? `Generation ${result.id} had already finished (${result.status}); nothing to cancel.`
            : `Cancelling generation ${result.id}. It stops at its next step and saves nothing: qualiloop generate status ${result.id}`,
      );
    }),
  );
generate
  .command('list')
  .description('The latest generations of the project, newest first.')
  .option('--everyone', "everyone's generations, not only yours")
  .addOption(limitOption('generations', '10', 50))
  .action(
    run(async ({ client, out, project, opts }) => {
      const result = await client.action<{ generations: Row[] }>('list_generations', {
        project,
        mine: opts.everyone ? false : undefined,
        limit: limitOf(opts, 50),
      });
      out.result(result, () =>
        table(result.generations, [
          ['id', 'Id'],
          ['status', 'Status'],
          ['saved_tests', 'Saved'],
          ['prompt', 'Prompt', 60],
          ['created_at', 'Started'],
        ]) || 'No generations yet.',
      );
    }),
  );

// --- exporting corrected pairs ----------------------------------------------------

program
  .command('export [project]')
  .description(
    "Export the project's corrected pairs (turns with a saved correction) to a file, in one of the Export page's formats.",
  )
  .addOption(
    new Option('--format <format>', 'the file format')
      .choices(EXPORT_FORMATS.map((item) => item.id))
      .default('openai-chat-jsonl'),
  )
  .option('--from <date>', 'first day, YYYY-MM-DD (default 30 days ago)')
  .option('--to <date>', 'last day, YYYY-MM-DD (default today)')
  .option('--out <file>', 'the file to write (default qualiloop-<project>-<format>-<from>-to-<to>.<ext>)')
  .action(
    run(async ({ client, out, project, opts }, given?: string) => {
      const format = exportFormat(String(opts.format));
      const from = dateOr(opts.from as string | undefined, 30);
      const to = dateOr(opts.to as string | undefined, 0);
      if (from > to) throw new ApiError('--from must be on or before --to.', 400, EXIT.usage);
      const found = await fetchCorrectedPairs(client, given ?? project, from, to);
      if (!found.items.length) {
        out.result({ project: found.number, written: false, items: 0 }, () =>
          `No corrected pairs in project #${found.number} ${found.name} from ${from} to ${to}.`,
        );
        return EXIT.ok;
      }
      const file = (opts.out as string | undefined) ?? `qualiloop-${found.number}-${format.id}-${from}-to-${to}.${format.extension}`;
      writeFileSync(file, format.render(found.items), 'utf8');
      out.result({ project: found.number, written: true, file, format: format.id, items: found.items.length }, () =>
        `Wrote ${found.items.length} corrected pairs to ${file}.`,
      );
    }),
  );

// --- connecting an agent ----------------------------------------------------------

const connectCommand = program
  .command('connect')
  .argument('[project]', 'the project: its number or name')
  .description(
    'Connect the agent in this codebase to a project. With no subcommand: sign in if needed, use the project named (or create one when you have none), make it the default, write its key into .env, and print the steps to follow.',
  )
  .addHelpText(
    'after',
    `
Start here:
  npx qualiloop connect 12   run in the agent's folder: signs in through the
                             browser if needed, makes project 12 the default,
                             writes the project key and traces address into
                             .env, and prints the steps a coding agent follows
  qualiloop connect guide    the steps alone

Project:
  With QUALILOOP_SETUP_TOKEN set, every command uses that token and its own
  project (-p only for a project the token created). Otherwise they use your
  sign-in, on the project named by the argument, -p, QUALILOOP_PROJECT or
  qualiloop projects use; with none named they stop. qualiloop connect alone
  creates a project only when you have none. Each command prints the project
  it acted on.
`,
  )
  .action(
    run(async (ctx, given?: string) => {
      const { client, out } = ctx;
      if (!process.env.QUALILOOP_SETUP_TOKEN && !client.isSignedIn()) {
        out.progress(signedInAs(await browserLogin(client, out, true)));
      }
      const result = await connect.start(client, {
        project: given ?? (ctx.opts.project as string | undefined),
        dir: process.cwd(),
        file: '.env',
        ask: (projects) =>
          [
            `Name the project to connect: ${invocation()} connect <number>`,
            ...projects.map((item) => `  #${item.number} ${item.name}`),
          ].join('\n'),
      });
      let guide: Awaited<ReturnType<typeof connect.skill>> | null = null;
      let guideError: string | null = null;
      try {
        guide = await connect.skill(client);
      } catch (error) {
        guideError = `${error instanceof Error ? error.message : String(error)} Print the steps later with: ${invocation()} connect guide`;
      }
      const install = viaNpx() ? 'To use qualiloop directly: npm install -g qualiloop' : null;
      const mcp = viaNpx()
        ? 'Using Claude Desktop, Cursor or VS Code? After installing, run: qualiloop mcp install'
        : 'Using Claude Desktop, Cursor or VS Code? Run: qualiloop mcp install';
      out.result({ ...result, guide, guide_error: guideError, install, mcp }, () =>
        [
          `Project #${result.project.number} ${result.project.name}` +
            (result.created ? ' (created: you had no project, so it is named after this codebase)' : ''),
          ...(result.default_set ? [`Commands now use project #${result.project.number}.`] : []),
          [
            `Wrote ${result.env.written.join(' and ')} to ${result.env.file}.`,
            connect.gitNote(result.env.file, result.env.git_ignored),
          ]
            .filter(Boolean)
            .join(' '),
          '',
          guide
            ? `Next, follow these steps.\n\n${guide.text.trimEnd()}\n\n(From ${guide.url}. The code for each step: ${guide.reference_url})`
            : String(guideError),
          ...(install ? ['', install] : []),
          '',
          mcp,
        ].join('\n'),
      );
    }),
  );
/** Only the project named with -p: connect.ts picks the default itself, and none for a setup token. */
const connectProject = (ctx: Context): string | undefined => ctx.opts.project as string | undefined;

/** The project a setup answer acted on, above what the command prints. */
const actedOn = (result: connect.ActedOn, text: string): string =>
  result.project ? `Project #${result.project.number} ${result.project.name}\n${text}` : text;

connectCommand
  .command('guide')
  .description('Print the connect skill from QualiLoop (/connect/SKILL.md): the steps a coding agent follows.')
  .action(
    run(async ({ client, out }) => {
      const result = await connect.skill(client);
      out.result(
        result,
        () => `${result.text.trimEnd()}\n\n(From ${result.url}. The code for each step: ${result.reference_url})`,
      );
    }),
  );

connectCommand
  .command('info')
  .description('What the agent needs: request contract, traces address, saved endpoint (key masked).')
  .action(
    run(async (ctx) => {
      const result = await connect.info(ctx.client, { project: connectProject(ctx) });
      ctx.out.result(result, () =>
        [
          fields([
            ['Project', `#${result.project.number} ${result.project.name}`],
            ['Traces address', result.tracing.traces_url],
            ['Project key', `${result.tracing.project_key} (write it with: qualiloop connect env)`],
            ['Saved connection', connect.targetAddress(result.target)],
            ...(result.target ? ([['Agent name', result.target.name]] as [string, unknown][]) : []),
            ['Scoring with traces', !result.project.traces_disabled],
            ['Live traffic', result.project.live_data_enabled],
            ['QualiLoop calls from', result.outbound_addresses],
          ]),
          '',
          'Request contract:',
          JSON.stringify(result.request_contract, null, 2),
        ].join('\n'),
      );
    }),
  );

connectCommand
  .command('projects')
  .description('The projects you can connect agents to.')
  .action(
    run(async ({ client, out }) => {
      const result = await connect.projects(client);
      out.result(result, () =>
        table(result.projects as Row[], [
          ['number', '#'],
          ['agent', 'Agent', 40],
          ['environment', 'Environment'],
        ]),
      );
    }),
  );

connectCommand
  .command('env')
  .description("Write the project key and traces address into an env file (values not printed).")
  .option('--file <path>', 'the env file', '.env')
  .option('--suffix <name>', 'for a second agent: TRIAGE gives QUALILOOP_PROJECT_KEY_TRIAGE')
  .action(
    run(async (ctx) => {
      const result = await connect.writeEnv(ctx.client, {
        project: connectProject(ctx),
        file: String(ctx.opts.file),
        suffix: ctx.opts.suffix as string | undefined,
      });
      ctx.out.result(result, () =>
        actedOn(
          result,
          [`Wrote ${result.written.join(' and ')} to ${result.file}.`, connect.gitNote(result.file, result.git_ignored)]
            .filter(Boolean)
            .join(' '),
        ),
      );
    }),
  );

connectCommand
  .command('create-project <name>')
  .description('Create a project for another agent or environment (admins).')
  .addOption(new Option('--environment <env>').choices(['local', 'dev', 'staging', 'prod']))
  .option('--description <text>')
  .action(
    run(async (ctx, name: string) => {
      const result = await connect.createProject(ctx.client, {
        name,
        environment: ctx.opts.environment as string | undefined,
        description: ctx.opts.description as string | undefined,
      });
      ctx.out.result(result, () => `Created project #${result.project.number} ${result.project.name}.`);
    }),
  );

connectCommand
  .command('rename')
  .description("Rename the project, describe it, name its environment, or name the agent on the saved endpoint.")
  .option('--name <name>')
  .option('--description <text>')
  .addOption(new Option('--environment <env>').choices(['local', 'dev', 'staging', 'prod']))
  .option('--agent-name <name>', "the agent's name on the saved endpoint, as the connection settings show it")
  .action(
    run(async (ctx) => {
      const options = { project: connectProject(ctx) };
      const project = {
        name: ctx.opts.name as string | undefined,
        description: ctx.opts.description as string | undefined,
        environment: ctx.opts.environment as string | undefined,
      };
      const agentName = ctx.opts.agentName as string | undefined;
      const projectGiven = Object.values(project).some((value) => value !== undefined);
      if (!projectGiven && agentName === undefined) {
        throw new ApiError('Give --name, --description, --environment or --agent-name.', 400, EXIT.usage);
      }
      const updated = projectGiven ? await connect.updateProject(ctx.client, options, project) : null;
      const named = agentName !== undefined ? await connect.updateTarget(ctx.client, options, { name: agentName }) : null;
      const result: connect.ActedOn & Record<string, unknown> = {
        ...(updated ?? {}),
        ...(named ? { project: named.project, target: named.target } : {}),
      };
      const lines = [
        ...(updated ? ['Project updated.'] : []),
        ...(named ? [`Agent name: ${String(named.target?.name ?? agentName)}.`] : []),
      ];
      ctx.out.result(result, () => actedOn(result, lines.join('\n')));
    }),
  );

connectCommand
  .command('target')
  .description(
    'Save how QualiLoop reaches the agent, from a JSON file (or - for stdin): an endpoint, or mode dify, async_session, browser, elevenlabs or gohighlevel with its block. Secrets come from variables: --auth-header, or <field>_env in a block (elevenlabs.api_key_env, gohighlevel.private_token_env, browser.browserbase_context_id_env, observability.secret_key_env).',
  )
  .requiredOption('--file <path>', 'the body of PUT /v1/setup/target')
  .addOption(new Option('--mode <mode>', 'the connection mode; wins over the one in the file').choices([...connect.MODES]))
  .option('--auth-header <Name=VARIABLE>', 'send header Name with the value of VARIABLE, read from the environment or --env-file')
  .option('--auth-prefix <prefix>', 'put this before the value, such as "Bearer "')
  .option('--env-file <path>', 'where to read a VARIABLE when the environment lacks it', '.env')
  .action(
    run(async (ctx) => {
      const body = connect.readJson(String(ctx.opts.file)) as connect.TargetInput;
      if (ctx.opts.mode) body.mode = ctx.opts.mode as connect.TargetInput['mode'];
      body.env_file = String(ctx.opts.envFile);
      if (ctx.opts.authHeader) {
        const [name, variable] = String(ctx.opts.authHeader).split('=');
        if (!name || !variable) throw new ApiError('--auth-header takes Name=VARIABLE.', 400, EXIT.usage);
        body.auth_header_name = name;
        body.auth_header_env = variable;
        body.auth_header_prefix = ctx.opts.authPrefix as string | undefined;
      }
      const result = await connect.saveTarget(ctx.client, { project: connectProject(ctx) }, body);
      ctx.out.result(result, () => actedOn(result, `Saved the connection: ${connect.targetAddress(result.target)}.`));
    }),
  );

connectCommand
  .command('limits')
  .description(
    'Set how hard QualiLoop drives the saved endpoint: conversations at once, and the seconds one reply may take. With no flags, print the saved values.',
  )
  .option('--parallel <n>', "the most conversations at once (0 removes the agent's own limit)")
  .option('--reply-timeout <seconds>', 'the most seconds one reply may take (1 to 600)')
  .action(
    run(async (ctx) => {
      const result = await connect.setLimits(ctx.client, { project: connectProject(ctx) }, {
        max_parallel_conversations:
          ctx.opts.parallel !== undefined ? intArg(String(ctx.opts.parallel)) : undefined,
        reply_timeout_seconds:
          ctx.opts.replyTimeout !== undefined ? intArg(String(ctx.opts.replyTimeout)) : undefined,
      });
      if (!result.target) {
        ctx.out.result(result, () => actedOn(result, 'No connection is saved for this project yet.'));
        return;
      }
      const target = result.target;
      const parallel = target.max_parallel_conversations;
      const fallback = target.default_max_parallel_conversations;
      const timeout = target.reply_timeout_seconds;
      const unset = fallback
        ? `no limit set, QualiLoop runs up to ${String(fallback)} at once`
        : 'no limit';
      ctx.out.result(result, () =>
        actedOn(
          result,
          `Conversations at once: ${parallel ? String(parallel) : unset}. ` +
            `Reply timeout: ${timeout ? `${String(timeout)} seconds` : 'the default'}.`,
        ),
      );
    }),
  );

connectCommand
  .command('knowledge')
  .alias('context')
  .description(
    "Fill the agent's system knowledge: its system prompts, tools, documentation and General, from a JSON file.",
  )
  .requiredOption('--file <path>', 'the body of PUT /v1/setup/knowledge (or - for stdin)')
  .option('--overwrite', "write General over what is there; only when the user asked for it")
  .action(
    run(async (ctx) => {
      const result = await connect.saveKnowledge(
        ctx.client,
        { project: connectProject(ctx) },
        connect.readJson(String(ctx.opts.file)),
        Boolean(ctx.opts.overwrite),
      );
      ctx.out.result(result, () => actedOn(result, connect.knowledgeRender(result)));
    }),
  );

connectCommand
  .command('judging-instructions')
  .description(
    "Send a first, short version of the custom judging instructions (markdown sections): the agent's known intended quirks and a few lines on what matters more or less, never a list of checks. Saved only while the project has none.",
  )
  .requiredOption('--file <path>', 'a markdown file with ## sections (or - for stdin)')
  .action(
    run(async (ctx) => {
      const result = await connect.saveJudgingInstructions(
        ctx.client,
        { project: connectProject(ctx) },
        connect.readText(String(ctx.opts.file)),
      );
      ctx.out.result(result, () => actedOn(result, connect.judgingInstructionsRender(result)));
    }),
  );

// Kept for one release so an older copy of the skill still runs; it calls nothing.
connectCommand
  .command('trace-fields', { hidden: true })
  .option('--file <path>')
  .action(
    run(async ({ out }) => {
      out.result({ status: 'no_longer_needed', detail: connect.TRACE_FIELDS_GONE }, () => connect.TRACE_FIELDS_GONE);
    }),
  );

/** A limit flag: a whole number, or none to remove the limit. */
const limitArg = (value: string): number | null => (value.toLowerCase() === 'none' ? null : intArg(value));

const PERIODS = ['day', 'week', 'month'];

connectCommand
  .command('live <on|off>')
  .description(
    "Turn the project's live traffic on or off (admins), and optionally how much is stored and scored. It sends real users' data.",
  )
  .option('--collect-percent <n>', 'share of new live conversations stored, 0 to 100')
  .option('--scoring <on|off>', 'score stored live conversations')
  .option('--score-percent <n>', 'share of stored live conversations scored, 0 to 100')
  .option('--turn-limit <n|none>', 'the most live turns stored per period; none removes the limit')
  .addOption(new Option('--turn-limit-period <period>').choices(PERIODS))
  .option('--score-limit <n|none>', 'the most live conversations scored per period; none removes the limit')
  .addOption(new Option('--score-limit-period <period>').choices(PERIODS))
  .action(
    run(async (ctx, state: string) => {
      if (!['on', 'off'].includes(state)) throw new ApiError('Say on or off.', 400, EXIT.usage);
      const opts = ctx.opts;
      const result = await connect.setLive(ctx.client, { project: connectProject(ctx) }, {
        enabled: state === 'on',
        collect_percent: opts.collectPercent !== undefined ? intArg(String(opts.collectPercent)) : undefined,
        scoring_enabled: onOff(opts.scoring, '--scoring'),
        score_percent: opts.scorePercent !== undefined ? intArg(String(opts.scorePercent)) : undefined,
        turn_limit: opts.turnLimit !== undefined ? limitArg(String(opts.turnLimit)) : undefined,
        turn_limit_period: opts.turnLimitPeriod as connect.LiveSettings['turn_limit_period'],
        score_limit: opts.scoreLimit !== undefined ? limitArg(String(opts.scoreLimit)) : undefined,
        score_limit_period: opts.scoreLimitPeriod as connect.LiveSettings['score_limit_period'],
      });
      const limit = (value: unknown, period: unknown) =>
        value === null || value === undefined ? 'no limit' : `at most ${String(value)} a ${String(period)}`;
      ctx.out.result(result, () =>
        actedOn(
          result,
          [
            `Live traffic is ${result.live_data_enabled ? 'on' : 'off'}.`,
            fields([
              [
                'Stored',
                `${String(result.collect_percent)}% of new conversations, turns ${limit(result.turn_limit, result.turn_limit_period)}`,
              ],
              [
                'Scored',
                result.scoring_enabled
                  ? `${String(result.score_percent)}% of stored conversations, ${limit(result.score_limit, result.score_limit_period)}`
                  : 'off',
              ],
            ]),
          ].join('\n'),
        ),
      );
    }),
  );

connectCommand
  .command('traces [on|off]')
  .description(
    "Whether scoring uses traces (on or off, admins), and how long QualiLoop waits for a conversation's traces once its last turn is done.",
  )
  .option('--delay <seconds>', 'seconds before the first look, 0 to 120')
  .option('--interval <seconds>', 'seconds between looks, 1 to 60')
  .option('--max-wait <seconds>', 'seconds after which QualiLoop stops looking, 0 to 600')
  .action(
    run(async (ctx, state?: string) => {
      const opts = ctx.opts;
      const result = await connect.setTraces(ctx.client, { project: connectProject(ctx) }, {
        enabled: onOff(state, 'traces'),
        delay_seconds: opts.delay !== undefined ? intArg(String(opts.delay)) : undefined,
        interval_seconds: opts.interval !== undefined ? intArg(String(opts.interval)) : undefined,
        max_wait_seconds: opts.maxWait !== undefined ? intArg(String(opts.maxWait)) : undefined,
      });
      const lines: string[] = [];
      if (result.traces_disabled !== undefined) {
        lines.push(result.traces_disabled ? 'Scoring without traces.' : 'Scoring with traces.');
      }
      if (result.target) {
        const target = result.target;
        lines.push(
          `Waiting for traces: first look after ${String(target.trace_fetch_delay_seconds)} s, then every ` +
            `${String(target.trace_fetch_interval_seconds)} s, at most ${String(target.trace_fetch_max_wait_seconds)} s.`,
        );
      }
      ctx.out.result(result, () => actedOn(result, lines.join('\n')));
    }),
  );

const checkRender = (result: Record<string, unknown>): string => {
  const items = (result.items ?? result.checks) as Row[] | undefined;
  const lines = [`ok: ${result.ok ? 'yes' : 'no'}`];
  if (Array.isArray(items)) {
    for (const item of items) lines.push(`${item.ok ? 'pass' : item.required === false ? 'want' : 'FAIL'}  ${item.key ?? item.name}  ${item.message ?? item.detail ?? ''}`);
  }
  return lines.join('\n');
};

connectCommand
  .command('check-traces <session-id>')
  .description('Check QualiLoop tracing from one session you produced on this machine.')
  .action(
    run(async (ctx, session: string) => {
      const result = await connect.checkTraces(ctx.client, { project: connectProject(ctx) }, session);
      ctx.out.result(result, () => actedOn(result, checkRender(result)));
      return result.ok ? EXIT.ok : EXIT.failed;
    }),
  );

connectCommand
  .command('check')
  .description('Send one real test message to the saved endpoint and report what arrived.')
  .action(
    run(async (ctx) => {
      ctx.out.progress('Sending one test message; this can take up to a minute...');
      const result = await connect.check(ctx.client, { project: connectProject(ctx) });
      ctx.out.result(result, () => actedOn(result, checkRender(result)));
      return result.ok ? EXIT.ok : EXIT.failed;
    }),
  );

connectCommand
  .command('disconnect')
  .description('Forget the saved endpoint and turn live data off. Past results stay.')
  .action(
    run(async (ctx) => {
      const result = await connect.disconnect(ctx.client, { project: connectProject(ctx) });
      ctx.out.result(result, () => actedOn(result, 'Disconnected.'));
    }),
  );

// --- the MCP server and the raw actions -------------------------------------------

const mcp = program
  .command('mcp')
  .description('Run the QualiLoop MCP server over stdio, for chat apps and agents that cannot run commands. It uses your qualiloop login.')
  .action(async (_options: Opts, command: Command) => {
    const opts = command.optsWithGlobals() as Opts;
    await serveStdio(new QualiloopClient({ url: opts.url as string | undefined }));
  });

mcp
  .command('install')
  .description('Add the MCP server to Claude Desktop, or to the clients given with --client.')
  .addOption(
    new Option('--client <client...>', 'which clients; all for every one')
      .choices([...CLIENTS, 'all'])
      .default(DEFAULT_CLIENTS),
  )
  .addOption(new Option('--scope <scope>', 'for you everywhere, or for this project only').choices(['user', 'project']).default('user'))
  .option('--print', 'print the configuration to paste instead of writing it (every client, or those of --client)')
  .action(
    run(async ({ client, out, opts, command }) => {
      const chosen = (opts.client as string[]).includes('all') ? [...CLIENTS] : (opts.client as McpClient[]);
      if (opts.print) {
        const given = command.getOptionValueSource('client') !== 'default';
        const text = snippets(client.url, given ? chosen : CLIENTS);
        out.result({ snippets: text }, () => text);
        return EXIT.ok;
      }
      const results = install(chosen, { scope: opts.scope as 'user' | 'project', url: client.url });
      out.result(results, () =>
        [
          ...results.map((item) => `${item.done ? 'Added to' : 'Not added to'} ${item.client}: ${item.where}`),
          '',
          client.isSignedIn() ? 'Restart the agent to load it.' : 'Sign in first: qualiloop login. Then restart the agent.',
        ].join('\n'),
      );
      return results.every((item) => item.done) ? EXIT.ok : EXIT.failed;
    }),
  );

program
  .command('guide')
  .description('How to use QualiLoop well: the guide the MCP server gives agents as its instructions.')
  .action(
    run(async ({ out }) => {
      const guide = bundledGuide();
      out.result({ guide }, () => guide);
    }),
  );

program
  .command('actions')
  .description('List the actions you may run, as the MCP server offers them.')
  .action(
    run(async ({ client, out }) => {
      const catalog = await loadCatalog(client);
      out.result(catalog, () =>
        table(
          catalog.map((item) => ({ ...item, kind: item.read_only ? 'read' : 'write' })),
          [
            ['name', 'Action', 26],
            ['kind', 'Kind'],
            ['cli', 'Command', 60],
          ],
        ),
      );
    }),
  );

program
  .command('action <name>')
  .description('Run one action with JSON arguments, as the MCP server would: qualiloop action list_runs --args \'{"limit": 5}\'')
  .option('--args <json>', 'the arguments as a JSON object', '{}')
  .option('--yes', 'answer yes to the question an action that deletes asks first')
  .action(
    run(async ({ client, out, project, opts }, name: string) => {
      let args: Record<string, unknown>;
      try {
        args = JSON.parse(String(opts.args ?? '{}'));
      } catch {
        throw new ApiError('--args must be a JSON object.', 400, EXIT.usage);
      }
      const spec =
        bundledCatalog().find((item) => item.name === name) ??
        (await loadCatalog(client)).find((item) => item.name === name);
      const properties = (spec?.input_schema.properties ?? {}) as Record<string, unknown>;
      if ('project' in properties && args.project === undefined && project !== undefined) args.project = project;
      if (spec?.confirm === 'always' && !opts.yes && !(await confirm(`Run ${name}, which deletes?`))) {
        throw new ApiError('Not run.', 400, EXIT.usage);
      }
      const result = await client.action(name, args);
      out.result(result, () => JSON.stringify(result, null, 2));
    }),
  );

/** The --url given on the command line, for a lookup before the command runs. */
const urlArg = (args: string[]): string | undefined => {
  const index = args.indexOf('--url');
  if (index >= 0) return args[index + 1];
  return args.find((arg) => arg.startsWith('--url='))?.slice('--url='.length);
};

/** Before `knowledge` help prints, which super-admin commands this user may see. */
const showKnowledgeAdminCommands = async (args: string[]): Promise<void> => {
  if (!args.includes('knowledge') || !args.some((arg) => arg === '--help' || arg === '-h' || arg === 'help')) {
    return;
  }
  const catalog = await loadCatalog(new QualiloopClient({ url: urlArg(args), kind: 'cli' }));
  const names = new Set(catalog.map((item) => item.name));
  for (const [command, action] of Object.entries(SUPER_ADMIN_KNOWLEDGE)) {
    if (names.has(action)) knowledgeAdminShown.add(command);
  }
};

export const main = async (argv = process.argv): Promise<void> => {
  await showKnowledgeAdminCommands(argv.slice(2));
  await program.parseAsync(argv);
};

main().catch((error: unknown) => {
  if (error instanceof CommanderError) {
    // Commander printed the message already; help and --version end with 0.
    process.exitCode = error.exitCode === 0 ? EXIT.ok : EXIT.usage;
    return;
  }
  process.stderr.write(`qualiloop: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = EXIT.server;
});
