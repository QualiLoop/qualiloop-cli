/**
 * What takes more than one call: waiting for runs and gates, and generating
 * tests. Shared by the CLI and the MCP server.
 */

import { ApiError, EXIT, type QualiloopClient } from './api.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A failed read worth trying again: QualiLoop could not be reached, timed out,
 * was busy or answered with a server error.
 */
export const isTransient = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500);

/** Tries of one read, the first included, before a transient error ends a wait. */
export const READ_TRIES = 5;

/**
 * One read during a wait. After a transient error it is tried again, with a
 * pause that doubles from `pauseMs` (2, 4, 8, 16 seconds by default); any other
 * error, or the last try's, is thrown.
 */
export const readPatiently = async <T>(read: () => Promise<T>, pauseMs = 2000): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= READ_TRIES || !isTransient(error)) throw error;
      await sleep(pauseMs * 2 ** (attempt - 1));
    }
  }
};

export type FailOn = 'major' | 'minor' | 'none';

export interface RunRow {
  run_number: number;
  name: string;
  status: string;
  status_label?: string;
  finished?: boolean;
  outcome?: string | null;
  test_passed?: boolean | null;
  conversations?: number;
  major_problems?: number;
  minor_problems?: number;
}

export interface Waiting {
  timeoutMinutes: number;
  pollSeconds?: number;
  onProgress?: (message: string) => void;
}

/**
 * Where a launch stands, by what its runs are doing: "2 of 3 runs finished;
 * 1 judging". A run is finished once it is judged and its problems sorted, so
 * a run that already talked to the agent still shows as judging for a while.
 */
export const batchProgress = (runs: RunRow[]): string => {
  const done = runs.filter((run) => run.finished).length;
  const working = new Map<string, number>();
  for (const run of runs) {
    if (run.finished) continue;
    const label = (run.status_label ?? run.status).toLowerCase();
    working.set(label, (working.get(label) ?? 0) + 1);
  }
  const doing = [...working].map(([label, count]) => `${count} ${label}`).join(', ');
  return `${done} of ${runs.length} runs finished${doing ? `; ${doing}` : ''}`;
};

/** Wait until every run of a launch is judged and its problems sorted. */
export const waitForBatch = async (
  client: QualiloopClient,
  project: string | undefined,
  batchId: string,
  waiting: Waiting,
): Promise<RunRow[]> => {
  const deadline = Date.now() + waiting.timeoutMinutes * 60_000;
  let errors = 0;
  for (;;) {
    try {
      const listed = await client.action<{ all_finished: boolean; runs: RunRow[] }>('list_runs', {
        project,
        batch: batchId,
        limit: 500,
      });
      errors = 0;
      if (!listed.runs.length) {
        throw new ApiError(
          `No runs in batch ${batchId}${project ? ` of project ${project}` : ''}. A run --wait or suites run --wait prints its batch.`,
          404,
          EXIT.notFound,
        );
      }
      waiting.onProgress?.(batchProgress(listed.runs));
      if (listed.all_finished) return listed.runs;
    } catch (error) {
      if (error instanceof ApiError && error.exitCode === EXIT.notFound) throw error;
      // A blip is not a failure; only give up when it persists.
      errors += 1;
      if (errors >= 10 || (error instanceof ApiError && error.exitCode === EXIT.auth)) throw error;
    }
    if (Date.now() > deadline) {
      throw new ApiError(
        `The runs did not finish within ${waiting.timeoutMinutes} minutes. They keep running in QualiLoop.`,
        408,
        EXIT.timeout,
      );
    }
    await sleep((waiting.pollSeconds ?? 10) * 1000);
  }
};

/** The exit code for finished runs: 1 when one has a problem at or above `failOn`. */
export const runsExitCode = (runs: RunRow[], failOn: FailOn): number => {
  if (failOn === 'none') return EXIT.ok;
  const failed = runs.some((run) => {
    if (run.test_passed === false) return true;
    if (['failed', 'stopped'].includes(run.status)) return true;
    return failOn === 'minor' && (run.minor_problems ?? 0) > 0;
  });
  return failed ? EXIT.failed : EXIT.ok;
};

// --- comparing with the previous runs ---------------------------------------------

export interface ComparedTest {
  test_id: number | null;
  name: string;
  /** fixed, regressed, still_failing, still_passing, new or unfinished. */
  change: string;
  run_number: number;
  previous_run_number: number | null;
  [key: string]: unknown;
}

export interface BatchComparison {
  counts: Record<string, number>;
  problems: Record<'major' | 'minor', { previous: number; now: number }>;
  tests: ComparedTest[];
  [key: string]: unknown;
}

/** Each test of a launch against its previous run (the compare_batch action). */
export const compareBatch = (client: QualiloopClient, project: string | undefined, batchId: string) =>
  client.action<BatchComparison>('compare_batch', { project, batch: batchId });

const CHANGE_WORDS: [change: string, words: string][] = [
  ['fixed', 'fixed'],
  ['regressed', 'regressed'],
  ['still_failing', 'still failing'],
  ['still_passing', 'still passing'],
  ['new', 'new'],
  ['unfinished', 'unfinished'],
];

/**
 * "vs previous: 3 fixed, 1 regressed, 5 still failing, 2 new; major problems
 * 7 -> 4, minor 2 -> 2", then each regressed test with the command that shows
 * why it fails. `projectFlag` is appended to that command (" -p 1" or "").
 */
export const comparisonText = (comparison: BatchComparison, projectFlag = ''): string => {
  const counts = CHANGE_WORDS.filter(([change]) => comparison.counts[change])
    .map(([change, words]) => `${comparison.counts[change]} ${words}`)
    .join(', ');
  const compared = ['fixed', 'regressed', 'still_failing', 'still_passing'].some(
    (change) => comparison.counts[change],
  );
  const { major, minor } = comparison.problems;
  const lines = [
    `vs previous: ${counts || 'nothing to compare'}` +
      (compared ? `; major problems ${major.previous} -> ${major.now}, minor ${minor.previous} -> ${minor.now}` : ''),
  ];
  const regressed = comparison.tests.filter((test) => test.change === 'regressed');
  if (regressed.length) {
    lines.push('Regressed (passed last time):');
    for (const test of regressed) {
      lines.push(
        `  #${test.run_number} ${test.name} (was #${test.previous_run_number}): qualiloop problems --run ${test.run_number}${projectFlag}`,
      );
    }
  }
  return lines.join('\n');
};

export interface GateRun {
  id?: number;
  gate_run_number?: number;
  org_number?: number;
  status: string;
  decision: string | null;
  pass_percentage?: number | null;
  required_pass_percentage?: number | null;
  completed_tests?: number;
  total_tests?: number;
  ci_timeout_minutes?: number;
  [key: string]: unknown;
}

const waitForGate = async (
  read: () => Promise<GateRun>,
  waiting: Waiting,
): Promise<GateRun> => {
  const deadline = Date.now() + waiting.timeoutMinutes * 60_000;
  let errors = 0;
  for (;;) {
    try {
      const run = await read();
      errors = 0;
      waiting.onProgress?.(
        `${run.status}: ${run.completed_tests ?? 0}/${run.total_tests ?? 0} tests done, ${run.pass_percentage ?? 0}% passing`,
      );
      if (run.status === 'completed') return run;
    } catch (error) {
      errors += 1;
      if (errors >= 20 || (error instanceof ApiError && error.exitCode === EXIT.auth)) throw error;
    }
    if (Date.now() > deadline) {
      throw new ApiError(
        `No gate decision within ${waiting.timeoutMinutes} minutes. Failing, as the gate's CI time limit says.`,
        408,
        EXIT.timeout,
      );
    }
    await sleep((waiting.pollSeconds ?? 15) * 1000);
  }
};

/** Follow a gate run started as the user. */
export const waitForGateRun = (client: QualiloopClient, number: number, waiting: Waiting) =>
  waitForGate(() => client.action<GateRun>('get_gate_run', { gate_run_number: number }), waiting);

/**
 * Start the gate a deploy key belongs to, as CI does (ReleaseGateApiKey). The
 * key names its gate, so CI needs nothing else.
 */
export const startGateWithKey = (
  client: QualiloopClient,
  key: string,
  body: { name?: string; external_ref?: string },
) => client.request<GateRun>('POST', '/v1/release-gates/hooks/runs', { token: key, body });

export const waitForGateRunWithKey = (
  client: QualiloopClient,
  key: string,
  runId: number,
  waiting: Waiting,
) =>
  waitForGate(
    () => client.request<GateRun>('GET', `/v1/release-gates/hooks/runs/${runId}`, { token: key }),
    waiting,
  );

// --- generating tests -------------------------------------------------------------
//
// One-prompt test generation through its actions: generate_tests,
// get_generation and cancel_generation, which call the Test Lab's endpoints.

export interface Generation {
  id: number;
  /** queued, running, completed, failed or cancelled. */
  status: string;
  /** context, planning, writing, checking or saving. */
  step?: string | null;
  step_label?: string | null;
  finished: boolean;
  planned?: number | null;
  written?: number;
  saved_test_ids?: number[];
  suite_id?: number | null;
  suite_name?: string | null;
  dropped?: unknown[];
  error_message?: string | null;
  [key: string]: unknown;
}

export const startGeneration = (
  client: QualiloopClient,
  options: { project?: string; prompt: string; suite?: string; newSuite?: string; max?: number },
) =>
  client.action<Generation>('generate_tests', {
    project: options.project,
    prompt: options.prompt,
    suite: options.suite === undefined ? undefined : /^\d+$/.test(options.suite) ? Number(options.suite) : options.suite,
    new_suite_name: options.newSuite,
    max_count: options.max,
  });

export const getGeneration = (client: QualiloopClient, id: number) =>
  client.action<Generation>('get_generation', { generation: id });

export const cancelGeneration = (client: QualiloopClient, id: number) =>
  client.action<Generation>('cancel_generation', { generation: id });

export const waitForGeneration = async (
  client: QualiloopClient,
  id: number,
  waiting: Waiting,
): Promise<Generation> => {
  const deadline = Date.now() + waiting.timeoutMinutes * 60_000;
  for (;;) {
    const generation = await readPatiently(() => getGeneration(client, id));
    waiting.onProgress?.(
      `${generation.step_label ?? generation.step ?? generation.status}${generation.planned ? `: ${generation.written ?? 0}/${generation.planned} written` : ''}`,
    );
    if (generation.finished) return generation;
    if (Date.now() > deadline) {
      throw new ApiError(
        `The generation did not finish within ${waiting.timeoutMinutes} minutes. It keeps going in QualiLoop.`,
        408,
        EXIT.timeout,
      );
    }
    await sleep((waiting.pollSeconds ?? 5) * 1000);
  }
};
