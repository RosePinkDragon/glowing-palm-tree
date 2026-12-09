import { readFileSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkHostedAuthConfig, REPO_ROOT } from './hosted-auth-config.mjs';
import { checkLiveAuth } from './hosted-auth-live.mjs';
import { sendSmsUri, SEND_SMS_SECRET_ENV, SEND_SMS_URI_ENV } from './hosted-auth-rules.mjs';
import { join } from 'node:path';

const authSecretKeys = [SEND_SMS_SECRET_ENV, 'SUPABASE_AUTH_CAPTCHA_SECRET'];
const isAuthOverride = key => key.startsWith('SUPABASE_AUTH_') && !authSecretKeys.includes(key);

function checkProjectEnv(readEnv) {
  // The CLI reads both directories when resolving the production dotenv profile.
  for (const dir of [REPO_ROOT, join(REPO_ROOT, 'supabase')]) {
    for (const name of ['.env.production.local', '.env.local', '.env.production', '.env']) {
      try {
        const source = readEnv(join(dir, name), 'utf8');
        // Supabase accepts both dotenv assignment separators. Look only at keys and never log values.
        const assignments = source.matchAll(/^[ \t]*(?:export[ \t]+)?(SUPABASE_AUTH_[\w.]*)[ \t]*[=:]/gm);
        if (Array.from(assignments, match => match[1]).some(isAuthOverride)) {
          return ['Remove Auth overrides from project dotenv files before config promotion.'];
        }
      } catch (error) {
        if (error.code !== 'ENOENT') return ['Could not check project dotenv files for Auth overrides.'];
      }
    }
  }
  return [];
}

export async function push({ args, env, read = readFileSync, readEnv = readFileSync, spawn = spawnSync, live = checkLiveAuth }) {
  args = [...args];
  const db = args[0] === '--db';
  if (db) args.shift();
  if (args.length !== 2 || args[0] !== '--project-ref' || args[1] !== env.SUPABASE_PROJECT_REF || !/^[a-z]{20}$/.test(args[1] ?? '')) return ['Supply --project-ref matching SUPABASE_PROJECT_REF.'];
  let problems;
  try { problems = checkHostedAuthConfig(read(join(REPO_ROOT, 'supabase/config.toml'), 'utf8')); }
  catch { return ['Could not read committed config.']; }
  if (problems.length) return problems;
  if (!db) {
    for (const key of authSecretKeys) {
      if (!env[key]?.trim()) return [`Set ${key} before promoting Auth configuration.`];
    }
  }
  problems = await live({ env });
  if (problems.length) return problems;
  if (!db) {
    problems = checkProjectEnv(readEnv);
    if (problems.length) return problems;
  }
  if (db) {
    try { if (read(join(REPO_ROOT, 'supabase/.temp/project-ref'), 'utf8').trim() !== args[1]) throw Error(); }
    catch { return ['Linked project does not match SUPABASE_PROJECT_REF.']; }
  }
  // Keep ambient Auth overrides from changing the configuration the wrapper approved.
  const cliEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !isAuthOverride(key)));
  const result = spawn('supabase', db ? ['db', 'push', '--linked'] : ['config', 'push', '--project-ref', args[1]], {
    stdio: 'inherit', cwd: REPO_ROOT,
    env: {
      ...cliEnv,
      ...(db ? {} : { SUPABASE_ENV: 'production' }),
      SUPABASE_WORKDIR: REPO_ROOT,
      SUPABASE_PROJECT_ID: args[1],
      SUPABASE_AUTH_HOOK_SEND_SMS_ENABLED: 'true',
      [SEND_SMS_URI_ENV]: sendSmsUri(args[1]),
    },
  });
  if (result.error || result.signal || result.status !== 0) return ['Supabase CLI failed.'];
  return [];
}
let invoked = false;
try { invoked = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch {}
if (invoked) {
  const problems = await push({ args: process.argv.slice(2), env: process.env });
  if (problems.length) { console.error(problems.join('\n')); process.exitCode = 1; }
}
