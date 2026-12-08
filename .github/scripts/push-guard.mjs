import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const allowedProse = /^ {0,3}(?:Do not run|Never run|Avoid(?: running)?) `[^\x60\r\n]+`\.[ \t]*<!-- push-guard: allow-prose -->[ \t]*$/i;
const flags = String.raw`(?:\s+--?[\w-]+(?:(?:=|\s+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;&|]+))?)*`;
const barePush = new RegExp(String.raw`\bsupabase${flags}\s+(?:config|db)${flags}\s+push\b`, 'i');

export function findBarePushes(root) {
  const files = [];
  function walk(dir) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (['.git', 'node_modules', '.supabase-local'].includes(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && (entry.name === 'package.json' || /\.(?:md|sh)$/i.test(entry.name) || (path.startsWith(join('.github', 'workflows') + '/') && /\.ya?ml$/i.test(entry.name)))) files.push(path);
    }
  }
  walk('.');
  return files.filter(file => {
    let content = readFileSync(join(root, file), 'utf8').replace(/\\\r?\n/g, '');
    if (/\.md$/i.test(file)) {
      let fence;
      content = content.split(/\r?\n/).map(line => {
        const delimiter = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
        if (delimiter) {
          if (!fence) fence = delimiter;
          else if (delimiter.startsWith(fence)) fence = undefined;
          return line;
        }
        return !fence && allowedProse.test(line) ? '' : line;
      }).join('\n');
    }
    return barePush.test(content);
  }).sort();
}
const root = resolve(fileURLToPath(import.meta.url), '../../..');
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const failures = findBarePushes(root);
  if (failures.length) { console.error(`Bare Supabase push references: ${failures.join(', ')}`); process.exitCode = 1; }
  else console.log('No bare Supabase push references.');
}
