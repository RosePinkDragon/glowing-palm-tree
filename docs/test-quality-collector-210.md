# Performance collector test decisions (#210)

The original audit uses the [test inventory](test-quality-baseline-205.md) and the isolated mutation method from the [mutation pilot](mutation-pilot-208.md). The collector has three independent responsibilities. The client decides which observations to send. The Edge Function validates untrusted requests before storage. PostgreSQL enforces admission and stores durable histogram counts. Each layer keeps its own tests.

## Client package

| Test in [performance.test.ts](../packages/notifications/test/performance.test.ts) | Decision | Behavior protected |
| --- | --- | --- |
| Collects only during consent and discards the pending histogram immediately on withdrawal | Keep | A pending batch is cleared on withdrawal. Callbacks started before consent or in an old consent period cannot populate a fresh batch. |
| Withdrawal aborts an in-flight send and ignores its late failure after re-consent | Keep | An abort reaches the transport, and a late failure cannot retry or contaminate the fresh batch. |
| A timer checks persisted consent before sending even when the storage event has not arrived | Keep | The persisted choice is checked at send time, including an out-of-date tab. |
| 429, 503, and network failures use bounded backoff and drop the batch after three sends | Keep | Each retry uses the same payload and the scheduled delays. A dropped batch stays dropped and later samples can send. |
| Withdrawal cancels a backoff timer and a fresh grant sends a fresh batch | Keep | Revocation while waiting for a retry clears the old payload and timer. |
| Request deadline aborts a hung fetch and permanent failures drop without retrying | Keep | A timed-out send is aborted and a permanent failure ends retries. |
| Histograms use the shared exact schema, bucket boundaries, and batch limits | Strengthen | Compare the entire sent payload with independent, distinguishable counts for every metric and bucket. Samples on either side of the boundaries and over the observation cap distinguish shifted buckets and changed limits. The payload also constrains the schema version and rejects private or invalid samples. |
| Web transport is disabled by default and sends a fixed URL with coarse diagnostics and no credentials or referrer | Keep | The transport derives its endpoint from the configured origin, strips credentials and referrer, and sends coarse browser diagnostics only after opt-in. |
| Timing a service call preserves its arguments, return value and error without awaiting the collector | Keep | Instrumentation preserves service results and errors, and delivery of a batch is asynchronous. |

## Edge Function

| Test in [handler_test.ts](../supabase/functions/performance-collector/handler_test.ts) | Decision | Behavior protected |
| --- | --- | --- |
| POST validates and projects only the approved coarse fields; OPTIONS is bodyless | Keep | Response and preflight contracts, allowed POST content type, and the exact approved projection handed to storage. |
| Invalid versions, unknown fields, identifiers and invalid buckets fail before storage | Keep | Malformed, sensitive or out-of-contract input gets a fixed error and never reaches storage. |
| Limits batch rows and observations across rows, including exact limits | Strengthen | Each cap now rejects an input that satisfies the other cap. Two valid shapes at the observation boundary reach storage intact. Rejected batches never invoke storage and return the exact public error. |
| Limits streamed UTF-8 bytes even with absent or understated Content-Length | Keep | Real byte limits, cancellation of oversized streams, and refusal of malformed JSON or UTF-8. |
| Fails closed without the trusted IP or secret and groups IPv6 addresses by /64 and normalizes mapped IPv4 | Keep | Trusted ingress is required. Individual address variants use the intended network budgets. |
| The only upstream call carries a keyed hash and the validated batch | Keep | The downstream RPC receives a separately verified keyed hash and approved batch. Storage failures return sanitized errors. |

## PostgreSQL

| Assertion or scenario in [performance-collector.sql](../tests/database/performance-collector.sql) | Decision | Behavior protected |
| --- | --- | --- |
| Private schema usage | Keep | Browser roles and the service role lack direct schema access. |
| RPC execution grants | Keep | Browser roles cannot bypass Edge ingestion or invoke cleanup. |
| Invalid batch rejection loop | Keep | Direct RPC validation rejects malformed, over-limit or sensitive input with the expected SQL error. |
| Admission loop within a rate window | Keep | Valid batches are admitted through the published limit. |
| First request over the rate limit | Keep | The exhausted network is refused. |
| Separate network with an unknown browser | Keep | A second key has an independent budget. An unknown browser may omit its major version. |
| Rate-window row count and admitted total | Keep | Refused requests add no admissions. |
| Detail row count and observation total | Keep | All admitted detail rows appear once, including multiple rows for one bucket. |
| Aggregation across batches and browser families | Keep | Duplicate bucket rows contribute to the same daily count across admissions and browser families. |
| Detail column allowlist | Keep | The protected table exposes only the approved fields and UTC receipt hour. |
| Detail receipt precision | Keep | Every persisted receipt is aligned to a UTC hour. |
| First purge result | Keep | Expired detail rows are deleted. |
| Repeated purge result | Keep | Re-running cleanup is safe. |
| Detail rows at the cutoff hour | Keep | A potentially younger cutoff bucket is retained. |
| Aggregate counts after purge | Keep | The purge preserves daily counts. |
| Expired rate key | Keep | Rate keys outside the grace period are removed. |
| Previous window budget | Keep | Cleanup preserves an exhausted budget for in-flight requests. |
| Remaining rate-window rows | Keep | Current and previous-window budgets survive cleanup. |
| Customer browser histogram admitted at the observation cap | Keep | The SQL boundary admits a batch exactly at the client cap. |
| Daily buckets from the browser histogram | Strengthen | Add admin traffic for the same brand and an overlapping bucket, then compare the exact audience, metric, bucket and count rows. This catches audience collapse and incorrect bucket keys even when sums and row counts agree. |

The adjacent [parallel admissions test](../tests/database/performance-collector-races.sh) remains the evidence for concurrent rate admission. Every original case remains. The mutations below apply to the strengthened tests.

## Slice 3 targeted mutation results

Original tests came from `0df4f48`. Both versions passed unmodified controls. Each change below was applied independently to a temporary source copy or disposable database. The original selected test passed each mutant. The version change escaped the Node client test only. The original Deno handler suite already rejected it.

| Defect applied | Revised test and observed output |
| --- | --- |
| In `supabase/functions/_shared/performance.ts`, change `VERSION` from `1` to `2`. | [Client histogram](../packages/notifications/test/performance.test.ts#L175) failed with wire version `2` where it expected `1`. |
| In the same file, change the `300` ms boundary to `400` ms. | [Client histogram](../packages/notifications/test/performance.test.ts#L175) failed because observations at the original boundary went to the preceding bucket. |
| Remove `samples.length > MAX_ENTRIES` from the shared parser's array validation. | [Edge caps](../supabase/functions/performance-collector/handler_test.ts#L61) failed with `AssertionError: row cap only`. The callback was called once where zero calls were expected. The original row-overflow fixture also exceeded the observation cap. |
| In the collector migration's `daily_counts` INSERT SELECT, replace `entry.bucket::integer` with `case when entry.bucket = 4 then 3 else entry.bucket::integer end`. | [SQL daily counts](../tests/database/performance-collector.sql#L125) exited with the `daily counts preserve each audience, metric, bucket and observation count` assertion. The earlier row count and total still agreed. |
| In the same SELECT, use literal `'customer'` in place of `p_batch ->> 'audience'`. | [SQL daily counts](../tests/database/performance-collector.sql#L125) failed the same assertion because admin observations landed in customer rows. |

For Node and Deno, make temporary copies of the test and its imports with their relative paths intact. Run the selected control test, apply one edit from the table, run it again, and restore the source before trying another edit. Use `git show 0df4f48:<test-path>` for the original assertions. For SQL, install `tests/database/fixture.sql` and the collector migration in a fresh disposable database per matrix entry. Apply the variant to the migration copy before loading it. Use `psql -X -q -v ON_ERROR_STOP=1 -U postgres -d "$db" < "$test_file"` inside the local container. Both SQL controls exited successfully, and both revised SQL mutants exited with the named assertion.

```sh
node --test --test-isolation=none --test-name-pattern='histograms use' packages/notifications/test/performance.test.ts
deno test --node-modules-dir=none --filter 'limits batch rows' supabase/functions/performance-collector/handler_test.ts
```

## Slice 3 counts and wall time

Run the following commands on the baseline and on the merged slice 3 tests. The SQL timings cover only the test file against its preloaded local database. The SQL declaration count is a count of explicit assertion sites and excludes loop iterations and exception checks.

```sh
time node --test --test-isolation=none packages/notifications/test/performance.test.ts
time deno test --node-modules-dir=none supabase/functions/performance-collector/handler_test.ts
rg -c '^[[:space:]]*(select|perform) public\.test_assert\(' tests/database/performance-collector.sql
time docker exec -i "$container" psql -X -q -v ON_ERROR_STOP=1 -U postgres -d "$db" < tests/database/performance-collector.sql
```

| Runner | Original output | Revised output |
| --- | --- | --- |
| Node focused | `tests 9, pass 9, fail 0, skipped 0`, `real 0m0.315s` | `tests 9, pass 9, fail 0, skipped 0`, `real 0m0.199s` |
| Deno focused | `6 passed, 0 failed`, `real 0m2.176s` | `6 passed, 0 failed`, `real 0m2.416s` |
| PostgreSQL focused | `19` assertion sites, exit `0`, `real 0m0.153s` | `20` assertion sites, exit `0`, `real 0m0.124s` |

These are single observations on a shared machine. App CI covers the client in Node quality, the handler in dispatcher, and the SQL file and parallel admissions scenario in PostGIS/RLS.

## Slice 4 admission boundaries

The tables above describe the original audit. This follow-up keeps every other case unchanged. No test substitutes for a different layer and none was removed or merged.

| Test or scenario | Decision | Behavior and evidence |
| --- | --- | --- |
| Client histogram | Strengthen | Restore the parser round trip on the actual serialized payload alongside the independent expected counts. The client already calls the parser internally. Lowering the per-row maximum to 39 made both versions fail before sending. |
| Edge batch limits | Strengthen | Store a single observation intact. Refuse a zero count alone or after a valid row with the fixed error and no storage call. Both lower-bound mutations below previously passed. |
| Edge trusted IP | Strengthen | Require exactly one ingestion with the expected network for each accepted spelling, including the longest mixed IPv6 form. Reject an extra digit with the same generic response as other invalid headers and no storage call. A tighter limit previously passed. |
| SQL invalid batch loop | Strengthen | Reject the first excess observation across rows as well as larger overruns, even when the Edge Function is bypassed. Include the failing synthetic batch in the diagnostic. The relaxed SQL cap previously passed. |

### Reproduction and results

Use `git show 54b13db:<test-path>` for the baseline. Copy the focused tests and their imports into temporary directories preserving relative paths. Run the full files below with the original source, then with each independent substitution. For SQL, use a fresh local database per entry. Load `tests/database/fixture.sql` and `supabase/migrations/20261117000000_baseline.sql` (it holds the performance collector, folded in from `20261210180000_performance_collector.sql` by #368) before running the SQL test. The SQL count excludes loop iterations and exception handlers.

```sh
time node --test --test-isolation=none packages/notifications/test/performance.test.ts
time deno test --node-modules-dir=none supabase/functions/performance-collector/handler_test.ts
rg -c '^[[:space:]]*(select|perform) public\.test_assert\(' tests/database/performance-collector.sql
time psql -X -q -v ON_ERROR_STOP=1 -U postgres -d "$db" < tests/database/performance-collector.sql
```

| Unmodified source | Before | After |
| --- | --- | --- |
| Node | 9 passed, 0 failed, 0 skipped | 9 passed, 0 failed, 0 skipped |
| Deno | 6 passed, 0 failed | 6 passed, 0 failed |
| PostgreSQL | 20 assertion sites, exit 0 | 20 assertion sites, exit 0 |

Wall seconds for the passing controls follow in execution order. The Node and Deno harness measured elapsed time around each command using Python's `time.monotonic()`. Deno includes type checking. The first SQL run crossed the suite's rate-window wait. These samples do not establish a speed change.

| Runner | Before | After |
| --- | --- | --- |
| Node | 0.501 | 0.367 |
| Deno | 5.548, 11.072, 13.169, 5.977 | 9.501, 9.769, 4.727, 6.755 |
| PostgreSQL | 9.122, 0.061 | 0.102, 0.061 |

| Mutation | Before | After |
| --- | --- | --- |
| Shared parser, replace `integerIn(count, 1, MAX_OBSERVATIONS)` with `integerIn(count, 1, 39)` | Node failed, no send | Same failure |
| Shared parser, change the count minimum to 0 | Deno passed | Failed at `zero count alone` |
| Shared parser, change the count minimum to 2 | Deno passed | Failed at `minimum count` |
| Handler, replace `ip.length > 45` with `ip.length > 44` | Deno passed | Failed on the valid mixed IPv6 address |
| Handler, replace `ip.length > 45` with `ip.length > 46` | Deno passed | Passed. The extra digit still fails `isIP`. Unscoped IPv6 text fits within 45 characters and the handler separately rejects zone identifiers. This mutant appears equivalent at the request boundary. |
| Collector migration, replace `if observations > 100 then` with `if observations > 101 then` | PostgreSQL passed | Exit 3, `Invalid sample was accepted` for counts 99 and 2 |
