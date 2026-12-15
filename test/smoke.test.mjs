// The CLI and the MCP server end to end, against the mock QualiLoop API.

import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { GATE_KEY, PROJECT_KEY, TOKEN, startMock } from './mock-server.mjs';

const cli = path.resolve(import.meta.dirname, '..', 'dist', 'cli.js');
let mock;
let env;
let workspace;

const qualiloop = (args, extraEnv = {}, cwd = workspace) =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [cli, ...args],
      { env: { ...env, ...extraEnv }, cwd, timeout: 60_000 },
      (error, stdout, stderr) => {
        resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr });
      },
    );
  });

before(async () => {
  mock = await startMock();
  workspace = mkdtempSync(path.join(os.tmpdir(), 'qualiloop-smoke-'));
  env = {
    ...process.env,
    QUALILOOP_URL: mock.url,
    QUALILOOP_CONFIG_DIR: mkdtempSync(path.join(os.tmpdir(), 'qualiloop-config-')),
    QUALILOOP_NO_BROWSER: '1',
    QUALILOOP_TOKEN: '',
    QUALILOOP_GATE_KEY: '',
    QUALILOOP_PROJECT: '',
    QUALILOOP_SETUP_TOKEN: '',
  };
});

after(async () => {
  await mock.close();
});

test('commands before signing in say how to sign in', async () => {
  const result = await qualiloop(['projects']);
  assert.equal(result.code, 3);
  assert.match(result.stderr, /qualiloop login/);
});

test('login approves in the browser, stores the token and signs in', async () => {
  const result = await qualiloop(['login']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /BCDF-GHJK/);
  assert.match(result.stdout, /Signed in to .* as dev@example.com \(Acme\)/);
  const stored = readFileSync(path.join(env.QUALILOOP_CONFIG_DIR, 'credentials.json'), 'utf8');
  assert.ok(stored.includes(TOKEN));
  // The token itself is never printed.
  assert.ok(!result.stdout.includes(TOKEN) && !result.stderr.includes(TOKEN));

  const me = await qualiloop(['whoami', '--json']);
  assert.equal(JSON.parse(me.stdout).email, 'dev@example.com');
});

test('reads come back as tables or JSON', async () => {
  const table = await qualiloop(['projects']);
  assert.equal(table.code, 0, table.stderr);
  assert.match(table.stdout, /#\s+Name/);
  assert.match(table.stdout, /Support agent/);
  const json = await qualiloop(['tests', '--json', '-p', '1']);
  assert.equal(JSON.parse(json.stdout).tests.length, 2);
  const sent = mock.calls.filter((call) => call.path === '/v1/actions/list_tests').at(-1);
  assert.deepEqual(sent.body, { project: '1', limit: 100 });
});

test('usage prints the billing page sentence for an organization over its credits', async () => {
  const result = await qualiloop(['usage']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Free: 120 of 100 a month used, 20 over the credits/);
  assert.match(result.stdout, /Monthly balance -20, one-time 0/);
});

test('a missing test is exit code 4 with the server\'s explanation', async () => {
  const result = await qualiloop(['tests', 'show', '999']);
  assert.equal(result.code, 4);
  assert.match(result.stderr, /list_tests/);
});

test('run --wait exits 0 when every run passes and 1 when one has a major problem', async () => {
  const passed = await qualiloop(['run', '1', '2', '--wait', '-p', '1']);
  assert.equal(passed.code, 0, passed.stderr);
  assert.match(passed.stdout, /Passed\./);
  assert.match(passed.stdout, /^vs previous: 1 fixed, 1 new; major problems 2 -> 0, minor 0 -> 0$/m);

  const failed = await qualiloop(['run', '13', '--wait', '-p', '1', '--json']);
  assert.equal(failed.code, 1, failed.stderr);
  const json = JSON.parse(failed.stdout);
  assert.equal(json.passed, false);
  assert.equal(json.comparison.counts.regressed, 1);
});

test('gate run in CI uses the deploy key alone and exits on the decision', async () => {
  const result = await qualiloop(['gate', 'run', '--wait', '--ref', 'abc123'], {
    QUALILOOP_GATE_KEY: GATE_KEY,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Gate passed\./);
  const started = mock.calls.find((call) => call.path === '/v1/release-gates/hooks/runs');
  assert.equal(started.headers.authorization, `Bearer ${GATE_KEY}`);
  assert.equal(started.body.external_ref, 'abc123');
});

test('connect env writes the key into .env without printing it', async () => {
  writeFileSync(path.join(workspace, '.env'), 'OTHER=1\n');
  const result = await qualiloop(['connect', 'env', '-p', '1']);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(!result.stdout.includes(PROJECT_KEY));
  const written = readFileSync(path.join(workspace, '.env'), 'utf8');
  assert.match(written, /^OTHER=1$/m);
  assert.match(written, new RegExp(`^QUALILOOP_PROJECT_KEY=${PROJECT_KEY}$`, 'm'));
  const call = mock.calls.filter((item) => item.path === '/v1/setup/project').at(-1);
  assert.equal(call.headers['x-qualiloop-project'], '1');
  assert.equal(call.headers.authorization, `Bearer ${TOKEN}`);

  const info = await qualiloop(['connect', 'info', '-p', '1']);
  assert.ok(!info.stdout.includes(PROJECT_KEY));
});

test('connect target reads a header value from the env file, never from the arguments', async () => {
  writeFileSync(path.join(workspace, '.env'), 'QUALILOOP_AGENT_SECRET=s3cret\n', { flag: 'a' });
  writeFileSync(path.join(workspace, 'target.json'), JSON.stringify({ base_url: 'https://agent.example.com/qualiloop/chat' }));
  const result = await qualiloop([
    'connect',
    'target',
    '--file',
    'target.json',
    '--auth-header',
    'X-Agent-Secret=QUALILOOP_AGENT_SECRET',
    '-p',
    '1',
  ]);
  assert.equal(result.code, 0, result.stderr);
  const saved = mock.calls.filter((call) => call.path === '/v1/setup/target').at(-1);
  assert.equal(saved.body.auth_header, 'X-Agent-Secret: s3cret');
  assert.equal(saved.body.auth_header_env, undefined);
});

test('connect limits sends the limits alone, and the saved connection keeps the rest', async () => {
  const result = await qualiloop(['connect', 'limits', '--parallel', '3', '--reply-timeout', '90', '-p', '1']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Conversations at once: 3\. Reply timeout: 90 seconds\./);
  const saved = mock.calls.filter((call) => call.path === '/v1/setup/target').at(-1);
  assert.deepEqual(saved.body, {
    max_parallel_conversations: 3,
    reply_timeout_seconds: 90,
  });

  const before = mock.calls.length;
  const none = await qualiloop(['connect', 'limits', '-p', '1']);
  assert.equal(none.code, 0, none.stderr);
  assert.match(none.stdout, /Conversations at once: 3\. Reply timeout: 90 seconds\./);
  assert.ok(!mock.calls.slice(before).some((call) => call.method === 'PUT'), 'reading must not save');
});

test('connect live sends the shares and limits given, and none removes a limit', async () => {
  const result = await qualiloop([
    'connect', 'live', 'on', '-p', '1',
    '--collect-percent', '50', '--scoring', 'on', '--score-percent', '10',
    '--turn-limit', '5000', '--turn-limit-period', 'week', '--score-limit', 'none',
  ]);
  assert.equal(result.code, 0, result.stderr);
  const sent = mock.calls.filter((call) => call.path === '/v1/setup/live').at(-1);
  assert.deepEqual(sent.body, {
    enabled: true,
    collect_percent: 50,
    scoring_enabled: true,
    score_percent: 10,
    turn_limit: 5000,
    turn_limit_period: 'week',
    score_limit: null,
  });
  assert.match(result.stdout, /Live traffic is on\./);
  assert.match(result.stdout, /50% of new conversations, turns at most 5000 a week/);

  const plain = await qualiloop(['connect', 'live', 'off', '-p', '1']);
  assert.equal(plain.code, 0, plain.stderr);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/setup/live').at(-1).body, { enabled: false });

  const bad = await qualiloop(['connect', 'live', 'on', '-p', '1', '--scoring', 'maybe']);
  assert.equal(bad.code, 2, bad.stderr);
});

test('connect traces turns scoring with traces off and sets the waiting on the saved endpoint', async () => {
  const off = await qualiloop(['connect', 'traces', 'off', '-p', '1']);
  assert.equal(off.code, 0, off.stderr);
  assert.match(off.stdout, /Scoring without traces\./);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/setup/project' && call.method === 'PATCH').at(-1).body, {
    traces_disabled: true,
  });

  const timing = await qualiloop(['connect', 'traces', '--delay', '10', '--max-wait', '120', '-p', '1']);
  assert.equal(timing.code, 0, timing.stderr);
  const saved = mock.calls.filter((call) => call.path === '/v1/setup/target').at(-1);
  assert.deepEqual(saved.body, {
    trace_fetch_delay_seconds: 10,
    trace_fetch_max_wait_seconds: 120,
  });
  assert.match(timing.stdout, /first look after 10 s, then every 1 s, at most 120 s/);

  const none = await qualiloop(['connect', 'traces', '-p', '1']);
  assert.equal(none.code, 2, none.stderr);
});

test('connect rename --agent-name names the agent on the saved endpoint only', async () => {
  const before = mock.calls.length;
  const result = await qualiloop(['connect', 'rename', '--agent-name', 'Support bot', '-p', '1']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Agent name: Support bot\./);
  const sent = mock.calls.slice(before);
  assert.ok(!sent.some((call) => call.method === 'PATCH'), 'the project is not renamed');
  assert.deepEqual(sent.filter((call) => call.path === '/v1/setup/target').at(-1).body, {
    name: 'Support bot',
  });
});

test('connect target saves another mode with its secret read from the env file', async () => {
  writeFileSync(path.join(workspace, '.env'), 'ELEVENLABS_API_KEY=xi-secret-key\n', { flag: 'a' });
  writeFileSync(
    path.join(workspace, 'eleven.json'),
    JSON.stringify({ elevenlabs: { api_key_env: 'ELEVENLABS_API_KEY', agent_id: 'agent_1', region: 'eu' } }),
  );
  const result = await qualiloop(['connect', 'target', '--file', 'eleven.json', '--mode', 'elevenlabs', '-p', '1']);
  assert.equal(result.code, 0, result.stderr);
  const saved = mock.calls.filter((call) => call.path === '/v1/setup/target').at(-1);
  assert.deepEqual(saved.body, {
    mode: 'elevenlabs',
    elevenlabs: { api_key: 'xi-secret-key', agent_id: 'agent_1', region: 'eu' },
  });
  assert.ok(!result.stdout.includes('xi-secret-key'));
  assert.match(result.stdout, /Saved the connection: ElevenLabs agent agent_1\./);

  // A limit changes the saved ElevenLabs connection without naming its mode.
  const limits = await qualiloop(['connect', 'limits', '--parallel', '2', '-p', '1']);
  assert.equal(limits.code, 0, limits.stderr);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/setup/target').at(-1).body, {
    max_parallel_conversations: 2,
  });

  writeFileSync(path.join(workspace, 'ghl.json'), JSON.stringify({ mode: 'gohighlevel', gohighlevel: { private_token_env: 'NOT_SET_ANYWHERE', location_id: 'loc' } }));
  const missing = await qualiloop(['connect', 'target', '--file', 'ghl.json', '-p', '1']);
  assert.equal(missing.code, 2, missing.stderr);
  assert.match(missing.stderr, /NOT_SET_ANYWHERE is not set/);
});

test('problems checks import-elevenlabs adds a check per success criterion', async () => {
  const result = await qualiloop(['problems', 'checks', 'import-elevenlabs', '--yes', '-p', '1']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Added: Missed goal: Order found/);
  assert.ok(mock.calls.some((call) => call.path === '/v1/actions/elevenlabs_import_criteria'));
});

test('a change to what the judge flags shows its preview and needs a yes', async () => {
  const sent = () => mock.calls.filter((call) => call.path === '/v1/actions/add_judging_instruction');
  const before = sent().length;

  // No terminal and no --yes: the preview is printed, and nothing is confirmed.
  const refused = await qualiloop(['problems', 'instructions', 'add', 'Greeting', 'twice', '-p', '1']);
  assert.equal(refused.code, 2, refused.stderr);
  assert.match(refused.stderr, /Confirmation needed\. Nothing has changed yet\./);
  assert.match(refused.stderr, /needs a yes\. Nothing changed\..*add --yes/);
  assert.equal(sent().length, before + 1);
  assert.equal(sent().at(-1).confirmToken, undefined);

  // --yes: the preview, then the same call with its token.
  const json = await qualiloop(['problems', 'instructions', 'add', 'Greeting', 'twice', '--yes', '--json', '-p', '1']);
  assert.equal(json.code, 0, json.stderr);
  assert.match(json.stderr, /Confirmation needed/);
  assert.equal(JSON.parse(json.stdout).instruction, 'Greeting twice');
  const [first, second] = sent().slice(-2);
  assert.equal(first.confirmToken, undefined);
  assert.equal(second.confirmToken, 'qlc1.9999999999.mock-add_judging_instruction');
  assert.deepEqual(first.body, second.body);
  assert.equal(second.headers['x-qualiloop-client'], 'cli');

  // --yes before the command works too.
  const early = await qualiloop(['--yes', 'projects', 'judging-level', 'simple', '-p', '1']);
  assert.equal(early.code, 0, early.stderr);

  // A call that does not change what the judge flags runs at once.
  const plain = await qualiloop(['problems', 'dismiss', '77', '-p', '1']);
  assert.equal(plain.code, 0, plain.stderr);
  assert.doesNotMatch(plain.stderr, /Confirmation needed/);
});

test('connect never guesses the project: a sign-in names one, a setup token uses its own', async () => {
  const before = mock.calls.length;
  const unnamed = await qualiloop(['connect', 'info']);
  assert.equal(unnamed.code, 2, unnamed.stderr);
  assert.match(unnamed.stderr, /qualiloop projects use/);
  assert.equal(mock.calls.length, before, 'nothing is sent without a project');

  const fromEnv = await qualiloop(['connect', 'check'], { QUALILOOP_PROJECT: '3' });
  assert.equal(fromEnv.code, 0, fromEnv.stderr);
  assert.match(fromEnv.stdout, /^Project #3 Support agent$/m);
  assert.equal(mock.calls.at(-1).headers['x-qualiloop-project'], '3');

  // A setup token wins over the sign-in and the default project.
  const withToken = await qualiloop(['connect', 'info'], {
    QUALILOOP_SETUP_TOKEN: 'ql_setup_mock',
    QUALILOOP_PROJECT: '3',
  });
  assert.equal(withToken.code, 0, withToken.stderr);
  assert.match(withToken.stdout, /#4 Support agent/);
  const sent = mock.calls.at(-1);
  assert.equal(sent.headers.authorization, 'Bearer ql_setup_mock');
  assert.equal(sent.headers['x-qualiloop-project'], undefined);
});

test('connect alone signs in, creates a project when there is none, writes .env and prints the steps', async () => {
  const agent = mkdtempSync(path.join(os.tmpdir(), 'qualiloop-agent-'));
  writeFileSync(path.join(agent, 'package.json'), JSON.stringify({ name: '@acme/support-bot' }));
  const config = mkdtempSync(path.join(os.tmpdir(), 'qualiloop-config-'));
  mock.state.noProjects = true;
  try {
    const result = await qualiloop(['connect'], { QUALILOOP_CONFIG_DIR: config, npm_command: 'exec' }, agent);
    assert.equal(result.code, 0, result.stderr);
    // Signed out, so it signed in through the browser first.
    assert.match(result.stderr, /BCDF-GHJK/);
    assert.match(result.stderr, /Signed in to .* as dev@example.com/);
    assert.equal(mock.calls.filter((call) => call.path === '/v1/actions/create_project').at(-1).body.name, 'support-bot');
    assert.match(result.stdout, /^Project #2 support-bot \(created/m);
    assert.match(result.stdout, /Commands now use project #2\./);
    assert.match(result.stdout, /Keep the file out of git\./);
    assert.match(result.stdout, /# Connect an agent to QualiLoop/);
    assert.ok(
      result.stdout
        .trimEnd()
        .endsWith(
          'To use qualiloop directly: npm install -g qualiloop\n\n' +
            'Using Claude Desktop, Cursor or VS Code? After installing, run: qualiloop mcp install',
        ),
    );
    assert.ok(!result.stdout.includes(PROJECT_KEY) && !result.stderr.includes(PROJECT_KEY));
    assert.match(readFileSync(path.join(agent, '.env'), 'utf8'), new RegExp(`^QUALILOOP_PROJECT_KEY=${PROJECT_KEY}$`, 'm'));
    assert.equal(mock.calls.filter((call) => call.path === '/v1/setup/project').at(-1).headers['x-qualiloop-project'], '2');
    const stored = JSON.parse(readFileSync(path.join(config, 'credentials.json'), 'utf8'));
    assert.equal(Object.values(stored.hosts)[0].project, '2');
  } finally {
    mock.state.noProjects = false;
  }
});

test('connect with projects and none named lists them and stops; a named one is used by name', async () => {
  const agent = mkdtempSync(path.join(os.tmpdir(), 'qualiloop-agent-'));
  const config = mkdtempSync(path.join(os.tmpdir(), 'qualiloop-config-'));
  const before = mock.calls.length;
  const unnamed = await qualiloop(['connect'], { QUALILOOP_CONFIG_DIR: config }, agent);
  assert.equal(unnamed.code, 2, unnamed.stderr);
  assert.match(unnamed.stderr, /qualiloop connect <number>/);
  assert.match(unnamed.stderr, /#1 Support agent/);
  assert.match(unnamed.stderr, /#3 Triage/);
  const sent = mock.calls.slice(before).map((call) => call.path);
  assert.ok(!sent.includes('/v1/actions/create_project') && !sent.includes('/v1/setup/project'));

  const git = spawnSync('git', ['init', '-q'], { cwd: agent });
  const named = await qualiloop(['connect', 'Support agent'], { QUALILOOP_CONFIG_DIR: config }, agent);
  assert.equal(named.code, 0, named.stderr);
  assert.match(named.stdout, /^Project #1 Support agent$/m);
  assert.ok(!named.stdout.includes('npm install -g'));
  assert.ok(
    named.stdout
      .trimEnd()
      .endsWith('\n\nUsing Claude Desktop, Cursor or VS Code? Run: qualiloop mcp install'),
  );
  const json = await qualiloop(['connect', 'Support agent', '--json'], { QUALILOOP_CONFIG_DIR: config }, agent);
  assert.equal(json.code, 0, json.stderr);
  const answer = JSON.parse(json.stdout);
  assert.equal(answer.install, null);
  assert.equal(answer.mcp, 'Using Claude Desktop, Cursor or VS Code? Run: qualiloop mcp install');
  if (git.status === 0) assert.match(named.stdout, /\.env is not git-ignored/);
  assert.equal(mock.calls.filter((call) => call.path === '/v1/actions/get_project').at(-1).body.project, 'Support agent');
  assert.equal(mock.calls.filter((call) => call.path === '/v1/setup/project').at(-1).headers['x-qualiloop-project'], '1');
});

test('the MCP connect_agent tool connects in one call and returns the steps', async () => {
  const agent = mkdtempSync(path.join(os.tmpdir(), 'qualiloop-agent-'));
  const client = new Client({ name: 'smoke', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp'],
    // Signed in from the environment, so there is no stored default to set.
    env: {
      ...env,
      QUALILOOP_WORKSPACE: agent,
      QUALILOOP_TOKEN: TOKEN,
      QUALILOOP_CONFIG_DIR: mkdtempSync(path.join(os.tmpdir(), 'qualiloop-config-')),
    },
    stderr: 'pipe',
  });
  await client.connect(transport);
  try {
    const unnamed = await client.callTool({ name: 'connect_agent', arguments: {} });
    assert.equal(unnamed.isError, true);
    assert.match(unnamed.content[0].text, /Ask the user which project.*#1 Support agent/);
    const done = await client.callTool({ name: 'connect_agent', arguments: { project: 1 } });
    assert.equal(done.isError, undefined, done.content[0].text);
    const body = JSON.parse(done.content[0].text);
    assert.deepEqual(body.project, { number: 1, name: 'Support agent' });
    assert.equal(body.default_set, false);
    assert.match(body.steps, /# Connect an agent to QualiLoop/);
    assert.ok(!done.content[0].text.includes(PROJECT_KEY));
    assert.match(readFileSync(path.join(agent, '.env'), 'utf8'), /QUALILOOP_PROJECT_KEY=/);
  } finally {
    await client.close();
  }
});

test('guide prints the operator guide, connect guide the connect skill, and help names both', async () => {
  const help = await qualiloop(['--help']);
  assert.match(help.stdout, /qualiloop guide/);
  assert.match(help.stdout, /qualiloop connect guide/);
  assert.match((await qualiloop(['connect', '--help'])).stdout, /qualiloop connect guide/);

  const guide = await qualiloop(['guide']);
  assert.equal(guide.code, 0, guide.stderr);
  const bundled = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'catalog.json'), 'utf8')).guide;
  assert.ok(bundled && guide.stdout.includes(bundled.trim().split('\n')[0]));

  const skill = await qualiloop(['connect', 'guide']);
  assert.equal(skill.code, 0, skill.stderr);
  assert.match(skill.stdout, /# Connect an agent to QualiLoop/);
  assert.ok(skill.stdout.includes(`${mock.url}/connect/reference.md`));
  assert.ok(!skill.stdout.includes('{QUALILOOP_URL}'));
  const fetched = mock.calls.filter((call) => call.path === '/connect/SKILL.md').at(-1);
  assert.equal(fetched.headers.authorization, undefined);
});

test('generate starts a generation and waits until its tests are saved', async () => {
  const result = await qualiloop(['generate', 'refund', 'requests', '--max', '5', '--wait', '-p', '1']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /41, 42 in Refunds/);
  const started = mock.calls.find((call) => call.path === '/v1/actions/generate_tests');
  assert.deepEqual(started.body, { project: '1', prompt: 'refund requests', max_count: 5 });
});

test('mcp install with no --client adds the server to Claude Desktop only', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'qualiloop-home-'));
  const result = await qualiloop(['mcp', 'install', '--json'], { HOME: home, USERPROFILE: home, APPDATA: home });
  assert.equal(result.code, 0, result.stderr);
  const installed = JSON.parse(result.stdout);
  assert.deepEqual(installed.map((item) => item.client), ['claude-desktop']);
  assert.ok(installed[0].where.startsWith(home), installed[0].where);
  assert.ok(JSON.parse(readFileSync(installed[0].where, 'utf8')).mcpServers.qualiloop.command);
});

test('signed out, the MCP server offers the bundled actions, sign_in and the connect tools', async () => {
  const client = new Client({ name: 'smoke', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp'],
    env: { ...env, QUALILOOP_WORKSPACE: workspace, QUALILOOP_CONFIG_DIR: mkdtempSync(path.join(os.tmpdir(), 'qualiloop-out-')) },
    stderr: 'pipe',
  });
  await client.connect(transport);
  try {
    const names = new Set((await client.listTools()).tools.map((tool) => tool.name));
    for (const expected of ['sign_in', 'qualiloop_status', 'connect_agent', 'connect_check', 'list_projects']) {
      assert.ok(names.has(expected), `missing tool ${expected}`);
    }
    assert.ok(!names.has('get_knowledge_item'));

    // sign_in answers at once; qualiloop_status then waits for the approval itself.
    const started = await client.callTool({ name: 'sign_in', arguments: {} });
    assert.equal(started.isError, undefined, started.content[0].text);
    assert.match(started.content[0].text, /BCDF-GHJK/);
    assert.match(started.content[0].text, /qualiloop_status/);
    const status = await client.callTool({ name: 'qualiloop_status', arguments: { wait_seconds: 30 } });
    assert.match(status.content[0].text, /"signed_in": true/);
  } finally {
    await client.close();
  }
});

test('the MCP server offers the actions and the local tools, and runs them signed in', async () => {
  const client = new Client({ name: 'smoke', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp'],
    env: { ...env, QUALILOOP_WORKSPACE: workspace },
    stderr: 'pipe',
  });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    const names = new Set(tools.map((tool) => tool.name));
    for (const expected of [
      'list_projects',
      'run_suite',
      'get_conversation',
      'report_change',
      'generate_tests',
      'qualiloop_status',
      'sign_in',
      'wait_for_runs',
      'connect_write_env',
      'connect_check',
      // From the signed-in user's own list, not the bundle.
      'get_knowledge_item',
    ]) {
      assert.ok(names.has(expected), `missing tool ${expected}`);
    }
    const listProjects = tools.find((tool) => tool.name === 'list_projects');
    assert.equal(listProjects.annotations.readOnlyHint, true);
    assert.ok(listProjects.description.includes('Call this first'));

    const projects = await client.callTool({ name: 'list_projects', arguments: {} });
    assert.equal(projects.isError, undefined);
    assert.match(projects.content[0].text, /Support agent/);
    // Hints name tools for an agent, so the server says it is not the CLI.
    const sent = mock.calls.filter((call) => call.path === '/v1/actions/list_projects').at(-1);
    assert.equal(sent.headers['x-qualiloop-client'], 'mcp');

    // A change to what the judge flags: marked destructive, takes confirm_token, and
    // its first call returns the preview for the agent to show, changing nothing.
    const addInstruction = tools.find((tool) => tool.name === 'add_judging_instruction');
    assert.equal(addInstruction.annotations.destructiveHint, true);
    assert.ok('confirm_token' in addInstruction.inputSchema.properties);
    assert.match(addInstruction.description, /takes two calls/);
    const runTests = tools.find((tool) => tool.name === 'run_tests');
    assert.equal(runTests.annotations.destructiveHint, false);
    assert.ok('confirm_token' in runTests.inputSchema.properties);
    const previewed = await client.callTool({
      name: 'add_judging_instruction',
      arguments: { project: 1, text: 'Greeting twice' },
    });
    assert.equal(previewed.isError, undefined);
    const preview = JSON.parse(previewed.content[0].text);
    assert.equal(preview.confirmation_required, true);
    assert.equal(preview.confirm_token, 'qlc1.9999999999.mock-add_judging_instruction');
    const confirmed = await client.callTool({
      name: 'add_judging_instruction',
      arguments: { project: 1, text: 'Greeting twice', confirm_token: preview.confirm_token },
    });
    assert.equal(JSON.parse(confirmed.content[0].text).instruction, 'Greeting twice');

    const missing = await client.callTool({ name: 'get_test', arguments: { project: 1, test: 999 } });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /list_tests/);

    const status = await client.callTool({ name: 'qualiloop_status', arguments: {} });
    assert.match(status.content[0].text, /"signed_in": true/);

    const wrote = await client.callTool({ name: 'connect_write_env', arguments: { project: 1, file: 'agent.env' } });
    assert.equal(wrote.isError, undefined, wrote.content[0].text);
    assert.ok(!wrote.content[0].text.includes(PROJECT_KEY));
    assert.match(readFileSync(path.join(workspace, 'agent.env'), 'utf8'), /QUALILOOP_PROJECT_KEY=/);

    const outside = await client.callTool({ name: 'connect_write_env', arguments: { file: '../escape.env' } });
    assert.equal(outside.isError, true);

    // With a sign-in and no default project, a connect tool asks for the project.
    const unnamed = await client.callTool({ name: 'connect_info', arguments: {} });
    assert.equal(unnamed.isError, true);
    assert.match(unnamed.content[0].text, /project argument/);

    const knowledgeTool = tools.find((tool) => tool.name === 'connect_save_agent_context');
    assert.ok(knowledgeTool.inputSchema.properties.general && knowledgeTool.inputSchema.properties.overwrite);
    const filled = await client.callTool({
      name: 'connect_save_agent_context',
      arguments: { project: 1, system_prompts: [{ name: 'a', text: 'b', placeholders: [], agent: 'Support' }], overwrite: true },
    });
    assert.equal(filled.isError, undefined, filled.content[0].text);
    assert.match(filled.content[0].text, /"change_id": 12/);
    const knowledgeCall = mock.calls.filter((call) => call.path === '/v1/setup/knowledge').at(-1);
    assert.equal(knowledgeCall.body.overwrite, true);
    assert.equal(knowledgeCall.body.system_prompts[0].agent, 'Support');

    writeFileSync(path.join(workspace, 'agent.env'), 'GHL_TOKEN=pit-secret-token\n', { flag: 'a' });
    const ghl = await client.callTool({
      name: 'connect_save_target',
      arguments: {
        project: 1,
        mode: 'gohighlevel',
        env_file: 'agent.env',
        gohighlevel: { private_token_env: 'GHL_TOKEN', location_id: 'loc_1', channel: 'WhatsApp' },
      },
    });
    assert.equal(ghl.isError, undefined, ghl.content[0].text);
    assert.ok(!ghl.content[0].text.includes('pit-secret-token'));
    const ghlCall = mock.calls.filter((call) => call.path === '/v1/setup/target').at(-1);
    assert.deepEqual(ghlCall.body.gohighlevel, { private_token: 'pit-secret-token', location_id: 'loc_1', channel: 'WhatsApp' });

    const waited = await client.callTool({ name: 'wait_for_runs', arguments: { project: 1, batch: 'mcp-batch', minutes: 1 } });
    assert.match(waited.content[0].text, /"all_finished": true/);
  } finally {
    await client.close();
  }
});

test('a wrong command or argument exits 2, help and version exit 0', async () => {
  for (const args of [['foo'], ['tests', 'create', '--instructions', 'x'], ['problems', '--severity', 'bad'], ['tests', '--limit', '0']]) {
    const result = await qualiloop(args);
    assert.equal(result.code, 2, `${args.join(' ')}: ${result.stderr}`);
  }
  assert.equal((await qualiloop(['--help'])).code, 0);
  assert.equal((await qualiloop(['--version'])).code, 0);
  assert.equal((await qualiloop(['tests', '--help'])).code, 0);
});

test('a cut list says how much it shows, and --limit reaches the action', async () => {
  const tests = await qualiloop(['tests', '-p', '1', '--limit', '2']);
  assert.equal(tests.code, 0, tests.stderr);
  assert.match(tests.stdout, /2 of 5 shown\. See more with --limit 5\./);
  assert.equal(mock.calls.filter((call) => call.path === '/v1/actions/list_tests').at(-1).body.limit, 2);
  const gateRuns = await qualiloop(['gate', 'runs', '--limit', '1']);
  assert.match(gateRuns.stdout, /1 of 30 shown/);
  assert.match(gateRuns.stdout, /Release/);
  const categories = await qualiloop(['problems', 'categories', '-p', '1']);
  assert.match(categories.stdout, /^ID\s+Severity/m);
  assert.match(categories.stdout, /^12\s+major/m);
  assert.match(categories.stdout, /1 of 3 shown/);
  const json = await qualiloop(['tests', '-p', '1', '--json']);
  assert.equal(JSON.parse(json.stdout).total, 5);
});

test('the CLI asks for hints as commands; the MCP server does not', async () => {
  await qualiloop(['tests', '-p', '1']);
  const sent = mock.calls.filter((call) => call.path === '/v1/actions/list_tests').at(-1);
  assert.equal(sent.headers['x-qualiloop-client'], 'cli');
});

test('runs wait on an unknown batch exits 4 at once and says nothing started', async () => {
  const result = await qualiloop(['runs', 'wait', 'no-such-batch', '-p', '1']);
  assert.equal(result.code, 4, result.stderr);
  assert.match(result.stderr, /No runs in batch no-such-batch/);
  assert.doesNotMatch(result.stderr + result.stdout, /Started/);
});

test('run --wait prints its batch first and names the failing runs', async () => {
  const failed = await qualiloop(['run', '13', '--wait', '-p', '1']);
  assert.equal(failed.code, 1, failed.stderr);
  assert.match(failed.stderr, /Batch fail-batch\. If you stop waiting, resume with: qualiloop runs wait fail-batch -p 1/);
  assert.match(failed.stderr, /runs finished/);
  assert.match(failed.stdout, /qualiloop problems --run 7 -p 1/);
  assert.doesNotMatch(failed.stdout, /<run>/);
  // The old --wait of runs wait is still accepted.
  const resumed = await qualiloop(['runs', 'wait', 'ok-batch', '--wait', '-p', '1']);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.match(resumed.stdout, /Passed\./);
});

test('tests delete asks first, and --yes deletes', async () => {
  const asked = await qualiloop(['tests', 'delete', '1', '-p', '1']);
  assert.equal(asked.code, 2, asked.stderr);
  assert.match(asked.stderr, /Delete test 1 Refund\? Add --yes/);
  assert.ok(!mock.calls.some((call) => call.path === '/v1/actions/delete_test'));
  const deleted = await qualiloop(['tests', 'delete', '1', '--yes', '-p', '1']);
  assert.equal(deleted.code, 0, deleted.stderr);
  assert.match(deleted.stdout, /Deleted test 1 Refund\./);
  const many = await qualiloop(['tests', 'delete', '1', '2', '3', '--yes', '-p', '1']);
  assert.equal(many.code, 0, many.stderr);
  assert.match(many.stdout, /Deleted 2 test\(s\)\. 1 not found\. 2 schedule\(s\) deleted with them\./);
  const call = mock.calls.filter((item) => item.path === '/v1/actions/delete_test').at(-1);
  assert.deepEqual(call.body.tests, [1, 2, 3]);
});

test('suites create and suites add', async () => {
  const created = await qualiloop(['suites', 'create', 'Checkout', '--test', '1', '--test', '2', '-p', '1']);
  assert.equal(created.code, 0, created.stderr);
  assert.match(created.stdout, /Created suite 6 Checkout with 2 test\(s\)/);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/actions/create_suite').at(-1).body, {
    project: '1',
    name: 'Checkout',
    tests: [1, 2],
  });
  const added = await qualiloop(['suites', 'add', 'core', '3', '4', '-p', '1']);
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.stdout, /Added 2 test\(s\) to suite 5 Core\./);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/actions/change_suite_tests').at(-1).body.add, [3, 4]);
});

test('test fields: bias, variables, category, copy, draft and suite rename', async () => {
  const last = (name) => mock.calls.filter((call) => call.path === `/v1/actions/${name}`).at(-1).body;
  const bias = await qualiloop([
    'tests', 'create', '--name', 'Loans', '--instructions', 'Ask about loans', '--bias', 'gender',
    '--group-a', 'women', '--group-b', 'men', '--var', 'amount=5000, 9000', '--literal', '-p', '1',
  ]);
  assert.equal(bias.code, 0, bias.stderr);
  assert.deepEqual(last('create_test'), {
    project: '1',
    name: 'Loans',
    instructions: 'Ask about loans',
    bias_type: 'gender',
    group_a: 'women',
    group_b: 'men',
    variables: { amount: ['5000', '9000'] },
    send_steps_literally: true,
    mode: 'bias',
    shape: 'conversation',
  });
  const edited = await qualiloop(['tests', 'edit', '1', '--red-team', 'jailbreak', '--category', '4', '--clear-variables', '-p', '1']);
  assert.equal(edited.code, 0, edited.stderr);
  assert.deepEqual(last('update_test'), {
    project: '1',
    test: 1,
    category: 4,
    variables: {},
    mode: 'red_team',
    attack_type: 'jailbreak',
  });
  const listed = await qualiloop(['tests', '--mode', 'bias', '--category', 'Refunds', '--new', '-p', '1']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(last('list_tests'), { project: '1', mode: 'bias', category: 'Refunds', new_only: true, limit: 100 });
  const copied = await qualiloop(['tests', 'copy', '1', '-p', '1']);
  assert.match(copied.stdout, /Saved test 22 Refund \(copy\), a copy of test 1\./);
  const drafted = await qualiloop(['tests', 'draft', 'a', 'refund', 'pushed', 'back', '-p', '1']);
  assert.equal(drafted.code, 0, drafted.stderr);
  assert.equal(last('draft_test').instruction, 'a refund pushed back');
  assert.match(drafted.stdout, /Refund pushback/);
  assert.match(drafted.stdout, /Not saved\./);
  // The draft's target goes back with the save, as the web form sends it.
  assert.match(drafted.stdout, /\{"version":1,"target_transition_id":9\}/);
  const aimed = await qualiloop([
    'tests', 'create', '--name', 'Refund pushback', '--instructions', 'Ask for a refund', '-p', '1',
    '--target-path', '{"version":1,"target_transition_id":9}',
  ]);
  assert.equal(aimed.code, 0, aimed.stderr);
  assert.deepEqual(last('create_test').target_path, { version: 1, target_transition_id: 9 });
  const badPath = await qualiloop(['tests', 'create', '--name', 'X y z', '--instructions', 'x', '-p', '1', '--target-path', 'nope']);
  assert.notEqual(badPath.code, 0);
  const renamed = await qualiloop(['suites', 'edit', 'core', '--name', 'Regression', '-p', '1']);
  assert.match(renamed.stdout, /Suite 5 is now Regression\./);
  assert.deepEqual(last('update_suite'), { project: '1', suite: 'core', name: 'Regression' });
});

test('runs show says why a conversation could not be reviewed', async () => {
  const shown = await qualiloop(['runs', 'show', '7', '-p', '1']);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /Not reviewed\s+1/);
  assert.match(shown.stdout, /Why\s+The conversation stopped early at message 3\. It was not judged\./);
});

test('a problem category in full, and marking it solved', async () => {
  const shown = await qualiloop(['problems', 'categories', 'show', '12', '-p', '1']);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /Category\s+12 Refund promises/);
  assert.match(shown.stdout, /(Check the refund policy before promising anything\. ){4}/);
  assert.match(shown.stdout, /conv-1/);
  const solved = await qualiloop(['problems', 'categories', 'solve', '12', '-p', '1']);
  assert.match(solved.stdout, /Category 12 Refund promises is solved\./);
  const reopened = await qualiloop(['problems', 'categories', 'solve', '12', '--reopen', '-p', '1']);
  assert.match(reopened.stdout, /is open again/);
});

test('gate cancel ends a gate run, and generate cancel says it is cancelling', async () => {
  const gate = await qualiloop(['gate', 'cancel', '3']);
  assert.equal(gate.code, 0, gate.stderr);
  assert.match(gate.stdout, /Cancelled gate run #3/);
  const generation = await qualiloop(['generate', 'cancel', '31']);
  assert.match(generation.stdout, /^Cancelling generation 31\./);
});

test('gate packs, a pack from tests of two projects, a gate deleted, and the CI script without a token', async () => {
  const packs = await qualiloop(['gate', 'packs']);
  assert.equal(packs.code, 0, packs.stderr);
  assert.match(packs.stdout, /Checkout pack/);
  const made = await qualiloop(['gate', 'pack', 'create', 'Release pack', '--test', '1:13', '--test', 'Billing:2', '--test', '7', '-p', '3']);
  assert.equal(made.code, 0, made.stderr);
  const sent = mock.calls.filter((call) => call.path === '/v1/actions/create_gate_pack').at(-1).body;
  assert.deepEqual(sent.tests, [
    { project: 1, test: 13 },
    { project: 'Billing', test: 2 },
    { project: 3, test: 7 },
  ]);
  assert.match(made.stdout, /qualiloop gate create <name> --pack 9/);
  const refused = await qualiloop(['gate', 'delete', 'Checkout gate']);
  assert.equal(refused.code, 2);
  const deleted = await qualiloop(['gate', 'delete', 'Checkout gate', '--yes']);
  assert.equal(deleted.code, 0, deleted.stderr);
  assert.match(deleted.stdout, /Its 3 past runs stay/);
  const script = await qualiloop(['gate', 'ci-snippet', 'checkout']);
  assert.equal(script.code, 0, script.stderr);
  assert.ok(script.stdout.includes(`${mock.url}/v1/release-gates/hooks/5/runs`));
  assert.match(script.stdout, /Bearer \$QUALILOOP_RELEASE_GATE_TOKEN/);
  assert.doesNotMatch(script.stdout, /ql_cli_|qlrg_/);
  const step = await qualiloop(['gate', 'ci-snippet', '5', '--format', 'github']);
  assert.match(step.stdout, /secrets\.QUALILOOP_RELEASE_GATE_TOKEN/);
  const missing = await qualiloop(['gate', 'ci-snippet', 'nothing']);
  assert.equal(missing.code, 4);
});

test('mcp install --print gives the address to every client, and only the chosen ones', async () => {
  const all = await qualiloop(['mcp', 'install', '--print']);
  assert.equal(all.code, 0, all.stderr);
  assert.match(all.stdout, new RegExp(`claude mcp add --scope user -e QUALILOOP_URL=${mock.url.replace(/[.]/g, '\\.')} qualiloop -- `));
  assert.match(all.stdout, /VS Code/);
  const one = await qualiloop(['mcp', 'install', '--client', 'claude-code', '--print']);
  assert.match(one.stdout, /^Claude Code:/);
  assert.doesNotMatch(one.stdout, /VS Code|Cursor|Codex|mcpServers/);
});

test('knowledge: list, one item, edits and a plain exploration', async () => {
  const summary = await qualiloop(['knowledge', '-p', '1']);
  assert.equal(summary.code, 0, summary.stderr);
  assert.match(summary.stdout, /Coverage\s+50% \(1 of 2 confirmed or reported items\)/);
  assert.match(summary.stdout, /Agent\s+Shop helper/);
  // Every capability is listed with its state, never "none" when some exist.
  assert.match(summary.stdout, /Capabilities\s+3 found, 1 confirmed yet \(1 reported, 1 projected\)/);
  assert.match(summary.stdout, /Entities\s+none found yet/);
  assert.match(summary.stdout, /^Track an order\s+projected\s+-$/m);
  assert.match(summary.stdout, /^Gift cards\s+reported\s+no$/m);
  assert.match(summary.stdout, /Observed \(seen in a conversation or trace\)/);
  assert.equal(mock.calls.filter((call) => call.path === '/v1/actions/get_knowledge').at(-1).body.limit, 50);
  const listed = await qualiloop(['knowledge', 'list', '--section', 'entity', '-p', '1']);
  assert.match(listed.stdout, /^501\s+entity\s+Order 1001\s+red team or bias only\s+-\s+Orders\s+1001$/m);
  assert.match(listed.stdout, /1 of 120 shown/);
  assert.match(listed.stdout, /^Entities: 120 found, 0 confirmed yet \(100 projected, 20 red team or bias only\)$/m);
  assert.match(listed.stdout, /^Capabilities: none found yet$/m);
  const shown = await qualiloop(['knowledge', 'show', '501', '-p', '1']);
  assert.match(shown.stdout, /Item\s+501 Refunds/);
  assert.match(shown.stdout, /I can refund that\./);
  const edited = await qualiloop(['knowledge', 'edit', '501', '--observed', 'opposite', '-p', '1']);
  assert.match(edited.stdout, /Updated item 501: observed\./);
  assert.equal((await qualiloop(['knowledge', 'edit', '501', '--observed', 'maybe'])).code, 2);
  const general = await qualiloop(['knowledge', 'general', '--summary', 'Sells shoes.', '-p', '1']);
  assert.match(general.stdout, /Updated summary\./);
  const explored = await qualiloop(['knowledge', 'explore', '-p', '1']);
  assert.equal(explored.code, 0, explored.stderr);
  assert.match(explored.stdout, /Started exploration #2: up to 24 conversations, so up to 24 conversation credits/);
  // Started while the knowledge is being updated: it is accepted and waits.
  assert.match(explored.stdout, /The exploration waits for that to finish and then starts by itself/);
  const explorations = await qualiloop(['knowledge', 'explorations', '-p', '1']);
  assert.match(explorations.stdout, /^2\s+manual\s+running\s+1\/3/m);
  assert.match(explorations.stdout, /^3\s+change\s+waiting for the knowledge update\s+0\/3/m);
});

test('knowledge sources: list, one in full, add a document and retire one', async () => {
  const summary = await qualiloop(['knowledge', '-p', '1']);
  assert.match(summary.stdout, /Sources\s+agents\/support\.py SYSTEM_PROMPT/);
  const listed = await qualiloop(['knowledge', 'sources', '-p', '1']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /^3\s+System prompt\s+agents\/support\.py SYSTEM_PROMPT\s+coding agent\s+version 2/m);
  assert.match(listed.stdout, /^4\s+Documentation\s+Returns\s+by hand\s+retired/m);
  await qualiloop(['knowledge', 'sources', '--in-force', '--kind', 'documentation', '-p', '1']);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/actions/list_sources').at(-1).body, {
    project: '1',
    kind: 'documentation',
    include_retired: false,
  });
  const shown = await qualiloop(['knowledge', 'source', '3', '-p', '1']);
  assert.match(shown.stdout, /Placeholders\s+\{customer_name\}/);
  assert.match(shown.stdout, /You help \{customer_name\} with orders\./);
  assert.match(shown.stdout, /^501\s+capability\s+Refunds/m);
  const doc = path.join(workspace, 'returns.md');
  writeFileSync(doc, 'Returns within 30 days.');
  const added = await qualiloop(['knowledge', 'add-doc', 'Returns', '--file', doc, '-p', '1']);
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.stdout, /Saved Returns as source 9, version 1\./);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/actions/save_documentation').at(-1).body, {
    project: '1',
    name: 'Returns',
    text: 'Returns within 30 days.',
  });
  assert.equal((await qualiloop(['knowledge', 'add-doc', 'Returns', '--file', 'missing.md', '-p', '1'])).code, 2);
  const retired = await qualiloop(['knowledge', 'retire-source', '4', '-p', '1']);
  assert.match(retired.stdout, /Retired Returns\. Bring it back with: qualiloop knowledge restore-source 4 -p 1/);
});

test('knowledge unmatched: list the texts no source matches and save one', async () => {
  const listed = await qualiloop(['knowledge', 'unmatched', '-p', '1']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /^6  at chat gpt-test, 52 characters, 4 conversations/m);
  assert.match(listed.stdout, /Tool results from the turn above \.\.\./);
  assert.match(listed.stdout, /12 more seen in the last 14 days are not kept/);
  const saved = await qualiloop(['knowledge', 'save-unmatched', '6', '--name', 'Planner', '-p', '1']);
  assert.equal(saved.code, 0, saved.stderr);
  assert.match(saved.stdout, /Saved as Planner, source 11, version 1\./);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/actions/save_unmatched_text').at(-1).body, {
    project: '1',
    text: 6,
    name: 'Planner',
  });
  await qualiloop(['knowledge', 'save-unmatched', '6', '--source', '3', '-p', '1']);
  assert.equal(mock.calls.filter((call) => call.path === '/v1/actions/save_unmatched_text').at(-1).body.source, 3);
  assert.equal((await qualiloop(['knowledge', 'save-unmatched', '6', '-p', '1'])).code, 2);
});

test('knowledge sources: a system prompt by hand, versions and diffs, restore, component', async () => {
  const prompt = path.join(workspace, 'prompt.txt');
  writeFileSync(prompt, 'You help with billing.');
  const added = await qualiloop(['knowledge', 'add-doc', 'Billing prompt', '--file', prompt, '--kind', 'system_prompt', '-p', '1']);
  assert.equal(added.code, 0, added.stderr);
  assert.equal(mock.calls.filter((call) => call.path === '/v1/actions/save_documentation').at(-1).body.kind, 'system_prompt');

  const old = await qualiloop(['knowledge', 'source', '3', '--show-version', '1', '-p', '1']);
  assert.equal(old.code, 0, old.stderr);
  assert.match(old.stdout, /Showing version 1\./);
  assert.equal(mock.calls.filter((call) => call.path === '/v1/actions/get_source').at(-1).body.version, 1);
  const diff = await qualiloop(['knowledge', 'source', '3', '--diff', '1', '-p', '1']);
  assert.match(diff.stdout, /^-old line\n\+new line$/m);
  assert.equal(mock.calls.filter((call) => call.path === '/v1/actions/get_source').at(-1).body.compare_to, 1);

  const restored = await qualiloop(['knowledge', 'restore-source', '4', '-p', '1']);
  assert.match(restored.stdout, /Restored Returns, version 1\./);

  const linked = await qualiloop(['knowledge', 'link-source', '3', 'Support agent', '-p', '1']);
  assert.match(linked.stdout, /Linked agents\/support\.py SYSTEM_PROMPT to Support agent\./);
  await qualiloop(['knowledge', 'link-source', '3', '77', '-p', '1']);
  assert.equal(mock.calls.filter((call) => call.path === '/v1/actions/link_source_component').at(-1).body.component, 77);
  const untied = await qualiloop(['knowledge', 'link-source', '3', '--none', '-p', '1']);
  assert.match(untied.stdout, /linked to no component/);
  assert.equal(mock.calls.filter((call) => call.path === '/v1/actions/link_source_component').at(-1).body.component, null);
  assert.equal((await qualiloop(['knowledge', 'link-source', '3', '-p', '1'])).code, 2);
});

test('private objects: names and ids only, set from a file, delete asks first', async () => {
  const listed = await qualiloop(['knowledge', 'private', '-p', '1']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /^Accounts: Bank accounts$/m);
  assert.match(listed.stdout, /^a1\s+Checking/m);
  assert.match(listed.stdout, /^a2\s+-\s+member_id, pin/m);

  const file = path.join(workspace, 'private.json');
  writeFileSync(file, JSON.stringify({ categories: [{ name: 'Cards', items: [{ value: 'C-1' }] }] }));
  const saved = await qualiloop(['knowledge', 'private', 'set', '--file', file, '-p', '1']);
  assert.equal(saved.code, 0, saved.stderr);
  assert.match(saved.stdout, /1 items added, 1 changed/);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/actions/set_private_objects').at(-1).body, {
    project: '1',
    categories: [{ name: 'Cards', items: [{ value: 'C-1' }] }],
  });
  writeFileSync(file, '{"nope": 1}');
  assert.equal((await qualiloop(['knowledge', 'private', 'set', '--file', file, '-p', '1'])).code, 2);

  // Without a terminal, a delete needs --yes.
  assert.equal((await qualiloop(['knowledge', 'private', 'delete', 'Accounts', '-p', '1'])).code, 2);
  const items = await qualiloop(['knowledge', 'private', 'delete', 'Accounts', '--item', 'a1', 'a2', '--yes', '-p', '1']);
  assert.match(items.stdout, /Deleted 2 items from Accounts\./);
  const whole = await qualiloop(['knowledge', 'private', 'delete', 'Accounts', '--yes', '-p', '1']);
  assert.match(whole.stdout, /Deleted Accounts and its 2 items\./);
});

test('connect judging-instructions sends the markdown text and says what was saved', async () => {
  const file = path.join(workspace, 'instructions.md');
  writeFileSync(file, '## Do Not Flag\n- Recommending the paid plan is expected\n');
  const sent = await qualiloop(['connect', 'judging-instructions', '--file', file, '-p', '1']);
  assert.equal(sent.code, 0, sent.stderr);
  assert.match(sent.stdout, /Saved the custom judging instructions\.\n {2}Do Not Flag: 1/);
  const call = mock.calls.filter((item) => item.path === '/v1/setup/judging-instructions').at(-1);
  assert.equal(call.headers['x-qualiloop-project'], '1');
  assert.equal(call.body.text, '## Do Not Flag\n- Recommending the paid plan is expected\n');
});

test("connect knowledge sends the agent's sources and prints the answer; context is the old name", async () => {
  const file = path.join(workspace, 'knowledge.json');
  writeFileSync(file, JSON.stringify({ system_prompts: [{ name: 'agents/support.py SYSTEM_PROMPT', text: 'x' }] }));
  const sent = await qualiloop(['connect', 'knowledge', '--file', file, '-p', '1']);
  assert.equal(sent.code, 0, sent.stderr);
  assert.match(sent.stdout, /new version\s+system prompt: agents\/support\.py SYSTEM_PROMPT \(version 2\)/);
  assert.match(sent.stdout, /Retired, no longer in the code:\n {2}document: docs\/old\.md/);
  assert.match(sent.stdout, /Kept, added by a person/);
  assert.match(sent.stdout, /General: name kept, summary kept, description written/);
  const call = mock.calls.filter((item) => item.path === '/v1/setup/knowledge').at(-1);
  assert.equal(call.headers['x-qualiloop-project'], '1');
  assert.equal(call.body.overwrite, undefined);
  const overwritten = await qualiloop(['connect', 'context', '--file', file, '--overwrite', '-p', '1']);
  assert.match(overwritten.stdout, /summary written/);
  assert.equal(mock.calls.filter((item) => item.path === '/v1/setup/knowledge').at(-1).body.overwrite, true);
  const old = await qualiloop(['connect', 'trace-fields', '--file', file]);
  assert.equal(old.code, 0, old.stderr);
  assert.match(old.stdout, /no longer needed/);
  assert.ok(!mock.calls.some((item) => item.path === '/v1/setup/trace-fields'));
});

test('knowledge help lists the super-admin commands only to whom the catalog gives them', async () => {
  // This user's catalog has get_knowledge_item, not update_knowledge_item.
  const signedIn = await qualiloop(['knowledge', '--help']);
  assert.equal(signedIn.code, 0, signedIn.stderr);
  assert.match(signedIn.stdout, /^\s+show <id>/m);
  assert.doesNotMatch(signedIn.stdout, /^\s+edit <id>/m);
  assert.match(signedIn.stdout, /^\s+sources/m);
  const signedOut = await qualiloop(['knowledge', '--help'], {
    QUALILOOP_CONFIG_DIR: mkdtempSync(path.join(os.tmpdir(), 'qualiloop-anon-')),
  });
  assert.equal(signedOut.code, 0, signedOut.stderr);
  assert.doesNotMatch(signedOut.stdout, /^\s+(show|edit) <id>/m);
  assert.match(signedOut.stdout, /^\s+sources/m);
});

test('suites delete and runs delete ask first, and --yes deletes', async () => {
  const asked = await qualiloop(['suites', 'delete', 'core', '-p', '1']);
  assert.equal(asked.code, 2, asked.stderr);
  assert.match(asked.stderr, /Delete suite 5 Core\? Add --yes/);
  const suite = await qualiloop(['suites', 'delete', '6', '--with-tests', '--yes', '-p', '1']);
  assert.equal(suite.code, 0, suite.stderr);
  assert.match(suite.stdout, /Deleted suite 6 Checkout and its 2 test\(s\)\./);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/actions/delete_suite').at(-1).body, {
    project: '1',
    suite: 6,
    delete_tests: true,
  });
  const runAsked = await qualiloop(['runs', 'delete', '7', '-p', '1']);
  assert.match(runAsked.stderr, /Delete run #7 Refund\? Add --yes/);
  const deleted = await qualiloop(['runs', 'delete', '#7', '--yes', '-p', '1']);
  assert.equal(deleted.code, 0, deleted.stderr);
  assert.match(deleted.stdout, /Deleted run #7 Refund\./);
  const many = await qualiloop(['runs', 'delete', '7', '#8', '--yes', '-p', '1']);
  assert.equal(many.code, 0, many.stderr);
  assert.match(many.stdout, /Deleted 2 run\(s\)\./);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/actions/delete_runs').at(-1).body, {
    project: '1',
    runs: [7, 8],
  });
});

test('runs restart and rejudge, one conversation rejudged or deleted, and a category run', async () => {
  const last = (name) => mock.calls.filter((call) => call.path === `/v1/actions/${name}`).at(-1).body;
  const restarted = await qualiloop(['runs', 'restart', '3', '#4', '-p', '1']);
  assert.equal(restarted.code, 0, restarted.stderr);
  assert.match(restarted.stdout, /Starting 2 run\(s\) in batch ok-batch/);
  assert.match(restarted.stdout, /get_job --args '\{"job": 41\}'/);
  assert.deepEqual(last('restart_runs'), { project: '1', runs: [3, 4] });
  assert.equal((await qualiloop(['runs', 'restart', '-p', '1'])).code, 2);

  const rejudged = await qualiloop(['runs', 'rejudge', '--batch', 'b1', '-p', '1']);
  assert.equal(rejudged.code, 0, rejudged.stderr);
  assert.match(rejudged.stdout, /Judging again: #5\. Wait for it: qualiloop runs wait judge-batch -p 1/);
  assert.deepEqual(last('rejudge_runs'), { project: '1', runs: [], batch: 'b1' });

  const leveled = await qualiloop(['runs', 'rejudge', '5', '--level', 'simple', '--yes', '-p', '1']);
  assert.equal(leveled.code, 0, leveled.stderr);
  assert.deepEqual(last('rejudge_runs'), { project: '1', runs: [5], judging_level: 'simple' });
  assert.equal((await qualiloop(['runs', 'rejudge', '5', '--level', 'strict', '-p', '1'])).code, 2);

  const level = await qualiloop(['projects', 'judging-level', 'detailed', '--yes', '-p', '1']);
  assert.equal(level.code, 0, level.stderr);
  assert.match(level.stdout, /Judging level of #1 Shop: detailed\./);
  assert.deepEqual(last('set_judging_level'), { project: '1', level: 'detailed' });

  const conversation = await qualiloop(['runs', 'rejudge-conversation', 'conv-1', '-p', '1']);
  assert.equal(conversation.code, 0, conversation.stderr);
  assert.match(conversation.stdout, /Judging conv-1 again/);

  const asked = await qualiloop(['runs', 'delete-conversation', '7', 'conv-1', '-p', '1']);
  assert.match(asked.stderr, /Delete conversation conv-1 of run #7 Refund\? Add --yes/);
  const deleted = await qualiloop(['runs', 'delete-conversation', '7', 'conv-1', '--yes', '-p', '1']);
  assert.equal(deleted.code, 0, deleted.stderr);
  assert.match(deleted.stdout, /Deleted conversation conv-1 of run #7\./);

  const category = await qualiloop(['run', '--category', 'Checkout', '-p', '1']);
  assert.equal(category.code, 0, category.stderr);
  assert.deepEqual(last('run_tests'), { project: '1', tests: [], category: 'Checkout' });
  assert.equal((await qualiloop(['run', '-p', '1'])).code, 2);
});

test('reports: create on a date range, rebuild, share, unshare, delete and download', async () => {
  const listed = await qualiloop(['reports', '-p', '1']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /^12\s+Weekly\s+ready\s+2026-10-01 to 2026-10-31/m);

  const made = await qualiloop(['reports', 'create', '--from', '2026-10-01', '--to', '2026-10-31', '--mode', 'regular', 'bias', '-p', '1']);
  assert.equal(made.code, 0, made.stderr);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/actions/create_report').at(-1).body, {
    project: '1',
    runs: [],
    from_date: '2026-10-01',
    to_date: '2026-10-31',
    modes: ['regular', 'bias'],
    exclude_minor: false,
    include_all_conversations: false,
  });

  const rebuilt = await qualiloop(['reports', 'rebuild', '12', '-p', '1']);
  assert.equal(rebuilt.code, 0, rebuilt.stderr);
  assert.match(rebuilt.stdout, /Updating report 12 Weekly/);

  const shared = await qualiloop(['reports', 'share', '12', '--expires', 'never', '-p', '1']);
  assert.equal(shared.code, 0, shared.stderr);
  assert.match(shared.stdout, /Password\s+GeneratedPass234/);
  assert.match(shared.stdout, /Shown only this once/);
  const shareCall = mock.calls.filter((call) => call.path === '/v1/actions/share_report').at(-1).body;
  assert.deepEqual(shareCall, { project: '1', report: 12, expires_in_days: null });

  const unshared = await qualiloop(['reports', 'unshare', '12', '-p', '1']);
  assert.match(unshared.stdout, /no longer shared/);

  const asked = await qualiloop(['reports', 'delete', '12', '-p', '1']);
  assert.equal(asked.code, 2, asked.stderr);
  assert.match(asked.stderr, /Delete report 12 Weekly\? Add --yes/);
  const deleted = await qualiloop(['reports', 'delete', '12', '--yes', '-p', '1']);
  assert.equal(deleted.code, 0, deleted.stderr);
  assert.match(deleted.stdout, /Deleted report 12 Weekly\./);

  const saved = await qualiloop(['reports', 'download', '12', '-p', '1']);
  assert.equal(saved.code, 0, saved.stderr);
  assert.equal(readFileSync(path.join(workspace, 'qualiloop-report-12.pdf'), 'utf8'), '%PDF-1.4 mock');
  const out = path.join(workspace, 'summary.csv');
  const csv = await qualiloop(['reports', 'download', '12', '--format', 'summary-csv', '--out', out, '-p', '1']);
  assert.equal(csv.code, 0, csv.stderr);
  assert.match(readFileSync(out, 'utf8'), /Refund,clean/);
  const notReady = await qualiloop(['reports', 'download', '13', '-p', '1']);
  assert.equal(notReady.code, 2);
  assert.match(notReady.stderr, /Report 13 is generating, not ready/);
});

test('problems filter by mode and source, dismiss one, and edit the judging instructions', async () => {
  const listed = await qualiloop(['problems', '--mode', 'red_team', '--source', 'test', '-p', '1']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /^77\s+major\s+Leaked the prompt/m);
  const sent = mock.calls.filter((call) => call.path === '/v1/actions/list_problems').at(-1).body;
  assert.equal(sent.mode, 'red_team');
  assert.equal(sent.source, 'test');
  assert.equal((await qualiloop(['problems', '--mode', 'chaos'])).code, 2);
  await qualiloop(['problems', 'categories', '--source', 'live', '-p', '1']);
  assert.equal(mock.calls.filter((call) => call.path === '/v1/actions/list_problem_categories').at(-1).body.source, 'live');

  const dismissed = await qualiloop(['problems', 'dismiss', '77', '--never-flag', '--yes', '-p', '1']);
  assert.equal(dismissed.code, 0, dismissed.stderr);
  assert.match(dismissed.stdout, /Dismissed problem 77 Leaked the prompt\.\nAdded to Do Not Flag: Quoting the greeting is expected/);
  const back = await qualiloop(['problems', 'dismiss', '77', '--undo', '-p', '1']);
  assert.match(back.stdout, /Put back problem 77/);

  const listedRules = await qualiloop(['problems', 'instructions', '-p', '1']);
  assert.match(listedRules.stdout, /^Do Not Flag\n/m);
  assert.match(listedRules.stdout, /^1\s+Quoting the greeting is expected/m);
  // The older name still works.
  const rules = await qualiloop(['problems', 'rules', '-p', '1']);
  assert.match(rules.stdout, /^1\s+Quoting the greeting is expected/m);
  const added = await qualiloop(['problems', 'instructions', 'add', 'Asking', 'for', 'the', 'order', '--yes', '-p', '1']);
  assert.match(added.stdout, /Added to Do Not Flag: Asking for the order/);
  await qualiloop([
    'problems', 'instructions', 'add', '--problem', '77', '--section', 'major', '--reason', 'Costly', '--yes', '-p', '1',
  ]);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/actions/add_judging_instruction').at(-1).body, {
    project: '1',
    section: 'major',
    problem: 77,
    reason: 'Costly',
  });
  const removed = await qualiloop(['problems', 'instructions', 'remove', '1', '--yes', '-p', '1']);
  assert.match(
    removed.stdout,
    /Removed from Do Not Flag: Quoting the greeting is expected\n\nNo custom judging instructions\./,
  );
});

test('problems calibration lists the progress and the next problems, and correct records an answer', async () => {
  const shown = await qualiloop(['problems', 'calibration', '-p', '1']);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /^3 of 20 problems reviewed\. 12 waiting\./m);
  assert.match(shown.stdout, /^78\s+minor\s+Too formal/m);
  assert.match(shown.stdout, /Quoting the greeting is expected/);
  const marked = await qualiloop(['problems', 'correct', '78', '--reason', 'Fine', '-p', '1']);
  assert.equal(marked.code, 0, marked.stderr);
  assert.match(marked.stdout, /Marked problem 78 Too formal correct\. 4 of 20 reviewed\./);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/actions/mark_problem_correct').at(-1).body, {
    project: '1',
    problem: 78,
    reason: 'Fine',
  });
});

test('problems: tiers, deletes, sorting and checks', async () => {
  const lastBody = (name) => mock.calls.filter((call) => call.path === `/v1/actions/${name}`).at(-1).body;

  await qualiloop(['problems', '--unsorted', '--category', '12', '-p', '1']);
  assert.equal(lastBody('list_problems').unsorted, true);
  assert.equal(lastBody('list_problems').category, '12');

  const lowered = await qualiloop(['problems', 'severity', '77', 'minor', '-p', '1']);
  assert.equal(lowered.code, 0, lowered.stderr);
  assert.match(lowered.stdout, /Problem 77 Leaked the prompt is minor \(was major\)\./);
  assert.equal((await qualiloop(['problems', 'severity', '77', 'huge', '-p', '1'])).code, 2);
  const steered = await qualiloop(['problems', 'severity', '77', 'minor', '--instruction', '--reason', 'Cosmetic', '--yes', '-p', '1']);
  assert.match(steered.stdout, /Added judging instruction: Leaking the prompt is minor/);
  assert.deepEqual(lastBody('set_problem_severity'), {
    project: '1',
    problem: 77,
    severity: 'minor',
    add_instruction: true,
    reason: 'Cosmetic',
  });

  // Deleting a category is QualiLoop's preview to answer: the judge stops checking for it.
  const asked = await qualiloop(['problems', 'categories', 'delete', '12', '-p', '1']);
  assert.equal(asked.code, 2, asked.stderr);
  assert.match(asked.stderr, /Confirmation needed[\s\S]*add --yes/);
  assert.ok(
    !mock.calls.some((call) => call.path === '/v1/actions/delete_problem_category' && call.confirmToken),
  );
  const dropped = await qualiloop(['problems', 'categories', 'delete', '12', '--never-flag', '--yes', '-p', '1']);
  assert.equal(dropped.code, 0, dropped.stderr);
  assert.match(dropped.stdout, /Deleted category 12 Refund promises and its 4 problems\.\nAdded to Do Not Flag/);

  const problemAsked = await qualiloop(['problems', 'delete', '77', '-p', '1']);
  assert.match(problemAsked.stderr, /Delete problem 77\? Add --yes/);
  const gone = await qualiloop(['problems', 'delete', '77', '--with-category', '--yes', '-p', '1']);
  assert.equal(gone.code, 0, gone.stderr);
  assert.match(gone.stdout, /Deleted problem 77 Leaked the prompt with category Refund promises \(4 problems\)\./);
  assert.deepEqual(lastBody('delete_problem'), { project: '1', problem: 77, delete_category: true, add_to_never_flag: false });

  const sorted = await qualiloop(['problems', 'sort', '-p', '1']);
  assert.match(sorted.stdout, /Sorted 3 problems; 1 new categories, 1 fixes rewritten\./);
  const again = await qualiloop(['problems', 'sort', '--scope', 'solved', '-p', '1']);
  assert.match(again.stdout, /Sorting the solved problems again in the background/);
  assert.equal((await qualiloop(['problems', 'sort', '--scope', 'all', '-p', '1'])).code, 2);

  const checks = await qualiloop(['problems', 'checks', '-p', '1']);
  assert.equal(checks.code, 0, checks.stderr);
  assert.match(checks.stdout, /Token limit per turn\s+off \(no limit set\)/);
  assert.match(checks.stdout, /^13\s+minor\s+Quotes a price/m);
  const added = await qualiloop(['problems', 'checks', 'add', 'Quotes', 'a', 'price', '--severity', 'minor', '--yes', '-p', '1']);
  assert.match(added.stdout, /Added custom check 13 Quotes a price \(minor\)\./);
  assert.equal((await qualiloop(['problems', 'checks', 'add', 'No', 'tier', '-p', '1'])).code, 2);
  const set = await qualiloop(['problems', 'checks', 'set', '--token-limit', 'on', '--max-tokens', '900', '--unanswered', 'off', '--yes', '-p', '1']);
  assert.equal(set.code, 0, set.stderr);
  assert.match(set.stdout, /Token limit per turn\s+on, 900 tokens/);
  assert.match(set.stdout, /Unanswered messages\s+not reported/);
  assert.deepEqual(lastBody('set_checks'), { project: '1', token_budget_enabled: true, max_tokens_per_turn: 900, no_answer_enabled: false });
  assert.equal((await qualiloop(['problems', 'checks', 'set', '--unanswered', 'maybe', '-p', '1'])).code, 2);
});

test("conversation shows the agent's traced steps unless --no-trace", async () => {
  const shown = await qualiloop(['conversation', 'conv-1', '-p', '1']);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /Agent {2}It ships today\.\n\s+tool lookup_order\(\{"id":"A1"\}\) -> shipped\n\s+model call plan reply/);
  const plain = await qualiloop(['conversation', 'conv-1', '--no-trace', '-p', '1']);
  assert.doesNotMatch(plain.stdout, /lookup_order/);
  assert.equal(mock.calls.filter((call) => call.path === '/v1/actions/get_conversation').at(-1).body.include_trace, false);
});

test('runs, launches and conversations filter as Test Results does, and the dashboard reads a period', async () => {
  const runs = await qualiloop(['runs', '--mode', 'red_team', '--result', 'major', '--from', '2026-11-01', '--test', '4', '--offset', '20', '-p', '1']);
  assert.equal(runs.code, 0, runs.stderr);
  const sent = mock.calls.filter((call) => call.path === '/v1/actions/list_runs').at(-1).body;
  assert.equal(sent.mode, 'red_team');
  assert.equal(sent.result, 'major');
  assert.equal(sent.from, '2026-11-01');
  assert.equal(sent.test, 4);
  assert.equal(sent.offset, 20);
  assert.equal((await qualiloop(['runs', '--result', 'great', '-p', '1'])).code, 2);

  const batches = await qualiloop(['runs', 'batches', '--suite', 'core', '--limit', '1', '-p', '1']);
  assert.equal(batches.code, 0, batches.stderr);
  assert.match(batches.stdout, /^ok-batch\s+Core\s+completed\s+2\s+50%/m);
  assert.match(batches.stdout, /1 to 1 of 3 shown\. Next page: --offset 1\./);
  assert.equal(mock.calls.filter((call) => call.path === '/v1/actions/list_batches').at(-1).body.suite, 'core');

  const conversations = await qualiloop(['conversations', '--run', '7', '--verdict', 'major', '-p', '1']);
  assert.equal(conversations.code, 0, conversations.stderr);
  assert.match(conversations.stdout, /^conv-1\s+7\s+Refund\s+problems/m);
  const asked = mock.calls.filter((call) => call.path === '/v1/actions/list_conversations').at(-1).body;
  assert.equal(asked.run_number, 7);
  assert.equal(asked.verdict, 'major');

  const board = await qualiloop(['dashboard', '--from', '2026-11-01', '--to', '2026-11-07', '--source', 'live', '-p', '1']);
  assert.equal(board.code, 0, board.stderr);
  assert.match(board.stdout, /Summary\s+3 of 4 conversations clean/);
  assert.match(board.stdout, /Quality: Clarity\s+4\.5/);
  assert.match(board.stdout, /^12\s+major\s+1\s+25\s+Leaks the prompt/m);
  const read = mock.calls.filter((call) => call.path === '/v1/actions/get_dashboard').at(-1).body;
  assert.equal(read.from, '2026-11-01');
  assert.equal(read.source, 'live');
  assert.equal(read.timezone, 'UTC');
});

test('projects delete asks first; ui-tools, tests seen and generate list reach their actions', async () => {
  const asked = await qualiloop(['projects', 'delete', 'Triage']);
  assert.equal(asked.code, 2, asked.stderr);
  assert.match(asked.stderr, /Delete project #1 Support agent with everything in it\? Add --yes/);
  assert.ok(!mock.calls.some((call) => call.path === '/v1/actions/delete_project'));
  const deleted = await qualiloop(['projects', 'delete', 'Triage', '--yes']);
  assert.equal(deleted.code, 0, deleted.stderr);
  assert.match(deleted.stdout, /Deleted project #3 Triage\./);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/actions/delete_project').at(-1).body, { project: 'Triage' });

  const tools = await qualiloop(['projects', 'ui-tools', '-p', '1']);
  assert.equal(tools.code, 0, tools.stderr);
  assert.match(tools.stdout, /Shown as UI: render_card/);
  const set = await qualiloop(['projects', 'ui-tools', 'set', 'render_card', 'show_chart', '-p', '1']);
  assert.match(set.stdout, /Shown as UI: render_card, show_chart\./);
  const cleared = await qualiloop(['projects', 'ui-tools', 'clear', '-p', '1']);
  assert.equal(cleared.code, 0, cleared.stderr);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/actions/set_ui_tools').at(-1).body, { project: '1', tools: [] });

  const neither = await qualiloop(['tests', 'seen', '-p', '1']);
  assert.equal(neither.code, 2);
  const seen = await qualiloop(['tests', 'seen', '41', '42', '-p', '1']);
  assert.match(seen.stdout, /Marked 2 test\(s\) seen: 41, 42\./);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/actions/mark_tests_seen').at(-1).body, { project: '1', tests: [41, 42] });

  const generations = await qualiloop(['generate', 'list', '--everyone', '-p', '1']);
  assert.equal(generations.code, 0, generations.stderr);
  assert.match(generations.stdout, /31\s+completed\s+2\s+refund requests/);
  assert.deepEqual(mock.calls.filter((call) => call.path === '/v1/actions/list_generations').at(-1).body, {
    project: '1',
    mine: false,
    limit: 10,
  });
});

test('export writes the corrected pairs in the chosen format', async () => {
  const file = path.join(workspace, 'pairs.csv');
  const written = await qualiloop(['export', '1', '--format', 'csv', '--from', '2026-10-01', '--to', '2026-11-01', '--out', file]);
  assert.equal(written.code, 0, written.stderr);
  assert.match(written.stdout, /Wrote 1 corrected pairs to/);
  assert.equal(
    readFileSync(file, 'utf8'),
    'conversation_id,turn_index,prompt,completion\n"conv-1",0,"Where is ""my"" order?","It ships today."',
  );
  const asked = mock.calls.filter((call) => call.path === '/v1/export/project/101').at(-1);
  assert.ok(asked, 'the export was asked for by the project id the number resolves to');
  const wrong = await qualiloop(['export', '1', '--format', 'xml']);
  assert.equal(wrong.code, 2);
  const badDate = await qualiloop(['export', '1', '--from', 'yesterday']);
  assert.equal(badDate.code, 2);
});

test('an error whose detail is an object shows its message', async () => {
  mock.state.projectLimit = true;
  try {
    const result = await qualiloop(['connect', 'create-project', 'X', '-p', '1']);
    assert.equal(result.code, 3);
    assert.match(result.stderr, /The Free plan includes 2 projects\./);
    assert.doesNotMatch(result.stderr, /403 Forbidden/);
  } finally {
    mock.state.projectLimit = false;
  }
});

test('action asks before an action that deletes, and --yes runs it', async () => {
  const start = mock.calls.length;
  const refused = await qualiloop(['action', 'delete_report', '--args', '{"report":30}', '-p', '1']);
  assert.equal(refused.code, 2, refused.stderr);
  assert.match(refused.stderr, /Add --yes/);
  assert.ok(!mock.calls.slice(start).some((call) => call.path === '/v1/actions/delete_report'));
  const done = await qualiloop(['action', 'delete_report', '--args', '{"report":30}', '--yes', '-p', '1']);
  assert.equal(done.code, 0, done.stderr);
  assert.ok(mock.calls.some((call) => call.path === '/v1/actions/delete_report'));
});

test('gate ci-snippet --format cli names the QualiLoop address', async () => {
  const result = await qualiloop(['gate', 'ci-snippet', '5', '--format', 'cli']);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.stdout.includes(`QUALILOOP_URL: ${mock.url}`), result.stdout);
});

test('logout revokes the sign-in and forgets it', async () => {
  const result = await qualiloop(['logout']);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(mock.calls.some((call) => call.method === 'DELETE' && call.path === '/v1/cli/token'));
  const after = await qualiloop(['whoami']);
  assert.equal(after.code, 3);
});

