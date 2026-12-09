import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findBarePushes } from './push-guard.mjs';

test('detects both push commands in scripts, docs, and workflows, including intervening flags', t => {
  const root = mkdtempSync(join(tmpdir(), 'push-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixtures = {
    'package.json': '{"scripts":{"deploy":"supabase --workdir . db push"}}',
    'packages/example/package.json': '{"scripts":{"deploy":"supabase config push"}}',
    'README.md': 'Run: supabase db push',
    'docs/release.md': 'Run: supabase config --debug push',
    '.github/workflows/test.yml': 'run: supabase --workdir="repo path" config push',
    'scripts/push.sh': 'supabase --debug db push',
  };
  for (const [file, command] of Object.entries(fixtures)) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, command);
  }
  assert.deepEqual(findBarePushes(root), Object.keys(fixtures).sort());

  writeFileSync(join(root, 'docs/release.md'), 'Avoid `supabase config push`. <!-- push-guard: allow-prose -->');
  delete fixtures['docs/release.md'];
  assert.deepEqual(findBarePushes(root), Object.keys(fixtures).sort());

  writeFileSync(join(root, 'docs/release.md'), 'Run `supabase config push`. <!-- push-guard: allow-prose -->');
  assert.deepEqual(findBarePushes(root), [...Object.keys(fixtures), 'docs/release.md'].sort());

  writeFileSync(join(root, 'docs/release.md'), ['```sh', 'supabase config push <!-- push-guard: allow-prose -->', '```'].join('\n'));
  assert.deepEqual(findBarePushes(root), [...Object.keys(fixtures), 'docs/release.md'].sort());

  for (const file of [...Object.keys(fixtures), 'docs/release.md']) {
    writeFileSync(join(root, file), 'npm run supabase:config-push -- --project-ref <project-ref>');
  }
  assert.deepEqual(findBarePushes(root), []);
});
