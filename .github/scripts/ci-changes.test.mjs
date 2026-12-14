import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify } from './ci-changes.mjs';

const on = flags => Object.entries(flags).filter(([name, value]) => value && name !== 'secrets').map(([name]) => name).sort();
const allJobs = {
  secrets: true,
  static_analysis: true,
  app: true,
  browser: true,
  db: true,
  functions: true,
  scripts: true,
  workflows: false,
  docs_only: false,
  all: true,
};
const workflowJobs = { ...allJobs, workflows: true };
const classifier = fileURLToPath(new URL('./ci-changes.mjs', import.meta.url));

function diffFixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-changes-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '--quiet', '--template=');
  git('config', 'user.name', 'CI test');
  git('config', 'user.email', 'ci@example.invalid');
  git('config', 'commit.gpgSign', 'false');

  const commit = file => {
    const path = join(cwd, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'fixture\n');
    git('add', '--', file);
    git('commit', '--quiet', '-m', file);
    return git('rev-parse', 'HEAD');
  };

  const publishedFlags = base => {
    const output = join(cwd, 'github-output');
    writeFileSync(output, '');
    execFileSync(process.execPath, [classifier], {
      cwd,
      env: { ...env, GITHUB_EVENT_NAME: 'pull_request', BASE_SHA: base, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: '' },
    });
    return Object.fromEntries(readFileSync(output, 'utf8').trimEnd().split('\n').map(line => {
      const separator = line.indexOf('=');
      return [line.slice(0, separator), line.slice(separator + 1)];
    }));
  };
  return { commit, publishedFlags };
}

test('docs-only changes still scan committed secrets', () => {
  const flags = classify(['docs/RELEASE.md', 'AGENTS.md', 'README.md', 'packages/notifications/README.md', '.agents/skills/team-lead/SKILL.md']);
  assert.deepEqual(on(flags), ['docs_only']);
  assert.equal(flags.secrets, true);
  assert.equal(classify(['notes.md']).secrets, true);
});

test('docs/policy is read by a test, so it is not docs-only', () => {
  for (const file of ['docs/policy/main-delivery-ruleset.json', 'docs/policy/npm-audit-allowlist.json']) {
    assert.deepEqual(on(classify([file])), ['scripts', 'static_analysis'], file);
  }
});

test('a script-only change runs the Node tests and nothing else', () => {
  for (const file of ['.github/scripts/pr-preflight.mjs', '.github/scripts/pr-preflight.test.mjs', 'supabase/migration-policy.json']) {
    assert.deepEqual(on(classify([file])), ['scripts', 'static_analysis'], file);
  }
});

test('the EAS tool folder and Dependabot config are read only by the policy tests, so they run the Node tests alone', () => {
  for (const file of ['.github/tools/eas/package.json', '.github/tools/eas/package-lock.json', '.github/dependabot.yml']) {
    assert.deepEqual(on(classify([file])), ['scripts', 'static_analysis'], file);
  }
});

test('a database-only change runs only the database suites', () => {
  for (const file of ['supabase/migrations/20261201000000_x.sql', 'tests/database/offers.sql', 'supabase/seed.sql']) {
    assert.deepEqual(on(classify([file])), ['db'], file);
  }
});

test('function-only changes include static analysis and browser-test-only changes stay narrow', () => {
  assert.deepEqual(on(classify(['supabase/functions/menu-photos/index.ts'])), ['functions', 'static_analysis']);
  assert.deepEqual(on(classify(['tests/browser/cart.mjs'])), ['browser']);
});

test('an app change runs the app and browser jobs but not the database or function jobs', () => {
  for (const file of ['apps/ammu-sammu-customer/App.tsx', 'packages/core/src/domain.ts', 'config/app-config.cjs', 'scripts/export-web.mjs', 'tsconfig.base.json', 'tests/fixtures/menu.ts']) {
    assert.deepEqual(on(classify([file])), ['app', 'browser', 'static_analysis'], file);
  }
});

test('mixed changes combine flags', () => {
  assert.deepEqual(on(classify(['docs/WORKFLOW.md', 'supabase/migrations/20261201000000_x.sql', '.github/scripts/pr-preflight.mjs'])), ['db', 'scripts', 'static_analysis']);
});

test('a change to the classifier itself runs everything', () => {
  for (const file of ['.github/scripts/ci-changes.mjs', '.github/scripts/ci-changes.test.mjs']) {
    assert.deepEqual(classify([file]), allJobs, file);
  }
  assert.equal(classify(['.github/scripts/pr-preflight.mjs']).all, false);
});

test('workflow, package and lockfile changes run everything', () => {
  const workflow = '.github/workflows/app-ci.yml';
  assert.deepEqual(classify([workflow]), workflowJobs, workflow);
  assert.deepEqual(classify([workflow, 'docs/RELEASE.md']), workflowJobs, 'workflow alongside docs');
  for (const file of ['package.json', 'package-lock.json', '.nvmrc']) {
    assert.deepEqual(classify([file]), allJobs, file);
    assert.deepEqual(classify([file, 'docs/RELEASE.md']), allJobs, `${file} alongside docs`);
  }
});

test('an unrecognised path is not trusted to be safe', () => {
  assert.deepEqual(classify(['mystery/file.bin']), allJobs, 'unknown path alone');
  assert.deepEqual(classify(['docs/RELEASE.md', 'mystery.txt']), allJobs, 'unknown path alongside docs');
});

test('pushes, manual runs and an empty or failed diff run everything', () => {
  for (const event of ['push', 'workflow_dispatch', 'schedule']) {
    assert.deepEqual(classify(['docs/RELEASE.md'], { event }), workflowJobs, event);
  }
  assert.deepEqual(classify([]), workflowJobs, 'empty pull request diff');
});

test('the pull request publishes flags for every change since its supplied base', t => {
  const { commit, publishedFlags } = diffFixture(t);
  commit('docs/example.md');
  const base = commit('supabase/functions/example/index.ts');
  commit('supabase/seed.sql');
  commit('docs/policy/npm-audit-allowlist.json');

  assert.deepEqual(publishedFlags(base), {
    secrets: 'true',
    static_analysis: 'true',
    app: 'false',
    browser: 'false',
    db: 'true',
    functions: 'false',
    scripts: 'true',
    workflows: 'false',
    docs_only: 'false',
    all: 'false',
  });
});

test('an unresolvable pull request base publishes full-run flags', t => {
  const { commit, publishedFlags } = diffFixture(t);
  commit('docs/example.md');
  commit('docs/another.md');

  const expected = Object.fromEntries(Object.entries(workflowJobs).map(([name, value]) => [name, String(value)]));
  assert.deepEqual(publishedFlags('missing-base'), expected);
});
