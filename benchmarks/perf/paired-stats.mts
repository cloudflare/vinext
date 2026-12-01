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

type Random = () => number;

/** Deterministic PRNG so a report re-rendered from the same samples is identical. */
export function seededRandom(seed = 0x5eed): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function median(values: ArrayLike<number>): number {
  if (values.length === 0) return Number.NaN;
  const sorted = Float64Array.from(values).sort();
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function quantile(sorted: Float64Array, percentile: number): number {
  const index = (sorted.length - 1) * percentile;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower);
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

/** Percentile bootstrap interval of `estimator` over `values`. */
export function bootstrapInterval(
  values: ArrayLike<number>,
  estimator: (values: ArrayLike<number>) => number,
  {
    iterations = 2000,
    confidence = 0.95,
    random = seededRandom(),
  }: { iterations?: number; confidence?: number; random?: Random } = {},
): [number, number] | null {
  if (values.length < 2) return null;
  const estimates = new Float64Array(iterations);
  const resample = new Float64Array(values.length);
  for (let iteration = 0; iteration < iterations; iteration++) {
    for (let index = 0; index < values.length; index++) {
      resample[index] = values[Math.floor(random() * values.length)];
    }
    estimates[iteration] = estimator(resample);
  }
  estimates.sort();
  const tail = (1 - confidence) / 2;
  return [quantile(estimates, tail), quantile(estimates, 1 - tail)];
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
  {
    threshold = 1,
    lowerIsBetter = true,
    random,
  }: { threshold?: number; lowerIsBetter?: boolean; random?: Random } = {},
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
    : bootstrapInterval(logRatios, hodgesLehmann, { random });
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
