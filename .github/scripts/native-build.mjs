import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const platforms = ['android', 'ios'];
const profiles = ['preview', 'production'];
const fingerprintPattern = /^[a-f0-9]{40}$/;
const projectIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function buildPlan(repo, app, platform, profile) {
  const targets = readJson(join(repo, 'config/app-targets.json'));
  if (!Object.hasOwn(targets, app)) throw new Error('Unknown app target.');
  if (platform !== 'all' && !platforms.includes(platform)) throw new Error('Unknown native platform.');
  if (!profiles.includes(profile)) throw new Error('Unknown native build profile.');

  const appDir = join(repo, 'apps', app);
  const pkg = readJson(join(appDir, 'package.json'));
  if (pkg.name !== app) throw new Error('App workspace name does not match the target.');
  const eas = readJson(join(appDir, 'eas.json'));
  const config = eas.build?.[profile];
  if (config?.channel !== profile) throw new Error('Expected an EAS build profile with the matching channel.');
  const distribution = profile === 'preview' ? 'internal' : 'store';
  if ((config.distribution ?? 'store') !== distribution) throw new Error('Unexpected EAS build distribution.');
  if (eas.cli?.appVersionSource !== 'remote' || config.autoIncrement !== true) {
    throw new Error('Native build profiles require EAS remote versioning and automatic build-number increments.');
  }
  return { app, appDir, identifier: targets[app].identifier, platform, profile, channel: config.channel, platforms: platform === 'all' ? platforms : [platform] };
}

export function releaseProjectId(repo, app, value) {
  if (!Object.hasOwn(readJson(join(repo, 'config/app-targets.json')), app)) throw new Error('Unknown app target.');
  let projects;
  try { projects = JSON.parse(value); } catch { throw new Error('EAS_PROJECT_ID must be a JSON object keyed by app.'); }
  if (!projects || typeof projects !== 'object' || Array.isArray(projects) || !Object.hasOwn(projects, app)) {
    throw new Error('EAS_PROJECT_ID must contain a project UUID for the selected app.');
  }
  const ids = Object.values(projects);
  if (!ids.every(id => typeof id === 'string' && projectIdPattern.test(id))) {
    throw new Error('Each EAS project ID must be a UUID.');
  }
  if (new Set(ids.map(id => id.toLowerCase())).size !== ids.length) throw new Error('Use a separate EAS project per app.');
  return projects[app];
}

export function checkFingerprint(actual, expected = '') {
  if (!fingerprintPattern.test(actual)) throw new Error('Expo did not produce a valid native fingerprint.');
  if (expected === '') return;
  if (!fingerprintPattern.test(expected)) throw new Error('Use the fingerprint printed for the same app and platform selection.');
  if (actual !== expected) throw new Error('Native fingerprint differs from the expected value. Review the native changes.');
}

export function verifyFingerprintResult({ hash, sources }, expected) {
  if (!sources.some(source => source.type === 'contents' && source.id === 'expoConfig')) {
    throw new Error('Expo did not resolve the app configuration.');
  }
  checkFingerprint(hash, expected);
  return hash;
}

async function inspect(plan, expected) {
  const { createFingerprintAsync } = await import('expo/fingerprint');
  const fingerprint = await createFingerprintAsync(plan.appDir, { platforms: plan.platforms });
  const hash = verifyFingerprintResult(fingerprint, expected);
  const { app, platform, profile, channel } = plan;
  console.log(JSON.stringify({ app, platform, profile, channel, fingerprint: hash }));
}

export async function verifyAll(repo, inspectPlan = inspect) {
  const targets = readJson(join(repo, 'config/app-targets.json'));
  for (const target of Object.keys(targets)) {
    for (const platform of ['all', ...platforms]) {
      const [preview] = profiles.map(profile => buildPlan(repo, target, platform, profile));
      // Both profiles use the same native source; their settings were validated separately.
      await inspectPlan(preview);
    }
  }
}

async function main(args) {
  const [operation, app, platform, profile, expected] = args;
  if (operation === 'project-id' && args.length === 2) {
    console.log(releaseProjectId(root, app, process.env.EAS_PROJECT_ID));
    return;
  }
  if (operation === 'verify-all' && args.length === 1) {
    await verifyAll(root);
    return;
  }
  if (operation === 'verify' && (args.length === 4 || args.length === 5)) {
    await inspect(buildPlan(root, app, platform, profile), expected);
    return;
  }
  throw new Error('Usage: native-build.mjs verify APP PLATFORM PROFILE [EXPECTED_FINGERPRINT], verify-all, or project-id APP');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
