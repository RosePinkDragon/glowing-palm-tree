import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findBarePushes } from './push-guard.mjs';
test('detects bare commands in scripts, docs and workflows', () => {
 const root = mkdtempSync(join(tmpdir(), 'push-guard-'));
 try {
  mkdirSync(join(root, 'docs')); mkdirSync(join(root, 'packages/example'), { recursive: true }); mkdirSync(join(root, '.github/workflows'), { recursive: true });
  for (const file of ['package.json', 'packages/example/package.json', 'docs/test.md', 'README.md', '.github/workflows/test.yml']) writeFileSync(join(root, file), 'npm run supabase:config-push');
  assert.deepEqual(findBarePushes(root), []);
  for (const file of ['package.json', 'packages/example/package.json', 'docs/test.md', 'README.md', '.github/workflows/test.yml']) writeFileSync(join(root, file), 'supabase db push');
  assert.equal(findBarePushes(root).length, 5);
  writeFileSync(join(root, 'docs/test.md'), 'supabase config push'); assert.equal(findBarePushes(root).length, 5);
 } finally { rmSync(root, { recursive: true, force: true }); }
});
