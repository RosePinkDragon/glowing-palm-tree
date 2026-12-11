# CI change routing test decisions (#210)

This backend/unit slice covers every test in [the App CI change classifier suite](../.github/scripts/ci-changes.test.mjs). The workflow routes jobs using individual flags from [the classifier](../.github/scripts/ci-changes.mjs). The aggregate `all` flag alone cannot establish that those jobs run.

The [#205 inventory](test-quality-baseline-205.md) established the suite-audit method. The [#208 pilot](mutation-pilot-208.md) measured business-invariant tests and supplied no mutation evidence for CI routing. The [previous #210 decisions](test-quality-decisions-210.md) cover the trusted migration policy separately.

| Original test | Decision | What it protects and how |
| --- | --- | --- |
| Docs-only changes still scan committed secrets | Keep | Ordinary docs and agent instructions stay on the lightweight route with secret scanning enabled. No substitute or targeted mutant. |
| Docs/policy is read by a test | Strengthen | Ruleset and npm audit policies each route a policy-only PR to Node tests and static analysis. The two paths get independent, labeled assertions. See the audit-policy mutant below. |
| A script-only change runs the Node tests and nothing else | Keep | Preflight files and the migration-policy configuration route to Node tests and static analysis without app, browser, function or database jobs. No substitute or targeted mutant. |
| A database-only change runs only the database suites | Keep | Migration, database suite and seed paths route to PostGIS/RLS without app or function jobs. No substitute or targeted mutant. |
| Function-only changes include static analysis and browser-test-only changes stay narrow | Keep | Edge Function changes run their suites and static analysis. Browser journey changes run browser jobs. No substitute or targeted mutant. |
| An app change runs the app and browser jobs but not the database or function jobs | Keep | Each app, package, config, script, TypeScript config and shared fixture path enables app, browser and static analysis. No substitute or targeted mutant. |
| Mixed changes combine flags | Keep | Database and script work in the same PR both receive checks, alongside docs. No substitute or targeted mutant. |
| A change to the classifier itself runs everything | Strengthen | Editing either classifier file requests every job. An unrelated policy script stays on the narrow route. Assert the complete routing result. See the missing database flag mutant below. |
| Workflow, package and lockfile changes run everything | Strengthen | Each trigger enables every job. Only a workflow path sets `workflows`. The mixed docs case also checks that adding docs keeps the full route. See the lockfile mutant below. |
| An unrecognised path is not trusted to be safe | Strengthen | An unknown path enables every job, both alone and alongside docs. Assert the complete routing result. See the missing database flag mutant below. |
| Pushes, manual runs and an empty or failed diff run everything | Strengthen | Non-PR events and the classifier's empty input use the full route. The workflow supplies empty input after a failed diff. Assert the complete routing result. See the missing database flag mutant below. |
| A lockfile-only or audit-policy-only pull request routes to quality | Merge | The workflow/package/lockfile test checks `package-lock.json` alone and includes the `app` flag. The policy-docs test keeps the exact audit-policy-only route. See the links and runs below. |

Five tests deliberately assert the complete full-route output, including the failed-diff CLI test added in slice 2. Adding a flag to the full route makes these tests fail until the expected `allJobs` object reflects the new contract.

## Targeted mutation results

Baseline `6d9c3fa5cc5e`, Node 24.22.3. Each selected test ran by itself on the original and revised suites in temporary copies. Every unmodified control ran exactly one test and passed. The table reports assertion failures, with no setup failures, skips or timeouts. The three variants were applied one at a time and discarded after the runs. The 24 invocations took 5.31 seconds wall time on this machine.

| Defect in the classifier | Original test result | Revised test result |
| --- | --- | --- |
| Ignore the root lockfile as a generated file | The standalone test failed because `app` was false. | The [workflow/package/lockfile test](../.github/scripts/ci-changes.test.mjs#L107) failed for `package-lock.json`. The actual route had `docs_only: true` and disabled the app and browser jobs. |
| Treat the npm audit allowlist as ordinary documentation | The standalone test failed because the route was `docs_only`. | The [policy-only test](../.github/scripts/ci-changes.test.mjs#L67) failed for `docs/policy/npm-audit-allowlist.json`. It expected `scripts` and `static_analysis` and received `docs_only`. |
| Leave `all` true but omit the PostGIS/RLS job flag from the full route | The classifier-edit and event-fallback tests passed. The workflow/package/lockfile and unknown-path tests failed. | The [classifier-edit](../.github/scripts/ci-changes.test.mjs#L100), [workflow/package/lockfile](../.github/scripts/ci-changes.test.mjs#L107), [unknown-path](../.github/scripts/ci-changes.test.mjs#L117) and [event-fallback](../.github/scripts/ci-changes.test.mjs#L122) tests each failed with `db: false` in the actual flags. |

To reproduce, copy `ci-changes.mjs` and `ci-changes.test.mjs` from `.github/scripts/` into the same temporary directory and run the focused suite there. Reset the classifier from the original copy before each variant.

1. Insert `if (file === 'package-lock.json') continue;` as the first statement in the file loop. Run with `--test-name-pattern='workflow, package and lockfile changes'`.
2. Replace `if (matches(docs, file)) continue;` with `if (file === 'docs/policy/npm-audit-allowlist.json' || matches(docs, file)) continue;`. Run with `--test-name-pattern='docs/policy is read by a test'`.
3. Change `db: true` to `db: false` in the classifier's `allFlags` object. Run separately with `--test-name-pattern` matching each of the four linked tests in the last row.

Pass `--test-name-pattern` before the file path in `node --test --test-isolation=none ci-changes.test.mjs`. For the original test comparison, copy the test file from baseline commit `6d9c3fa5cc5e` and select the named original tests. For defects 1 and 2 the original test name starts with `a lockfile-only or audit-policy-only`.

## Counts and timing

The focused file's declarations and executed cases both went from 12 to 11. No case failed or skipped in either clean run. Times are single wall-clock observations from a shared environment with other validation running.

| Local command from repository root | Before | After |
| --- | ---: | ---: |
| `node --test --test-isolation=none .github/scripts/ci-changes.test.mjs` | 12 passed, 0.210 s | 11 passed, 0.139 s |
| `node --test --test-isolation=none .github/scripts/*.test.mjs` | 150 passed, 8.976 s | 149 passed, 14.845 s |

After the change, the App CI Node command `npm run coverage` passed 642 cases with zero skips in 44.381 seconds. Typecheck, browser journey manifest validation and the two repository-local Supabase config guards passed. The PR-triggered App CI workflow is expected to run source security, Node quality, web and native builds, all six browser shards, PostGIS/RLS and Deno dispatcher suites because a classifier test file changed.
