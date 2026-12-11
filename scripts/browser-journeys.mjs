// Browser journey enforcement (#206). tests/browser/journeys.json is the single source of truth for which journey runs in
// which Browser QA shard. `check` fails when a journey file exists that no shard runs, when a listed journey is missing or
// disabled, or when the App CI matrix and the manifest disagree. `run <shard>` runs one shard and fails closed.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const journeyDirectory = 'tests/browser';
export const manifestPath = `${journeyDirectory}/journeys.json`;
export const workflowPath = '.github/workflows/app-ci.yml';
const executable = /\.(?:mjs|cjs|js|ts)$/;
// A journey that is listed but switched off would pass CI while checking nothing.
const skipMarker = /\b(?:test|it|describe|suite)\s*\.\s*(?:skip|todo|only|fixme)\b|\bxit\s*\(|\bxdescribe\s*\(/;

/** Normalizes a manifest entry (a path string or { script, args, env }) and returns it with a display label. */
export function normalizeEntry(entry) {
  const value = typeof entry === 'string' ? { script: entry } : entry;
  const args = value?.args ?? [];
  const env = value?.env ?? {};
  const valid = value && typeof value === 'object' && typeof value.script === 'string' && value.script
    && Array.isArray(args) && args.every(arg => typeof arg === 'string')
    && env && typeof env === 'object' && !Array.isArray(env) && Object.values(env).every(item => typeof item === 'string');
  if (!valid) return { valid: false, script: String(value?.script ?? JSON.stringify(entry)), args: [], env: {}, label: JSON.stringify(entry) };
  const label = [...Object.entries(env).map(([key, item]) => `${key}=${item}`), value.script, ...args].join(' ');
  return { valid: true, script: value.script, args, env, label };
}

/**
 * Checks the manifest against the files on disk and the workflow. Returns a list of problems; empty means it is consistent.
 * `root` is the repository (or a fixture directory in tests); `workflow` can be null to skip the matrix comparison.
 */
export function checkJourneys({ root, manifest, workflow = null }) {
  const errors = [];
  const fix = `Fix: add it to a shard in ${manifestPath}, or list it under "helpers" or "manual" there with a reason.`;
  const shards = manifest?.shards;
  if (!shards || typeof shards !== 'object' || Array.isArray(shards) || !Object.keys(shards).length) {
    return [`${manifestPath} must define a non-empty "shards" object.`];
  }
  const claimed = new Map(); // script -> where it is accounted for
  const seen = new Set();
  for (const [shard, entries] of Object.entries(shards)) {
    if (!Array.isArray(entries) || !entries.length) {
      errors.push(`Shard "${shard}" lists no journeys. An empty shard would pass without running anything; remove it from ${manifestPath} and the App CI matrix.`);
      continue;
    }
    for (const raw of entries) {
      const entry = normalizeEntry(raw);
      if (!entry.valid) { errors.push(`Shard "${shard}" has a malformed entry ${entry.label}; use a path string or { "script", "args", "env" }.`); continue; }
      if (seen.has(entry.label)) errors.push(`Journey "${entry.label}" is listed more than once (shard "${shard}"); each journey runs once.`);
      seen.add(entry.label);
      if (claimed.has(entry.script) && !claimed.get(entry.script).startsWith('shard ')) errors.push(`${entry.script} is both a shard journey and ${claimed.get(entry.script)}.`);
      claimed.set(entry.script, `shard ${shard}`);
      const file = resolve(root, entry.script);
      if (!existsSync(file)) { errors.push(`Journey ${entry.script} is listed in shard "${shard}" but the file does not exist. Fix: restore the file, or remove the entry from ${manifestPath} if the journey was deliberately deleted.`); continue; }
      if (skipMarker.test(readFileSync(file, 'utf8'))) errors.push(`Journey ${entry.script} (shard "${shard}") contains a skip/todo/only marker, so it would pass without running everything. Fix: remove the marker, or move the file to "manual" in ${manifestPath} with a reason.`);
    }
  }
  for (const group of ['helpers', 'manual']) {
    const items = manifest[group] ?? {};
    for (const [script, reason] of Object.entries(items)) {
      if (typeof reason !== 'string' || !reason.trim()) errors.push(`${group} entry ${script} needs a written reason in ${manifestPath}.`);
      if (claimed.has(script)) errors.push(`${script} is listed as ${group === 'helpers' ? 'a helper' : 'manual-only'} but also as ${claimed.get(script).startsWith('shard ') ? `a journey in ${claimed.get(script)}` : claimed.get(script)}.`);
      else claimed.set(script, group === 'helpers' ? 'a helper' : 'manual-only');
      if (!existsSync(resolve(root, script))) errors.push(`${group} entry ${script} does not exist. Fix: remove the stale entry from ${manifestPath}.`);
    }
  }
  const directory = resolve(root, journeyDirectory);
  const files = existsSync(directory) ? readdirSync(directory, { withFileTypes: true }).filter(item => item.isFile() && executable.test(item.name)).map(item => `${journeyDirectory}/${item.name}`).sort() : [];
  for (const file of files) {
    if (!claimed.has(file)) errors.push(`Orphan browser journey: ${file} exists but no Browser QA shard runs it, so CI would never execute it. ${fix}`);
  }
  if (workflow !== null) errors.push(...checkWorkflow(workflow, Object.keys(shards)));
  return errors;
}

/** The App CI matrix must name exactly the manifest's shards and run each through this script. */
export function checkWorkflow(workflow, shardNames) {
  const errors = [];
  const matrix = [...workflow.matchAll(/^\s*-\s*shard:\s*([\w-]+)\s*$/gm)].map(match => match[1]);
  for (const shard of shardNames) if (!matrix.includes(shard)) errors.push(`Shard "${shard}" is in ${manifestPath} but not in the ${workflowPath} suites matrix, so no job would run it. Fix: add "- shard: ${shard}" to the matrix.`);
  for (const shard of matrix) if (!shardNames.includes(shard)) errors.push(`The ${workflowPath} matrix runs shard "${shard}" but ${manifestPath} does not define it. Fix: add it to the manifest or remove it from the matrix.`);
  if (new Set(matrix).size !== matrix.length) errors.push(`The ${workflowPath} matrix lists a shard more than once.`);
  const routedShard = /^[ \t]+BROWSER_SHARD:[ \t]+\$\{\{\s*matrix\.shard\s*\}\}[ \t]*\r?\n[ \t]+run: node scripts\/browser-journeys\.mjs run "\$BROWSER_SHARD"[ \t]*\r?$/m;
  if (!routedShard.test(workflow)) errors.push(`The ${workflowPath} suites job must run "node scripts/browser-journeys.mjs run" with the quoted BROWSER_SHARD variable set from the matrix.`);
  return errors;
}

export function loadManifest(root) {
  return JSON.parse(readFileSync(resolve(root, manifestPath), 'utf8'));
}

export function checkRepository(root) {
  const workflowFile = resolve(root, workflowPath);
  return checkJourneys({ root, manifest: loadManifest(root), workflow: existsSync(workflowFile) ? readFileSync(workflowFile, 'utf8') : null });
}

/** Runs every journey of a shard. A failed, signalled or unstartable journey fails the shard, but the rest still run for evidence. */
export function runShard(shard, { root, manifest = loadManifest(root), run = defaultRun, log = console.log } = {}) {
  const entries = manifest.shards?.[shard];
  if (!Array.isArray(entries) || !entries.length) return { ok: false, results: [], message: `Unknown or empty shard "${shard}". Known shards: ${Object.keys(manifest.shards ?? {}).join(', ')}.` };
  const results = [];
  const started = Date.now();
  for (const raw of entries) {
    const entry = normalizeEntry(raw);
    log(`::group::${entry.label}`);
    const begin = Date.now();
    const result = run(entry, root);
    const seconds = (Date.now() - begin) / 1000;
    log('::endgroup::');
    const status = result.error || result.signal || result.status !== 0 ? 'failed' : 'passed';
    const detail = result.error ? String(result.error.message ?? result.error) : result.signal ? `signal ${result.signal}` : `exit ${result.status}`;
    log(`${status === 'passed' ? 'PASS' : 'FAIL'} ${entry.label} (${detail}, ${seconds.toFixed(1)}s)`);
    results.push({ journey: entry.label, status, detail, seconds });
  }
  const failed = results.filter(item => item.status !== 'passed');
  return { ok: !failed.length, results, seconds: (Date.now() - started) / 1000, message: failed.length ? `${failed.length} of ${results.length} journeys failed in shard "${shard}": ${failed.map(item => item.journey).join('; ')}` : '' };
}

function defaultRun(entry, root) {
  // BROWSER_CLOCK_OFFSET_DAYS=<n> shifts every browser context's clock n days later (#134); see docs/WORKFLOW.md, "Clock-independence run".
  // A set but non-numeric value (a typo such as "31d") must fail loudly, never run the shard unshifted and report a green pass.
  const rawOffset = process.env.BROWSER_CLOCK_OFFSET_DAYS;
  if (rawOffset !== undefined && rawOffset.trim() !== '' && !Number.isFinite(Number(rawOffset))) throw new Error(`BROWSER_CLOCK_OFFSET_DAYS must be a number of days, got "${rawOffset}"`);
  const offset = Number(rawOffset ?? 0) ? ['--import', `./${journeyDirectory}/clock-offset.mjs`] : [];
  return spawnSync(process.execPath, [...offset, entry.script, ...entry.args], { cwd: root, stdio: 'inherit', env: { ...process.env, ...entry.env } });
}

function writeReport(shard, outcome, root) {
  const directory = resolve(root, 'dist/browser');
  mkdirSync(directory, { recursive: true });
  writeFileSync(resolve(directory, `shard-${shard}.json`), `${JSON.stringify({ shard, ok: outcome.ok, seconds: outcome.seconds, journeys: outcome.results }, null, 2)}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = outcome.results.map(item => `| \`${item.journey}\` | ${item.status} | ${item.seconds.toFixed(1)} |`).join('\n');
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Browser shard ${shard}: ${outcome.seconds.toFixed(1)}s\n\n| Journey | Result | Seconds |\n| --- | --- | ---: |\n${rows}\n\n`);
  }
}

function main(argv) {
  const root = resolve(import.meta.dirname, '..');
  const [command = 'check', shard] = argv;
  if (command === 'check') {
    const errors = checkRepository(root);
    if (errors.length) {
      console.error(`Browser journey check failed (${errors.length}):\n${errors.map(error => `- ${error}`).join('\n')}`);
      return 1;
    }
    const manifest = loadManifest(root);
    const count = Object.values(manifest.shards).reduce((sum, entries) => sum + entries.length, 0);
    console.log(`Browser journey check passed: ${count} journeys in ${Object.keys(manifest.shards).length} shards, ${Object.keys(manifest.helpers ?? {}).length} helpers, ${Object.keys(manifest.manual ?? {}).length} manual-only.`);
    return 0;
  }
  if (command === 'run' && shard) {
    const errors = checkRepository(root);
    if (errors.length) {
      console.error(`Refusing to run shard "${shard}": the journey manifest is inconsistent.\n${errors.map(error => `- ${error}`).join('\n')}`);
      return 1;
    }
    const outcome = runShard(shard, { root });
    if (outcome.results.length) writeReport(shard, outcome, root);
    if (!outcome.ok) { console.error(outcome.message); return 1; }
    console.log(`Shard "${shard}" passed: ${outcome.results.length} journeys in ${outcome.seconds.toFixed(1)}s.`);
    return 0;
  }
  console.error('Usage: node scripts/browser-journeys.mjs [check | run <shard>]');
  return 2;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) process.exitCode = main(process.argv.slice(2));
