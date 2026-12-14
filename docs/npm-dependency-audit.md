# npm dependency audit

App CI runs the dependency gate before installation in its existing `quality` job. It audits the workspace and `.github/tools/eas` lockfiles separately, including development dependencies, using `npm audit --package-lock-only --json --audit-level=low --include=dev --include=optional --include=peer`. Run the same policy locally with Node 24 using `node .github/scripts/dependency-audit.mjs`. The required status check stays `ci`.

- **Pushes to main and manual runs** always run the gate.
- **Pull requests** run it whenever `quality` runs. Lockfile and root manifest changes trigger all jobs. Workspace dependencies and npm configuration changes also reach `quality`. Edits to the allowlist in `docs/policy/` or gate code in `.github/scripts/` trigger `quality` via the scripts flag. PRs without relevant changes, such as prose-only or SQL-only changes, can skip it.
- **High and critical** direct advisories block by default. Moderate, low and informational findings are reported. npm also reports affected parents of an advisory as metavulnerabilities. The gate follows those to their underlying advisory. Registry, timeout and invalid-report errors fail the job. The gate logs advisory IDs, pinned package locations, versions and decisions rather than printing the raw report.

Workspace high advisories may be accepted with an owner-reviewed entry in [the allowlist](policy/npm-audit-allowlist.json). Each entry requires `advisory` (exact GHSA), `path` (exact lockfile package path), `version` (exact pinned version), `expires` (UTC date, first day on which the exception stops applying), and `reason` (why the risk is acceptable and what would change that). Critical advisories have no exception. Before expiry, verify the affected use and patched versions. Remove the entry once the dependency is fixed. Ask the repository owner listed in CODEOWNERS to review every allowlist change before merging.

## Workspace audit snapshot

On 2026-11-26 at `3a0c996`, the npm registry returned seven affected-package rows for the pinned lockfile. The gRPC (#214) and later node-forge and terser findings have since been resolved, leaving only the two minimatch advisories, reported under the policy with 0 blocking. Every advisory seen has a recorded decision below. The dependency paths describe packages present in the lockfile and their use in this repository.

**Resolved gRPC exception (#214).** `firebase@13.x` depends on `@firebase/firestore`, which pins `@grpc/grpc-js@~1.9.0`, and no released Firebase version moves that pin to the fixed 1.13.6. `@market/notifications` therefore depends directly on `@firebase/app`, `@firebase/analytics` and `@firebase/messaging` (the only Firebase modules the code imports) instead of the `firebase` meta-package. Neither `@firebase/firestore` nor `@grpc/grpc-js` is installed, so the allowlist is empty. Keep it that way: do not add the `firebase` meta-package or a Firestore import without re-running the audit.

| Advisory | Installed dependency path | Scope and disposition |
| --- | --- | --- |
| [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249), moderate, and [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4), moderate | `expo → @expo/fingerprint → minimatch@10.2.6`. | Listed as production. Known use is Expo fingerprint tooling during builds, with repository-controlled inputs. Review any use with untrusted glob patterns. **Reported only.** The fixed minimatch version (11.0.1 or later; the second advisory affects up to 11.0.7) is outside Fingerprint's `^10.2.6` range, and the latest Fingerprint and Expo still use that range. npm proposes a major Expo downgrade, which the issue forbids. Re-check on the next Expo or Fingerprint release. |
| [GHSA-w73w-hhm4-q25p](https://github.com/advisories/GHSA-w73w-hhm4-q25p), low | `@expo/code-signing-certificates` and `@expo/cli` → `node-forge`. | **Patched** in the lockfile only: node-forge 1.4.3 to 1.4.4, within the dependents' `^1.4.0` range. |
| [GHSA-6jpm-p5cq-9q44](https://github.com/advisories/GHSA-6jpm-p5cq-9q44), moderate | `metro-minify-terser → terser`. | **Patched** in the lockfile only: terser 5.51.2 to 5.51.4, within the `^5.15.0` range. |

The gate is the dependency-check slice of #214. Compatible dependency patches are applied, and the one remaining advisory (minimatch) has a recorded decision above.

## Native release tool

The EAS tool tree allows no audit exceptions. High and critical advisories always block CI. Upgrade or remove the affected dependency to clear the block. Workspace exceptions never apply here, even for identical package paths and versions. Dependabot checks the tool directory weekly. Review its PRs against the exact CLI pin in all native workflows and their policy tests. Keep installation free of lifecycle scripts and release credentials.

For [#356](https://github.com/RosePinkDragon/glowing-palm-tree/issues/356), `npm view eas-cli@28.3.1 dependencies.tar dependencies.ws` returned the same pins as the installed CLI (`7.5.22` and `8.21.1`). Keep the tested CLI and override only those packages in the isolated manifest. Remove each override when the CLI pins a fixed version. Reject npm's suggested major downgrade.

**Unsupported commands.** With the tar 8 override, `eas upload`, `eas init` and `eas new` are unsupported. Of the commands that use tar, the release pipeline runs only `eas build`, which creates and lists the project archive. Recheck compatibility before adding any other archive operation.

Run `npm audit --prefix .github/tools/eas --json` and compare `metadata.vulnerabilities` with the base branch. These are affected packages, including parents. The policy script counts advisory occurrences by installed path.

| Lockfile | Low | Moderate | High | Critical | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| Before #356 | 2 | 15 | 3 | 0 | 20 |
| With the overrides | 2 | 16 | 0 | 0 | 18 |

The CLI still inherits moderate findings. The following review groups advisories with the same exposure. It covers the manual CI commands, excluding local interactive use. No lower-severity finding is suppressed.

| Package and GHSA | Exposure in build, submit and update |
| --- | --- |
| diff [GHSA-73rr-hh4g-fpgx](https://github.com/advisories/GHSA-73rr-hh4g-fpgx) | Fingerprint comparison uses diffLines. No patch parsing or application in these commands. |
| glob [GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) | Expo config discovery uses synchronous globs. No abort signal in that path. |
| glob [GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c) | Expo config plugins use static ignore patterns. No caller-controlled brace expansion identified. |
| glob [GHSA-c6wh-w8c3-cv3g](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g) | The CI checkout path has no braces and the iOS plugin uses relative ignores. |
| minimatch [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249), [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4) | Pattern matching is reachable through config discovery. Patterns come from the reviewed checkout and plugins. No untrusted pattern or direct escape call identified. |
| node-forge [GHSA-w73w-hhm4-q25p](https://github.com/advisories/GHSA-w73w-hhm4-q25p) | Credential helpers can load keys. CI uses remote credentials and does not supply a multi-prime RSA signing key. Reassess before local signing. |
| tar [GHSA-25mm-r35j-6hgm](https://github.com/advisories/GHSA-25mm-r35j-6hgm), [GHSA-mhqm-9wj8-w7r4](https://github.com/advisories/GHSA-mhqm-9wj8-w7r4), [GHSA-jmj2-9c5q-vw73](https://github.com/advisories/GHSA-jmj2-9c5q-vw73), [GHSA-hqgx-p3r3-2cfg](https://github.com/advisories/GHSA-hqgx-p3r3-2cfg), [GHSA-gvrf-jx37-rjv5](https://github.com/advisories/GHSA-gvrf-jx37-rjv5), [GHSA-6wwr-g865-f46r](https://github.com/advisories/GHSA-6wwr-g865-f46r), [GHSA-4pf9-5fpx-xmr6](https://github.com/advisories/GHSA-4pf9-5fpx-xmr6), [GHSA-3wwj-8j6r-q339](https://github.com/advisories/GHSA-3wwj-8j6r-q339), [GHSA-98v3-7xjr-fg83](https://github.com/advisories/GHSA-98v3-7xjr-fg83), [GHSA-7c32-79xj-j3jp](https://github.com/advisories/GHSA-7c32-79xj-j3jp), [GHSA-xm6h-2993-3ch9](https://github.com/advisories/GHSA-xm6h-2993-3ch9), [GHSA-5qxq-cgm8-6j7r](https://github.com/advisories/GHSA-5qxq-cgm8-6j7r), [GHSA-343g-5v7x-x325](https://github.com/advisories/GHSA-343g-5v7x-x325) | Fixed. The build archives and lists the checkout. No archive extraction in the CI commands. Simulator installation and build downloads are separate commands. |
| tar [GHSA-ph3c-p786-j4rp](https://github.com/advisories/GHSA-ph3c-p786-j4rp), [GHSA-wpwg-r92p-fjjh](https://github.com/advisories/GHSA-wpwg-r92p-fjjh), [GHSA-rgjp-p5j7-w36x](https://github.com/advisories/GHSA-rgjp-p5j7-w36x), [GHSA-qv2w-fc3h-pm27](https://github.com/advisories/GHSA-qv2w-fc3h-pm27), [GHSA-p96f-8xj2-g85p](https://github.com/advisories/GHSA-p96f-8xj2-g85p), [GHSA-mpg7-vg3p-wc3m](https://github.com/advisories/GHSA-mpg7-vg3p-wc3m), [GHSA-ffhw-4r4q-5cwv](https://github.com/advisories/GHSA-ffhw-4r4q-5cwv), [GHSA-9hmx-4f52-v64x](https://github.com/advisories/GHSA-9hmx-4f52-v64x), [GHSA-9239-v992-p74f](https://github.com/advisories/GHSA-9239-v992-p74f) | Fixed. Treat archive parsing and resource use as reachable. The build creates a gzip archive and reads it back for metadata. Submit by ID and OTA do not use that archive. |
| tar [GHSA-72fp-85cc-g945](https://github.com/advisories/GHSA-72fp-85cc-g945) | Fixed. The build creates gzip archives and lists its own output. No zstd input. |
| ts-deepmerge [GHSA-87mf-gv2c-c62c](https://github.com/advisories/GHSA-87mf-gv2c-c62c) | Used in new-project scaffolding. No scaffolding in CI. |
| uuid [GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq) | The CLI generates v4 IDs. No caller-supplied buffer for v3, v5 or v6 identified. |
| ws [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) | Fixed. The build log watcher uses WebSockets only with the spinner enabled. CI disables the spinner. No simulator or interactive log session. |

After a clean root install, run these checks without a release token on a Linux runner that supports the offline launcher.

```sh
npm ci --prefix .github/tools/eas --ignore-scripts --no-audit --no-fund
npm ls --prefix .github/tools/eas eas-cli tar ws
node .github/scripts/dependency-audit.mjs
node --test .github/scripts/*.test.mjs
bash .github/scripts/native-build-offline.sh verify-all
bash .github/scripts/native-build-offline.sh verify-submit-all
bash .github/scripts/native-build-offline.sh verify-update-all
```
