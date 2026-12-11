import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { checkJourneys, checkRepository, checkWorkflow, runShard } from './browser-journeys.mjs';

const roots = [];
after(() => roots.forEach(root => rmSync(root, { recursive: true, force: true })));

/** A throwaway repository with the given files (path -> contents). */
function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'journeys-'));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const journey = 'console.log("PASS");\n';
const manifest = { shards: { one: ['tests/browser/a.mjs'], two: [{ script: 'tests/browser/b.mjs', args: ['--x'], env: { K: 'v' } }] }, helpers: { 'tests/browser/h.mjs': 'shared fixture' }, manual: {} };
const files = { 'tests/browser/a.mjs': journey, 'tests/browser/b.mjs': journey, 'tests/browser/h.mjs': 'export {};\n' };

describe('checkJourneys', () => {
  test('passes when every file is a journey, helper or manual script', () => {
    assert.deepEqual(checkJourneys({ root: fixture(files), manifest }), []);
  });

  test('NEGATIVE: an orphan journey file fails and names the file and the fix', () => {
    const root = fixture({ ...files, 'tests/browser/orphan999.mjs': journey });
    const errors = checkJourneys({ root, manifest });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Orphan browser journey: tests\/browser\/orphan999\.mjs/);
    assert.match(errors[0], /no Browser QA shard runs it/);
    assert.match(errors[0], /add it to a shard in tests\/browser\/journeys\.json/);
  });

  test('NEGATIVE: a listed journey whose file is missing fails', () => {
    const errors = checkJourneys({ root: fixture({ 'tests/browser/a.mjs': journey, 'tests/browser/h.mjs': '' }), manifest });
    assert.ok(errors.some(error => /tests\/browser\/b\.mjs is listed in shard "two" but the file does not exist/.test(error)), errors.join('\n'));
  });

  test('NEGATIVE: skip, todo and only markers fail', () => {
    for (const marker of ["test.skip('x', () => {});", "describe.only('x', () => {});", "it.todo('x');"]) {
      const errors = checkJourneys({ root: fixture({ ...files, 'tests/browser/a.mjs': marker }), manifest });
      assert.ok(errors.some(error => /tests\/browser\/a\.mjs \(shard "one"\) contains a skip\/todo\/only marker/.test(error)), marker);
    }
  });

  test('NEGATIVE: an empty shard, a duplicate and a journey that is also a helper fail', () => {
    const root = fixture(files);
    assert.ok(checkJourneys({ root, manifest: { ...manifest, shards: { ...manifest.shards, three: [] } } }).some(error => /Shard "three" lists no journeys/.test(error)));
    assert.ok(checkJourneys({ root, manifest: { ...manifest, shards: { one: ['tests/browser/a.mjs'], two: ['tests/browser/a.mjs', 'tests/browser/b.mjs'] } } }).some(error => /listed more than once/.test(error)));
    assert.ok(checkJourneys({ root, manifest: { ...manifest, helpers: { 'tests/browser/a.mjs': 'oops', 'tests/browser/h.mjs': 'ok' } } }).some(error => /tests\/browser\/a\.mjs is listed as a helper but also as a journey in shard one/.test(error)));
  });

  test('NEGATIVE: helper and manual entries need a reason and an existing file', () => {
    const root = fixture(files);
    const errors = checkJourneys({ root, manifest: { ...manifest, helpers: { 'tests/browser/h.mjs': ' ' }, manual: { 'tests/browser/gone.mjs': 'was manual' } } });
    assert.ok(errors.some(error => /helpers entry tests\/browser\/h\.mjs needs a written reason/.test(error)));
    assert.ok(errors.some(error => /manual entry tests\/browser\/gone\.mjs does not exist/.test(error)));
  });

  test('a documented manual-only script is not an orphan', () => {
    const root = fixture({ ...files, 'tests/browser/manual.mjs': journey });
    assert.deepEqual(checkJourneys({ root, manifest: { ...manifest, manual: { 'tests/browser/manual.mjs': 'needs a real device' } } }), []);
  });

  test('a script outside tests/browser can be a journey', () => {
    const root = fixture({ ...files, 'scripts/extra.mjs': journey });
    assert.deepEqual(checkJourneys({ root, manifest: { ...manifest, shards: { ...manifest.shards, three: ['scripts/extra.mjs'] } } }), []);
  });
});

describe('checkWorkflow', () => {
  const workflow = '        include:\n          - shard: one\n          - shard: two\n      - name: Run shard\n        env:\n          BROWSER_SHARD: ${{ matrix.shard }}\n        run: node scripts/browser-journeys.mjs run "$BROWSER_SHARD"\n';
  test('passes when the matrix matches the manifest', () => assert.deepEqual(checkWorkflow(workflow, ['one', 'two']), []));
  test('NEGATIVE: a manifest shard missing from the matrix, and a matrix shard missing from the manifest, fail', () => {
    assert.ok(checkWorkflow(workflow, ['one', 'two', 'three']).some(error => /Shard "three" is in .* but not in the .* matrix/.test(error)));
    assert.ok(checkWorkflow(workflow, ['one']).some(error => /matrix runs shard "two" but .* does not define it/.test(error)));
  });
  test('NEGATIVE: hand-written shard commands fail', () => {
    assert.ok(checkWorkflow(workflow.replace('scripts/browser-journeys.mjs run', 'tests/browser/a.mjs #'), ['one', 'two']).some(error => /must run "node scripts\/browser-journeys\.mjs run/.test(error)));
  });
});

describe('runShard', () => {
  const quiet = () => {};
  const outcomeFor = statuses => runShard('one', { root: '/x', manifest: { shards: { one: ['a.mjs', 'b.mjs', { script: 'c.mjs', args: ['--y'] }] } }, log: quiet, run: entry => statuses[entry.script] });
  test('passes when every journey exits 0', () => {
    const outcome = outcomeFor({ 'a.mjs': { status: 0 }, 'b.mjs': { status: 0 }, 'c.mjs': { status: 0 } });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.results.length, 3);
  });
  test('NEGATIVE: a non-zero exit, a signal or a spawn error fails the shard but the rest still run', () => {
    const outcome = outcomeFor({ 'a.mjs': { status: 1 }, 'b.mjs': { status: null, signal: 'SIGKILL' }, 'c.mjs': { error: new Error('spawn failed') } });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.results.length, 3);
    assert.match(outcome.message, /3 of 3 journeys failed in shard "one"/);
  });
  test('NEGATIVE: an unknown or empty shard fails', () => {
    assert.equal(runShard('nope', { root: '/x', manifest: { shards: { one: ['a.mjs'] } }, log: quiet }).ok, false);
    assert.equal(runShard('one', { root: '/x', manifest: { shards: { one: [] } }, log: quiet }).ok, false);
  });
  test('journeys really run as child processes and a failing exit code is reported', () => {
    const root = fixture({ 'ok.mjs': 'process.exit(0);\n', 'bad.mjs': 'process.exit(3);\n', 'env.mjs': 'process.exit(process.env.K === "v" ? 0 : 4);\n' });
    const outcome = runShard('s', { root, manifest: { shards: { s: ['ok.mjs', 'bad.mjs', { script: 'env.mjs', env: { K: 'v' } }] } }, log: quiet });
    assert.deepEqual(outcome.results.map(item => item.status), ['passed', 'failed', 'passed']);
    assert.match(outcome.results[1].detail, /exit 3/);
  });
});

test('the real repository is consistent: no orphan journeys, matrix matches manifest', () => {
  assert.deepEqual(checkRepository(join(import.meta.dirname, '..')), []);
});
