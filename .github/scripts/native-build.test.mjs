import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { buildPlan, checkFingerprint, releaseProjectId } from './native-build.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const workflow = name => load(readFileSync(join(root, '.github/workflows', name), 'utf8'));
const native = workflow('manual-eas-build.yml');
const targets = Object.keys(JSON.parse(readFileSync(join(root, 'config/app-targets.json'), 'utf8')));

test('native builds are manual-only and the default dispatch mode is dry-run', () => {
  assert.deepEqual(Object.keys(native.on), ['workflow_dispatch']);
  const { app, platform, profile, mode } = native.on.workflow_dispatch.inputs;
  assert.deepEqual(app.options, targets);
  assert.deepEqual(platform.options, ['all', 'android', 'ios']);
  assert.deepEqual(profile.options, ['preview', 'production']);
  assert.deepEqual(mode.options, ['dry-run', 'build']);
  assert.equal(mode.default, 'dry-run');
  assert.deepEqual(native.permissions, { contents: 'read' });
});

test('the offline job is the only dry-run path and has no EAS access', () => {
  assert.deepEqual(Object.keys(native.jobs), ['validate', 'build']);
  const { validate, build } = native.jobs;
  assert.equal(validate.environment, undefined);
  assert.equal(validate.if, "github.event_name == 'workflow_dispatch'");
  assert.doesNotMatch(JSON.stringify(validate), /EXPO_TOKEN|secrets\.|\beas-cli\b|\bnpx\b/);
  assert.deepEqual(validate.steps.filter(step => step.run).map(step => step.run), [
    'npm ci --no-audit --ignore-scripts',
    'bash .github/scripts/native-build-offline.sh verify "$APP" "$PLATFORM" "$PROFILE" "$EXPECTED_FINGERPRINT"',
  ]);
  assert.deepEqual(validate.steps.filter(step => step.uses).map(step => step.uses.split('@')[0]), [
    'actions/checkout', 'actions/setup-node',
  ]);
  const ci = workflow('app-ci.yml');
  assert.ok(ci.jobs.quality.steps.some(step => step.run === 'bash .github/scripts/native-build-offline.sh verify-all'));
});

test('the cloud command requires an explicit main dispatch, a successful validation and release protection', () => {
  const { build } = native.jobs;
  assert.equal(build.needs, 'validate');
  assert.deepEqual(build.if.split(' && '), [
    "github.event_name == 'workflow_dispatch'",
    "github.ref == 'refs/heads/main'",
    "inputs.mode == 'build'",
    "vars.NATIVE_RELEASE_ENABLED == 'true'",
  ]);
  assert.equal(build.environment, 'release');
  for (const { steps } of Object.values(native.jobs)) {
    const checkout = steps.find(step => step.uses?.startsWith('actions/checkout@'));
    assert.deepEqual(checkout.with, { ref: '${{ github.sha }}', 'persist-credentials': false });
  }
  const [command] = build.steps.filter(step => step.env?.EXPO_TOKEN);
  assert.equal(build.steps.filter(step => step.env?.EXPO_TOKEN).length, 1);
  assert.equal(command.env.EXPO_TOKEN, '${{ secrets.EXPO_TOKEN }}');
  assert.match(command.run, /\.bin\/eas" build .*--platform/);
  assert.match(command.run, /--non-interactive/);
  assert.doesNotMatch(command.run, /--auto-submit|\beas\b.*\b(?:submit|update)\b/);
});

test('the dry-run launcher isolates networking and drops inherited credentials and Git overrides', t => {
  const dir = mkdtempSync(join(tmpdir(), 'native-build-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const executable = (name, code) => writeFileSync(join(dir, name), '#!/bin/sh\nset -eu\n' + code, { mode: 0o700 });
  executable('sudo', `
[ "$1" = 'unshare' ]
[ "$2" = '--net' ]
[ "$3" = '--' ]
[ "$4" = 'runuser' ]
[ "$5" = '-u' ]
[ "$7" = '--' ]
shift 7
exec "$@"
`);
  executable('node', `
if env | grep -Eq '^(EXPO_TOKEN|GIT_DIR)='; then exit 1; fi
[ "$EXPO_OFFLINE" = 1 ]
[ "$EXPO_NO_TELEMETRY" = 1 ]
[ "$EXPO_NO_DOTENV" = 1 ]
printf '%s\\n' "$@"
`);
  const result = execFileSync('bash', ['.github/scripts/native-build-offline.sh', 'verify', 'ammu-sammu-admin', 'ios', 'preview'], {
    cwd: root, encoding: 'utf8',
    env: { PATH: dir + ':/usr/bin:/bin', HOME: dir, EXPO_TOKEN: 'fixture', GIT_DIR: dir },
  });
  assert.deepEqual(result.trim().split('\n'), [
    '.github/scripts/native-build.mjs', 'verify', 'ammu-sammu-admin', 'ios', 'preview',
  ]);
});

test('the plan validates selections, committed channels, and remote versioning', t => {
  for (const app of targets) {
    assert.deepEqual(buildPlan(root, app, 'all', 'preview').platforms, ['android', 'ios']);
    assert.deepEqual(buildPlan(root, app, 'ios', 'production').platforms, ['ios']);
  }
  assert.throws(() => buildPlan(root, '../invalid', 'ios', 'preview'), /app target/);
  assert.throws(() => buildPlan(root, targets[0], 'web', 'preview'), /platform/);
  assert.throws(() => buildPlan(root, targets[0], 'ios', 'development'), /profile/);

  const dir = mkdtempSync(join(tmpdir(), 'native-plan-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'config'));
  mkdirSync(join(dir, 'apps', 'fixture'), { recursive: true });
  writeFileSync(join(dir, 'config/app-targets.json'), '{"fixture":{}}');
  writeFileSync(join(dir, 'apps/fixture/package.json'), '{"name":"fixture"}');
  const writeEas = config => writeFileSync(join(dir, 'apps/fixture/eas.json'), JSON.stringify(config));
  writeEas({ build: {} });
  assert.throws(() => buildPlan(dir, 'fixture', 'ios', 'production'), /matching channel/);
  writeEas({ build: { production: { channel: 'production', autoIncrement: true } } });
  assert.throws(() => buildPlan(dir, 'fixture', 'ios', 'production'), /remote versioning/);
});

test('a fingerprint mismatch refuses the request before the cloud job can begin', () => {
  const actual = 'a'.repeat(40);
  assert.doesNotThrow(() => checkFingerprint(actual));
  assert.doesNotThrow(() => checkFingerprint(actual, actual));
  assert.throws(() => checkFingerprint(actual, 'b'.repeat(40)), /Native fingerprint differs/);
  assert.throws(() => checkFingerprint(actual, 'fixture'), /same app and platform/);
  assert.throws(() => checkFingerprint('fixture'), /did not produce/);
});

test('release project mapping fails closed for missing, invalid, or reused IDs', () => {
  const first = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const second = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const projects = { [targets[0]]: first, [targets[1]]: second };
  assert.equal(releaseProjectId(root, targets[0], JSON.stringify(projects)), first);
  assert.equal(releaseProjectId(root, targets[1], JSON.stringify(projects)), second);
  assert.throws(() => releaseProjectId(root, targets[2], JSON.stringify(projects)), /selected app/);
  assert.throws(() => releaseProjectId(root, targets[0], first), /JSON object/);
  assert.throws(() => releaseProjectId(root, targets[0], JSON.stringify({ [targets[0]]: 'fixture' })), /UUID/);
  assert.throws(() => releaseProjectId(root, targets[0], JSON.stringify({ ...projects, [targets[1]]: first.toUpperCase() })), /separate/);
});
