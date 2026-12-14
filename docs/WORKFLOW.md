# Delivery workflow

The owner may explicitly delegate review-based issue approval and merging for a defined
effort. Record that authorization on the issue; apply `approved` only after the relevant
scope review, and merge only the independently reviewed head with passing checks. Without
such delegation, the owner-review defaults below apply. Delegation does not permit
self-approval of a GitHub review, protection bypasses, or unreviewed new scope.

1. Open an issue before starting work. Features need acceptance criteria and the exact `approved` label from an authorized maintainer before work begins. A `feature/` branch or an issue labeled `feature` or `enhancement` requires approval, including when a feature issue uses a `bug` or `release` branch.
2. A bug without `approved` needs an `Assessment` section containing exactly `small` or `understood`. For `small`, explain the scope in the `Small blast radius` section. For `understood`, describe both reproduction and impacts in their sections. Placeholder answers are rejected. Unknown classification or an unclear bug requires `approved`. The gate checks structure and common placeholders, not the quality or truth of the assessment; reviewers must assess it. Approval authority belongs to the repository's authorized maintainers.
3. Create a branch named `(feature|bug|release)/<scope>-<issue-number>-<short-desc>`, using lowercase letters, digits and hyphen-separated description words. The positive issue number has no leading zero. Allowed scopes are `ammu-sammu-customer`, `ammu-sammu-admin`, `kokani-dine-inn-customer`, `kokani-dine-inn-admin`, and `monorepo`. A release branch does not bypass feature approval.
4. Open every PR against `main` with exactly one `Issue: #N` line, or `Issue: https://github.com/OWNER/REPO/issues/N` with the same repository. The linked issue must exist, be open, and match the branch number. Complete summary, validation, file count, and any useful handoff or decisions. Leave PRs open for owner review; do not automatically merge.
5. Never publish stacked or dependent PRs or use feature branches as merge targets. Split a large issue sequentially: wait for its preceding PR to merge, update/rebase from current main, then publish the next slice. Independent issues may proceed in parallel. Before every PR publication or update, run `npm run pr:preflight -- --issue N --base main` on a clean, committed head. It fetches fresh `origin/main`, verifies its ancestry and origin GitHub identity, counts the complete `origin/main...HEAD` diff, and reads all live open PRs. Another open PR for the issue blocks publication; updating the exact same head-branch PR is allowed if it targets main. GitHub, remote, fetch or incomplete metadata failures block preflight. Rerun after any head/main change. Preflight also applies the Supabase migration policy in `supabase/migration-policy.json` (see [Migration policy](RELEASE.md#migration-policy)). Do not use a feature/local base to hide cumulative changes.
6. Keep each PR to at most 15 reviewable files in that complete main comparison. Additions, modifications, deletions and renames count. A rename counts if either path is reviewable. Only `.gitignore`, `README`, `README.md`, `README.rst`, `README.txt`, and the following exact generated lockfile basenames are excluded: `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lock`, `bun.lockb`, `Cargo.lock`, `Pipfile.lock`, `poetry.lock`, `uv.lock`, `Gemfile.lock`, `composer.lock`, `go.sum`. Other generated files, documentation, configuration, tests and workflows count.

The `Delivery policy` check reads live issue and PR metadata, paginates file lists, and fails when data is incomplete. It reevaluates PRs on opening, editing (including base changes), synchronization, reopening and ready-for-review, and on issue label, body or state changes, deletion, and transfer, and default-branch pushes. Each event reevaluates all open PRs; every open PR must have a distinct head commit because GitHub checks are attached to commits. The privileged workflow checks out only `main`, without persisted credentials, and does not run PR code. The dependency-free Node 24 helpers live in `.github/scripts`; run `node --test --test-isolation=none .github/scripts/delivery-policy.test.mjs .github/scripts/pr-preflight.test.mjs .github/scripts/migration-policy.test.mjs .github/scripts/trusted-migration-policy.test.mjs .github/scripts/validate-migration-policy.test.mjs` locally. In App CI, policy tests run inside the `quality` job alongside the package tests and coverage. App CI also holds the native export, the single web build with the four Browser QA shards, the database isolation suites and the Deno Edge Function checks. A `changes` job skips the ones a PR doesn't need, and the always-running `ci` job is the one check to require. Ordinary CI runs on pull requests and main pushes, and superseded runs are canceled. Delivery policy retains its separate trusted workflow and repository-wide serialization. A check cannot prove work was actually delayed until approval; maintainers must enforce that process.

The trusted `Delivery policy` check also applies the migration guard from `migration-policy.mjs`. It resolves `refs/heads/main` through the GitHub API, then reads `supabase/migration-policy.json` pinned to that main commit. The PR's base snapshot, proposed policy contents and environment overrides do not supply the effective rule. It uses the already paginated, count-verified PR file list, including copy and rename semantics, and the same explicit `Migration-Policy-Override: <reason>` body field as preflight. Baseline additions require that existing override; frozen history is immutable even with an override. Warnings appear in the same check summary. Policy denials fail the individual check; unreadable/malformed trusted configuration and real API failures fail the workflow. A policy absent on main permits the same bootstrap as local preflight; a PR cannot delete or rename away an active policy.

`Migration-Policy-Override` is self-asserted by the PR author. The guard checks only that a non-empty reason is supplied; it cannot verify that a shared database actually applied the baseline. For #368, the reason must describe the one-time replacement of the unapplied chain. The owner reviews the reason and evidence before merging. Merge the policy change on `main` before opening the squash PR, then restore frozen mode in a separate PR after the squash merges.

Unprivileged App CI separately reads the checked-in `supabase/migration-policy.json` from the proposed checkout and requires valid JSON containing an object whose `mode` is one of the known modes. Invalid JSON, arrays, missing modes and unknown modes fail the `tests` job before merge. This syntax/shape check does not select the effective migration rule: the privileged runner still reads that rule only from main. Keeping invalid proposed configuration out of main prevents poisoning later runs, including a repair PR.

The migration override never exempts a PR from the 15-reviewable-file cap, approval, main-only target or other delivery rules. There are no per-issue file-count exemptions. #140's squash exception was a one-time manual bypass, not a code path to preserve. Changes to this trusted workflow/guard become effective only after the reviewed PR merges into main; read-only App CI tests exercise the proposed implementation beforehand without privileged execution of PR code. The release document describes both the trusted guard and the unprivileged proposed-file validation.

Workflows introduced by a PR only become effective after merge into the default branch. After merging, a repository administrator must activate an additive ruleset requiring the `Delivery policy` check as described below, preserving existing protections. A required human or CODEOWNERS approval also needs a distinct eligible reviewer; do not configure an impossible self-review gate for a sole owner. These settings are separate from this repository's files. A check name alone can be spoofed by another same-repository workflow; restrict who can change workflows and policy, and configure the required check's source where GitHub supports it. Pinning the check source to GitHub Actions still allows another workflow from that same app to emit the same check name. Stronger enforcement requires a supported ruleset-required workflow or an independently identified policy app. CODEOWNERS requests review but does not itself enforce approval. The workflow checks for stale state before publishing, but API updates and check publication are not atomic; a subsequent event reevaluates changes, and maintainers should rerun the workflow if a race or API failure prevents publication. A GitHub API outage can prevent creation or completion of a check, so remote failure cannot always be guaranteed; an in-progress check remains pending if completion fails.

GitHub does not allow a PR author to approve their own PR. Before requiring CODEOWNERS
approval, arrange a distinct eligible reviewer: if the connector authors PRs as the sole
owner, that owner cannot supply the required review. Agent review reports do not satisfy
GitHub's human-review requirement. If GitHub cannot list PRs or accept check updates, a
previous successful check may remain visible; do not treat the automation as proof of
approval or as a substitute for merge protections and owner review.

The preflight enforces agent publication workflow; it does not ban every human from
creating stacked PRs in GitHub. The existing Delivery policy CI checks main-only PR
targets, but a required merge gate needs live repository settings.

### Live ruleset on `main` (#215)

The live ruleset is **Protect Main** (id `28394332`). The repository owner created it on 30 November 2026 with enforcement active. `docs/policy/main-delivery-ruleset.json` mirrors it. GitHub's live setting is the source of truth; keep this file in step when the setting changes.

- **Target:** the default branch (`~DEFAULT_BRANCH`), which is `main`.
- **Rules:**
  - no deletion and no force pushes (`non_fast_forward`);
  - every change goes through a pull request;
  - the required status checks `ci` (the App CI aggregate) and `Delivery policy` (published by the Delivery policy gate's `policy` job), both pinned to GitHub Actions (integration `15368`);
  - the branch must be up to date with `main` before merging (strict).
- **Approvals:** 0 required. The owner is the only human account, and GitHub doesn't let an author approve their own PR. Independent review is done by a separate reviewer agent and recorded in the PR, as this workflow requires.
- **Bypass actors:** none.
- **Browser shards** run inside App CI (#231), so the `ci` aggregate covers them. There is no separate browser check to require.

Checked on 30 November 2026:
- **Read from the API:** `GET /repos/RosePinkDragon/glowing-palm-tree/rules/branches/main` returns `deletion`, `non_fast_forward`, `pull_request` and `required_status_checks`, and the branch reports `protected: true`.
- **Read from the API:** PR #281 merged once both required checks passed, and the disposable PR #283 was closed unmerged.
- **Reported by the owner (not recorded in the API):**
  - GitHub showed #283 as blocked while its checks were pending;
  - an attempted update of `main` with an empty commit was rejected, saying changes must go through a pull request with both checks.

**Ownership and emergencies.** The repository owner (`RosePinkDragon`) owns these settings. Agents and contributors never change them. In an emergency, the owner temporarily disables or edits the ruleset in **Settings → Rules → Rulesets** (GitHub records this in the audit log), makes the minimum change, restores the ruleset at once, and opens an issue for a follow-up review of what bypassed the gates.

To re-check: read `GET /repos/RosePinkDragon/glowing-palm-tree/rulesets/28394332` and `GET /repos/RosePinkDragon/glowing-palm-tree/rules/branches/main`, then confirm the rules above and that a PR with pending or red checks cannot merge.

## Browser journey enforcement (#206)

`tests/browser/journeys.json` is the single source of truth for Browser QA. Its `shards` map names the journeys each App CI `suites` shard runs; the matrix in `.github/workflows/app-ci.yml` only lists shard names, and every shard job runs `node scripts/browser-journeys.mjs run <shard>`. To add a journey, add one line to a shard in the manifest. Nothing else is needed, so two PRs that add journeys to the same shard touch only that list.

Every executable file in `tests/browser` must be accounted for exactly once:

| Class | Where | Rule |
| --- | --- | --- |
| Required gate | a shard in `shards` | CI runs it and fails on a non-zero exit, a signal or a spawn error. The runner still runs the rest of the shard, then fails it. |
| Helper | `helpers` | Imported by journeys, no entry point of its own (`dish-sheet`, `offer-mocks`, `otp-login`). A written reason is required. |
| Optional/manual | `manual` | Documented manual-only script. A written reason is required. Currently empty. |
| Obsolete | deleted | Delete the file and its entry. A listed file that does not exist fails the check. |

`npm run check:browser-journeys` (run in the `quality` job, by `npm test`, and by every shard before it runs) fails with the orphan's path and the fix when a journey file is not in the manifest, when a listed journey is missing or contains a `skip`, `todo` or `only` marker, when a shard is empty or a journey is listed twice, or when the manifest and the CI matrix name different shards. `scripts/browser-journeys.test.mjs` covers each failure with fixture directories.

The eight journeys that earlier reviews called unrun (`account`, `addresses48`, `closed58`, `owner-menu`, `owner48`, `owner53name`, `owner58`, `owner60`) were in fact imported at the end of `smoke.mjs`, so the old smoke shard ran them (about 594 s locally per the #205 baseline, against a 10-minute job limit). They now form the `account-owner` shard and the `smoke` shard passes `--without-standalone-journeys`. Plain `node tests/browser/smoke.mjs` still runs them all for local use. Each shard writes `dist/browser/shard-<name>.json` (per-journey result and seconds) next to its screenshots, uploads it as `browser-evidence-<shard>` even on failure, and prints the table in the job summary.

Smoke split (#209, slice 1): `smoke.mjs` once chained every business journey in one process, so an early failure hid the later ones. It now holds only the Ammu Sammu customer order lifecycle and owner access/order/menu journey. The rest are separate entry points in the `smoke` shard, each reporting its own result: `brand-diet-categories.mjs` and `owner-orders100.mjs` run once per brand (`--brand=ammu-sammu`, `--brand=kokani-dine-inn`), and `tracking47.mjs` covers both brands. Shared fixtures (`smoke-fixtures.mjs`) hold the synthetic identity/session rows, the browser launch, the focus helper and the consent-switch check; every journey keeps its own routes, so an unexpected request still fails there. Plain `node tests/browser/smoke.mjs` still runs all of them in turn for local use.

Local timings on one machine with system Chrome, both shards running at once: smoke 206 s plus quick-checkout 40 s, delete-account 100-115 s and delete-account-web 61 s; `account-owner` 350 s (account 187 s, addresses48 24 s, closed58 37 s, owner-menu 24 s, owner48 11 s, owner53name 9 s, owner58 47 s, owner60 11 s). Treat these as indicative and profile the shards in CI.

### Clock-independence run (#134)

Browser journeys must not depend on the real date. `BROWSER_CLOCK_OFFSET_DAYS=<n>` moves the whole run `n` days later: `scripts/browser-journeys.mjs run <shard>` preloads `tests/browser/clock-offset.mjs`, which shifts the journey's own `Date` (fixture JWT expiries, `created_at` stamps, "N days ago" rows), starts every browser context's clock at that time (`context.clock.install`, time keeps flowing) and moves geolocation fix timestamps to match. Calls made from inside Playwright keep the real clock. A journey that pins its own fixture instant (`clock.install({ time })`) is unaffected. Unset or `0` changes nothing.

```
BROWSER_CLOCK_OFFSET_DAYS=31 node scripts/browser-journeys.mjs run <shard>      # every shard in tests/browser/journeys.json
BROWSER_CLOCK_OFFSET_DAYS=31 node --import ./tests/browser/clock-offset.mjs tests/browser/<journey>.mjs   # one journey
```

31 days crosses a month boundary and, from December, a year boundary. Running a journey by hand needs the `--import`; the environment variable alone does nothing there. The `telemetry` shard downloads from the network and has not been verified with an offset (the download is blocked in the build environment). Nothing runs with an offset in CI (no workflow change was made). A value that is set but not a number fails the run instead of running unshifted.

## App CI job selection (#231)

App CI starts with a `changes` job (`.github/scripts/ci-changes.mjs`) that compares the PR merge commit with the base tip and sets flags: `app`, `browser`, `db`, `functions` and `scripts`. Docs-only changes skip every job; script-only changes run only `quality`; database changes run only `postgis-rls`; function changes run only `dispatcher`; app changes run `quality`, `export`, `build` and the browser `suites`. Pushes to `main`, manual runs, workflow, `package.json` and lockfile changes, and any path the script does not recognise run everything. The `ci` job always runs and is the one App CI check to require: it passes when jobs were skipped as unneeded and fails when a needed job failed, was cancelled or did not run. `Delivery policy` and `policy` run on every PR. `npm run coverage` runs the Node suites once with coverage (report only, no threshold) and writes a table to the job summary and `coverage/*.lcov`, uploaded as the `coverage` artifact.

## Supabase promotion (#212)

Set `SUPABASE_PROJECT_REF` and `SUPABASE_ACCESS_TOKEN` in the environment on a trusted machine. Run `npm run supabase:config-push -- --project-ref <project-ref>` for config, or `npm run supabase:config-push -- --db --project-ref <project-ref>` for migrations after linking the same project. Both checks must pass before the CLI runs. Send SMS must be the only enabled Auth hook. For config promotion, set `SUPABASE_AUTH_HOOK_SEND_SMS_SECRET` and `SUPABASE_AUTH_CAPTCHA_SECRET` to the dashboard secrets. The wrapper derives the hook URL from the checked project ref and rejects project dotenv Auth overrides during config promotion. Never commit credentials or project refs.

The CI guard checks npm scripts, Markdown, workflows and shell scripts for bare Supabase promotion commands. To name a forbidden command in Markdown, use a standalone “Do not run” sentence with the command in backticks, followed by `<!-- push-guard: allow-prose -->` on the same line. The marker has no effect in code blocks or executable files.
