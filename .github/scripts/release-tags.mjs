import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainAncestor } from './native-submit.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const targets = JSON.parse(readFileSync(join(root, 'config/app-targets.json'), 'utf8'));
const scopes = ['backend', ...Object.values(targets).map(({ businessId, audience }) => businessId + '_' + audience)];
const sha = /^[a-f0-9]{40}$/;
const runId = /^[1-9][0-9]{0,19}$/;
const version = /^[0-9]{1,12}(?:\.[0-9]{1,12}){0,3}$/;
const backendListLimit = 100;
const backendApplyDays = 30;
const backendApplyWindow = backendApplyDays * 24 * 60 * 60 * 1_000;
const indianDate = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', year: '2-digit', month: '2-digit', day: '2-digit',
});

function tagPrefix(environment, scope, date) {
  const parts = /^(\d{2})\.(\d{2})\.(\d{2})$/.exec(date);
  if (!['prod', 'staging'].includes(environment) || !scopes.includes(scope) || !parts) throw new Error('Invalid release tag scope or date.');
  const [, year, month, day] = parts.map(Number);
  const parsed = new Date(Date.UTC(2000 + year, month - 1, day));
  if (parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) throw new Error('Invalid release tag date.');
  return `release/${environment}_${scope}_${date}`;
}

export function releaseDate(now) {
  const parts = Object.fromEntries(indianDate.formatToParts(now).map(({ type, value }) => [type, value]));
  return `${parts.year}.${parts.month}.${parts.day}`;
}

export function parseTag(tag) {
  const parts = /^release\/(prod|staging)_(.+)_(\d{2}\.\d{2}\.\d{2})\.([1-9][0-9]*)$/.exec(tag);
  if (!parts) throw new Error('Invalid release tag name.');
  const [, environment, scope, date, sequence] = parts;
  tagPrefix(environment, scope, date);
  if (!Number.isSafeInteger(Number(sequence))) throw new Error('Invalid release tag sequence.');
  return { environment, scope, date, sequence: Number(sequence) };
}

export function nextTag(environment, scope, date, tags) {
  const prefix = tagPrefix(environment, scope, date);
  const sequences = tags.filter(tag => tag.startsWith(prefix + '.')).map(tag => parseTag(tag).sequence).sort((a, b) => a - b);
  if (sequences.some((number, index) => number !== index + 1)) throw new Error('Existing release tags have a duplicate or gap.');
  return `${prefix}.${sequences.length + 1}`;
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const validList = (values, pattern) => Array.isArray(values) && values.length <= backendListLimit && new Set(values).size === values.length &&
  values.every(value => typeof value === 'string' && pattern.test(value));

function releaseTime(value) {
  if (typeof value !== 'string' || !/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) throw new Error('Provide a valid UTC release timestamp.');
  const time = new Date(value);
  if (!Number.isFinite(time.getTime()) || time.toISOString().replace('.000Z', 'Z') !== value) throw new Error('Provide a valid UTC release timestamp.');
  return time;
}

export function releaseRequest({ environment, app, commit, sourceRun, details }) {
  if (!['prod', 'staging'].includes(environment) || !sha.test(commit ?? '')) throw new Error('Choose prod or staging and provide the full release commit SHA.');
  let record;
  try { record = JSON.parse(details); } catch { throw new Error('Release details must be JSON.'); }
  if (app === 'backend') {
    if (sourceRun || !exactKeys(record, ['migrations', 'functions', 'appliedAt']) ||
        !validList(record.migrations, /^[0-9]{14}_[a-z0-9_]+\.sql$/) ||
        !validList(record.functions, /^[a-z][a-z0-9-]*$/) || !record.migrations.length && !record.functions.length) {
      throw new Error(`List the applied migration filenames and deployed function names for the backend release, up to ${backendListLimit} entries per list.`);
    }
    releaseTime(record.appliedAt);
    return { environment, scope: app, app, commit, record };
  }
  if (!Object.hasOwn(targets, app) || !runId.test(sourceRun ?? '') || !object(record) || !Object.keys(record).length ||
      Object.entries(record).some(([platform, value]) => !['android', 'ios'].includes(platform) ||
        !exactKeys(value, ['version', 'build']) || ![value.version, value.build].every(field => typeof field === 'string' && version.test(field)))) {
    throw new Error('Provide the app, successful workflow run ID, and recorded EAS version and build for each released platform.');
  }
  const { businessId, audience } = targets[app];
  return { environment, scope: businessId + '_' + audience, app, commit, sourceRun, record };
}

const sources = {
  'Native build': { workflow: 'manual-eas-build.yml', mode: 'build', job: 'build', step: 'Start the approved EAS build' },
  'Native submit': { workflow: 'manual-eas-submit.yml', mode: 'submit', job: 'submit', step: 'Send the approved build to internal testing' },
  'Native OTA': { workflow: 'manual-eas-update.yml', mode: 'publish', job: 'publish', step: 'Publish the OTA update after fingerprint verification' },
};

export async function verifyAppRelease(request, api) {
  const run = await api(`/actions/runs/${request.sourceRun}`);
  const [title, mode, app, platform, destination, extra, ...unexpected] = (run.display_title ?? '').split(' | ');
  if (!Object.hasOwn(sources, title)) throw new Error('Use a successful live native release workflow run.');
  const { workflow, job, step } = sources[title];
  const channel = request.environment === 'prod' ? 'production' : 'preview';
  const expectedPlatforms = platform === 'all' && title === 'Native build' ? ['android', 'ios'] : [platform];
  if (run.path !== `.github/workflows/${workflow}` || run.event !== 'workflow_dispatch' || run.head_branch !== 'main' ||
      run.conclusion !== 'success' || run.status !== 'completed' || mode !== sources[title].mode || unexpected.length ||
      app !== request.app || !exactKeys(request.record, expectedPlatforms) || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 ||
      (title === 'Native submit'
        ? request.environment !== 'prod' || destination?.toLowerCase() !== request.commit || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(extra ?? '')
        : extra !== undefined || destination !== channel || run.head_sha !== request.commit || title === 'Native build' && channel !== 'preview')) {
    throw new Error('The live workflow run must match the release app, environment, platforms and commit.');
  }
  const { jobs } = await api(`/actions/runs/${request.sourceRun}/attempts/${run.run_attempt}/jobs`);
  const live = jobs?.find(value => value.name === job && value.status === 'completed' && value.conclusion === 'success');
  const finished = live?.steps?.find(value => value.name === step && value.status === 'completed' && value.conclusion === 'success');
  if (!finished) {
    throw new Error('The live release step did not run and pass.');
  }
  releaseTime(finished.completed_at);
  return { workflow, run: request.sourceRun, attempt: run.run_attempt, releasedAt: finished.completed_at, ...(extra ? { easBuild: extra } : {}) };
}

async function rejectRecordedRun(refs, run, api) {
  // Review past dates too: a rerun keeps its ID even if its completion date changes.
  for (let start = 0; start < refs.length; start += 8) {
    const annotations = await Promise.all(refs.slice(start, start + 8).map(async ref => {
      if (ref.object?.type !== 'tag' || !sha.test(ref.object.sha ?? '')) throw new Error('Could not verify an existing app release annotation.');
      const { message } = await api('/git/tags/' + ref.object.sha);
      let record;
      try { record = JSON.parse(message); } catch { throw new Error('Could not read an existing app release annotation.'); }
      if (record?.tag !== ref.ref.slice('refs/tags/'.length) || !runId.test(record.evidence?.run ?? '')) {
        throw new Error('Could not verify an existing app release annotation.');
      }
      return String(record.evidence.run);
    }));
    if (annotations.includes(run)) throw new Error('This source run already has an app release tag.');
  }
}

export async function recordRelease(request, { api, now, checkCommit, readCommitTime, hasFile }) {
  if (!checkCommit(request.commit)) throw new Error('The release commit must be on the approved main history.');
  const backend = request.app === 'backend';
  const evidence = backend ? { confirmedByOwner: true } : await verifyAppRelease(request, api);
  const released = releaseTime(evidence.releasedAt ?? request.record.appliedAt);
  if (released > now) throw new Error('A release cannot be recorded before it happens.');
  if (backend) {
    const committedAt = readCommitTime(request.commit);
    if (!Number.isFinite(committedAt)) throw new Error('Could not read the release commit time from Git.');
    const elapsed = released.getTime() - committedAt;
    if (elapsed < 0 || elapsed > backendApplyWindow) {
      throw new Error(`Backend appliedAt must be at or after the Git commit time and within ${backendApplyDays} days of it.`);
    }
    const paths = [...request.record.migrations.map(name => `supabase/migrations/${name}`),
      ...request.record.functions.map(name => `supabase/functions/${name}/index.ts`)];
    if (!paths.every(path => hasFile(request.commit, path))) throw new Error('Every applied backend file must exist at the release commit.');
  }
  const date = releaseDate(released);
  const datePrefix = tagPrefix(request.environment, request.scope, date);
  const prefix = request.sourceRun ? datePrefix.slice(0, -date.length) : datePrefix + '.';
  const refs = await api('/git/matching-refs/tags/' + prefix);
  if (!Array.isArray(refs) || !refs.every(value => typeof value?.ref === 'string' && value.ref.startsWith('refs/tags/' + prefix))) {
    throw new Error('Could not verify existing release tags.');
  }
  if (request.sourceRun) await rejectRecordedRun(refs, request.sourceRun, api);
  const tag = nextTag(request.environment, request.scope, date, refs.map(value => value.ref.slice('refs/tags/'.length)));
  const { sha: objectId } = await api('/git/tags', {
    tag, object: request.commit, type: 'commit',
    message: JSON.stringify({ tag, commit: request.commit, evidence,
      ...(request.sourceRun ? { ownerReported: request.record } : { release: request.record }) }, null, 2),
  });
  if (!sha.test(objectId ?? '')) throw new Error('GitHub did not return an annotated tag object.');
  // Creating a ref is atomic. A conflicting ref fails even if it points at the same object.
  await api('/git/refs', { ref: 'refs/tags/' + tag, sha: objectId });
  return tag;
}

function githubApi(repository, token) {
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repository ?? '') || !token) throw new Error('Missing GitHub Actions repository credentials.');
  return async (path, body) => {
    let response;
    try {
      response = await fetch(`https://api.github.com/repos/${repository}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(20_000), redirect: 'error',
      });
    } catch { throw new Error('GitHub request did not complete. Check existing tags before retrying.'); }
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}. Check existing tags before retrying.`);
    try { return await response.json(); } catch { throw new Error('GitHub returned an unreadable response. Check existing tags before retrying.'); }
  };
}

async function main(env) {
  if (env.MODE !== 'dry-run' && (env.MODE !== 'tag' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
      env.GITHUB_REF !== 'refs/heads/main' || env.NATIVE_RELEASE_ENABLED !== 'true' || env.CONFIRM_SUCCESS !== 'true')) {
    throw new Error('Tag creation requires an enabled main dispatch and owner confirmation.');
  }
  const request = releaseRequest({
    environment: env.RELEASE_ENVIRONMENT, app: env.APP, commit: env.RELEASE_COMMIT, sourceRun: env.SOURCE_RUN, details: env.RELEASE_DETAILS,
  });
  if (env.MODE === 'dry-run') {
    console.log('Release tag inputs are valid.');
    return;
  }
  const gitEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = args => spawnSync('git', ['--no-replace-objects', ...args], {
    cwd: root, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, maxBuffer: 4_096,
  });
  const tag = await recordRelease(request, {
    api: githubApi(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN), now: new Date(),
    checkCommit: commit => isMainAncestor(root, commit, env.GITHUB_SHA),
    readCommitTime: commit => {
      const result = git(['show', '-s', '--format=%ct', '--no-notes', commit, '--']);
      const timestamp = result.stdout?.trim();
      return result.status === 0 && /^[0-9]+$/.test(timestamp ?? '') ? Number(timestamp) * 1_000 : NaN;
    },
    hasFile: (commit, path) => git(['cat-file', '-e', `${commit}:${path}`]).status === 0,
  });
  console.log(`Created ${tag} at ${request.commit}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.env).catch(error => { console.error(error.message); process.exitCode = 1; });
}
