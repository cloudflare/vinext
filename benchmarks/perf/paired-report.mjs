#!/usr/bin/env node

// Combine the samples of one or more shards of a paired base/head run into a
// comparison and a pull request comment, without the dashboard.
//
//   node benchmarks/perf/paired-report.mjs [--threshold=1] [--json=out.json] [--markdown=out.md] \
//     shard-0.jsonl shard-1.jsonl ...

import { readFile, writeFile } from "node:fs/promises";
import { comparePairs, pairSamples } from "./paired-stats.mts";

const options = Object.fromEntries(
  process.argv
    .slice(2)
    .filter((argument) => argument.startsWith("--"))
    .map((argument) => {
      const [name, ...value] = argument.slice(2).split("=");
      return [name, value.join("=")];
    }),
);
const files = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
const threshold = options.threshold ? Number(options.threshold) : 1;
if (files.length === 0) {
  console.error("Usage: node benchmarks/perf/paired-report.mjs [options] <samples.jsonl>...");
  process.exit(1);
}

const samples = [];
for (const file of files) {
  for (const line of (await readFile(file, "utf8")).split("\n")) {
    if (!line.trim()) continue;
    const sample = JSON.parse(line);
    if (sample.profile) continue;
    samples.push(sample);
  }
}

const metrics = [
  { id: "value", label: (sample) => (sample.unit === "ms" ? "wall" : null) },
  { id: "cpuMs", label: () => "CPU" },
  { id: "instructions", label: () => "instructions" },
];

const comparisons = [];
for (const [benchmarkId, group] of Map.groupBy(samples, (sample) => sample.benchmarkId)) {
  const first = group[0];
  for (const metric of metrics) {
    const pairs = pairSamples(group, metric.id);
    if (pairs.length === 0) continue;
    const result = comparePairs(pairs, { threshold, lowerIsBetter: first.lowerIsBetter });
    comparisons.push({
      benchmarkId,
      scenarioId: first.scenarioId,
      label: first.label,
      implementationLabel: first.implementationLabel,
      metric: metric.id,
      metricLabel: metric.label(first),
      unit:
        metric.id === "cpuMs" ? "ms" : metric.id === "instructions" ? "instructions" : first.unit,
      lowerIsBetter: first.lowerIsBetter,
      ...result,
    });
  }
}

function formatValue(value, unit) {
  if (unit === "instructions") return `${(value / 1e9).toFixed(2)} G`;
  if (unit === "ms")
    return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(2)} s`;
  if (unit === "bytes") {
    if (value < 1024) return `${Math.round(value)} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / (1024 * 1024)).toFixed(2)} MB`;
  }
  return `${Number(value.toFixed(2))} ${unit}`;
}

const signed = (value, digits = 1) => `${value > 0 ? "+" : ""}${value.toFixed(digits)}%`;

function changeCell(comparison) {
  if (comparison.deterministic) {
    if (comparison.change === 0) return "⚫ no change";
    const indicator = comparison.direction === "improvement" ? "🟢" : "🔴";
    return `${indicator} ${signed(comparison.change, 2)} (exact)`;
  }
  const [low, high] = comparison.interval ?? [];
  const interval = low === undefined ? "" : ` (${signed(low)} to ${signed(high)})`;
  const indicator =
    comparison.verdict === "changed"
      ? comparison.direction === "improvement"
        ? "🟢"
        : "🔴"
      : comparison.verdict === "unchanged"
        ? "⚫"
        : "⚪";
  return `${indicator} ${signed(comparison.change)}${interval}`;
}

const sorted = comparisons.toSorted(
  (left, right) =>
    left.label.localeCompare(right.label) ||
    left.implementationLabel.localeCompare(right.implementationLabel) ||
    left.metric.localeCompare(right.metric),
);
const timing = sorted.filter((comparison) => comparison.unit !== "bytes");
const sizes = sorted.filter((comparison) => comparison.unit === "bytes");
// Server output embeds per-build random values (build ID, action encryption key,
// draft/prerender secrets), so two builds of one commit differ by a few gzip bytes.
const SIZE_TOLERANCE_BYTES = 64;

function sizeCell(comparison) {
  const difference = comparison.head - comparison.base;
  if (difference === 0) return "⚫ no change";
  if (!comparison.deterministic && Math.abs(difference) <= SIZE_TOLERANCE_BYTES) {
    return `⚫ ${difference > 0 ? "+" : ""}${Math.round(difference)} B (build noise)`;
  }
  const indicator = difference > 0 === comparison.lowerIsBetter ? "🔴" : "🟢";
  return `${indicator} ${difference > 0 ? "+" : "-"}${formatValue(Math.abs(difference), "bytes")} (${signed(comparison.change, 2)})`;
}
const pairsPerShard = Math.max(
  ...timing.map((comparison) => comparison.pairs / comparison.shards),
  0,
);
const shardCount = Math.max(...sorted.map((comparison) => comparison.shards), 0);

const lines = [
  "<!-- vinext-performance-benchmarks -->",
  "## Performance",
  "",
  `Paired base/head rounds on ${shardCount} machine${shardCount === 1 ? "" : "s"} (about ${Math.round(pairsPerShard)} rounds each). Each change is the Hodges–Lehmann average of the per-round head/base ratios with its 95% signed-rank confidence interval. 🔴/🟢 only when the whole interval is on one side of zero and the change is at least ${threshold}%; ⚪ means the interval is too wide to tell.`,
  "",
  "| Benchmark | Base | Head | Change (95% CI) | Noise per round |",
  "| --- | ---: | ---: | --- | ---: |",
  ...timing.map(
    (comparison) =>
      `| ${comparison.label} (${comparison.implementationLabel}${comparison.metricLabel ? `, ${comparison.metricLabel}` : ""}) | ${formatValue(comparison.base, comparison.unit)} | ${formatValue(comparison.head, comparison.unit)} | ${changeCell(comparison)} | ±${comparison.noise.toFixed(1)}% |`,
  ),
];
if (sizes.length > 0) {
  lines.push(
    "",
    "| Size | Base | Head | Change |",
    "| --- | ---: | ---: | --- |",
    ...sizes.map(
      (comparison) =>
        `| ${comparison.label} (${comparison.implementationLabel}) | ${formatValue(comparison.base, comparison.unit)} | ${formatValue(comparison.head, comparison.unit)} | ${sizeCell(comparison)} |`,
    ),
  );
}
const markdown = `${lines.join("\n")}\n`;

if (options.json)
  await writeFile(options.json, `${JSON.stringify({ threshold, comparisons }, null, 2)}\n`);
if (options.markdown) await writeFile(options.markdown, markdown);
if (!options.markdown) process.stdout.write(markdown);
