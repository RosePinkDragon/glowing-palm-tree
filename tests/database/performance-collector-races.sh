# Sourced by run.sh against the disposable local Postgres instance.
perf_batch='{"version":1,"brand":"kokani-dine-inn","audience":"admin","browserFamily":"other","browserMajor":null,"samples":[{"metric":"app_start","bucket":0,"count":1}]}'
perf_key=$(printf '%064d' 339)
perf_tmp=$(mktemp -d)
perf_pids=()
# Avoid starting parallel assertions at a fixed window boundary.
perf_remaining=$((900 - $(date +%s) % 900))
if (( perf_remaining <= 20 )); then sleep "$perf_remaining"; fi
for i in {1..16}; do
  docker exec -i "$container" psql -X -qtA -v ON_ERROR_STOP=1 -U postgres -d "$db" > "$perf_tmp/$i" <<SQL &
set role service_role;
select public.record_performance_batch('$perf_key', '$perf_batch');
SQL
  perf_pids+=("$!")
done
perf_failed=0
for pid in "${perf_pids[@]}"; do wait "$pid" || perf_failed=1; done
perf_allowed=$(cat "$perf_tmp"/* | awk '$0 == "t" { n++ } END { print n + 0 }')
rm -r "$perf_tmp"
[[ "$perf_failed" == 0 && "$perf_allowed" == 12 ]] || {
  echo "Performance collector expected 12 admissions of 16 parallel requests, got $perf_allowed" >&2
  exit 1
}
sql_cmd "select public.test_assert((select count(*)=12 from performance_private.samples where brand='kokani-dine-inn' and metric='app_start'), 'parallel accepted batches write 12 samples'); select public.test_assert((select sum(observations)=12 from performance_private.daily_counts where brand='kokani-dine-inn' and metric='app_start'), 'parallel accepted batches add exactly 12 observations');"
