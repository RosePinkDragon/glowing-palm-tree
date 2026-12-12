import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { publishUpdate, updatePlan } from './native-ota.mjs';
import { isMainAncestor } from './native-submit.mjs';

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
  const rootInstall = publish.steps.find(step => step['working-directory'] === undefined && step.run?.startsWith('npm ci'));
  assert.equal(rootInstall?.run, 'npm ci --no-audit --ignore-scripts');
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
    [{ MODE: 'publish-extra', GITHUB_REF: 'refs/heads/fixture' }, /from main/],
    [{ RELEASE_ENABLED: '' }, /NATIVE_RELEASE_ENABLED=true/],
    [{ MODE: 'publish-extra', RELEASE_ENABLED: 'false' }, /NATIVE_RELEASE_ENABLED=true/],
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
  const invalidHashes = [matches.toUpperCase(), matches.slice(0, -1)];
  for (const [remote, runtime] of [
    [build, otherHash],
    [{ ...build, runtime: { version: otherHash } }, matches],
    [{ ...build, fingerprint: { hash: otherHash } }, matches],
    [{ ...build, fingerprint: null }, matches],
    [{ ...build, runtime: null }, matches],
    ...invalidHashes.map(hash => [{ ...build, fingerprint: { hash }, runtime: { version: hash } }, hash]),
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
  const unexpected = () => assert.fail('CLI must not run');
  assert.throws(() => publishUpdate(root, plan, { ...env, EXPO_TOKEN: '' }, unexpected), /Configure EXPO_TOKEN/);
  for (const [config, message] of [
    [{ ...publicSettings, EXPO_TOKEN: 'fixture' }, /unsupported public setting/],
    [{ ...publicSettings, EXPO_PUBLIC_EAS_PROJECT_ID: id }, /unsupported public setting/],
    [{ EXPO_PUBLIC_SUPABASE_URL: 'https://fixture.example.test' }, /publishable key/],
    [{ ...publicSettings, EXPO_PUBLIC_SUPABASE_URL: 'http://fixture.example.test' }, /HTTPS/],
    [{ ...publicSettings, EXPO_PUBLIC_SUPABASE_ANON_KEY: 'sb_secret_fixture' }, /publishable key/],
  ]) {
    const candidate = { ...env, OTA_PUBLIC_CONFIG: JSON.stringify({ [plan.app]: { [plan.channel]: config } }) };
    assert.throws(() => publishUpdate(root, plan, candidate, unexpected), message);
  }
});

function cliFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'native-ota-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { plan, env, build } = fixture();
  function write(file, value, options) {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value, options);
  }
  const appDir = `apps/${plan.app}`;
  for (const file of ['.env.example', 'config/app-targets.json', `${appDir}/eas.json`, `${appDir}/package.json`,
    '.github/scripts/native-build.mjs', '.github/scripts/native-submit.mjs', '.github/scripts/native-ota.mjs']) {
    write(file, readFileSync(join(root, file)));
  }
  write('.github/tools/eas/node_modules/.bin/eas', `#!/bin/sh
set -eu
printf '%s\n' "$1" >> "$CALLS"
case "$1" in
  build:view) printf '%s\n' "$BUILD_FIXTURE"; printf '%s\n' "$EXPO_TOKEN" >&2 ;;
  update)
    printf '%s\n' "$EXPO_TOKEN"
    printf 'fixture provider reply: %s\n' "$EXPO_TOKEN" >&2
    exit "$PUBLISH_STATUS"
    ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  write(`${appDir}/node_modules/expo-updates/bin/cli.js`, `
if (process.env.EXPO_TOKEN || process.env.EXPO_OFFLINE !== '1') process.exit(2);
process.stdout.write(process.env.RUNTIME_FIXTURE);
`);
  const safeEnv = { PATH: process.env.PATH, HOME: dir, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => spawnSync('git', args, { cwd: dir, env: safeEnv, encoding: 'utf8' });
  const gitOk = (...args) => {
    const result = git(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = label => {
    gitOk('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '--allow-empty', '-qm', label);
    return gitOk('rev-parse', 'HEAD');
  };
  gitOk('init', '--quiet', '--initial-branch=main', '--template=');
  const ancestor = commit('base');
  gitOk('switch', '--quiet', '-c', 'fixture');
  const offMain = commit('feature');
  gitOk('switch', '--quiet', 'main');
  const main = commit('main');
  const calls = join(dir, 'calls.log');
  const token = 'fixture+token';
  const runtime = { runtimeVersion: matches, fingerprintSources: [{ type: 'contents', id: 'expoConfig' }] };
  function invoke(operation, overrides = {}) {
    writeFileSync(calls, '');
    const result = spawnSync(process.execPath, ['.github/scripts/native-ota.mjs', operation, plan.app, plan.platform, plan.channel, id], {
      cwd: dir, encoding: 'utf8',
      env: { ...safeEnv, ...env, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: main,
        NATIVE_RELEASE_ENABLED: 'true', EXPO_TOKEN: token, CALLS: calls, PUBLISH_STATUS: '0',
        BUILD_FIXTURE: JSON.stringify({ ...build, gitCommitHash: ancestor }), RUNTIME_FIXTURE: JSON.stringify(runtime), ...overrides },
    });
    return { ...result, calls: readFileSync(calls, 'utf8') };
  }
  return { dir, git, ancestor, offMain, main, invoke, build, token, runtime };
}

test('the Git ancestry check requires existing full commit IDs on both sides', t => {
  const { dir, git, ancestor, offMain, main } = cliFixture(t);
  const absent = 'a'.repeat(40);
  assert.equal(git('merge-base', '--is-ancestor', absent, main).status, 128);
  assert.equal(git('merge-base', '--is-ancestor', ancestor, absent).status, 128);
  assert.equal(isMainAncestor(dir, absent, main), false);
  assert.equal(isMainAncestor(dir, ancestor, absent), false);
  const short = sha => sha.slice(0, 12);
  assert.equal(git('merge-base', '--is-ancestor', short(ancestor), short(main)).status, 0);
  assert.equal(isMainAncestor(dir, short(ancestor), main), false);
  assert.equal(isMainAncestor(dir, ancestor, short(main)), false);
  assert.equal(isMainAncestor(dir, undefined, main), false);
  assert.equal(isMainAncestor(dir, ancestor, undefined), false);
  assert.equal(isMainAncestor(dir, ancestor, main), true);
  assert.equal(isMainAncestor(dir, main, main), true);
  assert.equal(isMainAncestor(dir, offMain, main), false);
});

test('the OTA entry point checks the build commit against the approved main SHA', t => {
  const { invoke, build, offMain, main } = cliFixture(t);
  const shortMain = invoke('publish', { GITHUB_SHA: main.slice(0, 12) });
  assert.equal(shortMain.status, 1);
  assert.match(shortMain.stderr, /Live OTA publishing requires/);
  assert.equal(shortMain.calls, '');
  for (const overrides of [
    { BUILD_FIXTURE: JSON.stringify({ ...build, gitCommitHash: offMain }) },
    { GITHUB_SHA: 'a'.repeat(40) },
  ]) {
    const result = invoke('publish', overrides);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Choose a finished native build from main/);
    assert.equal(result.calls, 'build:view\n');
  }
  const approved = invoke('publish');
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(approved.calls, 'build:view\nupdate\n');
});

test('the OTA entry point never prints a token echoed by the fake CLI', t => {
  const { invoke, token } = cliFixture(t);
  for (const [status, output] of [[0, /Published OTA update/], [1, /EAS update did not finish.*fixture provider reply: \[redacted\]/]]) {
    const result = invoke('publish', { PUBLISH_STATUS: String(status) });
    const logs = result.stdout + result.stderr;
    assert.equal(result.status, status);
    assert.equal(result.calls, 'build:view\nupdate\n');
    assert.ok(!logs.includes(token));
    assert.match(logs, output);
  }
});

test('the Expo SDK verifier requires fingerprint sources and a full lowercase hash', t => {
  const { invoke, runtime } = cliFixture(t);
  const { runtimeVersion, fingerprintSources } = runtime;
  for (const invalid of [
    { runtimeVersion },
    { runtimeVersion, fingerprintSources: 'fixture' },
    { runtimeVersion, fingerprintSources: [] },
    { runtimeVersion: runtimeVersion.toUpperCase(), fingerprintSources },
    { runtimeVersion: runtimeVersion.slice(0, -1), fingerprintSources },
  ]) {
    const result = invoke('verify-update', { RUNTIME_FIXTURE: JSON.stringify(invalid) });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Run a full native build/);
    assert.equal(result.calls, '');
  }
  const accepted = invoke('verify-update');
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout).offlineRuntime, runtimeVersion);
  assert.equal(accepted.calls, '');
});
