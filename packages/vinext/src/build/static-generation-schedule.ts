/**
 * How many routes the prerender phase renders at once, and how often it
 * retries one that failed. Mirrors Next.js's static generation scheduling:
 *
 * - Worker count: `getNumberOfWorkers()` in packages/next/src/build/index.ts
 *   (`experimental.cpus`, defaulting to cores - 1 in
 *   server/config-shared.ts, or `experimental.memoryBasedWorkersCount`).
 * - Workers actually used: `exportPagesInBatches()` in
 *   packages/next/src/export/index.ts gives each worker at least
 *   `experimental.staticGenerationMinPagesPerWorker` (default 25) pages.
 * - Per-worker concurrency: `exportPages()` in packages/next/src/export/worker.ts
 *   renders `experimental.staticGenerationMaxConcurrency` (default 8) pages at
 *   a time, so a build has workers × maxConcurrency renders in flight.
 * - Retries: the same function attempts each page
 *   `experimental.staticGenerationRetryCount` times (default 1, i.e. no
 *   retry), with an exponential backoff between attempts.
 */
import os from "node:os";

/** The `experimental` keys Next.js reads to schedule static generation. */
export type StaticGenerationConfig = {
  /** `experimental.cpus`, when the app sets it. */
  cpus: number | undefined;
  /** `experimental.memoryBasedWorkersCount`. */
  memoryBasedWorkersCount: boolean;
  /** `experimental.staticGenerationMaxConcurrency`: renders in flight per worker. */
  maxConcurrency: number;
  /** `experimental.staticGenerationMinPagesPerWorker`. */
  minPagesPerWorker: number;
  /** `experimental.staticGenerationRetryCount`: attempts per route. */
  retryCount: number;
};

/** Defaults from packages/next/src/server/config-shared.ts and export/worker.ts. */
export const DEFAULT_STATIC_GENERATION_CONFIG: StaticGenerationConfig = {
  cpus: undefined,
  memoryBasedWorkersCount: false,
  maxConcurrency: 8,
  minPagesPerWorker: 25,
  retryCount: 1,
};

/**
 * Rough upper bound on a forked render server's resident memory. vinext's
 * workers are whole production servers holding the server bundle, so the
 * default worker count (not an explicit `experimental.cpus`) is also capped by
 * how many of them fit in the machine's memory.
 */
const APPROX_BYTES_PER_WORKER = 768 * 1024 * 1024;
/** Memory left for the build process itself before counting workers. */
const APPROX_MAIN_PROCESS_BYTES = 768 * 1024 * 1024;

function readPositiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Read the static generation keys from a next.config `experimental` object.
 * Next.js's schema (server/config-schema.ts) accepts any integer; values that
 * would stall its loops (zero or negative) fall back to the defaults here.
 */
export function readStaticGenerationConfig(
  experimental: Record<string, unknown> | undefined,
): StaticGenerationConfig {
  return {
    cpus: readPositiveInteger(experimental?.cpus),
    memoryBasedWorkersCount: experimental?.memoryBasedWorkersCount === true,
    maxConcurrency:
      readPositiveInteger(experimental?.staticGenerationMaxConcurrency) ??
      DEFAULT_STATIC_GENERATION_CONFIG.maxConcurrency,
    minPagesPerWorker:
      readPositiveInteger(experimental?.staticGenerationMinPagesPerWorker) ??
      DEFAULT_STATIC_GENERATION_CONFIG.minPagesPerWorker,
    retryCount:
      readPositiveInteger(experimental?.staticGenerationRetryCount) ??
      DEFAULT_STATIC_GENERATION_CONFIG.retryCount,
  };
}

/**
 * Next.js's default `experimental.cpus`: one less than the machine's cores (or
 * CircleCI's parallelism), at least 1 (server/config-shared.ts).
 */
function defaultStaticGenerationCpus(): number {
  const cores = Number(process.env.CIRCLE_NODE_TOTAL) || os.availableParallelism();
  return Math.max(1, cores - 1);
}

/**
 * The number of static workers before looking at the route count, as
 * `getNumberOfWorkers()` in packages/next/src/build/index.ts:
 * an explicit `experimental.cpus` wins; `memoryBasedWorkersCount` uses one
 * worker per free GB, at least 4; otherwise the default cpus.
 */
export function resolveStaticGenerationWorkers(config: StaticGenerationConfig): number {
  if (config.cpus !== undefined) return config.cpus;
  const cpus = defaultStaticGenerationCpus();
  if (config.memoryBasedWorkersCount) {
    return Math.max(Math.min(cpus, Math.floor(os.freemem() / 1e9)), 4);
  }
  const memoryForWorkers = Math.max(0, os.totalmem() - APPROX_MAIN_PROCESS_BYTES);
  const byMemory = Math.max(1, Math.floor(memoryForWorkers / APPROX_BYTES_PER_WORKER));
  return Math.max(1, Math.min(cpus, byMemory));
}

/**
 * How many render servers to fork for `routeCount` routes. 1 means "don't
 * fork, render in the single prerender server".
 *
 * Like `exportPagesInBatches()`, each worker gets at least `minPagesPerWorker`
 * routes. `concurrencyOverride` is `--prerender-concurrency`: it caps the total
 * renders in flight, so it caps the workers too.
 */
export function resolvePrerenderPoolSize(
  routeCount: number,
  config: StaticGenerationConfig = DEFAULT_STATIC_GENERATION_CONFIG,
  concurrencyOverride?: number,
): number {
  const workers = resolveStaticGenerationWorkers(config);
  const byRoutes = Math.ceil(routeCount / config.minPagesPerWorker);
  const override = readPositiveInteger(concurrencyOverride);
  const cap = override === undefined ? workers : Math.min(workers, override);
  return Math.max(1, Math.min(cap, byRoutes));
}

/**
 * Total renders in flight across `workerCount` render servers: each renders
 * `maxConcurrency` routes at once, as a Next.js static worker does. An explicit
 * `--prerender-concurrency` is the total instead.
 */
export function resolvePrerenderConcurrency(
  workerCount: number,
  config: StaticGenerationConfig = DEFAULT_STATIC_GENERATION_CONFIG,
  concurrencyOverride?: number,
): number {
  const override = readPositiveInteger(concurrencyOverride);
  if (override !== undefined) return override;
  return Math.max(1, workerCount) * config.maxConcurrency;
}

/**
 * Delay before the attempt after `attempt` (0-based): 500 ms doubling up to
 * 2 s, plus up to 30% jitter, as `exportPageWithRetry()` in
 * packages/next/src/export/worker.ts.
 */
export function staticGenerationRetryDelay(attempt: number, random: () => number = Math.random) {
  const delay = Math.min(500 * Math.pow(2, attempt), 2000);
  return delay + random() * 0.3 * delay;
}

type RetryOptions<T, R> = {
  /** Attempts per route (`experimental.staticGenerationRetryCount`). */
  maxAttempts: number;
  /** A label for the route in the retry log lines. */
  label: (item: T) => string;
  /** Called once per route with the result of its last attempt. */
  onResult?: (item: T, result: R) => void;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Make a wrapper for a per-route render so a route whose render failed
 * (`status: "error"`) is attempted again, up to `maxAttempts` times, as
 * Next.js retries a page whose export returned an error. Skipped and rendered
 * routes are final. `onResult` sees each route once, with its last attempt.
 */
export function createStaticGenerationRetry<T, R extends { status: string }>(
  options: RetryOptions<T, R>,
): (render: (item: T, index: number) => Promise<R>) => (item: T, index: number) => Promise<R> {
  const sleep = options.sleep ?? defaultSleep;
  const maxAttempts = Math.max(1, options.maxAttempts);
  return (render) => async (item, index) => {
    let result = await render(item, index);
    for (let attempt = 0; result.status === "error" && maxAttempts > 1; attempt++) {
      if (attempt >= maxAttempts - 1) {
        console.info(`Failed to build ${options.label(item)} after ${maxAttempts} attempts.`);
        break;
      }
      console.info(
        `Failed to build ${options.label(item)} (attempt ${attempt + 1} of ${maxAttempts}). Retrying again shortly.`,
      );
      await sleep(staticGenerationRetryDelay(attempt, options.random));
      result = await render(item, index);
    }
    options.onResult?.(item, result);
    return result;
  };
}
