import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { submitPlan, submitRelease } from './native-submit.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const readJson = path => JSON.parse(readFileSync(join(root, path), 'utf8'));
const workflow = name => load(readFileSync(join(root, '.github/workflows', name), 'utf8'));
const workflowSubmit = workflow('manual-eas-submit.yml');
const targets = Object.keys(readJson('config/app-targets.json'));
const buildId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const otherId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const projectId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

function releaseFixture(t, app = targets[0], platform = 'ios') {
  const plan = submitPlan(root, app, platform, buildId);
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
  };
  return { plan, env, build, original };
}

test('only an approved main dispatch can start the internal submission job', () => {
  assert.deepEqual(Object.keys(workflowSubmit.on), ['workflow_dispatch']);
  const { mode, platform, app, build_id, ...other } = workflowSubmit.on.workflow_dispatch.inputs;
  assert.deepEqual(other, {});
  assert.equal(mode.default, 'dry-run');
  assert.deepEqual(mode.options, ['dry-run', 'submit']);
  assert.deepEqual(platform.options, ['android', 'ios']);
  assert.deepEqual(app.options, targets);
  assert.equal(build_id.required, true);
  assert.deepEqual(workflowSubmit.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(workflowSubmit.jobs), ['validate', 'submit']);
  const { validate, submit } = workflowSubmit.jobs;
  assert.equal(validate.if, "github.event_name == 'workflow_dispatch'");
  assert.equal(validate.environment, undefined);
  assert.deepEqual(validate.permissions ?? {}, {});
  assert.deepEqual(validate.env ?? {}, {});
  assert.doesNotMatch(JSON.stringify(validate), /secrets\.|EXPO_TOKEN|\beas-cli\b/);
  assert.deepEqual(validate.steps.filter(step => step.run).slice(1).map(step => step.run), [
    'bash .github/scripts/native-build-offline.sh verify-submit "$APP" "$PLATFORM" "$BUILD_ID"',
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
  for (const job of [validate, submit]) {
    const checkout = job.steps.find(step => step.uses?.startsWith('actions/checkout@'));
    assert.deepEqual(checkout.with, { ref: '${{ github.sha }}', 'persist-credentials': false });
  }
  const [command] = submit.steps.filter(step => step.env?.EXPO_TOKEN);
  assert.equal(submit.steps.filter(step => step.env?.EXPO_TOKEN).length, 1);
  assert.equal(command.env.EXPO_TOKEN, '${{ secrets.EXPO_TOKEN }}');
  assert.equal(command.run, 'node .github/scripts/native-submit.mjs submit "$APP" "$PLATFORM" "$BUILD_ID"');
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
      const plan = submitPlan(root, app, platform, buildId.toUpperCase());
      assert.equal(plan.buildId, buildId);
      assert.equal(plan.platform, platform);
    }
  }
  assert.throws(() => submitPlan(root, targets[0], 'all', buildId), /one submit platform/);
  assert.throws(() => submitPlan(root, targets[0], 'ios', '--latest'), /exact EAS build UUID/);
  assert.throws(() => submitPlan(root, 'unknown', 'ios', buildId), /Unknown app/);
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
    assert.throws(() => submitPlan(temp, 'fixture', 'android', buildId), /Expected the internal-testing profile/);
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
    });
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
  ]) {
    const calls = [];
    assert.throws(() => submitRelease(root, plan, env, args => {
      calls.push(args);
      return { status: 0, stdout: JSON.stringify({ ...build, ...change }) };
    }), message);
    assert.deepEqual(calls, [['build:view', buildId, '--json']]);
  }
});

test('setup, lookup and submission failures are explicit and upstream output stays private', t => {
  const { plan, env, build, original } = releaseFixture(t);
  const unexpected = () => assert.fail('CLI should not be invoked');
  assert.throws(() => submitRelease(root, plan, { ...env, EXPO_TOKEN: '' }, unexpected), /Configure EXPO_TOKEN/);
  assert.throws(() => submitRelease(root, plan, { ...env, ASC_APP_IDS: '{}' }, unexpected), /ASC_APP_IDS must contain/);
  assert.throws(() => submitRelease(root, plan, { ...env, ASC_APP_IDS: JSON.stringify({ [plan.app]: 'fixture' }) }, unexpected), /string of digits/);
  for (const [result, expected] of [
    [{ status: 1, stderr: env.EXPO_TOKEN }, /^EAS build lookup failed\./],
    [{ status: 0, stdout: env.EXPO_TOKEN }, /^EAS build lookup did not return valid JSON\./],
  ]) {
    assert.throws(() => submitRelease(root, plan, env, () => result), error =>
      expected.test(error.message) && !error.message.includes(env.EXPO_TOKEN));
  }
  assert.throws(() => submitRelease(root, plan, env, args => args[0] === 'build:view'
    ? { status: 0, stdout: JSON.stringify(build) }
    : { status: 1, stderr: env.EXPO_TOKEN }), error =>
    /submission did not finish/.test(error.message) && !error.message.includes(env.EXPO_TOKEN));
  assert.equal(readFileSync(join(plan.appDir, 'eas.json'), 'utf8'), original);
});
