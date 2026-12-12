import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlan, releaseProjectId } from './native-build.mjs';
import { createEasInvoker, describeEasFailure, isMainAncestor } from './native-submit.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const buildUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const fingerprint = /^[a-f0-9]{40}$/;
const fixtureId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const needsBuild = 'Native runtime fingerprint is missing or changed. Run a full native build for this app, platform and channel.';

export function updatePlan(repo, app, platform, channel, buildId) {
  if (!['android', 'ios'].includes(platform)) throw new Error('Choose one native update platform.');
  if (!['preview', 'production'].includes(channel)) throw new Error('Choose the preview or production channel.');
  if (!buildUuid.test(buildId ?? '')) throw new Error('Provide the exact EAS build UUID for the channel.');
  const plan = buildPlan(repo, app, platform, channel);
  if (!readJson(join(plan.appDir, 'package.json')).dependencies?.['expo-updates']) {
    throw new Error('The selected app must declare expo-updates.');
  }
  return { ...plan, buildId: buildId.toLowerCase() };
}

function publicConfig(repo, plan, value) {
  let config;
  try { config = JSON.parse(value)?.[plan.app]?.[plan.channel]; }
  catch { throw new Error('OTA_PUBLIC_CONFIG must be JSON keyed by app and channel.'); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('OTA_PUBLIC_CONFIG is missing public settings for the selected app and channel.');
  }
  const allowed = new Set([...readFileSync(join(repo, '.env.example'), 'utf8').matchAll(/^(EXPO_PUBLIC_[A-Z_]+)=/gm)].map(match => match[1]));
  allowed.delete('EXPO_PUBLIC_EAS_PROJECT_ID');
  for (const [name, value] of Object.entries(config)) {
    if (!allowed.has(name) || typeof value !== 'string') throw new Error('OTA_PUBLIC_CONFIG contains an unsupported public setting.');
  }
  let url;
  try { url = new URL(config.EXPO_PUBLIC_SUPABASE_URL); } catch { /* handled below */ }
  if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      !/^sb_publishable_[a-z0-9_-]+$/i.test(config.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? '')) {
    throw new Error('OTA_PUBLIC_CONFIG requires an HTTPS Supabase URL and a publishable key.');
  }
  return config;
}

export function resolveNativeRuntime(plan, env) {
  // Match the installed SDK's resolver used by the pinned EAS Update client.
  const cli = createRequire(join(plan.appDir, 'package.json')).resolve('expo-updates/bin/cli');
  const { EXPO_TOKEN, ...offline } = env;
  const result = spawnSync(process.execPath, [cli, 'runtimeversion:resolve', '--platform', plan.platform], {
    cwd: plan.appDir, env: { ...offline, EXPO_OFFLINE: '1', EXPO_NO_TELEMETRY: '1', EXPO_NO_DOTENV: '1' },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error('The installed Expo SDK could not resolve the native runtime.');
  let runtime;
  try { runtime = JSON.parse(result.stdout); } catch { throw new Error(needsBuild); }
  if (!fingerprint.test(runtime?.runtimeVersion ?? '') || !Array.isArray(runtime.fingerprintSources) || !runtime.fingerprintSources.length) {
    throw new Error(needsBuild);
  }
  return runtime.runtimeVersion;
}

export function publishUpdate(repo, plan, env, invoke, isOnMain, resolveRuntime = resolveNativeRuntime) {
  if (!env.EXPO_TOKEN) throw new Error('Configure EXPO_TOKEN in the protected release environment.');
  const projectId = releaseProjectId(repo, plan.app, env.EAS_PROJECT_ID);
  const publicSettings = publicConfig(repo, plan, env.OTA_PUBLIC_CONFIG);
  // The publisher inherits the same public snapshot as the runtime check. In CI
  // omitting --environment keeps the locked EAS CLI from reloading EAS variables.
  const baseEnv = Object.fromEntries(Object.entries(env).filter(([name]) =>
    !/^EXPO_PUBLIC_/i.test(name) && !['OTA_PUBLIC_CONFIG', 'EAS_PROJECT_ID', 'EXPO_OFFLINE'].includes(name)));
  const easEnv = { ...baseEnv, ...publicSettings, EXPO_PUBLIC_EAS_PROJECT_ID: projectId,
    CI: '1', EXPO_NO_DOTENV: '1', EXPO_NO_TELEMETRY: '1' };
  const options = { cwd: plan.appDir, env: easEnv, encoding: 'utf8' };
  const result = invoke(['build:view', plan.buildId, '--json'], options);
  if (result.status !== 0) throw new Error(`EAS build lookup failed. ${describeEasFailure(result, env.EXPO_TOKEN)}`);
  let build;
  try { build = JSON.parse(result.stdout); } catch { throw new Error('EAS build lookup did not return valid JSON.'); }
  if (build?.id !== plan.buildId || typeof build.app?.id !== 'string' || build.app.id.toLowerCase() !== projectId.toLowerCase() ||
      build.platform !== plan.platform.toUpperCase() || build.appIdentifier !== plan.identifier ||
      build.updateChannel?.name !== plan.channel || build.buildProfile !== plan.channel ||
      build.distribution !== (plan.channel === 'production' ? 'STORE' : 'INTERNAL') ||
      build.status !== 'FINISHED' || build.isForIosSimulator === true || !isOnMain(build.gitCommitHash)) {
    throw new Error('Choose a finished native build from main for the selected project, app, platform and channel.');
  }
  const { EXPO_TOKEN, ...runtimeEnv } = easEnv;
  const runtime = resolveRuntime(plan, runtimeEnv);
  if (!fingerprint.test(runtime ?? '') || runtime !== build.runtime?.version || runtime !== build.fingerprint?.hash) {
    throw new Error(needsBuild);
  }
  const published = invoke(['update', '--channel', plan.channel, '--platform', plan.platform,
    '--message', `OTA ${plan.app} ${env.GITHUB_SHA}`, '--non-interactive', '--json'], options);
  if (published.status !== 0) throw new Error(`EAS update did not finish. Check its status in EAS before retrying. ${describeEasFailure(published, env.EXPO_TOKEN)}`);
  return runtime;
}

function main(args) {
  const [operation, app, platform, channel, buildId] = args;
  if (operation === 'verify-update-all' && args.length === 1) {
    for (const app of Object.keys(readJson(join(root, 'config/app-targets.json')))) {
      for (const platform of ['android', 'ios']) {
        const plan = updatePlan(root, app, platform, 'preview', fixtureId);
        updatePlan(root, app, platform, 'production', fixtureId);
        resolveNativeRuntime(plan, { ...process.env, EXPO_PUBLIC_EAS_PROJECT_ID: fixtureId });
      }
    }
    console.log('All native OTA destinations have valid offline runtime fingerprints.');
    return;
  }
  if (args.length !== 5 || !['verify-update', 'publish'].includes(operation)) {
    throw new Error('Usage: native-ota.mjs verify-update APP PLATFORM CHANNEL BUILD_ID, verify-update-all, or publish APP PLATFORM CHANNEL BUILD_ID');
  }
  const plan = updatePlan(root, app, platform, channel, buildId);
  if (operation === 'verify-update') {
    const runtime = resolveNativeRuntime(plan, { ...process.env, EXPO_PUBLIC_EAS_PROJECT_ID: fixtureId });
    console.log(JSON.stringify({ app, platform, channel, buildId: plan.buildId, offlineRuntime: runtime }));
    return;
  }
  const env = process.env;
  if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF !== 'refs/heads/main' ||
      env.NATIVE_RELEASE_ENABLED !== 'true' || !/^[0-9a-f]{40}$/i.test(env.GITHUB_SHA ?? '')) {
    throw new Error('Live OTA publishing requires an enabled manual dispatch from main.');
  }
  const runtime = publishUpdate(root, plan, env, createEasInvoker(root), commit => isMainAncestor(root, commit, env.GITHUB_SHA));
  console.log(`Published OTA update for ${app} ${platform} on ${channel}, runtime ${runtime}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
