# Pull request diff routing test decisions (#210)

This slice follows the [inventory](test-quality-baseline-205.md), [mutation pilot](mutation-pilot-208.md), and [slice 1 routing audit](test-quality-ci-routing-210.md). It covers the [change classifier's Node suite](../.github/scripts/ci-changes.test.mjs), including the CLI that [App CI](../.github/workflows/app-ci.yml) invokes after fetching the pull request's base. Its tests use synthetic paths and local Git repositories. The pilot contains no targeted results for this scope.

| Test | Decision | Behavior protected and evidence |
| --- | --- | --- |
| `docs-only changes still scan committed secrets` | Keep | Docs-only routes still enable the secret scanner. No substitute or targeted mutant in this slice. |
| `docs/policy is read by a test, so it is not docs-only` | Keep | Ruleset and npm audit policy changes route individually to quality and static analysis. Slice 1 killed the ordinary-docs mutation. |
| `a script-only change runs the Node tests and nothing else` | Strengthen | Check the policy implementation, policy test and migration-policy config paths independently. A valid script path previously masked a misclassified adjacent path. |
| `a database-only change runs only the database suites` | Strengthen | Check a migration, a database suite and the seed independently. A routed migration previously masked a missed seed path. |
| `function-only changes include static analysis and browser-test-only changes stay narrow` | Keep | Functions and browser-only changes each take their own route. No substitute or targeted mutant in this slice. |
| `an app change runs the app and browser jobs but not the database or function jobs` | Keep | App, package, config, script and shared fixture paths each activate app, browser and static analysis. No substitute or targeted mutant in this slice. |
| `mixed changes combine flags` | Keep | A database and a script change each contribute their flags to the same PR. No substitute or targeted mutant in this slice. |
| `a change to the classifier itself runs everything` | Keep | A change to the classifier or its own test selects every job. Slice 1 caught a missing PostGIS/RLS flag. |
| `workflow, package and lockfile changes run everything` | Keep | Full-run trigger paths populate all job flags, and the workflow path also sets the workflow marker. Slice 1 caught the ignored lockfile. |
| `an unrecognised path is not trusted to be safe` | Keep | An unknown path requests a full run with or without docs. Slice 1 caught a missing PostGIS/RLS flag. |
| `pushes, manual runs and an empty or failed diff run everything` | Keep | Non-PR events and an empty diff produce the full-run flags in the pure classifier. The new CLI test also exercises a real failed diff. Slice 1 caught a missing PostGIS/RLS flag. |
| `the pull request publishes flags for every change since its supplied base` | Add | A change already on the base contributes no flags. Both PR commits contribute to the flags written to GitHub Actions. |
| `an unresolvable pull request base publishes full-run flags` | Add | A failed Git diff selects every job and writes the full-run flags. The fixture has a valid parent commit, so retrying with `HEAD^` would incorrectly select the docs-only route. |

Every original test declaration remains. The script and database tests exercise the same paths as before, with assertion messages naming each path.

## Targeted mutation results

Baseline `5c9c50759361`. The first four one-line variants were run separately in temporary copies with Node 24.22.3. Both versions passed their unmodified controls. For the path variants the original single test was selected. For each CLI variant all 11 original cases ran together. Each revised case failed with an assertion error on its targeted mutant. The review follow-up compared the fifth variant against the one-commit fixture at `8008dcf` and the revised two-commit fixture.

| Defect | Original result | Revised test and actual failure |
| --- | --- | --- |
| Treat `supabase/seed.sql` as ordinary docs | The migration and database test paths kept `db` enabled, so the case passed. | The [database-only test](../.github/scripts/ci-changes.test.mjs#L79) expected `db` for the seed alone and received `docs_only`. |
| Treat `.github/scripts/pr-preflight.test.mjs` as ordinary docs | The implementation path kept the script flags enabled, so the case passed. | The [script-only test](../.github/scripts/ci-changes.test.mjs#L73) expected `scripts` and `static_analysis` for the policy test alone and received `docs_only`. |
| Diff only the last commit of a multi-commit PR | All 11 tests passed. | The [supplied-base CLI test](../.github/scripts/ci-changes.test.mjs#L129) found `db=false` in the GitHub outputs where it expected `db=true` for the earlier seed change. |
| Skip writing outputs after a failed diff | All 11 tests passed. | The [unresolvable-base CLI test](../.github/scripts/ci-changes.test.mjs#L150) found the output file empty where it expected every full-run flag. |
| Retry a failed diff against `HEAD^` | The one-commit fixture passed because `HEAD^` also failed. | The [unresolvable-base CLI test](../.github/scripts/ci-changes.test.mjs#L150) failed. The valid parent yielded `docs_only: true` instead of the full-run flags. |

To reproduce, copy `ci-changes.mjs` and `ci-changes.test.mjs` from `.github/scripts/` into a temporary directory. Run `node --test --test-isolation=none ci-changes.test.mjs` before editing. Restore the classifier copy between variants.

- For the first two rows, add an equality check for the named path to the docs guard, so it reads `if (file === '<path>' || matches(docs, file)) continue;`. Select the matching test with `--test-name-pattern='a database-only change'` or `--test-name-pattern='a script-only change'`.
- For the last-commit variant, replace `base` with `'HEAD^'` in the argument list passed to `git diff`. Select `--test-name-pattern='the pull request publishes flags'`.
- For the omitted-output variant, replace `if (process.env.GITHUB_OUTPUT)` with `if (process.env.GITHUB_OUTPUT && files.length)`. Select `--test-name-pattern='an unresolvable pull request base'`.
- For the parent fallback, replace the failed-diff branch's `return []` with `return base === 'HEAD^' ? [] : changedFiles('HEAD^')`. Select `--test-name-pattern='an unresolvable pull request base'`. Repeat with the test from `8008dcf` to see the one-commit fixture pass.
- To compare the first four variants against the original assertions, repeat with `ci-changes.test.mjs` from the baseline commit. Run the entire baseline test file for the two original CLI variants.

## Git fixture isolation

With `GIT_DIR` pointing at a separate temporary repository with one empty commit, both CLI tests passed. The other repository's HEAD, worktree status and Git metadata checksums matched before and after.

```sh
GIT_DIR="$outer_repo/.git" node --test --test-isolation=none \
  --test-name-pattern='the pull request publishes flags|an unresolvable pull request base' \
  .github/scripts/ci-changes.test.mjs
```

## Counts and timing

The focused file's declarations and executed cases both grew from 11 to 13. The additional cases call the real CLI with a Git fixture and check its published outputs. Results are single local wall-clock observations under shared load, with zero failures or skips in the unmodified runs.

| Local command from repository root | Before | After |
| --- | ---: | ---: |
| `node --test --test-isolation=none .github/scripts/ci-changes.test.mjs` | 11 passed, 0.208 s | 13 passed, 0.360 s |
| `node --test --test-isolation=none .github/scripts/*.test.mjs` | 149 passed, 7.947 s | 151 passed, 8.246 s |

The review-fix coverage run exited successfully. Summing the Node runner reports gives the following result.

```sh
npm run coverage > /tmp/issue352-coverage.log &&
awk '/^ℹ tests / { cases += $3; reports++ }
     /^ℹ pass / { passed += $3 }
     /^ℹ fail / { failed += $3 }
     /^ℹ skipped / { skipped += $3 }
     END { printf "runner_reports=%d cases=%d passed=%d failed=%d skipped=%d\n", reports, cases, passed, failed, skipped }' /tmp/issue352-coverage.log
```

```text
runner_reports=7 cases=656 passed=656 failed=0 skipped=0
```
