// Unit tests of the parts that need no server. Run against the build: npm test.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const temp = () => mkdtempSync(path.join(os.tmpdir(), 'qualiloop-unit-'));

process.env.QUALILOOP_CONFIG_DIR = temp();

const config = await import('../dist/config.js');
const connect = await import('../dist/connect.js');
const workflows = await import('../dist/workflows.js');
const { ApiError } = await import('../dist/api.js');
const install = await import('../dist/mcp/install.js');
const server = await import('../dist/mcp/server.js');
const { bundledCatalog } = await import('../dist/catalog.js');

test('addresses are normalized, an API address included', () => {
  assert.equal(config.normalizeUrl('https://app.qualiloop.com/'), 'https://app.qualiloop.com');
  assert.equal(config.normalizeUrl('http://localhost:8000/v1'), 'http://localhost:8000');
});

test('sign-ins are stored per address, private to the user', () => {
  config.saveCredentials('http://localhost:8000', { token: 'ql_cli_a' });
  config.saveCredentials('https://app.qualiloop.com', { token: 'ql_cli_b' });
  assert.equal(config.storedCredentials('http://localhost:8000/').token, 'ql_cli_a');
  // The last sign-in is the default address.
  assert.equal(config.resolveUrl(), 'https://app.qualiloop.com');
  if (process.platform !== 'win32') {
    assert.equal(statSync(config.credentialsPath()).mode & 0o777, 0o600);
  }
  assert.equal(config.forgetCredentials('http://localhost:8000'), true);
  assert.equal(config.storedCredentials('http://localhost:8000'), undefined);
});

// Windows locks a file for a moment while a scanner or the indexer has it open; a read
// that gave up at once answered "Not signed in" to a user who is signed in.
test('a sign-in file that is locked for a moment is still read', { skip: process.platform !== 'win32' }, async () => {
  const saved = process.env.QUALILOOP_CONFIG_DIR;
  process.env.QUALILOOP_CONFIG_DIR = temp();
  try {
    config.saveCredentials('http://locked.example', { token: 'ql_cli_locked' });
    const holder = spawn('powershell', [
      '-NoProfile',
      '-Command',
      `$f=[IO.File]::Open('${config.credentialsPath()}','Open','Read','None'); Write-Output locked; Start-Sleep -Milliseconds 400; $f.Close()`,
    ]);
    await new Promise((resolve) => holder.stdout.once('data', resolve));
    assert.equal(config.storedCredentials('http://locked.example').token, 'ql_cli_locked');
    await new Promise((resolve) => holder.once('exit', resolve));
  } finally {
    process.env.QUALILOOP_CONFIG_DIR = saved;
  }
});

test('env files keep their other lines, and values are replaced in place', () => {
  const file = path.join(temp(), '.env');
  writeFileSync(file, 'OPENAI_API_KEY=x\nQUALILOOP_PROJECT_KEY=old\n');
  connect.upsertEnv(file, { QUALILOOP_PROJECT_KEY: 'new', QUALILOOP_OTLP_TRACES_URL: 'http://t' });
  assert.equal(
    readFileSync(file, 'utf8'),
    'OPENAI_API_KEY=x\nQUALILOOP_PROJECT_KEY=new\nQUALILOOP_OTLP_TRACES_URL=http://t\n',
  );
  assert.equal(connect.readEnvValue('QUALILOOP_PROJECT_KEY', file), 'new');
});

test('a knowledge setup answer reads plainly', () => {
  const text = connect.knowledgeRender({
    sources: [{ kind: 'documentation', name: 'docs/faq.md', outcome: 'new', version: 1 }],
    skipped: [{ kind: 'system_prompt', name: 'b', reason: 'already a version of a' }],
    general: { name: 'written' },
    fill_queued: true,
  });
  assert.match(text, /^Sources:\n {2}new {9}document: docs\/faq\.md \(version 1\)$/m);
  assert.match(text, /Skipped:\n {2}system prompt: b: already a version of a/);
  assert.match(text, /General: name written/);
  assert.match(text, /reads them into the system knowledge now/);
  assert.match(connect.knowledgeRender({}), /No sources sent\.\nNothing changed/);
  const changed = connect.knowledgeRender({ change_queued: true, change_id: 4 });
  assert.match(changed, /Recorded as one change \(4\).*It starts no exploration; to explore the agent again, run qualiloop knowledge explore\.$/);
});

test('the MCP server reads and writes files only inside the workspace', () => {
  const root = temp();
  assert.equal(server.insideWorkspace('.env', root), path.join(root, '.env'));
  assert.throws(() => server.insideWorkspace('../outside/.env', root), /outside the workspace/);
  assert.throws(() => server.insideWorkspace(path.join(os.tmpdir(), 'x'), root), /outside the workspace/);
});

test('runs decide the exit code by the severity asked for', () => {
  const clean = { run_number: 1, name: 'a', status: 'completed', test_passed: true, minor_problems: 1 };
  const major = { run_number: 2, name: 'b', status: 'completed', test_passed: false };
  assert.equal(workflows.runsExitCode([clean], 'major'), 0);
  assert.equal(workflows.runsExitCode([clean], 'minor'), 1);
  assert.equal(workflows.runsExitCode([clean, major], 'major'), 1);
  assert.equal(workflows.runsExitCode([major], 'none'), 0);
});

test('mcp install writes each client its own format and keeps other servers', () => {
  const cwd = temp();
  const cursor = path.join(cwd, '.cursor', 'mcp.json');
  const results = install.install(['cursor', 'vscode', 'claude-code'], {
    scope: 'project',
    url: 'http://localhost:8000',
    cwd,
  });
  assert.deepEqual(results.map((item) => item.done), [true, true, true]);
  const written = JSON.parse(readFileSync(cursor, 'utf8'));
  assert.equal(written.mcpServers.qualiloop.args.at(-1), 'mcp');
  assert.equal(written.mcpServers.qualiloop.env.QUALILOOP_URL, 'http://localhost:8000');
  const vscode = JSON.parse(readFileSync(path.join(cwd, '.vscode', 'mcp.json'), 'utf8'));
  assert.equal(vscode.servers.qualiloop.type, 'stdio');
  const claude = JSON.parse(readFileSync(path.join(cwd, '.mcp.json'), 'utf8'));
  assert.ok(claude.mcpServers.qualiloop.command);

  writeFileSync(cursor, JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
  install.install(['cursor'], { scope: 'project', url: 'https://app.qualiloop.com', cwd });
  const again = JSON.parse(readFileSync(cursor, 'utf8'));
  assert.deepEqual(Object.keys(again.mcpServers).sort(), ['other', 'qualiloop']);
  assert.equal(again.mcpServers.qualiloop.env, undefined);
});

test('a bare mcp install targets Claude Desktop; coding agents use the CLI', () => {
  assert.deepEqual(install.DEFAULT_CLIENTS, ['claude-desktop']);
});

test('the published build carries no comments', () => {
  const dist = path.resolve(import.meta.dirname, '..', 'dist');
  for (const file of ['cli.js', 'api.js', 'catalog.js', 'workflows.js', path.join('mcp', 'server.js')]) {
    assert.doesNotMatch(readFileSync(path.join(dist, file), 'utf8'), /ADR-\d+|^\s*\/\*\*/m, file);
  }
});

test('the Codex section replaces only itself', () => {
  const section = install.codexSection({ command: 'node', args: ['cli.js', 'mcp'] });
  assert.match(section, /^\[mcp_servers\.qualiloop\]\ncommand = "node"\nargs = \["cli.js", "mcp"\]$/);
});

test('the bundled catalog describes every action for an agent', () => {
  const catalog = bundledCatalog();
  assert.ok(catalog.length >= 20);
  for (const action of catalog) {
    // A public package names no super-admin-only action.
    assert.equal(action.super_admin_only, false, action.name);
    assert.ok(action.description.length > 80, action.name);
    assert.equal(action.input_schema.type, 'object', action.name);
    assert.ok(action.cli.startsWith('qualiloop'), action.name);
  }
});

test('the MCP server asks before deleting, as the in-app assistant does', () => {
  const catalog = bundledCatalog();
  const byName = Object.fromEntries(catalog.map((action) => [action.name, action]));
  // The server's instructions start with the operator guide the assistant uses.
  assert.match(server.INSTRUCTIONS, /## Asking the user first/);
  assert.match(server.INSTRUCTIONS, /On this machine/);

  const remove = server.actionTool(byName.delete_test);
  assert.equal(remove.annotations.destructiveHint, true);
  assert.match(remove.description, /Are you sure you want to proceed\?/);
  const gate = server.actionTool(byName.update_release_gate);
  assert.equal(gate.annotations.destructiveHint, false);
  const run = server.actionTool(byName.run_suite);
  assert.equal(run.annotations.destructiveHint, false);
  assert.equal(run.description, byName.run_suite.description);
  const read = server.actionTool(byName.list_runs);
  assert.equal(read.annotations.readOnlyHint, true);
  assert.equal(read.description, byName.list_runs.description);
  // A server from before the rule: tools still build.
  const old = server.actionTool({ ...byName.delete_test, confirm: undefined });
  assert.equal(old.annotations.destructiveHint, false);
});

test('a wait says what the runs are doing', () => {
  const rows = [
    { run_number: 1, name: 'a', status: 'completed', status_label: 'Completed', finished: true },
    { run_number: 2, name: 'b', status: 'running', status_label: 'Running', finished: false },
    { run_number: 3, name: 'c', status: 'judging', status_label: 'Judging', finished: false },
  ];
  assert.equal(workflows.batchProgress(rows), '1 of 3 runs finished; 1 running, 1 judging');
});

test('a launch is compared with the previous runs, regressed tests by name', () => {
  const comparison = {
    counts: { fixed: 3, regressed: 1, still_failing: 5, still_passing: 0, new: 2, unfinished: 0 },
    problems: { major: { previous: 7, now: 4 }, minor: { previous: 1, now: 2 } },
    tests: [
      { test_id: 4, name: 'Refund', change: 'regressed', run_number: 24, previous_run_number: 12 },
      { test_id: 5, name: 'Cancel', change: 'fixed', run_number: 25, previous_run_number: 13 },
    ],
  };
  assert.equal(
    workflows.comparisonText(comparison, ' -p 1'),
    [
      'vs previous: 3 fixed, 1 regressed, 5 still failing, 2 new; major problems 7 -> 4, minor 1 -> 2',
      'Regressed (passed last time):',
      '  #24 Refund (was #12): qualiloop problems --run 24 -p 1',
    ].join('\n'),
  );
  // Only new tests: nothing ran before, so no problem counts to compare.
  const fresh = { counts: { new: 2 }, problems: { major: { previous: 0, now: 3 }, minor: { previous: 0, now: 0 } }, tests: [] };
  assert.equal(workflows.comparisonText(fresh), 'vs previous: 2 new');
});

test('a read while waiting is tried again after a blip, never after a refusal', async () => {
  const failing = (errors) => {
    let calls = 0;
    const read = async () => {
      calls += 1;
      if (calls <= errors.length) throw errors[calls - 1];
      return 'done';
    };
    return { read, calls: () => calls };
  };
  const unreachable = new ApiError('Could not reach QualiLoop: fetch failed', 0, 6);

  const blip = failing([unreachable, new ApiError('Bad gateway', 502, 6)]);
  assert.equal(await workflows.readPatiently(blip.read, 1), 'done');
  assert.equal(blip.calls(), 3);

  const down = failing(Array(10).fill(unreachable));
  await assert.rejects(workflows.readPatiently(down.read, 1), /Could not reach/);
  assert.equal(down.calls(), workflows.READ_TRIES);

  const refused = failing([new ApiError('Not found', 404, 4)]);
  await assert.rejects(workflows.readPatiently(refused.read, 1), /Not found/);
  assert.equal(refused.calls(), 1);
});

test('the printed MCP setup carries the address, per client', () => {
  const text = install.snippets('http://localhost:3001', ['claude-code', 'codex']);
  assert.match(text, /claude mcp add --scope user -e QUALILOOP_URL=http:\/\/localhost:3001 qualiloop -- /);
  assert.match(text, /QUALILOOP_URL = "http:\/\/localhost:3001"/);
  assert.doesNotMatch(text, /mcpServers/);
  assert.doesNotMatch(install.snippets('https://app.qualiloop.com', ['claude-code']), /-e QUALILOOP_URL/);
});
