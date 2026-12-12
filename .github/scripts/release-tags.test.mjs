import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
  ]) await assert.rejects(verifyAppRelease(nativeRequest(), evidence({ run: untrusted })), /must match/);
  for (const options of [{ job: { conclusion: 'skipped' } }, { step: { conclusion: 'skipped' } },
    { step: { name: 'Verify inputs offline' } }]) {
    await assert.rejects(verifyAppRelease(nativeRequest(), evidence(options)), /live release step did not run/);
  }
  await assert.rejects(verifyAppRelease(nativeRequest({ environment: 'prod' }), evidence()), /must match/);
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
      assert.equal(path, '/git/matching-refs/tags/release/staging_ammu-sammu_customer_26.12.12.');
      return [{ ref: 'refs/tags/' + tag.slice(0, -1) + '1' }];
    }
    if (path === '/git/tags') {
      assert.deepEqual([body.type, body.object, body.tag], ['commit', commit, tag]);
      assert.deepEqual(JSON.parse(body.message), { tag, commit, evidence: { workflow: 'manual-eas-build.yml', run: '7', attempt: 2, releasedAt }, release: store });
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

test('backend annotations record the owner-confirmed migration filenames and function deploys', async () => {
  const record = { migrations: [migration], functions: ['fixture'], appliedAt: releasedAt };
  const request = releaseRequest({ app: 'backend', environment: 'prod', commit, details: JSON.stringify(record) });
  const tag = 'release/prod_backend_' + date + '.1';
  const checked = [];
  const api = async (path, body) => {
    if (path.startsWith('/git/matching-refs/')) return [];
    if (path === '/git/tags') {
      assert.deepEqual(JSON.parse(body.message), { tag, commit, evidence: { confirmedByOwner: true }, release: record });
      return { sha: 'b'.repeat(40) };
    }
    assert.equal(path, '/git/refs');
  };
  assert.equal(await recordRelease(request, { api, now, checkCommit: () => true, hasFile(sha, path) {
    assert.equal(sha, commit);
    checked.push(path);
    return true;
  } }), tag);
  await assert.rejects(recordRelease(request, { api, now: new Date('2026-12-11T18:29:00Z'), checkCommit: () => true, hasFile: () => true }), /cannot be recorded before/);
  assert.deepEqual(checked, [`supabase/migrations/${migration}`, 'supabase/functions/fixture/index.ts']);
  await assert.rejects(recordRelease(request, { now, checkCommit: () => true, hasFile: () => false,
    api: () => assert.fail('unexpected API call') }), /applied backend file/);
});

test('release tags are manual only, use no Expo credentials, and scope tag writes to release approval', () => {
  const spec = workflow('manual-release-tag.yml');
  assert.deepEqual(Object.keys(spec.on), ['workflow_dispatch']);
  const inputs = spec.on.workflow_dispatch.inputs;
  assert.equal(inputs.mode.default, 'dry-run');
  assert.equal(inputs.confirm_success.default, false);
  assert.deepEqual(spec.permissions, { contents: 'read' });
  assert.doesNotMatch(JSON.stringify(spec), /secrets\.|EXPO_TOKEN/);
  const { validate, tag } = spec.jobs;
  assert.equal(validate.environment, undefined);
  assert.equal(validate.permissions, undefined);
  assert.doesNotMatch(JSON.stringify(validate), /GITHUB_TOKEN/);
  assert.equal(validate.steps.at(-1).env.MODE, 'dry-run');
  assert.equal(tag.needs, 'validate');
  assert.equal(tag.environment, 'release');
  assert.deepEqual(tag.permissions, { actions: 'read', contents: 'write' });
  assert.deepEqual(tag.concurrency, { group: 'release-tags', 'cancel-in-progress': false });
  assert.deepEqual(tag.if.split(' && '), ["github.event_name == 'workflow_dispatch'", "github.ref == 'refs/heads/main'",
    "inputs.mode == 'tag'", "vars.NATIVE_RELEASE_ENABLED == 'true'", 'inputs.confirm_success == true']);
  assert.equal(tag.steps.at(-1).env.GITHUB_TOKEN, '${{ github.token }}');
  for (const step of [...validate.steps, ...tag.steps]) {
    if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}$/);
    assert.doesNotMatch(step.run ?? '', /\$\{\{/);
    assert.doesNotMatch(step.run ?? '', /\beas(?:-cli)?\s/);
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
