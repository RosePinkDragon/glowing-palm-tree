import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function findBarePushes(root) {
  const files = [];
  function walk(dir) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (['.git', 'node_modules', '.supabase-local'].includes(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && (entry.name === 'package.json' || /\.md$/i.test(entry.name) || (path.replace(/^\.\//, '').startsWith('.github/workflows/') && /\.ya?ml$/i.test(entry.name)))) files.push(path);
    }
  }
  walk('.');
  return files.filter(file => /\bsupabase\s+(?:config|db)\s+push\b/i.test(readFileSync(join(root, file), 'utf8')));
}
const root = resolve(fileURLToPath(import.meta.url), '../../..');
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const failures = findBarePushes(root);
  if (failures.length) { console.error(`Bare Supabase push references: ${failures.join(', ')}`); process.exitCode = 1; }
  else console.log('No bare Supabase push references.');
}
