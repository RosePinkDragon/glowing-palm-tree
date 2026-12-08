import { readFileSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkHostedAuthConfig, REPO_ROOT } from './hosted-auth-config.mjs';
import { checkLiveAuth } from './hosted-auth-live.mjs';
import { join } from 'node:path';

export async function push({ args, env, read = readFileSync, spawn = spawnSync, live = checkLiveAuth }) {
  args = [...args];
  const db = args[0] === '--db';
  if (db) args.shift();
  if (args.length !== 2 || args[0] !== '--project-ref' || args[1] !== env.SUPABASE_PROJECT_REF || !/^[a-z]{20}$/.test(args[1] ?? '')) return ['Supply --project-ref matching SUPABASE_PROJECT_REF.'];
  if (db) {
    try { if (read(join(REPO_ROOT, 'supabase/.temp/project-ref'), 'utf8').trim() !== args[1]) throw Error(); }
    catch { return ['Linked project does not match SUPABASE_PROJECT_REF.']; }
  }
  let problems;
  try { problems = checkHostedAuthConfig(read(join(REPO_ROOT, 'supabase/config.toml'), 'utf8')); }
  catch { return ['Could not read committed config.']; }
  if (problems.length) return problems;
  problems = await live({ env });
  if (problems.length) return problems;
  const result = spawn('supabase', db ? ['db', 'push'] : ['config', 'push', '--project-ref', args[1]], { stdio: 'inherit', cwd: REPO_ROOT, env });
  if (result.error || result.signal || result.status !== 0) return ['Supabase CLI failed.'];
  return [];
}
let invoked = false;
try { invoked = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch {}
if (invoked) {
  const problems = await push({ args: process.argv.slice(2), env: process.env });
  if (problems.length) { console.error(problems.join('\n')); process.exitCode = 1; }
}
