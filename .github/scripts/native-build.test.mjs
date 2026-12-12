import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { buildPlan, checkFingerprint, releaseProjectId, verifyAll, verifyFingerprintResult } from './native-build.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const workflow = name => load(readFileSync(join(root, '.github/workflows', name), 'utf8'));
const native = workflow('manual-eas-build.yml');
const ci = workflow('app-ci.yml');
const submit = workflow('manual-eas-submit.yml');
const ota = workflow('manual-eas-update.yml');
const targets = Object.keys(JSON.parse(readFileSync(join(root, 'config/app-targets.json'), 'utf8')));

const validEas = {
  cli: { appVersionSource: 'remote' },
  build: {
    preview: { channel: 'preview', distribution: 'internal', autoIncrement: true },
    production: { channel: 'production', autoIncrement: true },
  },
};

function planFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'native-plan-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'config'));
  mkdirSync(join(dir, 'apps', 'fixture'), { recursive: true });
  writeFileSync(join(dir, 'config/app-targets.json'), '{"fixture":{}}');
  const writePackage = name => writeFileSync(join(dir, 'apps/fixture/package.json'), JSON.stringify({ name }));
  const writeEas = config => writeFileSync(join(dir, 'apps/fixture/eas.json'), JSON.stringify(config));
  writePackage('fixture');
  writeEas(validEas);
  return { dir, writePackage, writeEas };
}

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
  const { validate } = native.jobs;
  assert.equal(validate.environment, undefined);
  assert.deepEqual(validate.env ?? {}, {}, 'validate has no job-level environment');
  assert.deepEqual(validate.permissions ?? {}, {}, 'validate has no job-level permissions');
  assert.equal(validate.if, "github.event_name == 'workflow_dispatch'");
  assert.doesNotMatch(JSON.stringify(validate), /EXPO_TOKEN|secrets\.|\beas-cli\b|\bnpx\b/);
  const [guard, ...steps] = validate.steps;
  assert.equal(guard.name, 'Reject invalid live build requests');
  assert.deepEqual(steps.filter(step => step.run).map(step => step.run), [
    'npm ci --no-audit --ignore-scripts',
    'bash .github/scripts/native-build-offline.sh verify "$APP" "$PLATFORM" "$PROFILE" "$EXPECTED_FINGERPRINT"',
  ]);
  assert.deepEqual(validate.steps.filter(step => step.uses).map(step => step.uses.split('@')[0]), [
    'actions/checkout', 'actions/setup-node',
  ]);
  assert.ok(ci.jobs.quality.steps.some(step => step.run === 'bash .github/scripts/native-build-offline.sh verify-all'));
});

test('live build requests fail visibly when the ref, enable flag or fingerprint is missing', () => {
  const step = native.jobs.validate.steps[0];
  assert.deepEqual(step.env, {
    MODE: '${{ inputs.mode }}',
    RELEASE_ENABLED: '${{ vars.NATIVE_RELEASE_ENABLED }}',
    EXPECTED_FINGERPRINT: '${{ inputs.expected_fingerprint }}',
  });
  const invoke = overrides => spawnSync('bash', ['-euo', 'pipefail', '-c', step.run], {
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin', MODE: 'build', GITHUB_REF: 'refs/heads/main',
      RELEASE_ENABLED: 'true', EXPECTED_FINGERPRINT: 'a'.repeat(40), ...overrides,
    },
  });
  for (const [overrides, message] of [
    [{ GITHUB_REF: 'refs/heads/fixture' }, /from main/],
    [{ GITHUB_REF: 'refs/tags/fixture' }, /from main/],
    [{ MODE: 'BUILD', GITHUB_REF: 'refs/heads/fixture' }, /from main/],
    [{ RELEASE_ENABLED: '' }, /NATIVE_RELEASE_ENABLED=true/],
    [{ RELEASE_ENABLED: 'false' }, /NATIVE_RELEASE_ENABLED=true/],
    [{ EXPECTED_FINGERPRINT: '' }, /requires expected_fingerprint/],
    [{ MODE: 'BUILD', EXPECTED_FINGERPRINT: '' }, /requires expected_fingerprint/],
  ]) {
    const result = invoke(overrides);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
  assert.equal(invoke({}).status, 0);
  assert.equal(invoke({ MODE: 'dry-run', GITHUB_REF: 'refs/heads/fixture', RELEASE_ENABLED: '', EXPECTED_FINGERPRINT: '' }).status, 0);
});

test('shell and github-script steps pass expressions through data and actions are pinned', () => {
  for (const spec of [native, ci, submit, ota]) {
    for (const [id, job] of Object.entries(spec.jobs)) {
      const steps = job.steps ?? [];
      for (const step of steps) {
        assert.doesNotMatch(step.run ?? '', /\$\{\{/, id + ' run');
        assert.doesNotMatch(step.with?.script ?? '', /\$\{\{/, id + ' script');
      }
      for (const action of [job.uses, ...steps.map(step => step.uses)].filter(Boolean)) {
        assert.match(action, /@[0-9a-f]{40}$/i, id + ' uses');
      }
    }
  }
});

test('release and App CI jobs have no OIDC write access and build credentials stay off the job environment', () => {
  assert.deepEqual(native.jobs.build.env ?? {}, {}, 'credentials must be provided to the live step only');
  for (const spec of [native, ci, submit, ota]) {
    for (const [id, { permissions }] of [[spec.name, spec], ...Object.entries(spec.jobs)]) {
      assert.notEqual(permissions, 'write-all', id);
      assert.notEqual(permissions?.['id-token'], 'write', id);
    }
  }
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
  assert.equal((JSON.stringify(native).match(/\bsecrets\./g) ?? []).length, 1);
  assert.ok(build.steps.some(step => step.run === 'npm ci --no-audit --ignore-scripts' && step['working-directory'] === undefined));
  for (const { steps } of Object.values(native.jobs)) {
    const checkout = steps.find(step => step.uses?.startsWith('actions/checkout@'));
    assert.deepEqual(checkout.with, { ref: '${{ github.sha }}', 'persist-credentials': false });
  }
  const [command] = build.steps.filter(step => step.env?.EXPO_TOKEN);
  assert.equal(build.steps.filter(step => step.env?.EXPO_TOKEN).length, 1);
  assert.deepEqual(Object.keys(command.env).sort(), ['APP', 'EXPO_OWNER', 'EXPO_TOKEN', 'PLATFORM', 'PROFILE']);
  assert.equal(command.env.EXPO_TOKEN, '${{ secrets.EXPO_TOKEN }}');
  assert.match(command.run, /\.bin\/eas" build .*--platform/);
  assert.match(command.run, /--non-interactive/);
  assert.doesNotMatch(command.run, /--auto-submit|\beas\b.*\b(?:submit|update)\b/);
});

test('the build step keeps its token out of logs and a missing token prevents the CLI call', t => {
  const dir = mkdtempSync(join(tmpdir(), 'native-build-command-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, '.github/tools/eas/node_modules/.bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(dir, 'apps/fixture'), { recursive: true });
  writeFileSync(join(bin, 'eas'), '#!/bin/sh\nprintf "%s\\n" "fixture CLI called"\n', { mode: 0o700 });
  const token = 'token-fixture';
  const build = native.jobs.build.steps.find(step => step.env?.EXPO_TOKEN);
  for (const value of [token, '']) {
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', build.run], {
      cwd: dir, encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', GITHUB_WORKSPACE: dir, GITHUB_SHA: 'fixture', APP: 'fixture',
        PLATFORM: 'ios', PROFILE: 'preview', EXPO_TOKEN: value },
    });
    assert.ok(![result.stdout, result.stderr].join('\n').includes(token));
    if (value) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), 'fixture CLI called');
    } else {
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Configure EXPO_TOKEN/);
      assert.equal(result.stdout, '');
    }
  }
});

test('the build exports only the selected project UUID through GITHUB_ENV', t => {
  const dir = mkdtempSync(join(tmpdir(), 'native-build-project-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const step = native.jobs.build.steps.find(step => step.name === 'Bind the selected EAS project');
  assert.match(step.run, /node \.github\/scripts\/native-build\.mjs project-id "\$APP"/);
  const projects = { [targets[0]]: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', [targets[1]]: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' };
  const raw = JSON.stringify(projects);
  for (const app of Object.keys(projects)) {
    const GITHUB_ENV = join(dir, app);
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', step.run], {
      cwd: root, encoding: 'utf8',
      env: { PATH: dirname(process.execPath) + ':/usr/bin:/bin', APP: app, EAS_PROJECT_ID: raw, GITHUB_ENV },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(readFileSync(GITHUB_ENV, 'utf8'), `EXPO_PUBLIC_EAS_PROJECT_ID=${projects[app]}\n`);
  }
});

test('validation and builds have bounded timeouts and builds are serialized per app', () => {
  assert.equal(native.jobs.validate['timeout-minutes'], 10);
  assert.equal(native.jobs.build['timeout-minutes'], 60);
  assert.deepEqual(native.jobs.build.concurrency, { group: 'native-build-${{ inputs.app }}', 'cancel-in-progress': false });
});

test('the build installs the exact locked EAS CLI before the token is available', () => {
  const dir = '.github/tools/eas';
  const read = name => JSON.parse(readFileSync(join(root, dir, name), 'utf8'));
  assert.deepEqual(read('package.json').dependencies, { 'eas-cli': '27.9.0' });
  const lock = read('package-lock.json');
  assert.equal(lock.packages[''].dependencies['eas-cli'], '27.9.0');
  assert.equal(lock.packages['node_modules/eas-cli'].version, '27.9.0');
  const { steps } = native.jobs.build;
  const install = steps.find(step => step.name === 'Install locked EAS CLI without release credentials');
  assert.ok(install);
  assert.equal(install['working-directory'], dir);
  assert.deepEqual(install.env ?? {}, {});
  assert.equal(install.run.trim(), 'npm ci --no-audit --no-fund --ignore-scripts\nnpm ls eas-cli@27.9.0 --depth=0');
  const build = steps.find(step => step.env?.EXPO_TOKEN);
  assert.ok(steps.indexOf(install) < steps.indexOf(build));
  assert.ok(build.run.includes('$GITHUB_WORKSPACE/' + dir + '/node_modules/.bin/eas'));
});

test('App CI runs the checked actionlint binary before the offline verifier', () => {
  const steps = ci.jobs.quality.steps;
  const lint = steps.find(step => step.name === 'Lint GitHub workflows');
  assert.ok(lint, 'missing actionlint step');
  assert.equal(lint.if, undefined);
  assert.match(lint.run, /sha256sum --check --status/);
  assert.match(lint.run, /"\$lint_dir\/actionlint" -color/);
  assert.ok(steps.indexOf(lint) < steps.findIndex(step => step.run === 'bash .github/scripts/native-build-offline.sh verify-all'));
});

test('the offline launcher propagates a failing command in a pipeline', () => {
  const launcher = readFileSync(join(root, '.github/scripts/native-build-offline.sh'), 'utf8');
  assert.match(launcher, /^set -euo pipefail$/m);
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
  for (const [script, ...args] of [
    ['native-build.mjs', 'verify', 'ammu-sammu-admin', 'ios', 'preview'],
    ['native-submit.mjs', 'verify-submit-all'],
    ['native-ota.mjs', 'verify-update-all'],
    ['native-ota.mjs', 'verify-update', 'ammu-sammu-admin', 'ios', 'preview', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'],
  ]) {
    const result = execFileSync('bash', ['.github/scripts/native-build-offline.sh', ...args], {
      cwd: root, encoding: 'utf8',
      env: { PATH: dir + ':/usr/bin:/bin', HOME: dir, EXPO_TOKEN: 'fixture', GIT_DIR: dir },
    });
    assert.deepEqual(result.trim().split('\n'), ['.github/scripts/' + script, ...args]);
  }
});

test('the plan validates selections, committed channels, and remote versioning', t => {
  for (const app of targets) {
    assert.deepEqual(buildPlan(root, app, 'all', 'preview').platforms, ['android', 'ios']);
    assert.deepEqual(buildPlan(root, app, 'ios', 'production').platforms, ['ios']);
  }
  assert.throws(() => buildPlan(root, '../invalid', 'ios', 'preview'), /app target/);
  assert.throws(() => buildPlan(root, targets[0], 'web', 'preview'), /platform/);
  assert.throws(() => buildPlan(root, targets[0], 'ios', 'development'), /profile/);

  const { dir, writeEas } = planFixture(t);
  writeEas({ build: {} });
  assert.throws(() => buildPlan(dir, 'fixture', 'ios', 'production'), /matching channel/);
  writeEas({ build: { production: { channel: 'production', autoIncrement: true } } });
  assert.throws(() => buildPlan(dir, 'fixture', 'ios', 'production'), /remote versioning/);
});

test('build plans reject a mismatched package name and swapped distributions', t => {
  const { dir, writeEas, writePackage } = planFixture(t);
  writePackage('different-workspace');
  assert.throws(() => buildPlan(dir, 'fixture', 'ios', 'preview'), /workspace name does not match/);
  writePackage('fixture');
  for (const [profile, distribution] of [['preview', 'store'], ['production', 'internal']]) {
    writeEas({ ...validEas, build: { ...validEas.build, [profile]: { ...validEas.build[profile], distribution } } });
    assert.throws(() => buildPlan(dir, 'fixture', 'ios', profile), /Unexpected EAS build distribution/);
  }
});

test('verify-all checks both profiles before inspecting a platform fingerprint', async t => {
  const { dir, writeEas } = planFixture(t);
  for (const profile of ['preview', 'production']) {
    const build = { ...validEas.build };
    delete build[profile];
    writeEas({ ...validEas, build });
    await assert.rejects(verifyAll(dir, async () => assert.fail('must reject before fingerprinting')), /matching channel/);
  }
  writeEas(validEas);
  const inspected = [];
  await verifyAll(dir, async plan => inspected.push(plan.platform));
  assert.deepEqual(inspected, ['all', 'android', 'ios']);
});

test('fingerprint verification requires a resolved Expo config source', () => {
  const hash = 'a'.repeat(40);
  for (const source of [{ type: 'file', id: 'expoConfig' }, { type: 'contents', id: 'packageJson:scripts' }]) {
    assert.throws(() => verifyFingerprintResult({ hash, sources: [source] }, hash), /did not resolve the app configuration/);
  }
  assert.equal(verifyFingerprintResult({ hash, sources: [{ type: 'contents', id: 'expoConfig' }] }, hash), hash);
});

test('a fingerprint mismatch refuses the request before the cloud job can begin', () => {
  const actual = 'a'.repeat(40);
  assert.doesNotThrow(() => checkFingerprint(actual));
  assert.doesNotThrow(() => checkFingerprint(actual, actual));
  assert.throws(() => checkFingerprint(actual, 'b'.repeat(40)), /Native fingerprint differs/);
  assert.throws(() => checkFingerprint(actual, actual.slice(0, -1) + 'b'), /Native fingerprint differs/);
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
