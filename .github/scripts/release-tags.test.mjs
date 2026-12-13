import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { nextTag, parseTag, recordRelease, releaseDate, releaseRequest, verifyAppRelease } from './release-tags.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const workflow = name => load(readFileSync(new URL('../workflows/' + name, import.meta.url), 'utf8'));
const commit = 'a'.repeat(40);
const uuid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const store = { android: { version: '0.1.0', build: '7' } };
const app = 'ammu-sammu-customer';
const migration = '20000101000000_fixture.sql';
const date = '26.12.12';
const releasedAt = '2026-12-11T18:30:00Z';
const backendCommitAt = '2026-12-11T17:30:00Z';
const now = new Date('2026-12-13T07:00:00Z');

function nativeRequest(overrides = {}) {
  return releaseRequest({ app, environment: 'staging', commit, sourceRun: '7', details: JSON.stringify(store), ...overrides });
}

test('release tags validate known scopes, calendar dates and canonical positive sequences', () => {
  for (const [tag, scope, sequence] of [
    ['release/prod_ammu-sammu_customer_24.02.29.1', 'ammu-sammu_customer', 1],
    ['release/staging_kokani-dine-inn_admin_24.02.29.2', 'kokani-dine-inn_admin', 2],
    ['release/prod_backend_24.02.29.3', 'backend', 3],
  ]) {
    assert.equal(parseTag(tag).scope, scope);
    assert.equal(parseTag(tag).sequence, sequence);
    assert.equal(parseTag(tag).date, '24.02.29');
  }
  for (const name of [
    'release/dev_backend_26.12.12.1', 'release/prod_other_admin_26.12.12.1', 'release/prod_ammu-sammu_owner_26.12.12.1',
    'release/prod_backend_26.02.29.1', 'release/prod_backend_26.13.12.1', 'release/prod_backend_26.00.12.1',
    'release/prod_backend_26.12.00.1', 'release/prod_backend_26.12.12.01', 'release/prod_backend_26.12.12.0',
    'release/prod_backend_26.12.12.' + '9'.repeat(16), 'backend_26.12.12.1',
  ]) assert.throws(() => parseTag(name), /Invalid release tag/);
});

test('the sequence rolls at IST midnight, is scoped to the destination, and refuses duplicates and gaps', () => {
  assert.equal(releaseDate(new Date('2026-12-11T18:29:59Z')), '26.12.11');
  assert.equal(releaseDate(new Date(releasedAt)), date);
  const prefix = 'release/staging_ammu-sammu_customer_' + date;
  const seen = [prefix + '.2', 'release/prod_ammu-sammu_customer_' + date + '.99',
    'release/staging_ammu-sammu_admin_' + date + '.9', prefix + '.1', 'release/staging_ammu-sammu_customer_26.12.11.5'];
  assert.equal(nextTag('staging', 'ammu-sammu_customer', date, seen), prefix + '.3');
  const doubleDigits = Array.from({ length: 11 }, (_, index) => `${prefix}.${index + 1}`).reverse();
  assert.equal(nextTag('staging', 'ammu-sammu_customer', date, doubleDigits), prefix + '.12');
  assert.equal(nextTag('prod', 'backend', date, seen), 'release/prod_backend_26.12.12.1');
  for (const invalid of [['.1', '.1'], ['.1', '.3'], ['.2']]) {
    assert.throws(() => nextTag('staging', 'ammu-sammu_customer', date, invalid.map(tail => prefix + tail)), /duplicate or gap/);
  }
  assert.throws(() => nextTag('staging', 'ammu-sammu_customer', date, [prefix + '.01']), /Invalid release tag/);
});

test('tag requests require the full SHA and only accept bounded release details for the selected target', () => {
  assert.deepEqual(nativeRequest().record, store);
  for (const invalid of [{ commit: 'fixture' }, { app: '../backend' }, { sourceRun: 'latest' }, { details: '{}' },
    { details: '{"android":{"version":"0.1.0","build":"fixture"}}' }, { details: '{"android":{"version":"0.1.0","build":"7","extra":"fixture"}}' }]) {
    assert.throws(() => nativeRequest(invalid), /Choose prod|recorded EAS/);
  }
  const backend = { app: 'backend', environment: 'prod', commit };
  assert.equal(releaseRequest({ ...backend, details: JSON.stringify({ migrations: [migration], functions: [], appliedAt: releasedAt }) }).scope, 'backend');
  for (const invalid of [{ migrations: [migration, migration], functions: [] }, { migrations: [], functions: [] },
    { migrations: ['../escape.sql'], functions: ['fixture'] }, { migrations: [], functions: ['../fixture'] }]) {
    assert.throws(() => releaseRequest({ ...backend, details: JSON.stringify({ ...invalid, appliedAt: releasedAt }) }), /List the applied/);
  }
});

test('backend requests cap both lists at 100 entries', () => {
  const migrations = Array.from({ length: 101 }, (_, i) => `20000101000000_fixture_${i}.sql`);
  const functions = Array.from({ length: 101 }, (_, i) => `fixture-${i}`);
  const request = (migrations, functions) => releaseRequest({ app: 'backend', environment: 'prod', commit,
    details: JSON.stringify({ migrations, functions, appliedAt: releasedAt }) });
  assert.equal(request(migrations.slice(0, 100), functions.slice(0, 100)).scope, 'backend');
  assert.throws(() => request(migrations, []), /up to 100 entries per list/);
  assert.throws(() => request([], functions), /up to 100 entries per list/);
});

function evidence({ run = {}, job = {}, step = {} } = {}) {
  const finished = { conclusion: 'success', status: 'completed' };
  return async path => {
    if (path === '/actions/runs/7') return {
      ...finished, path: '.github/workflows/manual-eas-build.yml', event: 'workflow_dispatch', head_branch: 'main',
      head_sha: commit, display_title: `Native build | build | ${app} | android | preview`, run_attempt: 2, ...run,
    };
    assert.equal(path, '/actions/runs/7/attempts/2/jobs');
    return { jobs: [{ ...finished, name: 'build', steps: [
      { ...finished, name: 'Start the approved EAS build', completed_at: releasedAt, ...step },
    ], ...job }] };
  };
}

test('only an exact successful live run and live step can provide app release evidence', async () => {
  assert.deepEqual(await verifyAppRelease(nativeRequest(), evidence()), { workflow: 'manual-eas-build.yml', run: '7', attempt: 2, releasedAt });
  for (const untrusted of [
    { event: 'push' }, { head_branch: 'fixture' }, { conclusion: 'failure' }, { status: 'in_progress' },
    { head_sha: 'b'.repeat(40) }, { path: '.github/workflows/app-ci.yml' }, { run_attempt: 0 },
    { display_title: `Native build | dry-run | ${app} | android | preview` },
    { display_title: 'Native build | build | ammu-sammu-admin | android | preview' },
    { display_title: `Native build | build | ${app} | ios | preview` },
    { display_title: `Native build | build | ${app} | android | production` },
    { display_title: `Native build | build | ${app} | android | preview | fixture` },
  ]) await assert.rejects(verifyAppRelease(nativeRequest(), evidence({ run: untrusted })), /must match/);
  for (const options of [{ job: { conclusion: 'skipped' } }, { step: { conclusion: 'skipped' } },
    { step: { name: 'Verify inputs offline' } }]) {
    await assert.rejects(verifyAppRelease(nativeRequest(), evidence(options)), /live release step did not run/);
  }
  await assert.rejects(verifyAppRelease(nativeRequest({ environment: 'prod' }), evidence()), /must match/);
  await assert.rejects(verifyAppRelease(nativeRequest({ environment: 'prod' }), evidence({
    run: { display_title: `Native build | build | ${app} | android | production` },
  })), /must match/);
  await assert.rejects(verifyAppRelease(nativeRequest(), evidence({ step: { completed_at: 'fixture' } })), /UTC release timestamp/);
});

test('production records the verified submitted build commit or the OTA publish commit', async () => {
  const native = nativeRequest({ environment: 'prod' });
  const submit = evidence({
    run: { head_sha: 'b'.repeat(40), path: '.github/workflows/manual-eas-submit.yml',
      display_title: `Native submit | submit | ${app} | android | ${commit} | ${uuid}` },
    job: { name: 'submit' }, step: { name: 'Send the approved build to internal testing' },
  });
  assert.equal((await verifyAppRelease(native, submit)).easBuild, uuid);
  await assert.rejects(verifyAppRelease(nativeRequest(), submit), /must match/);
  await assert.rejects(verifyAppRelease({ ...native, commit: 'b'.repeat(40) }, submit), /must match/);
  const update = evidence({
    run: { path: '.github/workflows/manual-eas-update.yml', display_title: `Native OTA | publish | ${app} | android | production` },
    job: { name: 'publish' }, step: { name: 'Publish the OTA update after fingerprint verification' },
  });
  assert.equal((await verifyAppRelease(native, update)).workflow, 'manual-eas-update.yml');
  await assert.rejects(verifyAppRelease(nativeRequest(), update), /must match/);
});

test('the tag points to the verified commit and atomic ref creation never overwrites a tag', async () => {
  const tag = 'release/staging_ammu-sammu_customer_26.12.12.2';
  const paths = [];
  const objectId = 'b'.repeat(40);
  const request = nativeRequest();
  const api = async (path, body) => {
    paths.push(path);
    if (path.startsWith('/actions/')) return evidence()(path);
    if (path.startsWith('/git/matching-refs/')) {
      assert.equal(path, '/git/matching-refs/tags/release/staging_ammu-sammu_customer_');
      return [{ ref: 'refs/tags/' + tag.slice(0, -1) + '1', object: { type: 'tag', sha: 'c'.repeat(40) } }];
    }
    if (path === '/git/tags/' + 'c'.repeat(40)) return { message: JSON.stringify({ tag: tag.slice(0, -1) + '1', evidence: { run: '6' } }) };
    if (path === '/git/tags') {
      assert.deepEqual([body.type, body.object, body.tag], ['commit', commit, tag]);
      assert.deepEqual(JSON.parse(body.message), { tag, commit, evidence: { workflow: 'manual-eas-build.yml', run: '7', attempt: 2, releasedAt }, ownerReported: store });
      return { sha: objectId };
    }
    assert.equal(path, '/git/refs');
    assert.deepEqual(body, { ref: 'refs/tags/' + tag, sha: objectId });
    throw new Error('Ref already exists');
  };
  await assert.rejects(recordRelease(request, { now, checkCommit: sha => sha === commit, api }), /Ref already exists/);
  assert.deepEqual(paths.slice(-2), ['/git/tags', '/git/refs']);
  await assert.rejects(recordRelease(request, { now, checkCommit: () => false, api: () => assert.fail('unexpected API call') }), /approved main/);
});

test('a source run can have only one tag even after a rerun changes its release date', async () => {
  const objectId = 'b'.repeat(40);
  for (const recordedDate of ['26.12.11', '26.12.12']) {
    const tag = `release/staging_ammu-sammu_customer_${recordedDate}.1`;
    const api = async (path, body) => {
      assert.equal(body, undefined, 'duplicate check must precede all writes');
      if (path.startsWith('/actions/')) return evidence()(path);
      if (path.startsWith('/git/matching-refs/')) return [{ ref: 'refs/tags/' + tag, object: { type: 'tag', sha: objectId } }];
      assert.equal(path, '/git/tags/' + objectId);
      return { message: JSON.stringify({ tag, evidence: { run: '7', attempt: 1 } }) };
    };
    await assert.rejects(recordRelease(nativeRequest(), { now, checkCommit: () => true, api }), /source run already has an app release tag/);
  }
});

test('duplicate source runs are found in a later annotation batch', async () => {
  const refs = Array.from({ length: 9 }, (_, i) => ({
    ref: `refs/tags/release/staging_ammu-sammu_customer_26.12.12.${i + 1}`,
    object: { type: 'tag', sha: 'a'.repeat(39) + i },
  }));
  const inspected = [];
  const api = async (path, body) => {
    assert.equal(body, undefined, 'duplicate check must precede all writes');
    if (path.startsWith('/actions/')) return evidence()(path);
    if (path.startsWith('/git/matching-refs/')) return refs;
    const ref = refs.find(value => path === '/git/tags/' + value.object.sha);
    assert.ok(ref, path);
    inspected.push(ref.ref);
    const index = refs.indexOf(ref);
    return { message: JSON.stringify({ tag: ref.ref.slice('refs/tags/'.length),
      evidence: { run: index === 8 ? '7' : String(index + 8) } }) };
  };
  await assert.rejects(recordRelease(nativeRequest(), { now, checkCommit: () => true, api }), /source run already has an app release tag/);
  assert.deepEqual(inspected, refs.map(ref => ref.ref));
});

test('a lightweight app tag under the release prefix blocks tag creation', async () => {
  const api = async (path, body) => {
    assert.equal(body, undefined, 'unverifiable evidence must prevent writes');
    if (path.startsWith('/actions/')) return evidence()(path);
    assert.equal(path, '/git/matching-refs/tags/release/staging_ammu-sammu_customer_');
    return [{ ref: 'refs/tags/release/staging_ammu-sammu_customer_26.12.11.1', object: { type: 'commit', sha: commit } }];
  };
  await assert.rejects(recordRelease(nativeRequest(), { now, checkCommit: () => true, api }), /existing app release annotation/);
});

test('an unreadable app tag annotation prevents another release record', async () => {
  const objectId = 'b'.repeat(40);
  const tag = 'release/staging_ammu-sammu_customer_26.12.11.1';
  for (const message of ['fixture', JSON.stringify({ tag, evidence: {} })]) {
    const api = async (path, body) => {
      assert.equal(body, undefined, 'unverifiable evidence must prevent writes');
      if (path.startsWith('/actions/')) return evidence()(path);
      if (path.startsWith('/git/matching-refs/')) return [{ ref: 'refs/tags/' + tag, object: { type: 'tag', sha: objectId } }];
      assert.equal(path, '/git/tags/' + objectId);
      return { message };
    };
    await assert.rejects(recordRelease(nativeRequest(), { now, checkCommit: () => true, api }), /existing app release annotation/);
  }
});

test('backend annotations record deployments and allow successive same-day tags', async () => {
  const record = { migrations: [migration], functions: ['fixture'], appliedAt: releasedAt };
  const request = releaseRequest({ app: 'backend', environment: 'prod', commit, details: JSON.stringify(record) });
  const prefix = 'release/prod_backend_' + date + '.';
  const checked = [];
  const annotations = new Map();
  const refs = [];
  const api = async (path, body) => {
    if (path === '/git/matching-refs/tags/' + prefix) return refs;
    if (path === '/git/tags') {
      const annotation = JSON.parse(body.message);
      assert.deepEqual(annotation, { tag: prefix + (refs.length + 1), commit, evidence: { confirmedByOwner: true }, release: record });
      const sha = 'b'.repeat(39) + refs.length;
      annotations.set(sha, annotation);
      return { sha };
    }
    assert.equal(path, '/git/refs');
    assert.equal(body.ref, 'refs/tags/' + annotations.get(body.sha).tag);
    refs.push({ ref: body.ref, object: { type: 'tag', sha: body.sha } });
  };
  const options = { api, now, checkCommit: () => true, readCommitTime(sha) {
    assert.equal(sha, commit);
    return Date.parse(backendCommitAt);
  }, hasFile(sha, path) {
    assert.equal(sha, commit);
    checked.push(path);
    return true;
  } };
  assert.equal(await recordRelease(request, options), prefix + '1');
  assert.equal(await recordRelease(request, options), prefix + '2');
  const deployedPaths = [`supabase/migrations/${migration}`, 'supabase/functions/fixture/index.ts'];
  assert.deepEqual(checked, [...deployedPaths, ...deployedPaths]);
  await assert.rejects(recordRelease(request, { ...options, hasFile: () => false,
    api: () => assert.fail('unexpected API call') }), /applied backend file/);
});

test('backend completion must be within 30 days of the Git committer timestamp and no later than now', async () => {
  const request = releaseRequest({ app: 'backend', environment: 'prod', commit,
    details: JSON.stringify({ migrations: [], functions: ['fixture'], appliedAt: releasedAt }) });
  const options = { now, checkCommit: () => true, hasFile: () => true };
  const noApi = () => assert.fail('invalid time must prevent API calls');
  for (const invalid of ['2026-12-11T18:30:01Z', '2026-11-11T18:29:59Z']) {
    await assert.rejects(recordRelease(request, { ...options, readCommitTime: () => Date.parse(invalid), api: noApi }), /within 30 days/);
  }
  await assert.rejects(recordRelease(request, { ...options, readCommitTime: () => NaN, api: noApi }), /Could not read the release commit time/);
  await assert.rejects(recordRelease(request, { ...options, now: new Date('2026-12-11T18:29:59Z'),
    readCommitTime: () => Date.parse(backendCommitAt), api: noApi }), /cannot be recorded before/);
  const api = async path => {
    if (path.startsWith('/git/matching-refs/')) return [];
    if (path === '/git/tags') return { sha: 'b'.repeat(40) };
    assert.equal(path, '/git/refs');
  };
  for (const valid of [releasedAt, '2026-11-11T18:30:00Z']) {
    assert.equal(await recordRelease(request, { ...options, readCommitTime: () => Date.parse(valid), api }),
      'release/prod_backend_26.12.12.1');
  }
});

test('release tags are manual only, use no Expo credentials, and scope tag writes to release approval', () => {
  const spec = workflow('manual-release-tag.yml');
  assert.deepEqual(Object.keys(spec.on), ['workflow_dispatch']);
  const inputs = spec.on.workflow_dispatch.inputs;
  assert.equal(inputs.mode.default, 'dry-run');
  assert.equal(inputs.confirm_success.default, false);
  assert.deepEqual(spec.permissions, { contents: 'read' });
  assert.equal(spec['run-name'], 'Record ${{ inputs.environment }} release for ${{ inputs.app }}');
  assert.doesNotMatch(JSON.stringify(spec), /secrets\.|EXPO_TOKEN/);
  const { validate, tag } = spec.jobs;
  assert.equal(validate.environment, undefined);
  assert.equal(validate.permissions, undefined);
  assert.doesNotMatch(JSON.stringify(validate), /GITHUB_TOKEN/);
  assert.equal(validate.steps.at(-1).env.MODE, 'dry-run');
  assert.equal(tag.needs, 'validate');
  assert.equal(tag.environment, 'release');
  assert.equal(tag['timeout-minutes'], 5);
  assert.deepEqual(tag.permissions, { actions: 'read', contents: 'write' });
  assert.deepEqual(tag.concurrency, { group: 'release-tags', 'cancel-in-progress': false });
  assert.deepEqual(tag.if.split(' && '), ["github.event_name == 'workflow_dispatch'", "github.ref == 'refs/heads/main'",
    "inputs.mode == 'tag'", "vars.NATIVE_RELEASE_ENABLED == 'true'", 'inputs.confirm_success == true']);
  assert.equal(tag.steps.at(-1).env.GITHUB_TOKEN, '${{ github.token }}');
  assert.deepEqual(tag.steps.find(step => step.uses?.startsWith('actions/checkout@')).with,
    { ref: '${{ github.sha }}', 'persist-credentials': false, 'fetch-depth': 0 });
  for (const step of [...validate.steps, ...tag.steps]) {
    if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}$/);
    assert.doesNotMatch(step.run ?? '', /\$\{\{/);
    assert.doesNotMatch(step.run ?? '', /\beas(?:-cli)?\s/);
    assert.doesNotMatch(step.run ?? '', /\b(?:GITHUB_TOKEN|GITHUB_ENV)\b/);
    if (step.uses?.startsWith('actions/checkout')) assert.equal(step.with['persist-credentials'], false);
  }
  for (const [file, title, separator] of [
    ['manual-eas-build.yml', 'Native build', 'profile'],
    ['manual-eas-update.yml', 'Native OTA', 'channel'],
    ['manual-eas-submit.yml', 'Native submit', 'release_commit'],
  ]) {
    const fields = ['inputs.mode', 'inputs.app', 'inputs.platform', 'inputs.' + separator];
    if (separator === 'release_commit') fields.push('inputs.build_id');
    assert.equal(workflow(file)['run-name'], [title, ...fields.map(field => '$' + '{{ ' + field + ' }}')].join(' | '));
  }
});

test('the actual tag entry point can dry-run with no credentials and refuses every invalid write gate', () => {
  const env = { MODE: 'tag', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
    NATIVE_RELEASE_ENABLED: 'true', CONFIRM_SUCCESS: 'true', RELEASE_ENVIRONMENT: 'staging', APP: app,
    RELEASE_COMMIT: commit, SOURCE_RUN: '7', RELEASE_DETAILS: JSON.stringify(store) };
  const run = overrides => spawnSync(process.execPath, ['.github/scripts/release-tags.mjs'], { cwd: root, encoding: 'utf8', env: { ...env, ...overrides } });
  const dry = run({ MODE: 'dry-run', NATIVE_RELEASE_ENABLED: '', CONFIRM_SUCCESS: '' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /inputs are valid/);
  for (const value of [{ GITHUB_EVENT_NAME: 'push' }, { GITHUB_REF: 'refs/tags/fixture' },
    { NATIVE_RELEASE_ENABLED: 'false' }, { CONFIRM_SUCCESS: '' }, { MODE: 'TAG' }]) {
    const invalid = run(value);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /enabled main dispatch and owner confirmation/);
  }
});

function tagEntryFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'release-tag-entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    PATH: dirname(process.execPath) + ':' + process.env.PATH, HOME: dir, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (args, overrides) => {
    const result = spawnSync('git', args, { cwd: dir, env: { ...env, ...overrides }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  for (const name of ['config/app-targets.json', '.github/scripts/release-tags.mjs',
    '.github/scripts/native-submit.mjs', '.github/scripts/native-build.mjs']) {
    const target = join(dir, name);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(root, name), target);
  }
  const commitFile = (name, time = backendCommitAt) => {
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '--allow-empty', '-qm', name], { GIT_AUTHOR_DATE: '2026-12-11T16:30:00Z', GIT_COMMITTER_DATE: time });
    return git(['rev-parse', 'HEAD']);
  };
  git(['init', '--quiet', '--initial-branch=main', '--template=']);
  mkdirSync(join(dir, 'supabase/functions/fixture'), { recursive: true });
  writeFileSync(join(dir, 'supabase/functions/fixture/index.ts'), 'export {};');
  git(['add', 'supabase']);
  const ancestor = commitFile('base');
  git(['switch', '--quiet', '-c', 'fixture']);
  const offMain = commitFile('side');
  git(['switch', '--quiet', 'main']);
  const approved = commitFile('approved', '2026-12-12T03:30:00Z');
  const calls = join(dir, 'calls.log');
  const githubEnv = join(dir, 'github.env');
  const token = 'token+fixture';
  const preload = join(dir, 'fake-github.mjs');
  writeFileSync(preload, `
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url, options) => {
  assert.equal(options.headers.Authorization, 'Bearer ' + process.env.GITHUB_TOKEN);
  assert.equal(options.redirect, 'error');
  const parsed = new URL(url);
  assert.equal(parsed.origin, 'https://api.github.com');
  const path = parsed.pathname.replace(/^\\/repos\\/fixture\\/fixture/, '');
  appendFileSync(process.env.FIXTURE_CALLS, options.method + ' ' + path + '\\n');
  if (process.env.FIXTURE_FAILURE === 'transport') throw new Error(process.env.GITHUB_TOKEN);
  if (process.env.FIXTURE_FAILURE === 'decode') return new Response(process.env.GITHUB_TOKEN);
  if (process.env.FIXTURE_FAILURE === 'remote') return new Response(process.env.GITHUB_TOKEN, { status: 403 });
  if (path.startsWith('/git/matching-refs/')) return Response.json([]);
  if (path === '/git/tags') return Response.json({ sha: 'b'.repeat(40) });
  assert.equal(path, '/git/refs');
  return Response.json({});
};
`);
  const step = workflow('manual-release-tag.yml').jobs.tag.steps.at(-1);
  function invoke(releaseCommit, failure = '', appliedAt = releasedAt) {
    writeFileSync(calls, '');
    writeFileSync(githubEnv, '');
    const result = spawnSync('bash', ['-euo', 'pipefail', '-c', step.run], {
      cwd: dir, encoding: 'utf8', env: {
        ...env, MODE: 'tag', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: approved,
        CONFIRM_SUCCESS: 'true', NATIVE_RELEASE_ENABLED: 'true', GITHUB_REPOSITORY: 'fixture/fixture', GITHUB_TOKEN: token,
        GITHUB_ENV: githubEnv, APP: 'backend', RELEASE_ENVIRONMENT: 'staging', RELEASE_COMMIT: releaseCommit,
        RELEASE_DETAILS: JSON.stringify({ migrations: [], functions: ['fixture'], appliedAt }),
        NODE_OPTIONS: '--import=' + preload, FIXTURE_CALLS: calls, FIXTURE_FAILURE: failure,
      },
    });
    return { ...result, calls: readFileSync(calls, 'utf8'), githubEnv: readFileSync(githubEnv, 'utf8') };
  }
  return { invoke, token, offMain, ancestor };
}

test('the protected tag entry point refuses an off-main commit and accepts a main ancestor', t => {
  const { invoke, offMain, ancestor } = tagEntryFixture(t);
  const rejected = invoke(offMain);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /approved main history/);
  assert.equal(rejected.calls, '');
  const accepted = invoke(ancestor);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /^Created release\/staging_backend_/);
  assert.deepEqual(accepted.calls.trimEnd().split('\n'), [
    'GET /git/matching-refs/tags/release/staging_backend_26.12.12.', 'POST /git/tags', 'POST /git/refs',
  ]);
});

test('the protected backend tag step reads the selected commit’s Git committer time', t => {
  const { invoke, ancestor } = tagEntryFixture(t);
  const rejected = invoke(ancestor, '', '2026-12-11T17:29:59Z');
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /at or after the Git commit time/);
  assert.equal(rejected.calls, '');
  const accepted = invoke(ancestor, '', backendCommitAt);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.calls, /POST \/git\/refs/);
});

test('the protected tag step keeps credentials out of logs and GITHUB_ENV', t => {
  const { invoke, token, ancestor } = tagEntryFixture(t);
  for (const [failure, status, diagnostic] of [
    ['', 0, /Created release/], ['transport', 1, /GitHub request did not complete/],
    ['decode', 1, /GitHub returned an unreadable response/], ['remote', 1, /GitHub returned HTTP 403/],
  ]) {
    const result = invoke(ancestor, failure);
    const logs = result.stdout + result.stderr;
    assert.equal(result.status, status, logs);
    assert.ok(!logs.includes(token));
    assert.equal(result.githubEnv, '');
    assert.match(logs, diagnostic);
  }
});
