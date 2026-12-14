import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { load } from 'js-yaml';
import { evaluateAudit } from './dependency-audit.mjs';

const path = 'node_modules/transitive';
const advisory = 'GHSA-abcd-1234-efgh';
const packages = { [path]: { version: '1.2.3' } };
const exception = { advisory, path, version: '1.2.3', expires: '2026-12-26', reason: 'Reviewed fixture' };
const report = (severity = 'high') => ({
  auditReportVersion: 2,
  vulnerabilities: {
    transitive: { severity, nodes: [path], via: [{ source: 123, url: `https://github.com/advisories/${advisory}`, severity }] },
    parent: { severity, nodes: ['node_modules/parent'], via: ['transitive'] },
  },
});
const blocked = (audit, allowlist = [], today = '2026-12-25') =>
  evaluateAudit(audit, packages, allowlist, today).filter(finding => finding.blocking);

test('high and critical block, moderate is reported, and transitive parents are not counted twice', () => {
  assert.equal(blocked(report()).length, 1);
  assert.equal(blocked(report('critical'), [exception]).length, 1);
  const findings = evaluateAudit(report('moderate'), packages, [], '2026-12-25');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].status, 'reported');
});

test('a high exception needs the exact advisory, path and version and stops at UTC expiry', () => {
  assert.equal(blocked(report(), [exception]).length, 0);
  for (const changed of [{ advisory: 'GHSA-abcd-1234-0000' }, { path: 'node_modules/other' }, { version: '1.2.4' }]) {
    assert.equal(blocked(report(), [{ ...exception, ...changed }]).length, 1);
  }
  assert.match(blocked(report(), [exception], '2026-12-26')[0].status, /expired/);
});

test('invalid exceptions, registry errors and untraceable advisories fail closed', () => {
  assert.throws(() => blocked(report(), [{ ...exception, expires: '2026-02-30' }]), /Invalid audit exception/);
  assert.throws(() => blocked(report(), [exception, exception]), /Duplicate audit exception/);
  assert.throws(() => blocked({ error: { code: 'E503' } }), /usable v2 advisory report/);
  const malformed = report();
  delete malformed.vulnerabilities.transitive;
  assert.throws(() => blocked(malformed), /unresolved dependency advisory/);
});

test('the CLI audits both locks independently and never applies workspace exceptions to EAS', t => {
  const root = mkdtempSync(join(tmpdir(), 'dependency-audit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['.github/tools/eas', '.github/scripts', 'docs/policy']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  const script = join(root, '.github/scripts/dependency-audit.mjs');
  copyFileSync(new URL('./dependency-audit.mjs', import.meta.url), script);
  const write = (file, value) => writeFileSync(join(root, file), JSON.stringify(value));
  write('package-lock.json', { packages });
  write('docs/policy/npm-audit-allowlist.json', [{ ...exception, expires: '2999-01-01' }]);
  write('report.json', report());
  writeFileSync(join(root, 'npm'), `#!/bin/sh
[ "$1" = audit ] && [ "$2" = --package-lock-only ] || exit 2
/bin/cat report.json
exit 1
`, { mode: 0o755 });
  const run = () => spawnSync(process.execPath, [script], {
    cwd: root, env: { PATH: root, LC_ALL: 'C' }, encoding: 'utf8', timeout: 10000,
  });
  const tool = '.github/tools/eas';
  write(`${tool}/package-lock.json`, { packages });
  write(`${tool}/report.json`, report());
  const high = run();
  assert.equal(high.status, 1, high.stderr);
  assert.match(high.stdout, /accepted until 2999-01-01[\s\S]*Auditing \.github\/tools\/eas\/package-lock.json[\s\S]*1 blocking/);

  write(`${tool}/package-lock.json`, { packages: { [path]: { version: '2.0.0' } } });
  write(`${tool}/report.json`, report('moderate'));
  const moderate = run();
  assert.equal(moderate.status, 0, moderate.stderr);
  assert.match(moderate.stdout, /transitive@2\.0\.0: reported/);
  write(`${tool}/report.json`, { error: { code: 'E503' } });
  const malformed = run();
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /usable v2 advisory report/);

  write('report.json', report('critical'));
  write(`${tool}/report.json`, report('low'));
  const critical = run();
  assert.equal(critical.status, 1);
  assert.match(critical.stdout, /critical .*blocked[\s\S]*low .*reported/);
});

const readConfig = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

test('Dependabot checks the isolated EAS npm tree weekly', () => {
  const { updates } = load(readConfig('dependabot.yml'));
  const eas = updates.find(entry =>
    entry['package-ecosystem'] === 'npm' && entry.directory === '/.github/tools/eas');
  assert.equal(eas?.schedule?.interval, 'weekly');
});

test('the EAS manifest and all locked copies use the reviewed tar and ws overrides', () => {
  const { overrides } = JSON.parse(readConfig('tools/eas/package.json'));
  const { packages } = JSON.parse(readConfig('tools/eas/package-lock.json'));
  assert.deepEqual(overrides, { tar: '8.1.8', ws: '8.23.2' });
  for (const [name, version] of Object.entries(overrides)) {
    const copies = Object.entries(packages).filter(([key]) => key.endsWith(`node_modules/${name}`));
    assert.ok(copies.length > 0, name);
    for (const [key, pkg] of copies) assert.equal(pkg.version, version, key);
  }
});

test('App CI grants only contents read and no job overrides that permission', () => {
  const workflow = load(readConfig('workflows/app-ci.yml'));
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  for (const [name, job] of Object.entries(workflow.jobs)) {
    assert.equal(job.permissions, undefined, name);
  }
});
