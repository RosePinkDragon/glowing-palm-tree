import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { publishUpdate, updatePlan } from './native-ota.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const workflow = name => load(readFileSync(join(root, '.github/workflows', name), 'utf8'));
const ota = workflow('manual-eas-update.yml');
const apps = Object.keys(JSON.parse(readFileSync(join(root, 'config/app-targets.json'), 'utf8')));
const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const matches = 'a'.repeat(40);
const referenceCommit = 'c'.repeat(40);
const publicSettings = { EXPO_PUBLIC_SUPABASE_URL: 'https://fixture.example.test', EXPO_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_fixture' };

function fixture(app = apps[0], platform = 'android', channel = 'preview') {
  const plan = updatePlan(root, app, platform, channel, id);
  const env = { EXPO_TOKEN: 'fixture-token', EAS_PROJECT_ID: JSON.stringify({ [app]: other }),
    OTA_PUBLIC_CONFIG: JSON.stringify({ [app]: { [channel]: publicSettings } }), GITHUB_SHA: 'd'.repeat(40) };
  const build = { id, app: { id: other }, platform: platform.toUpperCase(), appIdentifier: plan.identifier,
    updateChannel: { name: channel }, buildProfile: channel, distribution: channel === 'production' ? 'STORE' : 'INTERNAL',
    status: 'FINISHED', isForIosSimulator: false, gitCommitHash: referenceCommit,
    runtime: { version: matches }, fingerprint: { hash: matches } };
  return { plan, env, build };
}

test('OTA is dispatch-only, offline by default, and release-gated with one token reference', () => {
  assert.deepEqual(Object.keys(ota.on), ['workflow_dispatch']);
  const { mode, app, platform, channel, build_id } = ota.on.workflow_dispatch.inputs;
  assert.equal(mode.default, 'dry-run');
  assert.deepEqual(mode.options, ['dry-run', 'publish']);
  assert.deepEqual(app.options, apps);
  assert.deepEqual(platform.options, ['android', 'ios']);
  assert.deepEqual(channel.options, ['preview', 'production']);
  assert.equal(build_id.required, true);
  assert.deepEqual(ota.permissions, { contents: 'read' });
  assert.equal((JSON.stringify(ota).match(/\bsecrets\./g) ?? []).length, 1);
  assert.deepEqual(Object.keys(ota.jobs), ['validate', 'publish']);
  const { validate, publish } = ota.jobs;
  assert.equal(validate['timeout-minutes'], 10);
  assert.deepEqual(validate.env ?? {}, {});
  assert.deepEqual(validate.permissions ?? {}, {});
  assert.equal(validate.environment, undefined);
  assert.equal(validate.if, "github.event_name == 'workflow_dispatch'");
  assert.deepEqual(validate.steps.filter(step => step.run).slice(1).map(step => step.run), [
    'npm ci --no-audit --ignore-scripts',
    'bash .github/scripts/native-build-offline.sh verify-update "$APP" "$PLATFORM" "$CHANNEL" "$BUILD_ID"',
  ]);
  assert.equal(publish.needs, 'validate');
  assert.equal(publish.environment, 'release');
  assert.deepEqual(publish.if.split(' && '), [
    "github.event_name == 'workflow_dispatch'", "github.ref == 'refs/heads/main'",
    "inputs.mode == 'publish'", "vars.NATIVE_RELEASE_ENABLED == 'true'",
  ]);
  assert.equal(publish['timeout-minutes'], 60);
  assert.deepEqual(publish.env ?? {}, {});
  assert.deepEqual(publish.concurrency, { group: 'native-ota-${{ inputs.app }}-${{ inputs.channel }}-${{ inputs.platform }}', 'cancel-in-progress': false });
  const checkout = publish.steps.find(step => step.uses?.startsWith('actions/checkout@'));
  assert.deepEqual(checkout.with, { ref: '${{ github.sha }}', 'persist-credentials': false, 'fetch-depth': 0 });
  const [live] = publish.steps.filter(step => step.env?.EXPO_TOKEN);
  assert.equal(live.env.EXPO_TOKEN, '${{ secrets.EXPO_TOKEN }}');
  assert.deepEqual(Object.keys(live.env).sort(), [
    'APP', 'BUILD_ID', 'CHANNEL', 'EAS_PROJECT_ID', 'EXPO_OWNER', 'EXPO_TOKEN', 'NATIVE_RELEASE_ENABLED', 'OTA_PUBLIC_CONFIG', 'PLATFORM',
  ]);
  assert.equal(live.run, 'node .github/scripts/native-ota.mjs publish "$APP" "$PLATFORM" "$CHANNEL" "$BUILD_ID"');
  const install = publish.steps.find(step => step['working-directory'] === '.github/tools/eas');
  assert.equal(install.run.trim(), 'npm ci --no-audit --no-fund --ignore-scripts\nnpm ls eas-cli@27.9.0 --depth=0');
  assert.deepEqual(install.env ?? {}, {});
  assert.ok(publish.steps.indexOf(install) < publish.steps.indexOf(live));
  assert.ok(workflow('app-ci.yml').jobs.quality.steps.some(step => step.run === 'bash .github/scripts/native-build-offline.sh verify-update-all'));
});

test('the OTA workflow and script refuse each invalid live gate', () => {
  const gate = ota.jobs.validate.steps[0];
  assert.equal(gate.name, 'Reject invalid live OTA requests');
  assert.deepEqual(gate.env, { MODE: '${{ inputs.mode }}', RELEASE_ENABLED: '${{ vars.NATIVE_RELEASE_ENABLED }}' });
  const guard = env => spawnSync('bash', ['-euo', 'pipefail', '-c', gate.run], { encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', MODE: 'publish', GITHUB_REF: 'refs/heads/main', RELEASE_ENABLED: 'true', ...env } });
  for (const [env, message] of [
    [{ GITHUB_REF: 'refs/tags/fixture' }, /from main/],
    [{ RELEASE_ENABLED: '' }, /NATIVE_RELEASE_ENABLED=true/],
  ]) {
    const result = guard(env);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
  }
  assert.equal(guard({ MODE: 'dry-run', GITHUB_REF: 'refs/heads/fixture', RELEASE_ENABLED: '' }).status, 0);

  for (const invalid of [
    { GITHUB_EVENT_NAME: 'push' }, { GITHUB_REF: 'refs/heads/fixture' },
    { NATIVE_RELEASE_ENABLED: '' }, { GITHUB_SHA: 'fixture' },
  ]) {
    const result = spawnSync(process.execPath, ['.github/scripts/native-ota.mjs', 'publish', apps[0], 'ios', 'preview', id], {
      cwd: root, encoding: 'utf8', env: { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
        NATIVE_RELEASE_ENABLED: 'true', GITHUB_SHA: referenceCommit, ...invalid },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Live OTA publishing requires/);
  }
});

test('only an explicitly linked Expo project configures the update URL and fingerprint runtime', () => {
  for (const projectId of ['', id]) {
    const config = spawnSync(process.execPath, ['-p', 'JSON.stringify(require("./config/app-config.cjs").getAppConfig(process.argv[1]))', apps[0]], {
      cwd: root, encoding: 'utf8', env: { EXPO_PUBLIC_EAS_PROJECT_ID: projectId },
    });
    assert.equal(config.status, 0, config.stderr);
    const { updates, runtimeVersion, extra } = JSON.parse(config.stdout);
    assert.deepEqual(updates, projectId ? { url: `https://u.expo.dev/${id}` } : undefined);
    assert.deepEqual(runtimeVersion, projectId ? { policy: 'fingerprint' } : undefined);
    assert.deepEqual(extra.eas, projectId ? { projectId: id } : undefined);
  }
});

test('an OTA plan accepts the committed app, platform and channel pairs only', () => {
  for (const app of apps) {
    for (const platform of ['android', 'ios']) {
      for (const channel of ['preview', 'production']) assert.equal(updatePlan(root, app, platform, channel, id).channel, channel);
    }
  }
  assert.throws(() => updatePlan(root, apps[0], 'all', 'preview', id), /one native update platform/);
  assert.throws(() => updatePlan(root, apps[0], 'ios', 'fixture', id), /preview or production/);
  assert.throws(() => updatePlan(root, apps[0], 'ios', 'preview', '--latest'), /exact EAS build UUID/);
  assert.throws(() => updatePlan(root, 'fixture', 'ios', 'preview', id), /Unknown app/);
});

test('an exact runtime match sends the chosen channel and platform with the same public snapshot', () => {
  for (const [app, platform, channel] of [[apps[0], 'android', 'preview'], [apps[1], 'ios', 'production']]) {
    const { plan, env, build } = fixture(app, platform, channel);
    const calls = [];
    const extendedEnv = { ...env, EXPO_PUBLIC_FIREBASE_API_KEY: 'inherited-fixture' };
    const hash = publishUpdate(root, plan, extendedEnv, (args, { env: actual, cwd }) => {
      calls.push(args);
      assert.equal(cwd, plan.appDir);
      assert.equal(actual.EXPO_TOKEN, env.EXPO_TOKEN);
      assert.equal(actual.EXPO_PUBLIC_SUPABASE_URL, publicSettings.EXPO_PUBLIC_SUPABASE_URL);
      assert.equal(actual.EXPO_PUBLIC_EAS_PROJECT_ID, other);
      assert.equal(actual.EXPO_PUBLIC_FIREBASE_API_KEY, undefined);
      assert.equal(actual.OTA_PUBLIC_CONFIG, undefined);
      assert.equal(actual.CI, '1');
      assert.equal(actual.EXPO_NO_DOTENV, '1');
      return { status: 0, stdout: JSON.stringify(build) };
    }, sha => sha === referenceCommit, (selected, actual) => {
      assert.equal(selected, plan);
      assert.equal(actual.EXPO_TOKEN, undefined);
      assert.equal(actual.EXPO_PUBLIC_SUPABASE_ANON_KEY, publicSettings.EXPO_PUBLIC_SUPABASE_ANON_KEY);
      return matches;
    });
    assert.equal(hash, matches);
    assert.deepEqual(calls, [
      ['build:view', id, '--json'],
      ['update', '--channel', channel, '--platform', platform, '--message', `OTA ${app} ${env.GITHUB_SHA}`, '--non-interactive', '--json'],
    ]);
  }
});

test('changed, missing or mismatched native fingerprints never reach EAS update', () => {
  const { plan, env, build } = fixture();
  const otherHash = matches.slice(0, -1) + 'b';
  for (const [remote, runtime] of [
    [build, otherHash],
    [{ ...build, runtime: { version: otherHash } }, matches],
    [{ ...build, fingerprint: { hash: otherHash } }, matches],
    [{ ...build, fingerprint: null }, matches],
    [{ ...build, runtime: null }, matches],
    [{ ...build, fingerprint: { hash: 'fixture' }, runtime: { version: 'fixture' } }, 'fixture'],
  ]) {
    const calls = [];
    assert.throws(() => publishUpdate(root, plan, env, args => {
      calls.push(args[0]);
      return { status: 0, stdout: JSON.stringify(remote) };
    }, () => true, () => runtime), /Run a full native build/);
    assert.deepEqual(calls, ['build:view']);
  }
});

test('wrong or incomplete build metadata fails before native runtime resolution', () => {
  const { plan, env, build } = fixture();
  for (const change of [
    { id: other }, { app: { id } }, { platform: 'IOS' }, { appIdentifier: 'fixture' },
    { updateChannel: { name: 'production' } }, { buildProfile: 'production' }, { distribution: 'STORE' },
    { status: 'IN_PROGRESS' }, { isForIosSimulator: true }, { gitCommitHash: 'b'.repeat(40) },
  ]) {
    assert.throws(() => publishUpdate(root, plan, env, () => ({ status: 0, stdout: JSON.stringify({ ...build, ...change }) }),
      sha => sha === referenceCommit, () => assert.fail('runtime must not be resolved')), /Choose a finished native build from main/);
  }
});

test('OTA rejects token and project overrides, demo configuration and secret database keys', () => {
  const { plan, env } = fixture();
  for (const [config, message] of [
    [{ ...publicSettings, EXPO_TOKEN: 'fixture' }, /unsupported public setting/],
    [{ ...publicSettings, EXPO_PUBLIC_EAS_PROJECT_ID: id }, /unsupported public setting/],
    [{ EXPO_PUBLIC_SUPABASE_URL: 'https://fixture.example.test' }, /publishable key/],
    [{ ...publicSettings, EXPO_PUBLIC_SUPABASE_URL: 'http://fixture.example.test' }, /HTTPS/],
    [{ ...publicSettings, EXPO_PUBLIC_SUPABASE_ANON_KEY: 'sb_secret_fixture' }, /publishable key/],
  ]) {
    const candidate = { ...env, OTA_PUBLIC_CONFIG: JSON.stringify({ [plan.app]: { [plan.channel]: config } }) };
    assert.throws(() => publishUpdate(root, plan, candidate, () => assert.fail('CLI must not run')), message);
  }
});
