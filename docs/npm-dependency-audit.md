# npm dependency audit

App CI runs the dependency gate before installation in its existing `quality` job. It audits the committed workspace lockfile, including development dependencies, using `npm audit --package-lock-only --json --audit-level=low --include=dev --include=optional --include=peer`. Run the same policy locally with Node 24 using `node .github/scripts/dependency-audit.mjs`. The required status check stays `ci`.

- **Pushes to main and manual runs** always run the gate.
- **Pull requests** run it whenever `quality` runs. Lockfile and root manifest changes trigger all jobs. Workspace dependencies and npm configuration changes also reach `quality`. Edits to the allowlist in `docs/policy/` or gate code in `.github/scripts/` trigger `quality` via the scripts flag. PRs without relevant changes, such as prose-only or SQL-only changes, can skip it.
- **High and critical** direct advisories block by default. Moderate, low and informational findings are reported. npm also reports affected parents of an advisory as metavulnerabilities. The gate follows those to their underlying advisory. Registry, timeout and invalid-report errors fail the job. The gate logs advisory IDs, pinned package locations, versions and decisions rather than printing the raw report.

High advisories may be accepted with an owner-reviewed entry in [the allowlist](policy/npm-audit-allowlist.json). Each entry requires `advisory` (exact GHSA), `path` (exact lockfile package path), `version` (exact pinned version), `expires` (UTC date, first day on which the exception stops applying), and `reason` (why the risk is acceptable and what would change that). Critical advisories have no exception. Before expiry, verify the affected use and patched versions. Remove the entry once the dependency is fixed. Ask the repository owner listed in CODEOWNERS to review every allowlist change before merging.

## Audit snapshot

On 2026-11-26 at `3a0c996`, the npm registry returned seven affected-package rows for the pinned lockfile. The gRPC (#214) and later node-forge and terser findings have since been resolved, leaving only the two minimatch advisories, reported under the policy with 0 blocking. Every advisory seen has a recorded decision below. The dependency paths describe packages present in the lockfile and their use in this repository.

**Resolved gRPC exception (#214).** `firebase@13.x` depends on `@firebase/firestore`, which pins `@grpc/grpc-js@~1.9.0`, and no released Firebase version moves that pin to the fixed 1.13.6. `@market/notifications` therefore depends directly on `@firebase/app`, `@firebase/analytics` and `@firebase/messaging` (the only Firebase modules the code imports) instead of the `firebase` meta-package. Neither `@firebase/firestore` nor `@grpc/grpc-js` is installed, so the allowlist is empty. Keep it that way: do not add the `firebase` meta-package or a Firestore import without re-running the audit.

| Advisory | Installed dependency path | Scope and disposition |
| --- | --- | --- |
| [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249), moderate, and [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4), moderate | `expo → @expo/fingerprint → minimatch@10.2.6`. | Listed as production. Known use is Expo fingerprint tooling during builds, with repository-controlled inputs. Review any use with untrusted glob patterns. **Reported only.** The fixed minimatch version (11.0.1 or later; the second advisory affects up to 11.0.7) is outside Fingerprint's `^10.2.6` range, and the latest Fingerprint and Expo still use that range. npm proposes a major Expo downgrade, which the issue forbids. Re-check on the next Expo or Fingerprint release. |
| [GHSA-w73w-hhm4-q25p](https://github.com/advisories/GHSA-w73w-hhm4-q25p), low | `@expo/code-signing-certificates` and `@expo/cli` → `node-forge`. | **Patched** in the lockfile only: node-forge 1.4.3 to 1.4.4, within the dependents' `^1.4.0` range. |
| [GHSA-6jpm-p5cq-9q44](https://github.com/advisories/GHSA-6jpm-p5cq-9q44), moderate | `metro-minify-terser → terser`. | **Patched** in the lockfile only: terser 5.51.2 to 5.51.4, within the `^5.15.0` range. |

The gate is the dependency-check slice of #214. Compatible dependency patches are applied, and the one remaining advisory (minimatch) has a recorded decision above.
