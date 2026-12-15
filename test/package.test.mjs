// The npm package ships only the built CLI and its public documents. Run against the build: npm test.

import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '..');

// Every file the package may ship. A file that is not listed fails the test, so a
// new kind of file reaches npm only after it is added here on purpose.
const ALLOWED = [
  /^package\.json$/,
  /^README\.md$/,
  /^CHANGELOG\.md$/,
  /^LICENSE$/,
  /^dist\/catalog\.json$/,
  /^dist\/(mcp\/)?[a-z][a-z0-9-]*\.js$/,
];

test('the package ships no file outside the allow list', () => {
  // --ignore-scripts: npm test has just built dist, so prepack need not build again.
  const raw = execSync('npm pack --dry-run --json --ignore-scripts', {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const files = JSON.parse(raw)[0].files.map((file) => file.path.replaceAll('\\', '/'));
  assert.ok(files.includes('dist/cli.js'), 'dist/cli.js is missing: build first');
  assert.ok(files.includes('LICENSE'), 'LICENSE is missing');
  const unexpected = files.filter((file) => !ALLOWED.some((pattern) => pattern.test(file)));
  assert.deepEqual(unexpected, [], `files outside the allow list: ${unexpected.join(', ')}`);
});
