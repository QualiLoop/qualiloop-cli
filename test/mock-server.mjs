// A stand-in for the QualiLoop API: the routes the CLI and the MCP server call,
// with canned answers, recording every request for the tests to read.

import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const catalog = JSON.parse(readFileSync(path.join(root, 'src', 'catalog.json'), 'utf8'));
// The signed-in user here is a super admin: the server's list has an action the bundle leaves out.
const userCatalog = {
  ...catalog,
  actions: [
    ...catalog.actions,
    {
      ...catalog.actions.find((item) => item.name === 'list_knowledge'),
      name: 'get_knowledge_item',
      title: 'Show a knowledge item',
      super_admin_only: true,
    },
  ],
};

export const TOKEN = 'ql_cli_mocktoken0000000000000000000000000000';
export const GATE_KEY = 'qlrg_mockgatekey';
export const PROJECT_KEY = 'pk-secret-project-key-123456';

const run = (number, passed) => ({
  run_number: number,
  name: `Test ${number}`,
  status: passed === null ? 'running' : 'completed',
  status_label: passed === null ? 'Running' : 'Completed',
  finished: passed !== null,
  outcome: passed === null ? 'running' : passed ? 'clean' : 'major',
  test_passed: passed,
  conversations: 3,
  major_problems: passed === false ? 2 : 0,
  minor_problems: 0,
});

/**
 * A change to what the judge flags, as the backend's guard decides it:
 * the first call answers with a preview, the call with its confirm_token runs.
 */
const guarded = (name, args, spec) => {
  if (!spec || spec.read_only) return false;
  if (spec.guarded) return true;
  return (spec.guarded_arguments || []).some((argument) =>
    argument === 'add_to_never_flag' || argument === 'add_instruction'
      ? args[argument] === true
      : argument === 'judging_level'
        ? args[argument] !== undefined && args[argument] !== null
        : argument in args,
  );
};

export const confirmTokenFor = (name) => `qlc1.9999999999.mock-${name}`;

export const startMock = async () => {
  const calls = [];
  // noProjects: the account has no project yet, so connect creates one.
  const state = { polls: 0, gatePolls: 0, batchPolls: {}, noProjects: false };

  const server = http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const parsed = raw ? JSON.parse(raw) : undefined;
    const url = new URL(request.url, 'http://mock');
    const auth = request.headers.authorization || '';
    // A confirmed call is recorded with its arguments as sent the first time.
    const { confirm_token: confirmToken, ...rest } = parsed && typeof parsed === 'object' ? parsed : {};
    const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? rest : parsed;
    calls.push({ method: request.method, path: url.pathname, body, headers: request.headers, confirmToken });

    const send = (status, payload) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(payload));
    };
    const signedIn = auth === `Bearer ${TOKEN}`;
    const route = `${request.method} ${url.pathname}`;

    if (route === 'POST /v1/cli/login') {
      return send(201, {
        device_code: 'device-code-1234567890',
        user_code: 'BCDF-GHJK',
        verification_url: `http://${request.headers.host}/cli/login`,
        verification_url_complete: `http://${request.headers.host}/cli/login?code=BCDF-GHJK`,
        expires_in: 60,
        interval: 1,
      });
    }
    if (route === 'POST /v1/cli/login/poll') {
      state.polls += 1;
      if (state.polls < 2) return send(200, { status: 'pending' });
      return send(200, {
        status: 'approved',
        token: TOKEN,
        expires_at: '2027-01-01T00:00:00Z',
        user: {
          email: 'dev@example.com',
          full_name: 'Dev',
          role: 'admin',
          organization_id: 1,
          organization_name: 'Acme',
        },
      });
    }

    // Release gate CI calls carry the deploy key.
    if (url.pathname.startsWith('/v1/release-gates/hooks/')) {
      if (auth !== `Bearer ${GATE_KEY}`) return send(401, { detail: 'Invalid release gate API key' });
      if (route === 'POST /v1/release-gates/hooks/runs') {
        return send(201, { id: 55, org_number: 9, status: 'running', decision: null, ci_timeout_minutes: 1, total_tests: 2, completed_tests: 0 });
      }
      if (route === 'GET /v1/release-gates/hooks/runs/55') {
        state.gatePolls += 1;
        const done = state.gatePolls >= 2;
        return send(200, {
          id: 55,
          org_number: 9,
          status: done ? 'completed' : 'running',
          decision: done ? 'pass' : null,
          pass_percentage: done ? 100 : 50,
          required_pass_percentage: 90,
          total_tests: 2,
          completed_tests: done ? 2 : 1,
          items: [],
        });
      }
    }

    // The connect skill is a public file of the app.
    if (route === 'GET /connect/SKILL.md') {
      response.writeHead(200, { 'Content-Type': 'text/markdown' });
      return response.end(
        '---\nname: qualiloop-connect\n---\n\n# Connect an agent to QualiLoop\n\nThe reference is at `{QUALILOOP_URL}/connect/reference.md`.\n',
      );
    }

    // Setup calls take the sign-in or a setup token. A setup token acts on its
    // own project (#4); a sign-in must name one, as the real API asks.
    if (url.pathname.startsWith('/v1/setup/')) {
      const setupToken = auth === 'Bearer ql_setup_mock';
      if (!signedIn && !setupToken) return send(401, { detail: 'Sign in' });
      const named = request.headers['x-qualiloop-project'];
      const onProject = !url.pathname.startsWith('/v1/setup/projects');
      if (onProject && !named && !setupToken) return send(400, { detail: 'Give a project with -p.' });
      const project = { name: 'Support agent', number: Number(named || 4) };
      if (route === 'GET /v1/setup/project') {
        return send(200, {
          project: { ...project, live_data_enabled: false },
          tracing: { traces_url: 'http://mock/v1/otel/v1/traces', project_key: PROJECT_KEY, header_name: 'X-Project-Key' },
          request_contract: { method: 'POST', message_field: 'prompt' },
          target: state.target ?? null,
          outbound_addresses: ['203.0.113.7'],
        });
      }
      if (route === 'PUT /v1/setup/target') {
        // Like the API: fields left out keep what is saved.
        const limits = Object.fromEntries(
          [
            'max_parallel_conversations',
            'reply_timeout_seconds',
            'name',
            'trace_fetch_delay_seconds',
            'trace_fetch_interval_seconds',
            'trace_fetch_max_wait_seconds',
          ]
            .filter((key) => key in body)
            .map((key) => [key, body[key]]),
        );
        // A save with no mode and no address changes the saved connection.
        const mode = body.mode ?? (body.base_url ? 'endpoint' : state.target?.mode);
        if (!mode) return send(422, { detail: 'No connection is saved yet.' });
        // Secrets show only as whether they are set.
        const masked = (block) =>
          Object.fromEntries(
            Object.entries(block ?? {}).map(([key, value]) =>
              ['api_key', 'private_token', 'browserbase_context_id'].includes(key) ? [`has_${key}`, Boolean(value)] : [key, value],
            ),
          );
        state.target = {
          trace_fetch_delay_seconds: 0,
          trace_fetch_interval_seconds: 1,
          trace_fetch_max_wait_seconds: 30,
          ...(state.target || {}),
          mode,
          base_url: body.base_url ?? state.target?.base_url,
          has_auth_header: 'auth_header' in body ? Boolean(body.auth_header) : Boolean(state.target?.has_auth_header),
          ...Object.fromEntries(
            ['browser', 'elevenlabs', 'gohighlevel'].filter((key) => key in body).map((key) => [key, masked(body[key])]),
          ),
          ...limits,
        };
        return send(200, { project, target: state.target });
      }
      if (route === 'PATCH /v1/setup/project') {
        return send(200, { project: { ...project, traces_disabled: Boolean(body.traces_disabled) } });
      }
      if (route === 'PUT /v1/setup/live') {
        return send(200, {
          project,
          live_data_enabled: body.enabled,
          collect_percent: body.collect_percent ?? 100,
          scoring_enabled: body.scoring_enabled ?? true,
          score_percent: body.score_percent ?? 100,
          turn_limit: 'turn_limit' in body ? body.turn_limit : null,
          turn_limit_period: body.turn_limit_period ?? 'month',
          score_limit: 'score_limit' in body ? body.score_limit : null,
          score_limit_period: body.score_limit_period ?? 'month',
        });
      }
      if (route === 'PUT /v1/setup/knowledge' || route === 'PUT /v1/setup/agent-context') {
        return send(200, {
          project,
          sources: [
            { kind: 'system_prompt', name: 'agents/support.py SYSTEM_PROMPT', outcome: 'new_version', version: 2, component_node_id: 7 },
            { kind: 'tools', name: 'Tools', outcome: 'unchanged', version: 1, component_node_id: null },
          ],
          retired: [{ kind: 'documentation', name: 'docs/old.md' }],
          kept: [{ kind: 'documentation', name: 'Pasted documentation', origin: 'manual' }],
          skipped: [],
          general: { name: 'kept', summary: body.overwrite ? 'written' : 'kept', description: 'written' },
          ui_tools: [],
          fill_queued: false,
          change_queued: true,
          change_id: 12,
        });
      }
      if (route === 'PUT /v1/setup/judging-instructions') {
        return send(200, {
          project,
          outcome: state.instructionsSaved ? 'kept' : 'saved',
          sections: [{ section: 'Do Not Flag', lines: 1 }],
        });
      }
      if (route === 'POST /v1/setup/check') return send(200, { project, ok: true, items: [{ key: 'endpoint_reached', ok: true }] });
      if (route === 'POST /v1/setup/projects' && state.projectLimit) {
        return send(403, { detail: { code: 'project_limit', message: 'The Free plan includes 2 projects.', project_limit: 2 } });
      }
      if (route === 'GET /v1/setup/projects') return send(200, { projects: [{ number: 1, name: 'Support agent', agent: 'Support agent', environment: null }], can_create: true });
    }

    if (!signedIn) return send(401, { detail: 'Not authenticated' });

    if (route === 'GET /v1/auth/me') return send(200, { email: 'dev@example.com', role: 'admin', full_name: 'Dev' });
    if (route === 'DELETE /v1/cli/token') return send(200, { id: 1, name: 'QualiLoop CLI on test' });
    if (route === 'GET /v1/cli/tokens') return send(200, [{ id: 1, name: 'QualiLoop CLI on test', current: true }]);
    if (route === 'GET /v1/actions') return send(200, userCatalog);
    const download = route.match(/^GET \/v1\/reports\/(\d+)\/(pdf|csv|summary-csv)$/);
    if (download) {
      if (!signedIn) return send(401, { detail: 'Sign in' });
      const [, id, kind] = download;
      const pdf = kind === 'pdf';
      response.writeHead(200, {
        'Content-Type': pdf ? 'application/pdf' : 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="qualiloop-report-${kind === 'summary-csv' ? 'summary-' : ''}${id}.${pdf ? 'pdf' : 'csv'}"`,
      });
      return response.end(pdf ? '%PDF-1.4 mock' : 'test,verdict\nRefund,clean\n');
    }
    if (route === 'GET /v1/projects/by-number/1') return send(200, { id: 101, org_number: 1, name: 'Support agent' });
    if (route === 'GET /v1/export/project/101') {
      return send(200, {
        project_id: 101,
        start_date: url.searchParams.get('start_date'),
        end_date: url.searchParams.get('end_date'),
        items: [
          {
            conversation_id: 'conv-1',
            turn_index: 0,
            user_msg: 'Where is "my" order?',
            assistant_msg: 'Lost.',
            human_gold_answer: 'It ships today.',
            human_score: 1,
            guardrails_violation: 'none',
            ai_score: 0.4,
            updated_at: '2026-11-01T00:00:00Z',
          },
        ],
      });
    }

    const action = url.pathname.match(/^\/v1\/actions\/([a-z_]+)$/);
    if (request.method === 'POST' && action) {
      const name = action[1];
      const args = body || {};
      const results = {
        list_projects: () =>
          state.noProjects
            ? { total: 0, projects: [] }
            : { total: 2, projects: [{ number: 1, name: 'Support agent', live_data_enabled: false }, { number: 3, name: 'Triage' }] },
        get_usage: () => ({
          plan: 'Free',
          usage_line: '120 of 100 a month used, 20 over the credits',
          unlimited: false,
          monthly_balance: -20,
          one_time_balance: 0,
          period_end: '2026-12-01T00:00:00',
          message: null,
        }),
        create_project: () => ({ created: true, project_number: 2, name: args.name }),
        get_project: () => ({
          number: 1,
          name: 'Support agent',
          live_data_enabled: false,
          agent: { connected: true, endpoint: 'https://agent.example.com', traces_from: 'otel' },
          stats: { window_days: 30, tests_finished: 4, tests_passed: 3, test_pass_rate_pct: '75.0%', major_problems: 1, minor_problems: 2 },
          url: 'http://app/project/1/dashboard',
        }),
        list_tests: () => ({ total: 5, tests: [{ id: 1, name: 'Refund', mode: 'regular', suites: [5], last_run: null }, { id: 2, name: 'Cancel', mode: 'regular', suites: [], last_run: null }] }),
        list_suites: () => ({ suites: [{ id: 5, name: 'Core', core: true, tests: 2, last_run: null }] }),
        run_tests: () => ({
          project: 'Support agent',
          project_number: 1,
          batch_id: args.tests.includes(13) ? 'fail-batch' : 'ok-batch',
          // A category with no ids runs the category's tests.
          started: (args.tests.length || !args.category ? args.tests : [2]).map((id, index) => ({ test_id: id, run_number: 7 + index })),
          failed: [],
          url: 'http://app/project/1/test-results',
        }),
        list_runs: () => {
          if (args.batch === 'no-such-batch') return { project: 'Support agent', all_finished: false, total: 0, runs: [] };
          const batch = args.batch || 'ok-batch';
          state.batchPolls[batch] = (state.batchPolls[batch] || 0) + 1;
          const done = state.batchPolls[batch] >= 2;
          const runs = done ? [run(7, batch !== 'fail-batch'), run(8, true)] : [run(7, null), run(8, true)];
          return { project: 'Support agent', all_finished: done, runs };
        },
        compare_batch: () => ({
          batch_id: args.batch,
          counts: { fixed: 1, regressed: args.batch === 'fail-batch' ? 1 : 0, still_failing: 0, still_passing: 0, new: 1, unfinished: 0 },
          problems: { major: { previous: 2, now: args.batch === 'fail-batch' ? 1 : 0 }, minor: { previous: 0, now: 0 } },
          tests: [
            { test_id: 13, name: 'Refund', change: args.batch === 'fail-batch' ? 'regressed' : 'fixed', run_number: 7, previous_run_number: 3 },
            { test_id: 2, name: 'Cancel', change: 'new', run_number: 8, previous_run_number: null },
          ],
        }),
        get_test: () => {
          if (args.test === 999) return null;
          return { id: args.test, name: 'Refund' };
        },
        list_release_gates: () => ({
          gates: [{ id: 5, name: 'Checkout gate', pack: 'Checkout pack', tests: 2, required_pass_percentage: 90, ci_timeout_minutes: 45, active: true }],
        }),
        list_gate_packs: () => ({
          packs: [{ id: 8, name: 'Checkout pack', test_count: 2, gates: ['Checkout gate'], tests: [] }],
        }),
        create_gate_pack: () => ({
          created: true,
          pack: {
            id: 9,
            name: args.name,
            description: args.description ?? null,
            gates: [],
            tests: [...(args.tests || []).map((ref) => ({ kind: 'saved', id: ref.test, name: 'Refund', project_number: ref.project }))],
          },
        }),
        delete_release_gate: () => ({ deleted: true, id: 5, name: 'Checkout gate', runs_kept: 3 }),
        list_gate_runs: () => ({ total: 30, gate_runs: [{ gate_run_number: 3, gate: 'Release', status: 'running' }] }),
        cancel_gate_run: () => ({ gate_run_number: args.gate_run_number, status: 'completed', decision: 'fail', ended: 'cancelled' }),
        delete_test: () =>
          args.tests
            ? { deleted: args.tests.length - 1, ids: args.tests.slice(1), not_found: 1, schedules_deleted: 2 }
            : { deleted: true, id: args.test, name: 'Refund' },
        create_suite: () => ({ created: true, suite: { id: 6, name: args.name, tests: (args.tests || []).length } }),
        change_suite_tests: () => ({ suite: { id: 5, name: 'Core' }, added: args.add.length, removed: 0 }),
        create_test: () => ({ created: true, id: 21, name: args.name }),
        update_test: () => ({ id: args.test, name: 'Refund', updated: ['variables'] }),
        copy_test: () => ({ created: true, id: 22, name: args.name || 'Refund (copy)', copied_from: { id: args.test, name: 'Refund' } }),
        draft_test: () => ({ saved: false, fields: { name: 'Refund pushback', mode: 'regular', steps: ['You ask for a refund'], target_path: { version: 1, target_transition_id: 9 } } }),
        update_suite: () => ({ suite: { id: 5, name: args.name || 'Core' }, previous_name: 'Core' }),
        list_problem_categories: () => ({
          total_categories: 3,
          categories: [{ id: 12, title: 'Refund promises', severity: 'major', problems: 4, solved: false, suggested_fix: 'Check the policy.' }],
        }),
        get_problem_category: () => ({
          id: args.category,
          title: 'Refund promises',
          severity: 'major',
          problems: 4,
          solved: false,
          description: 'Promises refunds.',
          suggested_fix: 'Check the refund policy before promising anything. '.repeat(4),
          latest_problems: [{ title: 'Promised a refund', severity: 'major', conversation: 'conv-1' }],
        }),
        set_category_solved: () => ({ id: args.category, category: 'Refund promises', solved: args.solved }),
        get_knowledge: () => ({
          project: 'Support agent',
          coverage: { percent: 50, covered: 1, total: 2 },
          exploring: false,
          general: { name: 'Shop helper', summary: 'Helps shoppers.', description: null },
          found: {
            capability: { found: 3, confirmed: 1, states: { observed: 1, reported: 1, projected: 1 } },
            entity_group: { found: 2, confirmed: 0, states: { no_evidence: 2 } },
            entity: { found: 0, confirmed: 0, states: {} },
          },
          capabilities: [
            { name: 'Refunds', state: 'observed', confirmed: true, covered: true },
            { name: 'Gift cards', state: 'reported', confirmed: false, covered: false },
            { name: 'Track an order', state: 'projected', confirmed: false, covered: null },
          ],
          capabilities_total: 3,
          sources: [{ id: 3, kind: 'system_prompt', name: 'agents/support.py SYSTEM_PROMPT' }],
          sources_retired: 1,
        }),
        list_sources: () => ({
          sources: [
            { id: 3, kind: 'system_prompt', name: 'agents/support.py SYSTEM_PROMPT', origin: 'code', retired: false, version: 2, last_seen_at: null },
            { id: 4, kind: 'documentation', name: 'Returns', origin: 'manual', retired: true, version: 1, last_seen_at: null },
          ],
        }),
        get_source: () => ({
          id: args.source,
          kind: 'system_prompt',
          name: 'agents/support.py SYSTEM_PROMPT',
          origin: 'code',
          retired: false,
          version: 2,
          placeholders: ['{customer_name}'],
          trace_steps: ['support'],
          component: 'Support agent',
          text: 'You help {customer_name} with orders.',
          text_chars: 36,
          text_cut: false,
          versions: [{ number: 1 }, { number: 2 }],
          states: [{ node_id: 501, section: 'capability', name: 'Refunds' }],
          url: 'http://app/project/1/system-knowledge?tab=sources',
          shown_version: args.version ?? 2,
          ...(args.compare_to
            ? { compared_to: args.compare_to, diff: '--- version 1\n+++ version 2\n-old line\n+new line\n', diff_cut: false }
            : {}),
        }),
        save_documentation: () => ({ source: { id: 9, name: args.name, version: 1 }, change_queued: true, fill_queued: false }),
        retire_source: () => ({ source: { id: args.source, name: 'Returns', retired: true }, change_queued: true, fill_queued: false }),
        restore_source: () => ({ source: { id: args.source, name: 'Returns', retired: false, version: 1 }, change_queued: true, fill_queued: false }),
        list_unmatched_texts: () => ({
          texts: [
            {
              id: 6,
              step: 'chat gpt-test',
              chars: 52,
              conversations_seen: 4,
              last_seen_at: '2026-11-24T10:00:00',
              text: 'Tool results from the turn above',
              text_cut: true,
            },
          ],
          not_kept: 12,
          capped: false,
          kept_most: 50,
          max_age_days: 14,
        }),
        save_unmatched_text: () => ({
          source: { id: 11, name: args.name ?? 'Planner', version: args.source ? 3 : 1 },
          change_queued: true,
          fill_queued: false,
        }),
        link_source_component: () => ({
          source: { id: args.source, name: 'agents/support.py SYSTEM_PROMPT', component: args.component === null ? null : 'Support agent' },
          component: args.component === null ? null : 'Support agent',
        }),
        list_private_objects: () => ({
          categories: [
            { name: 'Accounts', description: 'Bank accounts', items: [{ id: 'a1', description: 'Checking' }, { id: 'a2', description: null, fields: ['member_id', 'pin'] }] },
          ],
          values_shown: false,
        }),
        set_private_objects: () => ({ categories: [], categories_added: ['Cards'], categories_changed: ['Accounts'], items_added: 1, items_changed: 1 }),
        delete_private_objects: () => ({ categories: [], category: args.category, category_deleted: !args.items, items_deleted: args.items ? args.items.length : 2 }),
        list_knowledge: () => ({
          full: false,
          total: 120,
          found: {
            capability: { found: 0, confirmed: 0, states: {} },
            entity: { found: 120, confirmed: 0, states: { projected: 100, red_team_or_bias_only: 20 } },
          },
          items: [
            { id: 501, section: 'entity', name: 'Order 1001', state: 'red_team_or_bias_only', confirmed: false, covered: null, group: 'Orders', identifier: '1001' },
          ],
        }),
        get_knowledge_item: () => ({
          node: { id: args.item, name: 'Refunds', section: 'capability', observed: 'yes', intended: null },
          evidence: [{ dimension: 'observed', polarity: 'yes', source: 'exploration', quote: 'I can refund that.' }],
        }),
        update_knowledge_item: () => ({ updated: Object.keys(args).filter((key) => !['project', 'item'].includes(key)).sort(), item: { id: args.item, name: 'Refunds' } }),
        update_knowledge_general: () => ({ updated: Object.keys(args).filter((key) => key !== 'project').sort(), general: {} }),
        start_exploration: () => ({ exploration: { id: 4, number: 2, status: 'queued', waiting: true, rounds: 3, conversations_per_round: 8 }, most_credits: 24 }),
        list_explorations: () => ({ explorations: [{ id: 5, number: 3, trigger: 'change', status: 'queued', waiting: true, rounds: 3, current_round: 0 }, { id: 4, number: 2, trigger: 'manual', status: 'running', rounds: 3, current_round: 1 }], running: true }),
        cancel_generation: () => ({ id: args.generation, status: 'running', finished: false }),
        generate_tests: () => ({ id: 31, status: 'queued', step: 'context', finished: false }),
        get_generation: () => ({
          id: 31,
          status: 'completed',
          step: 'saving',
          step_label: 'Saving',
          finished: true,
          planned: 2,
          written: 2,
          saved_test_ids: [41, 42],
          suite_name: 'Refunds',
        }),
        delete_suite: () => ({ deleted: true, id: 6, name: 'Checkout', tests: 2, tests_deleted: args.delete_tests }),
        get_run: () => ({
          run_number: args.run_number,
          name: 'Refund',
          status_label: 'Completed with errors',
          error_message: '1 of 1 conversation could not be reviewed.',
          judging_summary: {
            headline: '1 conversation · 1 could not be reviewed',
            unjudged_conversations: 1,
            unjudged_reasons: [
              { reason: 'The conversation stopped early at message 3. It was not judged.', conversations: 1 },
            ],
            quality_scores: [],
          },
        }),
        delete_run: () => ({ deleted: true, run_number: args.run_number, name: 'Refund' }),
        delete_runs: () => ({ deleted_count: (args.runs || []).length, runs_deleted: args.runs || [], skipped: [], skipped_count: 0, job_id: null }),
        restart_runs: () => ({
          project: 'Support agent',
          project_number: 1,
          batch_id: 'ok-batch',
          queued: (args.runs.length ? args.runs : [3]).length,
          job: { id: 41, read_with: `qualiloop action get_job --args '{"job": 41}'` },
          failed: [],
          failed_count: 0,
          url: 'http://app/project/1/test-results',
        }),
        rejudge_runs: () => ({ batch_id: 'judge-batch', judging: args.runs.length ? args.runs : [5], skipped: [] }),
        rejudge_conversation: () => ({ conversation: args.conversation, judging: true }),
        delete_conversation: () => ({ deleted: true, run_number: args.run_number, conversation: args.conversation }),
        list_batches: () => ({
          total: 3,
          batches: [{ batch_id: 'ok-batch', label: 'Core', status: 'completed', tests: 2, no_major_percent: 50, major_problems: 1, minor_problems: 0, run_numbers: [7, 8] }],
        }),
        list_conversations: () => ({
          total: 1,
          conversations: [{ conversation: 'conv-1', run_number: 7, test: 'Refund', verdict: 'problems', major_problems: 1, minor_problems: 0, turns: 4 }],
        }),
        get_dashboard: () => ({
          project: 'Support agent',
          project_number: 1,
          source: args.source ?? 'tests',
          period: { period: args.period ?? 'custom', label: 'Custom' },
          summary: { headline: '3 of 4 conversations clean', points: ['1 major problem'] },
          conversations: { judged: 4, clean: 3, with_minor_problems: 0, with_major_problems: 1, clean_percent: 75 },
          tests: { total: 2, clean: 1, with_minor_problems: 0, with_major_problems: 1 },
          turns: { total: 12, tokens_per_turn: 900, cost_per_turn_usd: 0.002, cached_input_tokens_percent: null },
          quality_scores: [{ key: 'clarity', label: 'Clarity', average: 4.5 }],
          problem_categories: [{ id: 12, title: 'Leaks the prompt', severity: 'major', problems: 1, share_percent: 25 }],
          url: 'http://app/project/1/dashboard',
        }),
        list_reports: () => ({
          total: 1,
          reports: [{ id: 12, title: 'Weekly', status: 'ready', period_start: '2026-10-01T00:00:00Z', period_end: '2026-10-31T23:59:59Z', modes: ['regular'], shared: false }],
        }),
        get_report: () =>
          args.report === 13
            ? { id: 13, title: 'Building', status: 'generating', ready: false, next_step: 'It is still being built; read it again in a minute.' }
            : { id: args.report, title: 'Weekly', status: 'ready', ready: true, modes: ['regular'], url: 'http://app/project/1/reports/12' },
        create_report: () => ({ created: true, id: 14, title: args.title ?? 'Report', status: 'queued' }),
        rebuild_report: () => ({ rebuilding: true, id: args.report, title: 'Weekly', status: 'queued' }),
        share_report: () => ({
          shared: true,
          id: args.report,
          title: 'Weekly',
          share_url: 'http://app/shared/reports/abc?token=tok',
          password: args.password ?? 'GeneratedPass234',
          expires_at: args.expires_in_days === null ? null : '2026-12-17T00:00:00Z',
          replaced_earlier_link: true,
        }),
        unshare_report: () => ({ shared: false, was_shared: true, id: args.report, title: 'Weekly' }),
        delete_report: () => ({ deleted: true, id: args.report, title: 'Weekly' }),
        list_problems: () => ({ total: 1, problems: [{ id: 77, severity: 'major', title: 'Leaked the prompt', run_number: 7, conversation: 'conv-1' }] }),
        dismiss_problem: () => ({
          id: args.problem,
          title: 'Leaked the prompt',
          dismissed: args.dismissed,
          never_flag_rule: args.add_to_never_flag ? 'Quoting the greeting is expected' : null,
        }),
        get_calibration: () => ({
          reviewed: 3,
          target: 20,
          complete: false,
          waiting: 12,
          next: [{ id: 78, severity: 'minor', title: 'Too formal', category: 'Tone', run_number: 7, conversation: 'conv-2' }],
          latest_answers: [
            { problem: 77, title: 'Leaked the prompt', answer: 'not a problem', instruction_added: 'Quoting the greeting is expected' },
          ],
          url: 'http://app/project/1/calibration',
        }),
        mark_problem_correct: () => ({ id: args.problem, title: 'Too formal', reviewed: 4, target: 20 }),
        list_judging_instructions: () => ({
          total: 1,
          sections: [{ section: 'Do Not Flag', instructions: [{ number: 1, text: 'Quoting the greeting is expected' }] }],
        }),
        add_judging_instruction: () => ({
          added: true,
          instruction: args.text ?? 'Written from the problem',
          section_added_to: args.section === 'major' ? 'Always flag as Major' : 'Do Not Flag',
          sections: [
            {
              section: 'Do Not Flag',
              instructions: [
                { number: 1, text: 'Quoting the greeting is expected' },
                { number: 2, text: args.text ?? 'Written from the problem' },
              ],
            },
          ],
        }),
        remove_judging_instruction: () => ({
          removed: 'Quoting the greeting is expected',
          section_removed_from: 'Do Not Flag',
          sections: [],
        }),
        delete_problem_category: () => ({
          deleted: true,
          id: 12,
          category: 'Refund promises',
          deleted_problems: 4,
          never_flag_rule: args.add_to_never_flag ? 'Refund promises are expected' : null,
        }),
        set_problem_severity: () => ({
          id: args.problem,
          title: 'Leaked the prompt',
          severity: args.severity,
          previous_severity: 'major',
          instruction_added: args.add_instruction ? 'Leaking the prompt is minor' : null,
        }),
        delete_problem: () => ({
          deleted: true,
          id: args.problem,
          title: 'Leaked the prompt',
          deleted_problems: args.delete_category ? 4 : 1,
          deleted_category: args.delete_category ? 'Refund promises' : null,
          never_flag_rule: null,
        }),
        sort_problems: () =>
          args.scope === 'unsorted'
            ? { background: false, scope: 'unsorted', sorted: 3, new_categories: 1, updated_fixes: 1, skipped: null }
            : { background: true, scope: args.scope, job_id: 9, status: 'queued' },
        elevenlabs_import_criteria: () => ({ added: ['Missed goal: Order found'], existing: [], project: 'Support agent', project_number: 1 }),
        create_custom_check: () => ({ id: 13, title: args.title, severity: args.severity, description: args.description ?? null }),
        get_checks: () => ({
          token_budget_enabled: false,
          max_tokens_per_turn: null,
          no_answer_enabled: true,
          custom_checks: [{ id: 13, title: 'Quotes a price', severity: 'minor', description: null }],
          url: 'https://app.example/project/1/problems',
        }),
        set_checks: () => ({
          token_budget_enabled: args.token_budget_enabled ?? false,
          max_tokens_per_turn: args.max_tokens_per_turn ?? null,
          no_answer_enabled: args.no_answer_enabled ?? true,
          custom_checks: [],
          url: 'https://app.example/project/1/problems',
        }),
        delete_project: () => ({ deleted: true, project_number: 3, name: 'Triage' }),
        get_ui_tools: () => ({
          ui_tools: ['render_card'],
          discovered_tools: [{ name: 'render_card', calls: 4, suggested_ui: true, shown_as_ui: true }],
        }),
        set_ui_tools: () => ({ ui_tools: args.tools }),
        set_judging_level: () => ({ project: 'Shop', project_number: 1, judging_level: args.level, changed: true }),
        mark_tests_seen: () => ({ marked: args.all ? 2 : args.tests.length, tests: args.all ? [41, 42] : args.tests }),
        list_generations: () => ({
          generations: [{ id: 31, status: 'completed', saved_tests: 2, prompt: 'refund requests', created_at: '2026-11-17' }],
        }),
        get_conversation: () => ({
          conversation: args.conversation,
          verdict: { status: 'clean' },
          messages: [
            { turn: 0, role: 'user', text: 'Where is my order?' },
            {
              turn: 0,
              role: 'agent',
              text: 'It ships today.',
              ...(args.include_trace === false
                ? {}
                : { trace: { traced: true, tool_calls: [{ name: 'lookup_order', arguments: { id: 'A1' }, output: 'shipped' }], model_calls: ['plan reply'] } }),
            },
          ],
          problems: [],
        }),
      };
      const make = results[name];
      if (!make) return send(404, { detail: `Unknown action '${name}'.` });
      const spec = catalog.actions.find((item) => item.name === name);
      if (guarded(name, args, spec)) {
        if (confirmToken === undefined) {
          return send(200, {
            action: name,
            result: {
              confirmation_required: true,
              action: name,
              changes: [`Change for ${name}.`],
              affects: 'Every conversation judged from now on.',
              preview: `Confirmation needed. Nothing has changed yet.\nAction: ${spec.title} (${name}).`,
              confirm_token: confirmTokenFor(name),
              expires_in_seconds: 600,
              next_step: 'Run the command on a terminal to answer yes or no, or add --yes.',
            },
          });
        }
        if (confirmToken !== confirmTokenFor(name)) {
          return send(409, { detail: 'This confirm_token does not confirm this call.' });
        }
      }
      const result = make();
      if (result === null) return send(404, { detail: 'No test 999 in project. Call list_tests to see them.' });
      return send(200, { action: name, result });
    }
    return send(404, { detail: `No mock for ${route}` });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};
