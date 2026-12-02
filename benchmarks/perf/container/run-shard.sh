#!/usr/bin/env bash
# Run one shard of a paired base/head benchmark comparison on a fresh Linux machine
# (a sandbox container). Run it from a checkout of the trusted harness; it adds
# worktrees for base and head next to it, installs and builds both, and records
# samples, diagnostics and (on the profiling shard) profiles under $OUT.
#
#   BASE=<sha|ref> HEAD=<sha|ref> SHARD=0 ROUNDS=8 OUT=/work/out \
#     benchmarks/perf/container/run-shard.sh
#
# BASE and HEAD may also be `pr:<number>`: HEAD is then the pull request's merge
# commit and BASE its first parent, the base branch as the PR would land on it.
set -euo pipefail

harness="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
work="${WORK:-$(dirname "$harness")}"
out="${OUT:-$work/out}"
shard="${SHARD:-0}"
rounds="${ROUNDS:-6}"
profile="${PROFILE:-0}"
scenarios="${SCENARIOS:-}"
mkdir -p "$out"
# The CodSpeed runner installs its exec harness under ~/.local/bin or ~/.cargo/bin.
export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"

phase() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" | tee -a "$out/phases.log"
}

cpu_snapshot() {
  # The aggregate cpu line: user nice system idle iowait irq softirq steal.
  head -1 /proc/stat
}

resolve_revision() {
  local revision="$1"
  if [[ "$revision" == pr:* ]]; then
    git -C "$harness" fetch --quiet origin "refs/pull/${revision#pr:}/merge"
    git -C "$harness" rev-parse FETCH_HEAD
  else
    git -C "$harness" fetch --quiet origin "$revision" 2>/dev/null || true
    git -C "$harness" rev-parse "$revision^{commit}" 2>/dev/null ||
      git -C "$harness" rev-parse "origin/$revision^{commit}"
  fi
}

phase "resolve"
if [[ "${HEAD:?}" == pr:* ]]; then
  head_sha="$(resolve_revision "$HEAD")"
  base_sha="$(git -C "$harness" rev-parse "$head_sha^1")"
else
  head_sha="$(resolve_revision "$HEAD")"
  base_sha="$(resolve_revision "${BASE:?}")"
fi
echo "{\"base\":\"$base_sha\",\"head\":\"$head_sha\",\"harness\":\"$(git -C "$harness" rev-parse HEAD)\",\"shard\":$shard,\"rounds\":$rounds}" > "$out/run.json"

phase "diagnostics"
{
  echo "nproc=$(nproc)"
  grep -m1 "model name" /proc/cpuinfo || true
  grep -m1 "cpu MHz" /proc/cpuinfo || true
  grep MemTotal /proc/meminfo || true
  echo "kernel=$(uname -r)"
  echo "uid=$(id -u)"
  echo "cgroup_cpu_max=$(cat /sys/fs/cgroup/cpu.max 2>/dev/null || echo n/a)"
  echo "perf_event_paranoid=$(cat /proc/sys/kernel/perf_event_paranoid 2>/dev/null || echo n/a)"
  echo "kptr_restrict=$(cat /proc/sys/kernel/kptr_restrict 2>/dev/null || echo n/a)"
  echo "pmu=$(ls /sys/bus/event_source/devices 2>/dev/null | tr '\n' ' ')"
  echo "loadavg=$(cat /proc/loadavg)"
} > "$out/env.txt" 2>&1

# Whether the VM exposes hardware counters: instruction counts would be a far less
# noisy metric than wall time. Best-effort; never fails the run.
{
  if ! command -v perf >/dev/null; then
    apt-get update -qq >/dev/null 2>&1 && apt-get install -y -qq --no-install-recommends linux-perf >/dev/null 2>&1
  fi
  sysctl -w kernel.perf_event_paranoid=-1 >/dev/null 2>&1 || true
  for attempt in 1 2 3; do
    perf stat -x, -e instructions:u,cycles:u,task-clock -- node -e "let x=0;for(let i=0;i<5e7;i++)x+=i%7" 2>&1 | tr '\n' ' '
    echo
  done
} > "$out/perf-probe.txt" 2>&1 || true
perf_bin=""
if grep -q "instructions:u" "$out/perf-probe.txt" && ! grep -q "not supported" "$out/perf-probe.txt"; then
  perf_bin="$(command -v perf)"
fi

# The work below is setup; only the measure phase is timed against the CPU snapshot.
for revision in base head; do
  sha="$base_sha"
  [ "$revision" = head ] && sha="$head_sha"
  phase "checkout $revision $sha"
  git -C "$harness" worktree add --quiet --detach "$work/$revision" "$sha"
done

for revision in base head; do
  phase "install $revision"
  (cd "$work/$revision" && npm_config_ignore_pnpmfile=true vp install --frozen-lockfile --ignore-scripts) \
    > "$out/install-$revision.log" 2>&1
  phase "setup $revision"
  VINEXT_PERF_TARGET_ROOT="$work/$revision" \
    node "$harness/benchmarks/perf/run-scenarios.mjs" --setup-only --implementation=vinext \
    > "$out/setup-$revision.log" 2>&1
done

profiler_args=(--no-profile)
if [ "$profile" = 1 ]; then
  # Samply needs perf events; a container may not be allowed to lower these.
  sysctl -w kernel.perf_event_paranoid=-1 >> "$out/env.txt" 2>&1 || echo "sysctl perf_event_paranoid: not permitted" >> "$out/env.txt"
  sysctl -w kernel.kptr_restrict=0 >> "$out/env.txt" 2>&1 || echo "sysctl kptr_restrict: not permitted" >> "$out/env.txt"
  profiler_args=()
fi
scenario_args=()
[ -n "$scenarios" ] && scenario_args=(--scenarios="$scenarios")

phase "measure"
cpu_snapshot > "$out/cpu-before.txt"
VINEXT_PERF_RUN_KIND=pull_request \
  VINEXT_PERF_TARGET_ROOT="$work/head" \
  VINEXT_PERF_BASE_ROOT="$work/base" \
  VINEXT_PERF_SKIP_IMPLEMENTATIONS=nextjs \
  VINEXT_PERF_RESULTS_ROOT="$out" \
  VINEXT_PERF_SAMPLES="$out/samples.jsonl" \
  VINEXT_PERF_PERF_BIN="$perf_bin" \
  CODSPEED_SKIP_UPLOAD=true \
  CODSPEED_WALLTIME_PROFILER=samply \
  node "$harness/benchmarks/perf/run-scenarios.mjs" \
  --shard="$shard" --rounds="$rounds" "${profiler_args[@]}" "${scenario_args[@]}" \
  > "$out/measure.log" 2>&1
cpu_snapshot > "$out/cpu-after.txt"
phase "done"
