import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { createEasInvoker, describeEasFailure, submitPlan, submitRelease } from './native-submit.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const readJson = path => JSON.parse(readFileSync(join(root, path), 'utf8'));
const workflow = name => load(readFileSync(join(root, '.github/workflows', name), 'utf8'));
const workflowSubmit = workflow('manual-eas-submit.yml');
const targets = Object.keys(readJson('config/app-targets.json'));
const buildId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const otherId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const projectId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const ancestor = 'a'.repeat(40);
const onMain = sha => sha === ancestor;

function releaseFixture(t, app = targets[0], platform = 'ios') {
  const plan = submitPlan(root, app, platform, buildId, ancestor);
  const appDir = mkdtempSync(join(tmpdir(), 'native-submit-build-'));
  t.after(() => rmSync(appDir, { recursive: true, force: true }));
  const original = readFileSync(join(plan.appDir, 'eas.json'), 'utf8');
  plan.appDir = appDir;
  writeFileSync(join(appDir, 'eas.json'), original);
  const env = {
    EXPO_TOKEN: 'fixture-token',
    EAS_PROJECT_ID: JSON.stringify({ [app]: projectId }),
    ...(platform === 'ios' ? { ASC_APP_IDS: JSON.stringify({ [app]: '111' }) } : {}),
  };
  const build = {
    id: buildId, app: { id: projectId }, platform: platform.toUpperCase(), appIdentifier: plan.identifier,
    status: 'FINISHED', buildProfile: 'production', distribution: 'STORE', isForIosSimulator: false,
    gitCommitHash: ancestor,
  };
  return { plan, env, build, original };
}

test('only an approved main dispatch can start the internal submission job', () => {
  assert.deepEqual(Object.keys(workflowSubmit.on), ['workflow_dispatch']);
  const { mode, platform, app, build_id, release_commit, ...other } = workflowSubmit.on.workflow_dispatch.inputs;
  assert.deepEqual(other, {});
  assert.equal(mode.default, 'dry-run');
  assert.deepEqual(mode.options, ['dry-run', 'submit']);
  assert.deepEqual(platform.options, ['android', 'ios']);
  assert.deepEqual(app.options, targets);
  assert.equal(build_id.required, true);
  assert.equal(release_commit.required, true);
  assert.deepEqual(workflowSubmit.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(workflowSubmit.jobs), ['validate', 'submit']);
  const { validate, submit } = workflowSubmit.jobs;
  assert.equal(validate.if, "github.event_name == 'workflow_dispatch'");
  assert.equal(validate.environment, undefined);
  assert.deepEqual(validate.permissions ?? {}, {});
  assert.deepEqual(validate.env ?? {}, {});
  assert.doesNotMatch(JSON.stringify(validate), /secrets\.|EXPO_TOKEN|\beas-cli\b/);
  assert.deepEqual(validate.steps.filter(step => step.run).slice(1).map(step => step.run), [
    'bash .github/scripts/native-build-offline.sh verify-submit "$APP" "$PLATFORM" "$BUILD_ID" "$RELEASE_COMMIT"',
  ]);
  assert.deepEqual(submit.if.split(' && '), [
    "github.event_name == 'workflow_dispatch'",
    "github.ref == 'refs/heads/main'",
    "inputs.mode == 'submit'",
    "vars.NATIVE_RELEASE_ENABLED == 'true'",
  ]);
  assert.equal(submit.needs, 'validate');
  assert.equal(submit.environment, 'release');
  assert.equal(submit['timeout-minutes'], 60);
  assert.deepEqual(submit.concurrency, { group: 'native-submit-${{ inputs.app }}-${{ inputs.platform }}', 'cancel-in-progress': false });
  assert.deepEqual(submit.env ?? {}, {});
  for (const [job, checkoutExtras] of [[validate, {}], [submit, { 'fetch-depth': 0 }]]) {
    const checkout = job.steps.find(step => step.uses?.startsWith('actions/checkout@'));
    assert.deepEqual(checkout.with, { ref: '${{ github.sha }}', 'persist-credentials': false, ...checkoutExtras });
  }
  assert.equal((JSON.stringify(workflowSubmit).match(/\bsecrets\./g) ?? []).length, 1);
  const [command] = submit.steps.filter(step => step.env?.EXPO_TOKEN);
  assert.equal(submit.steps.filter(step => step.env?.EXPO_TOKEN).length, 1);
  assert.equal(command.env.EXPO_TOKEN, '${{ secrets.EXPO_TOKEN }}');
  assert.deepEqual(Object.keys(command.env).sort(), [
    'APP', 'ASC_APP_IDS', 'BUILD_ID', 'EAS_PROJECT_ID', 'EXPO_OWNER', 'EXPO_TOKEN', 'NATIVE_RELEASE_ENABLED', 'PLATFORM', 'RELEASE_COMMIT',
  ]);
  assert.equal(command.run, 'node .github/scripts/native-submit.mjs submit "$APP" "$PLATFORM" "$BUILD_ID" "$RELEASE_COMMIT"');
  const rootInstall = submit.steps.find(step => step.run === 'npm ci --no-audit --ignore-scripts');
  const tools = submit.steps.find(step => step['working-directory'] === '.github/tools/eas');
  assert.ok(rootInstall);
  assert.equal(tools.run.trim(), 'npm ci --no-audit --no-fund --ignore-scripts\nnpm ls eas-cli@27.9.0 --depth=0');
  assert.deepEqual(tools.env ?? {}, {});
  assert.ok(submit.steps.indexOf(tools) < submit.steps.indexOf(command));
  assert.ok(workflow('app-ci.yml').jobs.quality.steps.some(step => step.run === 'bash .github/scripts/native-build-offline.sh verify-submit-all'));
});

test('a misconfigured live submit request fails instead of silently skipping', () => {
  const { run } = workflowSubmit.jobs.validate.steps[0];
  const invoke = overrides => spawnSync('bash', ['-euo', 'pipefail', '-c', run], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', MODE: 'submit', GITHUB_REF: 'refs/heads/main', RELEASE_ENABLED: 'true', ...overrides },
  });
  for (const [env, message] of [
    [{ GITHUB_REF: 'refs/heads/fixture' }, /from main/],
    [{ MODE: 'SUBMIT', GITHUB_REF: 'refs/tags/fixture' }, /from main/],
    [{ RELEASE_ENABLED: '' }, /NATIVE_RELEASE_ENABLED=true/],
  ]) {
    const result = invoke(env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
  assert.equal(invoke({}).status, 0);
  assert.equal(invoke({ MODE: 'dry-run', GITHUB_REF: 'refs/heads/fixture', RELEASE_ENABLED: '' }).status, 0);
});

test('submit plans require one platform, an explicit build ID and exact internal destinations', t => {
  for (const app of targets) {
    for (const platform of ['android', 'ios']) {
      const plan = submitPlan(root, app, platform, buildId.toUpperCase(), ancestor.toUpperCase());
      assert.equal(plan.buildId, buildId);
      assert.equal(plan.platform, platform);
      assert.equal(plan.releaseCommit, ancestor);
    }
  }
  assert.throws(() => submitPlan(root, targets[0], 'all', buildId, ancestor), /one submit platform/);
  assert.throws(() => submitPlan(root, targets[0], 'ios', '--latest', ancestor), /exact EAS build UUID/);
  assert.throws(() => submitPlan(root, 'unknown', 'ios', buildId, ancestor), /Unknown app/);
  assert.throws(() => submitPlan(root, targets[0], 'ios', buildId, 'fixture'), /full EAS build source SHA/);
  const temp = mkdtempSync(join(tmpdir(), 'native-submit-profile-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const appDir = join(temp, 'apps', 'fixture');
  mkdirSync(appDir, { recursive: true });
  mkdirSync(join(temp, 'config'));
  writeFileSync(join(temp, 'config/app-targets.json'), '{"fixture":{"identifier":"test.example.fixture"}}');
  writeFileSync(join(appDir, 'package.json'), '{"name":"fixture"}');
  const eas = readJson('apps/' + targets[0] + '/eas.json');
  for (const mutation of [
    { android: { track: 'production', releaseStatus: 'completed' } },
    { android: { track: 'beta', releaseStatus: 'completed' } },
    { extends: 'production' },
    { ios: { groups: ['fixture'] } },
  ]) {
    eas.submit['internal-testing'] = { android: { track: 'internal', releaseStatus: 'completed' }, ios: {}, ...mutation };
    writeFileSync(join(appDir, 'eas.json'), JSON.stringify(eas));
    assert.throws(() => submitPlan(temp, 'fixture', 'android', buildId, ancestor), /Expected the internal-testing profile/);
  }
});

test('the exact store build is looked up before internal submission on either platform', t => {
  for (const [app, platform] of [[targets[0], 'ios'], [targets[1], 'android']]) {
    const { plan, env, build, original } = releaseFixture(t, app, platform);
    const calls = [];
    submitRelease(root, plan, env, (args, options) => {
      calls.push(args);
      assert.equal(options.cwd, plan.appDir);
      assert.equal(options.env.EXPO_PUBLIC_EAS_PROJECT_ID, projectId);
      const staged = JSON.parse(readFileSync(join(options.cwd, 'eas.json'), 'utf8'));
      const ios = staged.submit['internal-testing'].ios;
      assert.deepEqual(ios, platform === 'ios' && args[0] === 'submit' ? { ascAppId: '111' } : {});
      return { status: 0, stdout: JSON.stringify(build) };
    }, onMain);
    const command = ['submit', '--id', buildId, '--platform', platform, '--profile', 'internal-testing', '--non-interactive', '--wait'];
    if (platform === 'ios') command.push('--no-auto-testflight-setup');
    assert.deepEqual(calls, [['build:view', buildId, '--json'], command]);
    assert.equal(readFileSync(join(plan.appDir, 'eas.json'), 'utf8'), original);
  }
});

test('wrong project, app, platform or unfinished store builds never reach submission', t => {
  const { plan, env, build } = releaseFixture(t);
  for (const [change, message] of [
    [{ id: otherId }, /does not belong/],
    [{ app: { id: otherId } }, /does not belong/],
    [{ platform: 'ANDROID' }, /identifier and platform/],
    [{ appIdentifier: 'test.example.other' }, /identifier and platform/],
    [{ status: 'IN_PROGRESS' }, /finished production-profile/],
    [{ buildProfile: 'preview' }, /finished production-profile/],
    [{ distribution: 'INTERNAL' }, /finished production-profile/],
    [{ isForIosSimulator: true }, /finished production-profile/],
    [{ gitCommitHash: undefined }, /ancestor of the approved main commit/],
    [{ gitCommitHash: 'b'.repeat(40) }, /ancestor of the approved main commit/],
  ]) {
    const calls = [];
    assert.throws(() => submitRelease(root, plan, env, args => {
      calls.push(args);
      return { status: 0, stdout: JSON.stringify({ ...build, ...change }) };
    }, onMain), message);
    assert.deepEqual(calls, [['build:view', buildId, '--json']]);
  }
});

test('setup, lookup and submission failures are explicit and upstream output stays private', t => {
  const { plan, env, build, original } = releaseFixture(t);
  const unexpected = () => assert.fail('CLI should not be invoked');
  assert.throws(() => submitRelease(root, plan, { ...env, EXPO_TOKEN: '' }, unexpected), /Configure EXPO_TOKEN/);
  assert.throws(() => submitRelease(root, plan, { ...env, ASC_APP_IDS: '{}' }, unexpected), /ASC_APP_IDS must contain/);
  assert.throws(() => submitRelease(root, plan, { ...env, ASC_APP_IDS: JSON.stringify({ [plan.app]: 'fixture' }) }, unexpected), /string of digits/);
  assert.throws(() => submitRelease(root, plan, { ...env, ASC_APP_IDS: JSON.stringify({ [targets[0]]: '111', [targets[1]]: '111' }) }, unexpected), /separate App Store Connect app ID/);
  for (const [result, expected] of [
    [{ status: 1, stderr: env.EXPO_TOKEN }, /^EAS build lookup failed\./],
    [{ status: 0, stdout: env.EXPO_TOKEN }, /^EAS build lookup did not return valid JSON\./],
  ]) {
    assert.throws(() => submitRelease(root, plan, env, () => result, onMain), error =>
      expected.test(error.message) && !error.message.includes(env.EXPO_TOKEN));
  }
  assert.throws(() => submitRelease(root, plan, env, args => args[0] === 'build:view'
    ? { status: 0, stdout: JSON.stringify(build) }
    : { status: 1, stderr: env.EXPO_TOKEN }, onMain), error =>
    /submission did not finish/.test(error.message) && !error.message.includes(env.EXPO_TOKEN));
  assert.equal(readFileSync(join(plan.appDir, 'eas.json'), 'utf8'), original);
});

test('EAS failure details redact raw and encoded tokens and URLs and keep at most 400 characters', () => {
  const token = 'fixture+/token?';
  const reason = '(exit 1) ';
  const knownTail = 'provider detail';
  const reply = describeEasFailure({ status: 1, stderr:
    `old output ${'a'.repeat(420)}\n${token}\n${encodeURIComponent(token)} https://fixture.example.test/private ${knownTail}` }, token);
  assert.ok(reply.startsWith(reason));
  assert.ok(!reply.includes('old output'));
  assert.equal(reply.slice(reason.length).length, 400);
  assert.ok(reply.endsWith(`[redacted] [redacted] [URL] ${knownTail}`));
});

test('the pinned EAS invoker captures output and sets command-specific limits', t => {
  const result = { status: 0 };
  const spawn = t.mock.method(childProcess, 'spawnSync', () => result);
  syncBuiltinESMExports();
  try {
    const invoke = createEasInvoker(root);
    for (const [command, timeout] of [['build:view', 60_000], ['submit', 50 * 60_000], ['update', 50 * 60_000]]) {
      const args = [command, 'fixture'];
      const options = { cwd: root, encoding: 'utf8', maxBuffer: 1, timeout: 1, stdio: 'inherit' };
      assert.equal(invoke(args, options), result);
      assert.deepEqual(spawn.mock.calls.at(-1).arguments, [join(root, '.github/tools/eas/node_modules/.bin/eas'), args, {
        cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024, timeout, killSignal: 'SIGKILL',
      }]);
    }
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});

function cliFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'native-submit-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = targets[0];
  for (const file of ['.github/scripts/native-build.mjs', '.github/scripts/native-submit.mjs',
    'config/app-targets.json', `apps/${app}/eas.json`, `apps/${app}/package.json`]) {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, readFileSync(join(root, file)));
  }
  const fakeCli = join(dir, '.github/tools/eas/node_modules/.bin/eas');
  mkdirSync(dirname(fakeCli), { recursive: true });
  writeFileSync(fakeCli, `#!/bin/sh
set -eu
printf '%s\n' "$1" >> "$CALLS"
if [ "$1" = 'build:view' ]; then
  cat "$BUILD_FIXTURE"
  printf '%s\n' "$EXPO_TOKEN" >&2
else
  printf '%s\n' "$EXPO_TOKEN"
  printf '%s\n' "fixture provider reply: $EXPO_TOKEN" >&2
  [ "$FIXTURE_SUBMIT_OK" = 'true' ]
fi
`, { mode: 0o700 });
  const safeEnv = { PATH: process.env.PATH, HOME: dir, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: dir, env: safeEnv, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '--quiet', '--initial-branch=main', '--template=');
  const commit = label => {
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', label);
    return git('rev-parse', 'HEAD');
  };
  const previous = commit('base');
  git('switch', '--quiet', '-c', 'fixture');
  const offMain = commit('feature');
  git('switch', '--quiet', 'main');
  const main = commit('main');
  const lookup = join(dir, 'build.json');
  const calls = join(dir, 'calls.log');
  const token = 'fixture-token';
  const { build } = releaseFixture(t, app, 'android');
  function invoke(overrides = {}, returnedCommit = previous) {
    writeFileSync(lookup, JSON.stringify({ ...build, gitCommitHash: returnedCommit }));
    writeFileSync(calls, '');
    const result = spawnSync(process.execPath, ['.github/scripts/native-submit.mjs', 'submit', app, 'android', buildId, previous], {
      cwd: dir, encoding: 'utf8',
      env: { ...safeEnv, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: main,
        NATIVE_RELEASE_ENABLED: 'true', EXPO_TOKEN: token, EAS_PROJECT_ID: JSON.stringify({ [app]: projectId }),
        CALLS: calls, BUILD_FIXTURE: lookup, FIXTURE_SUBMIT_OK: 'true', ...overrides },
    });
    return { ...result, calls: readFileSync(calls, 'utf8') };
  }
  return { invoke, token, offMain, main };
}

test('the submit entry point refuses each invalid live gate before running the CLI', t => {
  const { invoke } = cliFixture(t);
  for (const invalid of [{ GITHUB_EVENT_NAME: 'push' }, { GITHUB_REF: 'refs/heads/fixture' }, { NATIVE_RELEASE_ENABLED: 'false' }]) {
    const result = invoke(invalid);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Live submission requires/);
    assert.equal(result.calls, '');
  }
});

test('the real submit entry point requires main ancestry and bounds diagnostics without exposing the token', t => {
  const { invoke, token, offMain, main } = cliFixture(t);
  const unmerged = invoke({}, offMain);
  assert.equal(unmerged.status, 1);
  assert.match(unmerged.stderr, /ancestor of the approved main commit/);
  assert.equal(unmerged.calls, 'build:view\n');
  const differentBuild = invoke({}, main);
  assert.equal(differentBuild.status, 1);
  assert.match(differentBuild.stderr, /differs from the supplied release commit/);
  assert.equal(differentBuild.calls, 'build:view\n');
  for (const ok of [true, false]) {
    const result = invoke({ FIXTURE_SUBMIT_OK: String(ok) });
    assert.equal(result.status, ok ? 0 : 1);
    assert.equal(result.calls, 'build:view\nsubmit\n');
    assert.ok(![result.stdout, result.stderr].join('\n').includes(token));
    if (!ok) assert.match(result.stderr, /exit 1.*fixture provider reply: \[redacted\]/);
  }
});
