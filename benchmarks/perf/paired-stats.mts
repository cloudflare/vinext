// Statistics for paired base/head benchmark rounds. Each round runs base and head
// back to back on the same machine, so the per-round ratio head/base cancels most
// machine-level noise; the estimate and its confidence interval are taken over those
// ratios, never over the two sample sets separately.

export type Revision = "base" | "head";

export type Sample = {
  revision: Revision;
  shard?: number | null;
  round?: number | null;
  [metric: string]: unknown;
};

export type Pair = { shard: number; round: number; base: number; head: number };

export function median(values: ArrayLike<number>): number {
  if (values.length === 0) return Number.NaN;
  const sorted = Float64Array.from(values).sort();
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * Hodges–Lehmann location estimate: the median of all pairwise averages. As robust
 * to a noisy round as the median, but much closer to the mean's efficiency when the
 * noise is well behaved.
 */
export function hodgesLehmann(values: ArrayLike<number>): number {
  const averages = new Float64Array((values.length * (values.length + 1)) / 2);
  let index = 0;
  for (let left = 0; left < values.length; left++) {
    for (let right = left; right < values.length; right++) {
      averages[index++] = (values[left] + values[right]) / 2;
    }
  }
  return median(averages);
}

/** Robust standard deviation: 1.4826 × the median absolute deviation. */
export function robustStandardDeviation(values: ArrayLike<number>): number {
  const center = median(values);
  return 1.4826 * median(Array.from(values, (value) => Math.abs(value - center)));
}

/**
 * Distribution-free confidence interval for the Hodges–Lehmann estimate (the
 * Wilcoxon signed-rank interval): order statistics of the pairwise averages, cut
 * where the exact signed-rank null distribution leaves (1 - confidence) / 2 in
 * each tail. Unlike a bootstrap it keeps its coverage with few rounds, and it
 * reports no interval at all when there are too few rounds to reach the level
 * (fewer than 6 pairs at 95%).
 */
export function signedRankInterval(
  values: ArrayLike<number>,
  confidence = 0.95,
): [number, number] | null {
  const count = values.length;
  const maximum = (count * (count + 1)) / 2;
  // Probability of each signed-rank sum under the null, built one rank at a time.
  let distribution = new Float64Array(maximum + 1);
  distribution[0] = 1;
  for (let rank = 1; rank <= count; rank++) {
    const next = new Float64Array(maximum + 1);
    for (let sum = 0; sum <= maximum; sum++) {
      if (distribution[sum] === 0) continue;
      next[sum] += distribution[sum] / 2;
      next[sum + rank] += distribution[sum] / 2;
    }
    distribution = next;
  }
  const tail = (1 - confidence) / 2;
  let cumulative = 0;
  let critical = -1;
  for (let sum = 0; sum <= maximum; sum++) {
    cumulative += distribution[sum];
    if (cumulative > tail) break;
    critical = sum;
  }
  if (critical < 0) return null;
  const averages = new Float64Array(maximum);
  let index = 0;
  for (let left = 0; left < count; left++) {
    for (let right = left; right < count; right++) {
      averages[index++] = (values[left] + values[right]) / 2;
    }
  }
  averages.sort();
  return [averages[critical], averages[maximum - 1 - critical]];
}

/**
 * Group samples into base/head pairs by (shard, round). Samples without round
 * metadata are paired in the order they were recorded, which is how the runner
 * writes them: each round appends one base and one head sample.
 */
export function pairSamples(samples: Sample[], metric = "value"): Pair[] {
  const pairs: Pair[] = [];
  const byRound = new Map<string, Partial<Pair> & { shard: number; round: number }>();
  const unkeyed: Sample[] = [];
  for (const sample of samples) {
    const value = sample[metric];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (sample.round === null || sample.round === undefined) {
      unkeyed.push(sample);
      continue;
    }
    const shard = sample.shard ?? 0;
    const key = `${shard}:${sample.round}`;
    const pair = byRound.get(key) ?? { shard, round: sample.round };
    pair[sample.revision] = value;
    byRound.set(key, pair);
  }
  for (const pair of byRound.values()) {
    if (pair.base && pair.head && pair.base > 0 && pair.head > 0) pairs.push(pair as Pair);
  }
  for (let index = 0; index + 1 < unkeyed.length; index += 2) {
    const first = unkeyed[index];
    const second = unkeyed[index + 1];
    if (first.revision === second.revision) continue;
    const pair = { shard: 0, round: index / 2 } as Pair;
    pair[first.revision] = first[metric] as number;
    pair[second.revision] = second[metric] as number;
    if (pair.base > 0 && pair.head > 0) pairs.push(pair);
  }
  return pairs;
}

/** Percent change for a log ratio. */
export const percent = (logRatio: number): number => (Math.exp(logRatio) - 1) * 100;

export type Comparison = {
  pairs: number;
  shards: number;
  deterministic: boolean;
  base: number;
  head: number;
  change: number;
  interval: [number, number] | null;
  noise: number;
  verdict: "changed" | "unchanged" | "inconclusive";
  direction: "regression" | "improvement" | null;
  shardChanges: Record<string, number>;
};

/**
 * Compare paired rounds. `threshold` is the smallest change, in percent, worth
 * reporting; a change only counts when the whole confidence interval is on one
 * side of zero and the estimate clears the threshold.
 */
export function comparePairs(
  pairs: Pair[],
  { threshold = 1, lowerIsBetter = true }: { threshold?: number; lowerIsBetter?: boolean } = {},
): Comparison | null {
  if (pairs.length === 0) return null;
  const baseValues = pairs.map((pair) => pair.base);
  const headValues = pairs.map((pair) => pair.head);
  const deterministic =
    baseValues.every((value) => value === baseValues[0]) &&
    headValues.every((value) => value === headValues[0]);
  const logRatios = pairs.map((pair) => Math.log(pair.head / pair.base));
  const estimate = deterministic ? logRatios[0] : hodgesLehmann(logRatios);
  const logInterval = deterministic
    ? ([estimate, estimate] as [number, number])
    : signedRankInterval(logRatios);
  const change = percent(estimate);
  const interval = logInterval
    ? ([percent(logInterval[0]), percent(logInterval[1])] as [number, number])
    : null;

  let verdict: Comparison["verdict"];
  if (deterministic) verdict = change === 0 ? "unchanged" : "changed";
  else if (!interval) verdict = "inconclusive";
  else if (interval[0] > 0 && change >= threshold) verdict = "changed";
  else if (interval[1] < 0 && change <= -threshold) verdict = "changed";
  else if (interval[0] >= -threshold && interval[1] <= threshold) verdict = "unchanged";
  else verdict = "inconclusive";
  const direction =
    verdict === "changed" ? (change > 0 === lowerIsBetter ? "regression" : "improvement") : null;

  const shards = new Map<number, Pair[]>();
  for (const pair of pairs) shards.set(pair.shard, [...(shards.get(pair.shard) ?? []), pair]);
  return {
    pairs: pairs.length,
    shards: shards.size,
    deterministic,
    base: median(baseValues),
    head: median(headValues),
    change,
    interval,
    noise: deterministic ? 0 : percent(robustStandardDeviation(logRatios)),
    verdict,
    direction,
    shardChanges: Object.fromEntries(
      [...shards].map(([id, shardPairs]) => [
        String(id),
        percent(median(shardPairs.map((pair) => Math.log(pair.head / pair.base)))),
      ]),
    ),
  };
}
