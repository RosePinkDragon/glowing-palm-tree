# Test quality decisions (#210)

This is a bounded audit of specific candidates, not a claim that the entire suite is redundant or mutation-tested. The baseline was main commit `1f525eba01999ed98213f0b2332d6fcc8945d1bb`; prior inventory and mutation evidence are in [#205](test-quality-baseline-205.md) and [#208](mutation-pilot-208.md). The #45 follow-ups were addressed in PRs [#280](https://github.com/RosePinkDragon/glowing-palm-tree/pull/280) and [#281](https://github.com/RosePinkDragon/glowing-palm-tree/pull/281).

| Candidate | Decision and behavior | Substitute and defect evidence |
| --- | --- | --- |
| The second adjacent `state.businesses === settled` assertion in [`hours253.mjs`](../tests/browser/hours253.mjs), scenario 4 | **Delete the duplicate assertion**: both calls had identical arguments and no code or asynchronous boundary between them. It checked that no extra restaurant read occurred after the refusal settled. | The immediately preceding assertion in the same scenario remains. An injected extra `/rest/v1/businesses` request caused that survivor to fail with `38 !== 37`; see below. No test declaration or scenario was removed. |
| `join rejects malformed, partial, cross-user and cross-business confirmations` in [`customer-relationships.test.ts`](../packages/services/src/customer-relationships.test.ts) | **Keep**: validates join response identity, business, state, generation and timestamp. | Leave tests exercise a different endpoint and response contract; no substitute has been demonstrated. No mutation was performed for this decision. |
| `leave strictly rejects forged, partial and malformed confirmations` in [`leave-business.test.ts`](../packages/services/src/leave-business.test.ts) | **Keep**: validates leave receipts, including request ID and completion ordering. | Join tests do not cover those leave-specific fields. No substitute or mutation evidence was established. |
| `delayed order results are discarded after logout and after returning to the same account` in [`checkout-state.test.ts`](../packages/ui/src/checkout-state.test.ts) | **Keep and strengthen elsewhere**: checks generation matching, but its callback is written in the test. | [`stale-identity207.mjs`](../tests/browser/stale-identity207.mjs) checks visible and stored state with delayed responses. No equivalent mutation was demonstrated for this exact unit test, so it stays. The #208 identity mutant concerned the customer-orders service, not this UI path. |

## Duplicate check and injected read

With Node 24 and Playwright 1.56.1 Chromium 141, the unmodified `hours253.mjs` passed once for each brand against the four fixture web exports. After deleting the second identical assertion, a temporary copy of the journey was changed to make one extra `fetch` to `${api}/rest/v1/businesses` immediately before the remaining assertion. The route fixture counted the actual request, and the remaining assertion failed with `38 !== 37` and `the restaurant is not re-read over and over`. The temporary copy was removed. This demonstrates the assertion detects an extra request; injecting it into the test is not a production-code mutation or evidence of a real reload-loop defect.

Reproduce from the repository root after building fixture web exports and installing Playwright's matching browser:

```sh
python3 - <<'PY'
from pathlib import Path
source = Path('tests/browser/hours253.mjs').read_text()
target = Path('tests/browser/.hours253-audit-mutant.mjs')
if target.exists(): raise SystemExit('temporary mutation file already exists')
needle = '        assert.equal(state.businesses, settled, `the restaurant is not re-read over and over'
assert source.count(needle) == 1
injection = "        await page.evaluate(async url => { try { await fetch(url); } catch {} }, `${api}/rest/v1/businesses`); // injected extra business read\n"
target.write_text(source.replace(needle, injection + needle, 1))
PY
trap 'rm -f tests/browser/.hours253-audit-mutant.mjs' EXIT
node tests/browser/.hours253-audit-mutant.mjs # expected assertion failure
```

The static inventory's lexical method reports zero test declarations in this browser script before and after, and 32 recognized assertion call sites before versus 31 after. These are source call sites, not executed assertion or scenario counts. App CI runs this script in the `cart-photos` shard for both brands. Runtime was not measured precisely for this audit; deleting one synchronous assertion is not claimed to produce a meaningful speedup. No database, RLS, security, pricing, concurrency or negative-path test was removed.
