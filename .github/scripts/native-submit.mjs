import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { buildPlan, releaseProjectId } from './native-build.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const internalProfile = 'internal-testing';
const platforms = ['android', 'ios'];
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const commitSha = /^[a-f0-9]{40}$/i;
const expectedProfile = {
  android: { track: 'internal', releaseStatus: 'completed' },
  ios: {},
};

export function submitPlan(repo, app, platform, buildId, releaseCommit) {
  if (!platforms.includes(platform)) throw new Error('Choose one submit platform, android or ios.');
  if (!uuid.test(buildId ?? '')) throw new Error('Provide the exact EAS build UUID.');
  if (!commitSha.test(releaseCommit ?? '')) throw new Error('Provide the full EAS build source SHA.');
  const { appDir, identifier } = buildPlan(repo, app, platform, 'production');
  if (typeof identifier !== 'string' || !identifier) throw new Error('App target is missing its store identifier.');
  const { submit } = JSON.parse(readFileSync(join(appDir, 'eas.json'), 'utf8'));
  if (!isDeepStrictEqual(submit?.[internalProfile], expectedProfile)) {
    throw new Error('Expected the internal-testing profile for Play internal testing and TestFlight.');
  }
  return { app, appDir, identifier, platform, buildId: buildId.toLowerCase(), releaseCommit: releaseCommit.toLowerCase() };
}

function appStoreId(app, value) {
  let apps;
  try { apps = JSON.parse(value); } catch { throw new Error('ASC_APP_IDS must be a JSON object keyed by app.'); }
  if (!apps || typeof apps !== 'object' || Array.isArray(apps) || !Object.hasOwn(apps, app)) {
    throw new Error('ASC_APP_IDS must contain an App Store Connect app ID for the selected app.');
  }
  const ids = Object.values(apps);
  if (!ids.every(id => typeof id === 'string' && /^[0-9]{1,30}$/.test(id))) {
    throw new Error('Each App Store Connect app ID must be a string of digits.');
  }
  if (new Set(ids).size !== ids.length) throw new Error('Use a separate App Store Connect app ID per app.');
  return apps[app];
}

function checkBuild(build, plan, projectId, isOnMain) {
  if (typeof build?.id !== 'string' || build.id.toLowerCase() !== plan.buildId ||
      typeof build.app?.id !== 'string' || build.app.id.toLowerCase() !== projectId.toLowerCase()) {
    throw new Error('EAS build ID does not belong to the selected project.');
  }
  if (build.platform !== plan.platform.toUpperCase() || build.appIdentifier !== plan.identifier) {
    throw new Error('EAS build does not match the selected app identifier and platform.');
  }
  if (build.status !== 'FINISHED' || build.buildProfile !== 'production' || build.distribution !== 'STORE' || build.isForIosSimulator === true) {
    throw new Error('Use a finished production-profile store build for internal submission.');
  }
  if (typeof build.gitCommitHash !== 'string' || !commitSha.test(build.gitCommitHash) || !isOnMain(build.gitCommitHash)) {
    throw new Error('The selected build commit must be an ancestor of the approved main commit.');
  }
  if (build.gitCommitHash.toLowerCase() !== plan.releaseCommit) throw new Error('The EAS build commit differs from the supplied release commit.');
}

export function isMainAncestor(repo, commit, main) {
  if (![commit, main].every(sha => typeof sha === 'string' && commitSha.test(sha))) return false;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const result = spawnSync('git', ['--no-replace-objects', 'merge-base', '--is-ancestor', commit, main], {
    cwd: repo, env, stdio: 'ignore', timeout: 10_000,
  });
  return result.status === 0;
}

export function createEasInvoker(repo) {
  const cli = join(repo, '.github/tools/eas/node_modules/.bin/eas');
  return (args, options) => spawnSync(cli, args, {
    ...options,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 8 * 1024 * 1024,
    timeout: args[0] === 'build:view' ? 60_000 : 50 * 60_000,
    killSignal: 'SIGKILL',
  });
}

export function describeEasFailure(result, token) {
  const reason = result.error?.code ?? result.signal ?? `exit ${result.status}`;
  const detail = String(result.stderr ?? '')
    .replaceAll(token, '[redacted]')
    .replaceAll(encodeURIComponent(token), '[redacted]')
    .replace(/https?:\/\/\S+/gi, '[URL]')
    .replace(/[\x00-\x20\x7f-\x9f]+/g, ' ')
    .trim().slice(-400);
  return `(${reason})${detail ? ' ' + detail : ''}`;
}

function withAppStoreId(plan, ascAppId, submit) {
  if (ascAppId === undefined) return submit();
  const path = join(plan.appDir, 'eas.json');
  const original = readFileSync(path, 'utf8');
  const config = JSON.parse(original);
  // The pinned EAS JSON resolver does not interpolate ascAppId.
  config.submit[internalProfile].ios.ascAppId = ascAppId;
  try {
    writeFileSync(path, JSON.stringify(config) + '\n');
    return submit();
  } finally {
    writeFileSync(path, original);
  }
}

export function submitRelease(repo, plan, env, invoke, isOnMain) {
  if (!env.EXPO_TOKEN) throw new Error('Configure EXPO_TOKEN in the protected release environment.');
  const projectId = releaseProjectId(repo, plan.app, env.EAS_PROJECT_ID);
  const ascAppId = plan.platform === 'ios' ? appStoreId(plan.app, env.ASC_APP_IDS) : undefined;
  const cliEnv = { ...env, EXPO_PUBLIC_EAS_PROJECT_ID: projectId };
  const options = { cwd: plan.appDir, env: cliEnv, encoding: 'utf8' };

  const lookup = invoke(['build:view', plan.buildId, '--json'], options);
  if (lookup.status !== 0) throw new Error(`EAS build lookup failed. ${describeEasFailure(lookup, env.EXPO_TOKEN)}`);
  let build;
  try { build = JSON.parse(lookup.stdout); } catch { throw new Error('EAS build lookup did not return valid JSON.'); }
  checkBuild(build, plan, projectId, isOnMain);

  const args = ['submit', '--id', plan.buildId, '--platform', plan.platform,
    '--profile', internalProfile, '--non-interactive', '--wait'];
  if (plan.platform === 'ios') args.push('--no-auto-testflight-setup');
  const result = withAppStoreId(plan, ascAppId, () => invoke(args, options));
  if (result.status !== 0) {
    throw new Error(`EAS submission did not finish successfully. Check its status in EAS before retrying. ${describeEasFailure(result, env.EXPO_TOKEN)}`);
  }
}

function main(args) {
  const [operation, app, platform, buildId, releaseCommit] = args;
  if (operation === 'verify-submit-all' && args.length === 1) {
    const targets = JSON.parse(readFileSync(join(root, 'config/app-targets.json'), 'utf8'));
    for (const target of Object.keys(targets)) {
      for (const os of platforms) submitPlan(root, target, os, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a'.repeat(40));
    }
    console.log('All native apps have valid TestFlight and Play internal submit settings.');
    return;
  }
  if (args.length === 5 && ['verify-submit', 'submit'].includes(operation)) {
    const plan = submitPlan(root, app, platform, buildId, releaseCommit);
    const destination = platform === 'ios' ? 'TestFlight' : 'Play internal testing';
    if (operation === 'verify-submit') {
      console.log(JSON.stringify({ app, platform, buildId: plan.buildId, destination }));
      return;
    }
    if (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || process.env.GITHUB_REF !== 'refs/heads/main' ||
        process.env.NATIVE_RELEASE_ENABLED !== 'true') {
      throw new Error('Live submission requires an enabled manual dispatch from main.');
    }
    submitRelease(root, plan, process.env, createEasInvoker(root), commit => isMainAncestor(root, commit, process.env.GITHUB_SHA));
    console.log(`EAS submission completed for ${app} build ${plan.buildId} to ${destination}.`);
    return;
  }
  throw new Error('Usage: native-submit.mjs verify-submit APP PLATFORM BUILD_ID RELEASE_COMMIT, verify-submit-all, or submit APP PLATFORM BUILD_ID RELEASE_COMMIT');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
