import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../scripts/staging-admin-guard.mjs', import.meta.url));
const binding = (text) => ({name: 'ADMIN_TELEGRAM_IDS', type: 'plain_text', text});
const run = (bindings, expected) => spawnSync(process.execPath, [cli, ...(expected ? [expected] : [])], {
  input: JSON.stringify({success: true, result: {bindings}}),
  encoding: 'utf8',
});

test('the staging config preserves the dashboard allowlist rather than supplying a replacement', () => {
  const config = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  assert.equal(config.keep_vars, true);
  assert.equal(Object.hasOwn(config.vars, 'ADMIN_TELEGRAM_IDS'), false);
});

test('accepts a configured allowlist before deploy, then confirms it was preserved without exposing IDs', () => {
  const initial = run([binding('100001,100002')]);
  assert.equal(initial.status, 0, initial.stderr);
  const fingerprint = initial.stdout.trim();
  assert.match(fingerprint, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(initial.stdout + initial.stderr, /100001|100002/);
  const verified = run([binding('100001,100002')], fingerprint);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(verified.stdout, '');
});

test('blocks a deployment when the admin binding is missing, empty, malformed or ambiguous', () => {
  for (const bindings of [[], [binding('')], [binding('not-an-id')], [binding('100001'), binding('100002')]]) {
    const result = run(bindings);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /staging admin guard/i);
    assert.doesNotMatch(result.stderr, /100001|100002|not-an-id/);
  }
});

test('rejects a changed nonempty allowlist after deployment', () => {
  const initial = run([binding('100001')]);
  assert.equal(initial.status, 0, initial.stderr);
  const changed = run([binding('100002')], initial.stdout.trim());
  assert.equal(changed.status, 1);
  assert.equal(changed.stdout, '');
  assert.match(changed.stderr, /changed/i);
  assert.doesNotMatch(changed.stderr, /100001|100002/);
});
