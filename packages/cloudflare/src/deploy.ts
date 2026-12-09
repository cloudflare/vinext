/**
 * vinext-cloudflare deploy — one-command Cloudflare Workers deployment.
 *
 * Takes any Next.js app and deploys it to Cloudflare Workers:
 *
 *   1. Validates the project was prepared by `vinext init --platform=cloudflare`
 *   2. Runs the Vite build
 *   3. Deploys to Cloudflare Workers via Wrangler
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn, type SpawnOptions } from "node:child_process";
import { parseArgs as nodeParseArgs, stripVTControlCharacters } from "node:util";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  DEFAULT_REMOTE_PATH_DISCOVERY_PHASE_TIMEOUT_MS,
  DEFAULT_REMOTE_PATH_DISCOVERY_RETRY_DELAY_MS,
  discoverPrerenderPathManifest,
  emitPrerenderPathManifest,
} from "vinext/internal/build/prerender-paths";
import {
  VINEXT_BUILD_LIFECYCLE_CONFIG,
  type BuildLifecycleInvocation,
} from "vinext/internal/build/lifecycle";
import { runPrerender } from "vinext/internal/build/run-prerender";
import { printBuildReport } from "vinext/internal/build/report";
import { loadDotenv } from "vinext/internal/config/dotenv";
import { validateMode } from "./previews-deploy.js";
import {
  findVinextNextConfigInPlugins,
  loadNextConfig,
  resolveNextConfig,
  resolveNextConfigInput,
  type NextConfigInput,
} from "vinext/internal/config/next-config";
import {
  findVinextCacheConfigInPlugins,
  findVinextPrerenderConfigInPlugins,
  findVinextRouteRootConfigInPlugins,
  isConfiguredCdnResponsePolicyHeader,
  hasBuildIdentityResponseHeader,
  hasUncachedRequestRouting,
  hasVerbatimResponseVary,
  supportsCanonicalRscWarmup,
  cacheWarmupStatusSource,
  finalizeCacheAdapterPrerenderOutput,
  hasCacheAdapterPrerenderOutput,
  cacheAdapterPrerenderOutputHoldsPages,
  formatVinextPrerenderLabel,
  requiresRouteCacheabilityProbeManifest,
  resolveVinextPrerenderDecision,
  type ResolvedVinextPrerenderConfig,
  type VinextCacheConfig,
  type VinextRouteRootConfig,
} from "vinext/internal/config/prerender";
import {
  detectProject,
  findInNodeModules,
  formatMissingCloudflarePluginError,
  getMissingDeps,
  type ProjectInfo,
} from "vinext/internal/utils/project";
import { resolveProjectWranglerPath } from "vinext/internal/utils/project-wrangler";
import {
  resolveBuildOutputDefaultWorkerConfigPath,
  resolveBuildOutputDefaultWorkerDir,
} from "./build-output.js";
import { resolveTPRRoutes, selectRoutes, type TrafficEntry } from "./tpr.js";
import { parseWranglerConfig } from "./wrangler-config.js";
import {
  convertBuildOutputWorkerToStaticExport,
  writeStaticExportWranglerConfig,
} from "./static-export-deploy.js";
import { VINEXT_EXPECTED_WORKER_VERSION_HEADER } from "./version-headers.js";
import {
  parseWarmCacheHeaderFlags,
  resolveWarmCacheRequestHeaders,
  validateWarmCacheRequestHeader,
  VINEXT_WARM_CACHE_HEADERS_ENV,
  withWarmCacheRequestHeaders,
  type WarmCacheRequestHeaders,
} from "./warm-request-headers.js";
import {
  createCdnWarmTargets,
  createPrerenderWarmPlan,
  CdnOperationProgress,
  waitForCdnWarmTargetReadiness,
  warmCdnCache,
  type CdnWarmOptions,
  type CdnWarmRequestPlan,
  type CdnWarmTarget,
  type PrerenderWarmPlan,
} from "./cdn-warm.js";
import {
  formatMissingCacheAdapterError,
  formatImageOptimizationHint,
  resolveCdnAdapterConfig,
  viteConfigHasCacheAdapter,
  viteConfigHasCloudflarePlugin,
  viteConfigHasImageAdapter,
  workerEntryHasCacheHandler,
} from "./deploy-config.js";
import { assertCdnVersionMetadataConfig } from "./wrangler-version-metadata.js";
import {
  readBuildOutputWorkerName,
  runCfDeploymentStatus,
  runCfTriggersDeploy,
  runCfVersionDeploy,
  runCfVersionUpload,
  runWranglerDeploymentStatus,
  runWranglerTriggersDeploy,
  runWranglerVersionDeploy,
  runWranglerVersionUpload,
  type WranglerDeploymentStatus,
  type WranglerVersionUploadResult,
  type WranglerVersionTraffic,
} from "./version-deploy.js";
import { buildVersionAnnotationArgs, resolveVersionAnnotations } from "./version-annotations.js";
import {
  assertSkewProtectionRequirements,
  buildWranglerVarArgs,
  readBuildOutputSkewProtectionTarget,
  resolveSkewProtectionVar,
  VINEXT_SKEW_PROTECTION_VAR,
  writeBuildOutputSkewProtectionVar,
} from "./skew-protection.js";
import { readKvPrerenderOutput, uploadKvPrerenderOutput } from "./cache/kv-prerender-output.js";
import {
  readResponseStorePrerenderOutput,
  uploadResponseStorePrerenderOutput,
} from "./cache/response-store-prerender-output.js";
import { parseWorkerDeploymentUrl } from "./worker-deployment-url.js";
import { PHASE_PRODUCTION_BUILD } from "vinext/shims/constants";
import { normalizePathTrailingSlash } from "vinext/shims/url-utils";
import { cacheabilityRoutePathname } from "vinext/internal/server/cacheability-manifest";
import { writeCacheabilityManifestArtifact } from "./cacheability-artifact.js";
import {
  DEFAULT_CACHEABILITY_PROBE_PHASE_TIMEOUT_MS,
  DEFAULT_CACHEABILITY_PROBE_RETRIES,
  DEFAULT_CACHEABILITY_PROBE_RETRY_DELAY_MS,
  probeStagedWorkerCacheability,
  readPrerenderSecret,
} from "./cacheability-probe.js";

export const DEFAULT_CDN_WARM_PROMOTION_DELAY_MS = 15_000;

// ─── Types ───────────────────────────────────────────────────────────────────

export type DeployOptions = {
  /** Project root directory */
  root: string;
  /** Deploy to preview environment (default: production) */
  preview?: boolean;
  /** Deploy to Preview deployment, supported only by cf. */
  target?: { type: "preview"; name?: string };
  /** Wrangler environment name from wrangler.jsonc env.<name> */
  env?: string;
  /** Vite mode (and dotenv files) for Wrangler config projects; cf projects select it with env. */
  mode?: string;
  /** Custom project name for the Worker */
  name?: string;
  /** Wrangler config path, relative to root unless absolute */
  config?: string;
  /** Message recorded on uploaded Worker versions (default in CI: the HEAD commit message; empty omits it) */
  message?: string;
  /** Tag recorded on uploaded Worker versions (default in CI: the short HEAD commit SHA; empty omits it) */
  tag?: string;
  /** Vite config file used to build and read deploy metadata, relative to root unless absolute */
  viteConfig?: string;
  /** Skip the build step (assume already built) */
  skipBuild?: boolean;
  /** Dry run — validate setup but don't build or deploy */
  dryRun?: boolean;
  /** Print raw output from internal Wrangler commands. */
  verbose?: boolean;
  /** Pre-render all discovered routes into the dist output after building */
  prerenderAll?: boolean;
  /** Maximum number of routes to prerender in parallel */
  prerenderConcurrency?: number;
  /** Warm Cloudflare's CDN cache by requesting build-discovered paths for the uploaded version */
  warmCdnCache?: boolean;
  /** Explicit production origin to use for CDN discovery, probing, and warming */
  warmCdnTarget?: string;
  /** Extra headers for every discovery, readiness, warm-up, and probe request to the Worker */
  warmCdnHeaders?: WarmCacheRequestHeaders;
  /** Maximum number of CDN warmup requests to issue in parallel */
  warmCdnConcurrency?: number;
  /** Per-request CDN warmup timeout in milliseconds */
  warmCdnTimeout?: number;
  /** Number of CDN warmup retries for transient failures */
  warmCdnRetries?: number;
  /** Maximum duration of staged Worker path discovery */
  warmCdnDiscoveryTimeout?: number;
  /** Number of transient staged Worker path discovery retries */
  warmCdnDiscoveryRetries?: number;
  /** Abort after this duration without a completed cacheability probe */
  warmCdnProbeTimeout?: number;
  /** Number of transient staged Worker cacheability probe retries */
  warmCdnProbeRetries?: number;
  /** Re-request warmed identities and require reusable CDN hits before promotion */
  warmCdnCertify?: boolean;
  /** Maximum duration of staged Worker readiness verification */
  warmCdnReadinessTimeout?: number;
  /** Number of staged Worker readiness retries */
  warmCdnReadinessRetries?: number;
  /** Consecutive successful probes required before warming the staged Worker */
  warmCdnReadinessProbes?: number;
  /** Delay between staged Worker readiness probes in milliseconds */
  warmCdnReadinessProbeDelay?: number;
  /** Promote even when staged CDN warmup cannot be completed */
  dangerouslyPromoteOnCdnWarmError?: boolean;
  /** Promote the uploaded Worker version to 100% traffic (default: true) */
  warmCdnPromote?: boolean;
  /** Delay between successful warmup and promotion in milliseconds */
  warmCdnPromotionDelay?: number;
  /** Select CDN pre-warm routes using traffic analytics */
  experimentalTPR?: boolean;
  /** TPR: traffic coverage percentage target (0–100, default: 90) */
  tprCoverage?: number;
  /** TPR: hard cap on selected routes (default: 1000) */
  tprLimit?: number;
  /** TPR: analytics lookback window in hours (default: 24) */
  tprWindow?: number;
  /** Route requests from older deployments to the Worker version that served them */
  skewProtection?: boolean;
  /** Skew protection: most recent Worker versions kept routable (default: 20) */
  skewProtectionMaxVersions?: number;
  /** Skew protection: oldest Worker version kept routable, in days (default: 7) */
  skewProtectionMaxAgeDays?: number;
  /** Worker variables added to the uploaded version (Wrangler `--var`) */
  vars?: Readonly<Record<string, string>>;
};

export type DeploymentTool = "cf" | "wrangler";

type ProjectViteApi = Pick<typeof import("vite"), "createBuilder" | "loadConfigFromFile">;

type ProjectWranglerApi = {
  /** Wrangler's raw config reader (TOML, JSON, JSONC); absent in old Wranglers. */
  experimental_readRawConfig?(args: { config?: string }): { rawConfig: unknown };
  unstable_readConfig(
    args: { config?: string; env?: string },
    options: {
      hideWarnings: true;
      preserveOriginalMain: true;
      useRedirectIfAvailable: true;
    },
  ): {
    account_id?: string;
    configPath?: string;
    preview_urls?: boolean;
    version_metadata?: { binding: string };
  };
};

type DeployViteConfigMetadata = {
  cacheConfig: VinextCacheConfig | null;
  nextConfig: NextConfigInput | null;
  prerenderConfig: ResolvedVinextPrerenderConfig | null;
  routeRootConfig: VinextRouteRootConfig | null;
};

/** The typed cf Vite plugin emits Worker and asset bundles into Build Output. */
export function resolvePrerenderOutputDirs(
  root: string,
  deploymentTool: DeploymentTool,
  configured: VinextRouteRootConfig | null,
): VinextRouteRootConfig | null {
  if (deploymentTool !== "cf") return configured;
  const workerDir = resolveBuildOutputDefaultWorkerDir(root);
  if (!fs.existsSync(path.join(workerDir, "worker.config.json"))) return configured;
  return {
    ...configured,
    rscOutDir: path.join(workerDir, "bundle"),
    clientOutDir: path.join(workerDir, "assets"),
  };
}

function parsePositiveIntegerArg(raw: string, flag: string): number {
  if (raw === "") {
    throw new Error(`${flag} requires a value, but none was provided.`);
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} expects a positive integer, but got "${raw}".`);
  }
  return parsed;
}

function parseNonNegativeIntegerArg(raw: string, flag: string): number {
  if (raw === "") {
    throw new Error(`${flag} requires a value, but none was provided.`);
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${flag} expects a non-negative integer, but got "${raw}".`);
  }
  return parsed;
}

const MAX_NODE_TIMER_DELAY_MS = 2_147_483_647;

function validateTimerDelay(value: number, flag: string, raw = String(value)): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${flag} expects a non-negative integer, but got "${raw}".`);
  }
  if (value > MAX_NODE_TIMER_DELAY_MS) {
    throw new Error(
      `${flag} must not exceed ${MAX_NODE_TIMER_DELAY_MS} milliseconds, but got "${raw}".`,
    );
  }
  return value;
}

function validatePromotionDelay(value: number, raw = String(value)): number {
  return validateTimerDelay(value, "--warm-cache-promotion-delay", raw);
}

function validateCdnWarmTarget(raw: string): string {
  const value = raw.trim();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`--warm-cache-target expects an HTTPS origin, but got "${raw}".`);
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(
      `--warm-cache-target expects an HTTPS origin without a path, query, credentials, or port, but got "${raw}".`,
    );
  }
  return url.origin;
}

function formatUnknownError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

class StagedWarmupError extends Error {}

// ─── CLI arg parsing (uses Node.js util.parseArgs) ──────────────────────────

/** Deploy command flag definitions for util.parseArgs. */
const deployArgOptions = {
  help: { type: "boolean", short: "h", default: false },
  preview: { type: "boolean", default: false },
  env: { type: "string" },
  mode: { type: "string" },
  name: { type: "string" },
  config: { type: "string" },
  message: { type: "string" },
  tag: { type: "string" },
  "vite-config": { type: "string" },
  "skip-build": { type: "boolean", default: false },
  "dry-run": { type: "boolean", default: false },
  verbose: { type: "boolean", default: false },
  "prerender-all": { type: "boolean", default: false },
  "prerender-concurrency": { type: "string" },
  "warm-cache": { type: "boolean", default: false },
  "warm-cache-target": { type: "string" },
  "warm-cache-header": { type: "string", multiple: true },
  "warm-cache-concurrency": { type: "string" },
  "warm-cache-timeout": { type: "string" },
  "warm-cache-retries": { type: "string" },
  "warm-cache-discovery-timeout": { type: "string" },
  "warm-cache-discovery-retries": { type: "string" },
  "warm-cache-probe-timeout": { type: "string" },
  "warm-cache-probe-retries": { type: "string" },
  "warm-cache-certify": { type: "boolean", default: false },
  "warm-cache-readiness-timeout": { type: "string" },
  "warm-cache-readiness-retries": { type: "string" },
  "warm-cache-readiness-probes": { type: "string" },
  "warm-cache-readiness-probe-delay": { type: "string" },
  "dangerously-promote-on-warm-cache-error": { type: "boolean", default: false },
  "no-promote": { type: "boolean", default: false },
  "warm-cache-no-promote": { type: "boolean", default: false },
  "warm-cache-promotion-delay": { type: "string" },
  // Accepted but ignored: warming a placeholder path renders that literal URL,
  // never a fallback shell.
  "warm-cache-include-fallbacks": { type: "boolean", default: false },
  "traffic-aware-warm-cache": { type: "boolean", default: false },
  "traffic-aware-coverage": { type: "string" },
  "traffic-aware-limit": { type: "string" },
  "traffic-aware-window": { type: "string" },
  // Backwards-compatible aliases (intentionally omitted from help).
  "dangerously-promote-on-cdn-warm-error": { type: "boolean", default: false },
  "experimental-warm-cdn-cache": { type: "boolean", default: false },
  "warm-cdn-target": { type: "string" },
  "warm-cdn-concurrency": { type: "string" },
  "warm-cdn-timeout": { type: "string" },
  "warm-cdn-retries": { type: "string" },
  "warm-cdn-discovery-timeout": { type: "string" },
  "warm-cdn-discovery-retries": { type: "string" },
  "warm-cdn-probe-timeout": { type: "string" },
  "warm-cdn-probe-retries": { type: "string" },
  "warm-cdn-certify": { type: "boolean", default: false },
  "warm-cdn-readiness-timeout": { type: "string" },
  "warm-cdn-readiness-retries": { type: "string" },
  "warm-cdn-readiness-probes": { type: "string" },
  "warm-cdn-readiness-probe-delay": { type: "string" },
  "warm-cdn-no-promote": { type: "boolean", default: false },
  "warm-cdn-promotion-delay": { type: "string" },
  "warm-cdn-include-fallbacks": { type: "boolean", default: false },
  "experimental-traffic-aware-warm-cache": { type: "boolean", default: false },
  "experimental-tpr": { type: "boolean", default: false },
  "tpr-coverage": { type: "string" },
  "tpr-limit": { type: "string" },
  "tpr-window": { type: "string" },
  "skew-protection": { type: "boolean", default: false },
  "skew-protection-max-versions": { type: "string" },
  "skew-protection-max-age-days": { type: "string" },
} as const;

export function parseDeployArgs(args: string[]) {
  const { values } = nodeParseArgs({ args, options: deployArgOptions, strict: true });

  // Prefer the current spelling when both a flag and its legacy alias are supplied.
  values["dangerously-promote-on-warm-cache-error"] ||=
    values["dangerously-promote-on-cdn-warm-error"];
  values["warm-cache"] ||= values["experimental-warm-cdn-cache"];
  values["warm-cache-target"] ??= values["warm-cdn-target"];
  values["warm-cache-concurrency"] ??= values["warm-cdn-concurrency"];
  values["warm-cache-timeout"] ??= values["warm-cdn-timeout"];
  values["warm-cache-retries"] ??= values["warm-cdn-retries"];
  values["warm-cache-discovery-timeout"] ??= values["warm-cdn-discovery-timeout"];
  values["warm-cache-discovery-retries"] ??= values["warm-cdn-discovery-retries"];
  values["warm-cache-probe-timeout"] ??= values["warm-cdn-probe-timeout"];
  values["warm-cache-probe-retries"] ??= values["warm-cdn-probe-retries"];
  values["warm-cache-certify"] ||= values["warm-cdn-certify"];
  values["warm-cache-readiness-timeout"] ??= values["warm-cdn-readiness-timeout"];
  values["warm-cache-readiness-retries"] ??= values["warm-cdn-readiness-retries"];
  values["warm-cache-readiness-probes"] ??= values["warm-cdn-readiness-probes"];
  values["warm-cache-readiness-probe-delay"] ??= values["warm-cdn-readiness-probe-delay"];
  values["warm-cache-no-promote"] ||= values["warm-cdn-no-promote"];
  values["warm-cache-promotion-delay"] ??= values["warm-cdn-promotion-delay"];
  if (values["warm-cache-include-fallbacks"] || values["warm-cdn-include-fallbacks"]) {
    console.warn("[vinext] --warm-cache-include-fallbacks is deprecated and has no effect.");
  }
  values["traffic-aware-warm-cache"] ||= values["experimental-traffic-aware-warm-cache"];
  const trafficAwareWarmCache = values["traffic-aware-warm-cache"] || values["experimental-tpr"];
  const warming = values["warm-cache"] || trafficAwareWarmCache;

  if (values["warm-cache-certify"] && !warming) {
    throw new Error("--warm-cache-certify requires --warm-cache or --traffic-aware-warm-cache.");
  }
  if (values["warm-cache-target"] && !warming) {
    throw new Error("--warm-cache-target requires --warm-cache or --traffic-aware-warm-cache.");
  }
  if (values["warm-cache-header"] && !warming) {
    throw new Error("--warm-cache-header requires --warm-cache or --traffic-aware-warm-cache.");
  }

  function parseIntArg(name: string, raw: string | undefined): number | undefined {
    if (!raw) return undefined;
    const n = parseInt(raw, 10);
    if (isNaN(n)) {
      console.error(`  --${name} must be a number (got: ${raw})`);
      process.exit(1);
    }
    return n;
  }

  return {
    help: values.help,
    preview: values.preview,
    env: values.env?.trim() || undefined,
    mode: values.mode === undefined ? undefined : validateMode(values.mode),
    name: values.name?.trim() || undefined,
    config: values.config?.trim() || undefined,
    message: values.message?.trim(),
    tag: values.tag?.trim(),
    viteConfig: values["vite-config"]?.trim() || undefined,
    skipBuild: values["skip-build"],
    dryRun: values["dry-run"],
    verbose: values.verbose,
    prerenderAll: values["prerender-all"],
    prerenderConcurrency:
      values["prerender-concurrency"] === undefined
        ? undefined
        : parsePositiveIntegerArg(values["prerender-concurrency"], "--prerender-concurrency"),
    warmCdnCache: values["warm-cache"],
    warmCdnTarget:
      values["warm-cache-target"] === undefined
        ? undefined
        : validateCdnWarmTarget(values["warm-cache-target"]),
    warmCdnHeaders: parseWarmCacheHeaderFlags(values["warm-cache-header"]),
    warmCdnConcurrency:
      values["warm-cache-concurrency"] === undefined
        ? undefined
        : parsePositiveIntegerArg(values["warm-cache-concurrency"], "--warm-cache-concurrency"),
    warmCdnTimeout:
      values["warm-cache-timeout"] === undefined
        ? undefined
        : parsePositiveIntegerArg(values["warm-cache-timeout"], "--warm-cache-timeout"),
    warmCdnRetries:
      values["warm-cache-retries"] === undefined
        ? undefined
        : parseNonNegativeIntegerArg(values["warm-cache-retries"], "--warm-cache-retries"),
    warmCdnDiscoveryTimeout:
      values["warm-cache-discovery-timeout"] === undefined
        ? undefined
        : parsePositiveIntegerArg(
            values["warm-cache-discovery-timeout"],
            "--warm-cache-discovery-timeout",
          ),
    warmCdnDiscoveryRetries:
      values["warm-cache-discovery-retries"] === undefined
        ? undefined
        : parseNonNegativeIntegerArg(
            values["warm-cache-discovery-retries"],
            "--warm-cache-discovery-retries",
          ),
    warmCdnProbeTimeout:
      values["warm-cache-probe-timeout"] === undefined
        ? undefined
        : parsePositiveIntegerArg(values["warm-cache-probe-timeout"], "--warm-cache-probe-timeout"),
    warmCdnProbeRetries:
      values["warm-cache-probe-retries"] === undefined
        ? undefined
        : parseNonNegativeIntegerArg(
            values["warm-cache-probe-retries"],
            "--warm-cache-probe-retries",
          ),
    warmCdnCertify: values["warm-cache-certify"],
    warmCdnReadinessTimeout:
      values["warm-cache-readiness-timeout"] === undefined
        ? undefined
        : parsePositiveIntegerArg(
            values["warm-cache-readiness-timeout"],
            "--warm-cache-readiness-timeout",
          ),
    warmCdnReadinessRetries:
      values["warm-cache-readiness-retries"] === undefined
        ? undefined
        : parseNonNegativeIntegerArg(
            values["warm-cache-readiness-retries"],
            "--warm-cache-readiness-retries",
          ),
    warmCdnReadinessProbes:
      values["warm-cache-readiness-probes"] === undefined
        ? undefined
        : parsePositiveIntegerArg(
            values["warm-cache-readiness-probes"],
            "--warm-cache-readiness-probes",
          ),
    warmCdnReadinessProbeDelay:
      values["warm-cache-readiness-probe-delay"] === undefined
        ? undefined
        : validateTimerDelay(
            parseNonNegativeIntegerArg(
              values["warm-cache-readiness-probe-delay"],
              "--warm-cache-readiness-probe-delay",
            ),
            "--warm-cache-readiness-probe-delay",
            values["warm-cache-readiness-probe-delay"],
          ),
    dangerouslyPromoteOnCdnWarmError: values["dangerously-promote-on-warm-cache-error"],
    warmCdnPromote: !values["no-promote"] && !values["warm-cache-no-promote"],
    warmCdnPromotionDelay:
      values["warm-cache-promotion-delay"] === undefined
        ? undefined
        : validatePromotionDelay(
            parseNonNegativeIntegerArg(
              values["warm-cache-promotion-delay"],
              "--warm-cache-promotion-delay",
            ),
            values["warm-cache-promotion-delay"],
          ),
    experimentalTPR: trafficAwareWarmCache,
    tprCoverage: parseIntArg(
      "traffic-aware-coverage",
      values["traffic-aware-coverage"] ?? values["tpr-coverage"],
    ),
    tprLimit: parseIntArg(
      "traffic-aware-limit",
      values["traffic-aware-limit"] ?? values["tpr-limit"],
    ),
    tprWindow: parseIntArg(
      "traffic-aware-window",
      values["traffic-aware-window"] ?? values["tpr-window"],
    ),
    skewProtection: values["skew-protection"],
    skewProtectionMaxVersions:
      values["skew-protection-max-versions"] === undefined
        ? undefined
        : parsePositiveIntegerArg(
            values["skew-protection-max-versions"],
            "--skew-protection-max-versions",
          ),
    skewProtectionMaxAgeDays:
      values["skew-protection-max-age-days"] === undefined
        ? undefined
        : parsePositiveIntegerArg(
            values["skew-protection-max-age-days"],
            "--skew-protection-max-age-days",
          ),
  };
}

// ─── Project Detection ──────────────────────────────────────────────────────

/**
 * Run a function with `process.env.CLOUDFLARE_ENV` set to the given value,
 * restoring the previous state (whether set or absent) after the function
 * resolves or throws.
 *
 * The `@cloudflare/vite-plugin` reads `CLOUDFLARE_ENV` from `process.env` to
 * drive the multi-environment merge applied to the emitted `wrangler.json`.
 * Without this propagation the `--env <name>` CLI flag is silently ignored at
 * build time and the top-level config is emitted regardless. See issue #1210.
 *
 * Passing `undefined` is a no-op; the callback runs with `process.env` untouched.
 */
export async function withCloudflareEnv<T>(
  env: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (env === undefined || env === "") {
    return fn();
  }
  const hadPrev = "CLOUDFLARE_ENV" in process.env;
  const prev = process.env.CLOUDFLARE_ENV;
  process.env.CLOUDFLARE_ENV = env;
  try {
    return await fn();
  } finally {
    if (hadPrev) {
      process.env.CLOUDFLARE_ENV = prev;
    } else {
      delete process.env.CLOUDFLARE_ENV;
    }
  }
}

/** Cloudflare Vite Plugin reads this flag when evaluating the typed config and emitting Build Output. */
export async function withCloudflarePreviewBuild<T>(fn: () => Promise<T>): Promise<T> {
  const hadPrevious = "CLOUDFLARE_PREVIEW_BUILD" in process.env;
  const previous = process.env.CLOUDFLARE_PREVIEW_BUILD;
  process.env.CLOUDFLARE_PREVIEW_BUILD = "true";
  try {
    return await fn();
  } finally {
    if (hadPrevious) process.env.CLOUDFLARE_PREVIEW_BUILD = previous;
    else delete process.env.CLOUDFLARE_PREVIEW_BUILD;
  }
}

async function loadProjectViteApi(root: string): Promise<ProjectViteApi> {
  // Resolve Vite from the project root so that symlinked vinext installs
  // (bun link / npm link) use the project's Vite, not the monorepo copy.
  // This mirrors the loadVite() pattern in cli.ts.
  let vitePath: string;
  try {
    const req = createRequire(path.join(root, "package.json"));
    vitePath = req.resolve("vite");
  } catch {
    vitePath = "vite";
  }
  const viteUrl = vitePath === "vite" ? vitePath : pathToFileURL(vitePath).href;
  return (await import(/* @vite-ignore */ viteUrl)) as ProjectViteApi;
}

async function loadProjectWranglerApi(root: string): Promise<ProjectWranglerApi> {
  // Shared with `vinext init`: the plugin's import-only `exports` makes
  // `require.resolve("@cloudflare/vite-plugin")` throw, so the fallback to the
  // plugin's Wrangler goes through its directory.
  const wranglerPath = resolveProjectWranglerPath(root);
  if (!wranglerPath) {
    throw new Error(
      "Could not find Wrangler in this project. Install it with `npm install -D wrangler`, or install @cloudflare/vite-plugin, which brings it.",
    );
  }
  return (await import(/* @vite-ignore */ pathToFileURL(wranglerPath).href)) as ProjectWranglerApi;
}

/**
 * Skew protection's requirements as the Wrangler config states them for the
 * deployed environment: Preview URLs (`preview_urls`, false by default), the
 * account and the Worker's name.
 */
async function readWranglerSkewProtectionTarget(
  root: string,
  options: Pick<DeployOptions, "config" | "env" | "name" | "preview">,
): Promise<{
  accountId: string | undefined;
  previewUrls: boolean;
  workerName: string | undefined;
}> {
  const env = options.env || (options.preview ? "preview" : undefined);
  const wrangler = await loadProjectWranglerApi(root);
  const previousCwd = process.cwd();
  try {
    // Wrangler resolves its generated deploy redirect relative to cwd.
    process.chdir(root);
    const config = wrangler.unstable_readConfig(
      { config: options.config, env },
      { hideWarnings: true, preserveOriginalMain: true, useRedirectIfAvailable: true },
    );
    return {
      accountId: config.account_id || undefined,
      previewUrls: config.preview_urls === true,
      workerName: resolveWorkerNameForVersionOverride(
        parseWranglerConfig(root, options.config),
        options,
      ),
    };
  } finally {
    process.chdir(previousCwd);
  }
}

/**
 * The Worker variable skew protection needs on the version this deploy
 * uploads, after checking every requirement. OpenNext's
 * `getDeploymentMapping` (src/cli/commands/skew-protection.ts).
 */
async function prepareSkewProtection(
  root: string,
  deploymentTool: DeploymentTool,
  deploymentId: string | undefined,
  options: Pick<
    DeployOptions,
    "config" | "env" | "name" | "preview" | "skewProtectionMaxVersions" | "skewProtectionMaxAgeDays"
  >,
): Promise<string> {
  const target =
    deploymentTool === "cf"
      ? {
          ...readBuildOutputSkewProtectionTarget(root),
          workerName: readBuildOutputWorkerName(root),
        }
      : await readWranglerSkewProtectionTarget(root, options);
  const requirements = {
    deploymentId,
    previewUrls: target.previewUrls,
    apiToken: process.env.CLOUDFLARE_API_TOKEN || undefined,
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID || target.accountId,
    workerName: target.workerName,
    configHint:
      deploymentTool === "cf"
        ? "`previewUrls: true` in cloudflare.config.ts"
        : '`"preview_urls": true` in your Wrangler config',
  };
  assertSkewProtectionRequirements(requirements);
  console.log("\n  Skew protection: reading the Worker's recent versions...");
  return resolveSkewProtectionVar({
    api: { accountId: requirements.accountId, apiToken: requirements.apiToken },
    deploymentId: requirements.deploymentId,
    workerName: requirements.workerName,
    maxVersions: options.skewProtectionMaxVersions,
    maxAgeDays: options.skewProtectionMaxAgeDays,
  });
}

export function resolveViteBuildMode(
  deploymentTool: DeploymentTool,
  env: string | undefined,
  mode?: string,
): string {
  // cf treats the environment as the Vite mode. Wrangler environments are deploy
  // targets only, so Wrangler projects pick the Vite mode separately with --mode.
  return deploymentTool === "cf" ? (env ?? "production") : (mode ?? "production");
}

async function loadDeployViteConfigMetadata(
  root: string,
  mode: string,
  configFile: string | undefined,
): Promise<DeployViteConfigMetadata> {
  const vite = await loadProjectViteApi(root);
  const loaded = await vite.loadConfigFromFile({ command: "build", mode }, configFile, root);
  const plugins = loaded?.config.plugins;
  const routeRootConfig = await findVinextRouteRootConfigInPlugins(plugins);
  // The build writes BUILD_ID, vinext-server.json and the prerender output
  // below Vite's `build.outDir`; the steps after it read them from there.
  // runBuild replaces this with the value its resolved config used. Like
  // Vite, resolve a relative outDir, or the default dist, against the
  // config's root.
  const configRoot = loaded?.config.root;
  const configOutDir = loaded?.config.build?.outDir;
  const outDir =
    configOutDir === undefined && configRoot === undefined
      ? undefined
      : path.resolve(root, configRoot ?? ".", configOutDir ?? "dist");
  return {
    // The executed Vite config is authoritative. Source scans cannot see
    // imported or composed cache objects and must not suppress valid metadata.
    cacheConfig: await findVinextCacheConfigInPlugins(plugins),
    nextConfig: await findVinextNextConfigInPlugins(plugins),
    prerenderConfig: await findVinextPrerenderConfigInPlugins(plugins),
    routeRootConfig: outDir === undefined ? routeRootConfig : { ...routeRootConfig, outDir },
  };
}

async function runBuild(
  info: ProjectInfo,
  env: string | undefined,
  mode: string,
  configFile: string | undefined,
): Promise<string> {
  console.log("\n  Building for Cloudflare Workers...\n");

  const { createBuilder } = await loadProjectViteApi(info.root);

  // Use Vite's JS API for the build. The Vite config prepared by `vinext init`
  // has the cloudflare() plugin which handles the Worker output format.
  //
  // Both App Router and Pages Router use createBuilder + buildApp() so that
  // cloudflare() runs in its intended multi-environment mode and writes
  // .wrangler/deploy/config.json. A plain build() call bypasses cloudflare()'s
  // config() hook's builder.buildApp override, so writeBundle never fires on
  // the correct environment name.
  let completed = false;
  const outDir = await withCloudflareEnv(env, async () => {
    const invocation: BuildLifecycleInvocation = {
      // Deploy decides platform-specific finalization only after TPR and staged
      // warmup selection.
      onComplete() {
        completed = true;
      },
    };
    const builder = await createBuilder({
      root: info.root,
      mode,
      configFile,
      [VINEXT_BUILD_LIFECYCLE_CONFIG]: invocation,
    } as Parameters<typeof createBuilder>[0]);
    await builder.buildApp();
    // Vite resolves a relative outDir against the resolved root.
    return path.resolve(builder.config.root, builder.config.build.outDir);
  });
  if (!completed) throw new Error("[vinext] The Cloudflare build lifecycle did not complete.");
  return outDir;
}

// ─── Deploy ──────────────────────────────────────────────────────────────────

type WranglerDeployArgs = {
  args: string[];
  env: string | undefined;
};

type CfDeployArgs = {
  args: string[];
  mode: string | undefined;
};
export function validateWranglerEnvName(env: string): string {
  if (env.includes("\0")) {
    throw new Error("Wrangler environment names cannot contain null bytes.");
  }
  return env;
}

export function buildWranglerDeployArgs(
  options: Pick<DeployOptions, "preview" | "env" | "name" | "config" | "message" | "tag" | "vars">,
): WranglerDeployArgs {
  const args = ["deploy"];
  const env = options.env || (options.preview ? "preview" : undefined);
  if (options.config) {
    args.push("--config", options.config);
  }
  if (options.name) {
    args.push("--name", options.name);
  }
  if (env) {
    args.push("--env", validateWranglerEnvName(env));
  }
  args.push(...buildWranglerVarArgs(options.vars));
  args.push(...buildVersionAnnotationArgs(options));
  return { args, env };
}

/**
 * Upload the KV bulk files a KV data cache's prerender output left (#562), so
 * the deployed Worker answers prerendered routes from KV on their first
 * request. A failure leaves those routes to render on demand, which is what
 * they did before, so it warns instead of failing the deploy.
 */
async function uploadPrerenderedKvEntries(
  root: string,
  serverDir: string,
  options: { config?: string; env?: string },
): Promise<void> {
  const output = readKvPrerenderOutput(serverDir);
  if (!output) return;
  console.log(
    `\n  Writing ${output.entries} prerendered cache entr${output.entries === 1 ? "y" : "ies"} to KV (${output.binding})...`,
  );
  try {
    const wranglerBin = resolveWranglerBin(root);
    const written = await uploadKvPrerenderOutput(output, {
      file: process.execPath,
      argsPrefix: [wranglerBin],
      cwd: root,
      ...options,
    });
    console.log(`  Wrote ${written} entr${written === 1 ? "y" : "ies"} to KV.`);
  } catch (error) {
    console.warn(
      `\n  Warning: could not write the prerendered routes to KV (${formatUnknownError(error)}).` +
        "\n  They render on their first request instead. Check that the KV namespace in your Wrangler" +
        " config has an `id` and that Wrangler is installed.",
    );
  }
}

/**
 * Whether the local prerender leaves every page cached, which makes
 * traffic-aware route selection pointless: a static export, or an adapter
 * whose prerender output holds the pages (KV alone, Static Assets). A
 * Response Store, or KV beside Workers Cache, packages only fallback shells,
 * so its pages still need warming, and TPR still selects them.
 */
export function localPrerenderHoldsPages(options: {
  cacheConfig: VinextCacheConfig | null | undefined;
  nextOutput: string | undefined;
  shouldPrerenderLocally: boolean;
}): boolean {
  return (
    options.shouldPrerenderLocally &&
    (options.nextOutput === "export" || cacheAdapterPrerenderOutputHoldsPages(options.cacheConfig))
  );
}

/** Seeds one uploaded version, reached at `targetUrl` with `headers`. */
type UploadedVersionSeeder = (target: {
  targetUrl: string;
  headers?: HeadersInit;
}) => Promise<void>;

/**
 * The seeder for the fallback shells a Response Store data cache's prerender
 * output left, or undefined when it left none. The deploy can't write a
 * Response Store from Node, so it sends them to the uploaded version's
 * gateway, which answers only this build's prerender secret. A failure leaves
 * those shells to render on their first request, which is what they did
 * before, so it warns instead of failing the deploy.
 */
export function createResponseStoreSeeder(
  root: string,
  serverDir: string,
  upload: typeof uploadResponseStorePrerenderOutput = uploadResponseStorePrerenderOutput,
): UploadedVersionSeeder | undefined {
  const output = readResponseStorePrerenderOutput(serverDir);
  if (!output) return undefined;
  return async ({ targetUrl, headers }) => {
    console.log(
      `\n  Seeding ${output.entries} prerendered fallback shell${output.entries === 1 ? "" : "s"} into the Response Store...`,
    );
    try {
      const written = await upload(output, {
        targetUrl,
        headers,
        secret: readPrerenderSecret(root, serverDir),
      });
      console.log(
        `  Seeded ${written} entr${written === 1 ? "y" : "ies"} into the Response Store.`,
      );
    } catch (error) {
      console.warn(
        `\n  Warning: could not seed the prerendered fallback shells into the Response Store (${formatUnknownError(error)}).` +
          "\n  They render on their first request instead.",
      );
    }
  };
}

export function resolveDeploymentTool(root: string): DeploymentTool {
  return fs.existsSync(path.join(root, "cloudflare.config.ts")) ? "cf" : "wrangler";
}

export function isCfCliInstalled(
  root: string,
  resolvePackageJson: (root: string) => string | null = (projectRoot) => {
    try {
      return createRequire(path.join(projectRoot, "package.json")).resolve("cf/package.json");
    } catch {
      return findInNodeModules(projectRoot, "cf/package.json");
    }
  },
): boolean {
  return resolvePackageJson(root) !== null;
}

export function buildCfDeployArgs(
  options: Pick<DeployOptions, "preview" | "env" | "target" | "message" | "tag">,
): CfDeployArgs {
  const mode = options.env || (options.preview ? "preview" : undefined);
  const isPreviewDeploy = options.target?.type === "preview";
  const args = isPreviewDeploy ? ["previews", "deploy"] : ["deploy"];
  if (isPreviewDeploy && options.target?.name) args.push("--preview-name", options.target.name);
  args.push("--prebuilt");
  if (mode) args.push("--mode", validateWranglerEnvName(mode));
  // `cf previews deploy` has no annotation flags; it records CI commit metadata itself.
  if (!isPreviewDeploy) args.push(...buildVersionAnnotationArgs(options));
  return { args, mode };
}

/**
 * Resolve Wrangler's JavaScript CLI entrypoint in node_modules.
 *
 * Invoking the JavaScript file through `process.execPath` avoids the `.cmd`
 * shim and command shell that package managers create on Windows.
 */
function resolveWranglerPackageJson(root: string): string | null {
  try {
    return createRequire(path.join(root, "package.json")).resolve("wrangler/package.json");
  } catch {
    return findInNodeModules(root, "wrangler/package.json");
  }
}

export function resolveWranglerBin(
  root: string,
  resolvePackageJson: (root: string) => string | null = resolveWranglerPackageJson,
): string {
  const packageJsonPath = resolvePackageJson(root);
  if (packageJsonPath) {
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8")) as {
      bin?: string | Record<string, string>;
    };
    const bin = typeof packageJson.bin === "string" ? packageJson.bin : packageJson.bin?.wrangler;
    if (bin) return path.resolve(path.dirname(packageJsonPath), bin);
  }

  return path.join(root, "node_modules", "wrangler", "bin", "wrangler.js");
}

/** `wrangler deploy` accepts `--message` and `--tag` since Wrangler 4.66.0. */
const WRANGLER_VERSION_ANNOTATIONS_VERSION = [4, 66, 0] as const;

export function wranglerSupportsVersionAnnotations(version: string | undefined): boolean {
  const parts = version
    ?.match(/^(\d+)\.(\d+)\.(\d+)/)
    ?.slice(1)
    .map(Number);
  // Keep the annotations when the installed version cannot be read.
  if (!parts) return true;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] !== WRANGLER_VERSION_ANNOTATIONS_VERSION[i]) {
      return parts[i] > WRANGLER_VERSION_ANNOTATIONS_VERSION[i];
    }
  }
  return true;
}

function readWranglerVersion(root: string): string | undefined {
  const packageJsonPath = resolveWranglerPackageJson(root);
  if (!packageJsonPath) return undefined;
  try {
    return (JSON.parse(fs.readFileSync(packageJsonPath, "utf-8")) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

/**
 * Older Wrangler releases accept annotations on `versions upload` but not on
 * `wrangler deploy`, so explicit values fail before a deploy that may run it.
 */
export function assertWranglerDeployAnnotations(
  options: Pick<DeployOptions, "message" | "tag">,
  wranglerVersion: string | undefined,
): void {
  if ((options.message || options.tag) && !wranglerSupportsVersionAnnotations(wranglerVersion)) {
    throw new Error(
      `--message and --tag require Wrangler 4.66.0 or newer (found ${wranglerVersion}). Upgrade wrangler or omit them.`,
    );
  }
}

export function resolveCfBin(
  root: string,
  resolvePackageJson: (root: string) => string | null = (projectRoot) => {
    try {
      return createRequire(path.join(projectRoot, "package.json")).resolve("cf/package.json");
    } catch {
      return findInNodeModules(projectRoot, "cf/package.json");
    }
  },
): string {
  const packageJsonPath = resolvePackageJson(root);
  if (packageJsonPath) {
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8")) as {
      bin?: string | Record<string, string>;
    };
    const bin = typeof packageJson.bin === "string" ? packageJson.bin : packageJson.bin?.cf;
    if (bin) return path.resolve(path.dirname(packageJsonPath), bin);
  }
  return path.join(root, "node_modules", "cf", "bin", "cf");
}

export function buildNodeCliInvocation(
  scriptPath: string,
  args: string[],
  nodeExecutable: string = process.execPath,
): { file: string; args: string[] } {
  return { file: nodeExecutable, args: [scriptPath, ...args] };
}

export function buildWranglerInvocation(
  root: string,
  options: Pick<DeployOptions, "preview" | "env" | "name" | "config" | "message" | "tag" | "vars">,
  nodeExecutable: string = process.execPath,
): { file: string; args: string[]; env: string | undefined } {
  const wranglerBin = resolveWranglerBin(root);
  // deploy() rejects explicit annotations for these versions, so only defaults are dropped.
  const { args, env } = buildWranglerDeployArgs(
    wranglerSupportsVersionAnnotations(readWranglerVersion(root))
      ? options
      : { ...options, message: undefined, tag: undefined },
  );
  return { ...buildNodeCliInvocation(wranglerBin, args, nodeExecutable), env };
}

export async function runWranglerDeploy(
  root: string,
  options: Pick<
    DeployOptions,
    "preview" | "env" | "name" | "config" | "verbose" | "message" | "tag" | "vars"
  > & {
    promote?: boolean;
  },
  execute: typeof spawn = spawn,
): Promise<string> {
  if (options.promote === false) {
    const upload = runWranglerVersionUpload(root, options);
    return upload.previewUrl ?? "(Preview URL not detected in wrangler output)";
  }

  const spawnOptions: SpawnOptions = {
    cwd: root,
    stdio: ["inherit", "pipe", "pipe"],
    shell: false,
  };

  const { file, args, env } = buildWranglerInvocation(root, options);

  if (env) {
    console.log(`\n  Deploying to env: ${env}...`);
  } else {
    console.log("\n  Deploying to production...");
  }

  const child = execute(file, args, spawnOptions);
  let output = "";

  child.stdout?.on("data", (chunk: Buffer | string) => {
    const text = chunk.toString();
    output += text;
    process.stdout.write(text);
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    const text = chunk.toString();
    output += text;
    process.stderr.write(text);
  });

  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }

      const exitReason = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      reject(new Error(`Wrangler deploy failed with ${exitReason}.`));
    });
  });

  const deployedUrl = parseWorkerDeploymentUrl(output);

  return deployedUrl ?? "(URL not detected in wrangler output)";
}

export async function runCfDeploy(
  root: string,
  options: Pick<DeployOptions, "preview" | "env" | "target" | "message" | "tag">,
  execute: typeof spawn = spawn,
): Promise<string> {
  const { args, mode } = buildCfDeployArgs(options);
  const isPreview = options.target?.type === "preview";
  console.log(
    mode
      ? `\n  Deploying ${isPreview ? "Preview " : ""}Build Output in mode: ${mode}...`
      : "\n  Deploying Build Output...",
  );
  const child = execute(process.execPath, [resolveCfBin(root), ...args], {
    cwd: root,
    stdio: ["inherit", "pipe", "pipe"],
    shell: false,
  });
  let output = "";
  let stdout = "";
  child.stdout?.on("data", (chunk: Buffer | string) => {
    const text = chunk.toString();
    output += text;
    stdout += text;
    process.stdout.write(text);
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    const text = chunk.toString();
    output += text;
    process.stderr.write(text);
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `cf ${isPreview ? "previews deploy" : "deploy"} failed with ${signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`}.`,
          ),
        );
    });
  });
  if (isPreview) {
    return (
      parseCfPreviewUrl(stdout) ??
      parseWorkerDeploymentUrl(output) ??
      "(Preview URL not detected in cf output)"
    );
  }
  return parseWorkerDeploymentUrl(output) ?? "(URL not detected in cf output)";
}

/** `cf previews deploy` prints a JSON result; prefer the named Preview URL over the deployment URL. */
function parseCfPreviewUrl(stdout: string): string | null {
  const text = stripVTControlCharacters(stdout);
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end < start) return null;
  let result: { preview_urls?: unknown; deployment_urls?: unknown };
  try {
    result = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  for (const urls of [result.preview_urls, result.deployment_urls]) {
    if (Array.isArray(urls) && typeof urls[0] === "string") return urls[0];
  }
  return null;
}

export function hasCdnWarmRequests(
  plan: Omit<CdnWarmRequestPlan, "pagesDataPaths"> & { pagesDataPaths?: readonly string[] },
): boolean {
  return (
    plan.paths.length +
      (plan.pagesDataPaths?.length ?? 0) +
      (plan.routeHandlerPaths?.length ?? 0) +
      plan.rscPaths.length +
      plan.loadingShellPaths.length >
    0
  );
}

export function selectTPRWarmPlan(
  plan: PrerenderWarmPlan,
  traffic: readonly TrafficEntry[],
  coverage: number,
  limit: number,
  /** Asset-named and `/api/` traffic, which only a metadata route may serve. */
  metadataTraffic: readonly TrafficEntry[] = [],
): PrerenderWarmPlan {
  const canonical = (pathname: string): string => normalizePathTrailingSlash(pathname, false);
  // Only paths the plan still requests can be selected: the cacheability
  // probe prunes request lists but leaves their route patterns.
  const requested = new Set([
    ...plan.loadingShellPaths,
    ...(plan.pagesDataPaths ?? []),
    ...plan.paths,
    ...(plan.routeHandlerPaths ?? []),
    ...plan.rscPaths,
  ]);
  const resolvedRoutes = Object.entries(plan.routePatterns ?? {}).filter(([pathname]) =>
    requested.has(pathname),
  );
  const resolvedPaths = (routes: typeof resolvedRoutes) =>
    new Set(
      routes.map(([pathname, route]) =>
        canonical(route.cacheabilityProbe?.concretePathname ?? pathname),
      ),
    );
  const resolved = resolvedPaths(resolvedRoutes);
  const resolvedMetadata = resolvedPaths(
    resolvedRoutes.filter(([, route]) => route.metadataRoute === true),
  );
  const requestsByPath = new Map<string, number>();
  for (const [entries, paths] of [
    [traffic, resolved],
    [metadataTraffic, resolvedMetadata],
  ] as const) {
    for (const { path, requests } of entries) {
      const pathname = canonical(path);
      if (!paths.has(pathname)) continue;
      requestsByPath.set(pathname, (requestsByPath.get(pathname) ?? 0) + requests);
    }
  }
  const selected = new Set(
    selectRoutes(
      Array.from(requestsByPath, ([path, requests]) => ({ path, requests })).sort(
        (a, b) => b.requests - a.requests,
      ),
      coverage,
      limit,
    ).routes.map(({ path }) => path),
  );
  const includes = (pathname: string): boolean =>
    selected.has(
      canonical(plan.routePatterns?.[pathname]?.cacheabilityProbe?.concretePathname ?? pathname),
    );
  const filter = (pathnames: readonly string[] | undefined): string[] | undefined =>
    pathnames?.filter(includes);

  return {
    ...plan,
    appPaths: filter(plan.appPaths),
    loadingShellPaths: filter(plan.loadingShellPaths) ?? [],
    pagesDataPaths: filter(plan.pagesDataPaths),
    pagesPaths: filter(plan.pagesPaths),
    paths: filter(plan.paths) ?? [],
    routeHandlerPaths: filter(plan.routeHandlerPaths),
    routePatterns: plan.routePatterns
      ? Object.fromEntries(
          Object.entries(plan.routePatterns).filter(([pathname]) => includes(pathname)),
        )
      : undefined,
    rscPaths: filter(plan.rscPaths) ?? [],
  };
}

export function projectRequiresRouteCacheabilityProbeManifest(
  project: Pick<ProjectInfo, "isAppRouter" | "isPagesRouter">,
  cacheConfig: VinextCacheConfig | null,
): boolean {
  return (
    (project.isAppRouter || project.isPagesRouter) &&
    requiresRouteCacheabilityProbeManifest(cacheConfig)
  );
}

type CdnWarmDeployOptions = Pick<
  DeployOptions,
  | "preview"
  | "env"
  | "name"
  | "config"
  | "verbose"
  | "message"
  | "tag"
  | "vars"
  | "warmCdnTarget"
  | "warmCdnHeaders"
  | "warmCdnConcurrency"
  | "warmCdnTimeout"
  | "warmCdnRetries"
  | "warmCdnDiscoveryTimeout"
  | "warmCdnDiscoveryRetries"
  | "warmCdnProbeTimeout"
  | "warmCdnProbeRetries"
  | "warmCdnCertify"
  | "warmCdnReadinessTimeout"
  | "warmCdnReadinessRetries"
  | "warmCdnReadinessProbes"
  | "warmCdnReadinessProbeDelay"
  | "dangerouslyPromoteOnCdnWarmError"
  | "warmCdnPromote"
  | "warmCdnPromotionDelay"
> &
  Pick<
    CdnWarmOptions,
    | "deploymentId"
    | "expectedBuildId"
    | "expectedRscBuildId"
    | "loadingShellPaths"
    | "pagesDataPaths"
    | "routeHandlerPaths"
    | "routePatterns"
    | "rscPaths"
    | "statusSource"
  > & {
    deploymentTool?: DeploymentTool;
    /** Vite's `build.outDir`, which holds the build metadata; "dist" by default. */
    outDir?: string;
    /** Allow optional route selection to discover no warmable requests. */
    allowEmptyWarmPlan?: boolean;
    /** Probe a staged Worker and upload the resulting manifest as a second version. */
    cacheabilityProbe?: boolean;
    discoverWarmPlan?: (target: {
      headers?: HeadersInit;
      targetUrl: string;
    }) => Promise<PrerenderWarmPlan>;
    /** Narrow the final warm requests without changing discovery or probe metadata. */
    selectWarmPlan?: (plan: PrerenderWarmPlan) => PrerenderWarmPlan;
    /**
     * Seed the uploaded version's caches before it is warmed: through its
     * version override while staged, or at the production URL when it
     * couldn't be staged. Called once; it handles its own failures.
     */
    seedUploadedVersion?: UploadedVersionSeeder;
  };

type DeploymentControlPlaneOptions = Pick<
  DeployOptions,
  "preview" | "env" | "name" | "config" | "verbose"
> & { deploymentTool?: DeploymentTool };

function deploymentWorkerName(options: DeploymentControlPlaneOptions): string {
  if (!options.name) throw new Error("Could not detect the Worker name for its deployment.");
  return options.name;
}

function runDeploymentStatus(root: string, options: DeploymentControlPlaneOptions) {
  return options.deploymentTool === "cf"
    ? runCfDeploymentStatus(root, {
        name: deploymentWorkerName(options),
        env: options.env,
        verbose: options.verbose,
      })
    : runWranglerDeploymentStatus(root, options);
}

function runVersionDeploy(
  root: string,
  traffic: readonly WranglerVersionTraffic[],
  options: DeploymentControlPlaneOptions,
  phase: "stage" | "promote-warmed" | "promote-uploaded",
) {
  return options.deploymentTool === "cf"
    ? runCfVersionDeploy(
        root,
        traffic,
        { name: deploymentWorkerName(options), env: options.env, verbose: options.verbose },
        phase,
      )
    : runWranglerVersionDeploy(root, traffic, options, phase);
}

function runTriggersDeploy(root: string, options: DeploymentControlPlaneOptions) {
  return options.deploymentTool === "cf"
    ? runCfTriggersDeploy(root, options)
    : runWranglerTriggersDeploy(root, options);
}

function runVersionUpload(
  root: string,
  options: CdnWarmDeployOptions,
): WranglerVersionUploadResult {
  return options.deploymentTool === "cf"
    ? runCfVersionUpload(root, options)
    : runWranglerVersionUpload(root, options);
}

type PreparedCdnWarmDeployOptions = CdnWarmDeployOptions & {
  expectedDeploymentState?: WranglerDeploymentStatus;
  optionalWarmTargetKeys?: ReadonlySet<string>;
  prerenderSecret?: string;
  triggersAlreadyApplied?: boolean;
  triggersDeployedUrl?: string | null;
  uploadedVersion?: WranglerVersionUploadResult;
};

function cdnWarmTargetKey(target: Pick<CdnWarmTarget, "kind" | "sourcePathname">): string {
  return `${target.kind}\0${target.sourcePathname}`;
}

function requiredCdnWarmTargetKeys(
  plan: CdnWarmRequestPlan,
  optionalTargetKeys: ReadonlySet<string> | undefined,
): ReadonlySet<string> {
  const keys = new Set([
    ...plan.paths.map((pathname) => `html\0${pathname}`),
    ...plan.pagesDataPaths.map((pathname) => `pages-data\0${pathname}`),
    ...(plan.routeHandlerPaths ?? []).map((pathname) => `app-route\0${pathname}`),
    ...plan.rscPaths.map((pathname) => `rsc-full\0${pathname}`),
    ...plan.loadingShellPaths.map((pathname) => `rsc-loading-shell\0${pathname}`),
  ]);
  if (optionalTargetKeys) {
    for (const key of optionalTargetKeys) keys.delete(key);
  }
  return keys;
}

export async function deployWithCdnWarmup(
  root: string,
  paths: readonly string[],
  options: CdnWarmDeployOptions,
): Promise<string> {
  if (options.warmCdnTarget !== undefined) {
    options = { ...options, warmCdnTarget: validateCdnWarmTarget(options.warmCdnTarget) };
  }
  if (options.warmCdnHeaders?.length) {
    for (const [name, value] of options.warmCdnHeaders) {
      validateWarmCacheRequestHeader(name, value, "warmCdnHeaders");
    }
    // Names only: header values are secrets.
    console.log(
      `  CDN warmup: sending configured request header(s) to the Worker: ${options.warmCdnHeaders.map(([name]) => name).join(", ")}`,
    );
  }
  if (options.warmCdnDiscoveryTimeout !== undefined) {
    parsePositiveIntegerArg(
      String(options.warmCdnDiscoveryTimeout),
      "--warm-cache-discovery-timeout",
    );
  }
  if (options.warmCdnDiscoveryRetries !== undefined) {
    parseNonNegativeIntegerArg(
      String(options.warmCdnDiscoveryRetries),
      "--warm-cache-discovery-retries",
    );
  }
  if (options.warmCdnProbeTimeout !== undefined) {
    parsePositiveIntegerArg(String(options.warmCdnProbeTimeout), "--warm-cache-probe-timeout");
  }
  if (options.warmCdnProbeRetries !== undefined) {
    parseNonNegativeIntegerArg(String(options.warmCdnProbeRetries), "--warm-cache-probe-retries");
  }
  if (options.warmCdnReadinessTimeout !== undefined) {
    parsePositiveIntegerArg(
      String(options.warmCdnReadinessTimeout),
      "--warm-cache-readiness-timeout",
    );
  }
  if (options.warmCdnReadinessRetries !== undefined) {
    parseNonNegativeIntegerArg(
      String(options.warmCdnReadinessRetries),
      "--warm-cache-readiness-retries",
    );
  }
  if (options.warmCdnReadinessProbes !== undefined) {
    parsePositiveIntegerArg(
      String(options.warmCdnReadinessProbes),
      "--warm-cache-readiness-probes",
    );
  }
  if (options.warmCdnReadinessProbeDelay !== undefined) {
    validateTimerDelay(options.warmCdnReadinessProbeDelay, "--warm-cache-readiness-probe-delay");
  }
  if (options.warmCdnPromotionDelay !== undefined) {
    validatePromotionDelay(options.warmCdnPromotionDelay);
  }
  if (options.cacheabilityProbe) {
    return deployWithCacheabilityProbe(root, options);
  }
  return deployUploadedVersionWithCdnWarmup(root, paths, options);
}

async function deployUploadedVersionWithCdnWarmup(
  root: string,
  paths: readonly string[],
  options: PreparedCdnWarmDeployOptions,
): Promise<string> {
  // Certification is an explicit request to prove every planned cache entry
  // reusable before promotion. The dangerous override may relax ordinary
  // warming, but it must never bypass that stronger contract.
  const allowUnverifiedPromotion =
    options.dangerouslyPromoteOnCdnWarmError === true && options.warmCdnCertify !== true;
  let deploymentId = options.deploymentId;
  let expectedBuildId = options.expectedBuildId;
  let expectedRscBuildId = options.expectedRscBuildId;
  const hasPreparedWarmPlan = options.uploadedVersion !== undefined;
  let warmPlanDiscovered = hasPreparedWarmPlan || options.discoverWarmPlan === undefined;
  let remainingWarmPlan: CdnWarmRequestPlan = {
    loadingShellPaths: [...(options.loadingShellPaths ?? [])],
    pagesDataPaths: [...(options.pagesDataPaths ?? [])],
    paths: [...paths],
    routeHandlerPaths: [...(options.routeHandlerPaths ?? [])],
    routePatterns: options.routePatterns ? { ...options.routePatterns } : undefined,
    rscPaths: [...(options.rscPaths ?? [])],
  };
  let discoveredWarmRequests =
    remainingWarmPlan.paths.length +
    remainingWarmPlan.pagesDataPaths.length +
    (remainingWarmPlan.routeHandlerPaths?.length ?? 0) +
    remainingWarmPlan.rscPaths.length +
    remainingWarmPlan.loadingShellPaths.length;

  const prepareWarmPlan = (plan: CdnWarmRequestPlan): CdnWarmRequestPlan => {
    if (
      (plan.paths.length === 0 &&
        plan.pagesDataPaths.length === 0 &&
        (plan.routeHandlerPaths?.length ?? 0) === 0) ||
      expectedBuildId !== undefined
    ) {
      return plan;
    }
    if (!allowUnverifiedPromotion) {
      const warmupKind =
        plan.paths.length > 0
          ? "CDN HTML warmup"
          : plan.pagesDataPaths.length > 0
            ? "CDN Pages data warmup"
            : "CDN Route Handler warmup";
      throw new Error(
        `${warmupKind} requires a CDN adapter that declares build-identity response headers. ` +
          "Configure that adapter capability or deploy without --warm-cache.",
      );
    }
    console.warn(
      `  CDN warmup: skipping ${plan.paths.length} HTML, ${plan.pagesDataPaths.length} Pages data, and ${plan.routeHandlerPaths?.length ?? 0} Route Handler request(s) because the CDN adapter does not declare build-identity response headers.`,
    );
    return { ...plan, pagesDataPaths: [], paths: [], routeHandlerPaths: [] };
  };

  const discoverWarmPlan = async (targetUrl: string, headers?: HeadersInit): Promise<void> => {
    if (!options.discoverWarmPlan) return;
    const discovered = await options.discoverWarmPlan({ headers, targetUrl });
    const plan = options.selectWarmPlan?.(discovered) ?? discovered;
    deploymentId = plan.deploymentId;
    expectedBuildId = plan.buildIdentity;
    expectedRscBuildId = plan.rscBuildId;
    remainingWarmPlan = {
      loadingShellPaths: [...plan.loadingShellPaths],
      pagesDataPaths: [...(plan.pagesDataPaths ?? [])],
      paths: [...plan.paths],
      routeHandlerPaths: [...(plan.routeHandlerPaths ?? [])],
      routePatterns: plan.routePatterns ? { ...plan.routePatterns } : undefined,
      rscPaths: [...plan.rscPaths],
    };
    discoveredWarmRequests =
      remainingWarmPlan.paths.length +
      remainingWarmPlan.pagesDataPaths.length +
      (remainingWarmPlan.routeHandlerPaths?.length ?? 0) +
      remainingWarmPlan.rscPaths.length +
      remainingWarmPlan.loadingShellPaths.length;
    warmPlanDiscovered = true;
  };

  if (!options.discoverWarmPlan || hasPreparedWarmPlan) {
    remainingWarmPlan = prepareWarmPlan(remainingWarmPlan);
  }

  const upload = options.uploadedVersion ?? runVersionUpload(root, options);
  const wranglerOptions = resolveDeploymentControlPlaneOptions(options, upload);
  const warmUploadedVersion = (
    targetUrl: string,
    headers?: HeadersInit,
    propagatingTarget = false,
    plan: CdnWarmRequestPlan = {
      loadingShellPaths: remainingWarmPlan.loadingShellPaths,
      pagesDataPaths: remainingWarmPlan.pagesDataPaths,
      paths: remainingWarmPlan.paths,
      routeHandlerPaths: remainingWarmPlan.routeHandlerPaths,
      routePatterns: remainingWarmPlan.routePatterns,
      rscPaths: remainingWarmPlan.rscPaths,
    },
    requireCacheHit = false,
  ) =>
    warmCdnCache({
      targetUrl,
      paths: plan.paths,
      headers,
      propagatingTarget,
      deploymentId,
      expectedBuildId,
      expectedRscBuildId,
      loadingShellPaths: plan.loadingShellPaths,
      pagesDataPaths: plan.pagesDataPaths,
      routeHandlerPaths: plan.routeHandlerPaths,
      routePatterns: plan.routePatterns,
      rscPaths: plan.rscPaths,
      concurrency: options.warmCdnConcurrency,
      timeoutMs: options.warmCdnTimeout,
      retries: options.warmCdnRetries,
      retrySkippedTargetKeys:
        propagatingTarget && hasPreparedWarmPlan
          ? requiredCdnWarmTargetKeys(plan, options.optionalWarmTargetKeys)
          : undefined,
      requireCacheHit,
      strict: requireCacheHit || !allowUnverifiedPromotion,
      statusSource: options.statusSource,
    });

  const wranglerConfig =
    options.deploymentTool === "cf" ? null : parseWranglerConfig(root, options.config);
  let deploymentStatus: WranglerDeploymentStatus;
  try {
    deploymentStatus = runDeploymentStatus(root, wranglerOptions);
  } catch (error) {
    if (!hasPreparedWarmPlan) throw error;
    throw new StagedWarmupError(formatUnknownError(error), { cause: error });
  }
  if (
    options.expectedDeploymentState &&
    !deploymentStateEquals(deploymentStatus, options.expectedDeploymentState)
  ) {
    throw new StagedWarmupError(
      "Two-stage CDN warming stopped because Worker deployment traffic or deployment identity changed before the final version could be staged. No final version was promoted.",
    );
  }
  const stagingTraffic = getZeroPercentStagingTraffic(deploymentStatus, upload.versionId);
  if (hasPreparedWarmPlan && !stagingTraffic) {
    throw new StagedWarmupError(
      "Two-stage CDN warming stopped because Worker deployment traffic changed before the final version could be staged. No final version was promoted.",
    );
  }
  let staged: ReturnType<typeof runWranglerVersionDeploy> | null = null;
  let triggersDeployedUrl: string | null = options.triggersDeployedUrl ?? null;
  let stagedCacheFilled = false;
  let stagedDeploymentState: WranglerDeploymentStatus | null = null;
  const initialWarmRequests =
    options.discoverWarmPlan === undefined || hasPreparedWarmPlan
      ? remainingWarmPlan.paths.length +
        remainingWarmPlan.pagesDataPaths.length +
        (remainingWarmPlan.routeHandlerPaths?.length ?? 0) +
        remainingWarmPlan.rscPaths.length +
        remainingWarmPlan.loadingShellPaths.length
      : 1;
  let triggersApplied = options.triggersAlreadyApplied === true;
  let uploadedVersionSeeded = false;

  function applyTriggers(): void {
    if (triggersApplied) return;
    triggersDeployedUrl = runTriggersDeploy(root, wranglerOptions).deployedUrl;
    triggersApplied = true;
  }

  if (stagingTraffic) {
    try {
      staged = runVersionDeploy(root, stagingTraffic, wranglerOptions, "stage");
    } catch (error) {
      throw reconcileVersionDeployFailure(root, wranglerOptions, error, {
        desiredTraffic: stagingTraffic,
        desiredDescription:
          "The uploaded version is staged at 0% with the previous version still serving 100% traffic; Worker triggers/routes were not changed.",
        priorState: deploymentStatus,
        priorDescription:
          "Worker deployment traffic was not changed and Worker triggers/routes were not changed.",
      });
    }
    try {
      if (hasPreparedWarmPlan) {
        stagedDeploymentState = runDeploymentStatus(root, wranglerOptions);
        if (!deploymentTrafficEquals(stagedDeploymentState.versions, stagingTraffic)) {
          throw new Error(
            "Two-stage CDN warming stopped because Worker deployment traffic changed before production triggers could be applied. No final version was promoted.",
          );
        }
      }
      applyTriggers();
    } catch (error) {
      throw withStagedVersionCleanupNote(error);
    }
    const targetUrl =
      resolveCdnWarmupTargetUrl(root, triggersDeployedUrl, options) ?? staged.deployedUrl;
    const workerName =
      options.name ??
      upload.workerName ??
      resolveWorkerNameForVersionOverride(wranglerConfig, wranglerOptions);
    const versionHeaders = buildVersionOverrideHeaders(workerName, upload.versionId);
    if (targetUrl && versionHeaders) {
      const headers = withWarmCacheRequestHeaders(options.warmCdnHeaders, versionHeaders);
      try {
        if (options.seedUploadedVersion && !uploadedVersionSeeded) {
          uploadedVersionSeeded = true;
          await options.seedUploadedVersion({ targetUrl, headers });
        }
        if (!warmPlanDiscovered) {
          console.log("  CDN warmup: discovering paths from the staged Worker version...");
          await discoverWarmPlan(targetUrl, headers);
          remainingWarmPlan = prepareWarmPlan(remainingWarmPlan);
          console.log(
            `  CDN warmup: discovered ${remainingWarmPlan.paths.length} HTML, ${remainingWarmPlan.pagesDataPaths.length} Pages data, ${remainingWarmPlan.routeHandlerPaths?.length ?? 0} Route Handler, ${remainingWarmPlan.rscPaths.length} RSC, and ${remainingWarmPlan.loadingShellPaths.length} loading-shell request(s).`,
          );
        }
        const stagedWarmPlan: CdnWarmRequestPlan = {
          loadingShellPaths: remainingWarmPlan.loadingShellPaths,
          pagesDataPaths: remainingWarmPlan.pagesDataPaths,
          paths: remainingWarmPlan.paths,
          routeHandlerPaths: remainingWarmPlan.routeHandlerPaths,
          routePatterns: remainingWarmPlan.routePatterns,
          rscPaths: remainingWarmPlan.rscPaths,
        };
        const stagedWarmRequests =
          stagedWarmPlan.paths.length +
          stagedWarmPlan.pagesDataPaths.length +
          (stagedWarmPlan.routeHandlerPaths?.length ?? 0) +
          stagedWarmPlan.rscPaths.length +
          stagedWarmPlan.loadingShellPaths.length;
        if (stagedWarmRequests > 0) {
          console.log("  CDN warmup: waiting for the staged Worker version to become stable...");
          const readiness = await waitForCdnWarmTargetReadiness({
            targetUrl,
            headers,
            plan: stagedWarmPlan,
            prerenderSecret: options.prerenderSecret,
            deploymentId,
            expectedBuildId,
            expectedRscBuildId,
            phaseTimeoutMs: options.warmCdnReadinessTimeout,
            probeIntervalMs: options.warmCdnReadinessProbeDelay,
            requiredConsecutiveSuccesses: options.warmCdnReadinessProbes,
            // Preserve the existing --warm-cache-retries behavior while allowing
            // readiness to be tuned independently by the dedicated option.
            retries: options.warmCdnReadinessRetries ?? options.warmCdnRetries,
            timeoutMs: options.warmCdnTimeout,
          });
          if (!readiness.ready) {
            const message = `CDN warmup could not verify staged Worker readiness: ${readiness.error}.`;
            const noPromoteNote =
              options.warmCdnPromote === false
                ? " CDN warmup cannot continue because promotion is disabled and the staged version was not warmed."
                : "";
            if (!allowUnverifiedPromotion || options.warmCdnPromote === false) {
              throw new Error(`${message}${noPromoteNote}`);
            }
            console.warn(`  ${message} Promoting because the dangerous override is enabled.`);
          } else {
            console.log("  CDN warmup: staged Worker version is stable.");
            const warmResult = await warmUploadedVersion(targetUrl, headers, true, stagedWarmPlan);
            const optionalSkipped = options.optionalWarmTargetKeys
              ? warmResult.skippedTargets.filter((target) =>
                  options.optionalWarmTargetKeys!.has(cdnWarmTargetKey(target)),
                ).length
              : 0;
            if ((hasPreparedWarmPlan || options.selectWarmPlan) && options.warmCdnCertify) {
              if (warmResult.warmed + optionalSkipped !== stagedWarmRequests) {
                throw new Error(
                  `CDN warmup cannot certify the staged cache because only ${warmResult.warmed}/${stagedWarmRequests - optionalSkipped} cacheable entries completed their initial fill.`,
                );
              }
            }
            const requiredSkipped = warmResult.skipped - optionalSkipped;
            if (hasPreparedWarmPlan && requiredSkipped > 0) {
              const message =
                `Two-stage CDN warming could not fill ${requiredSkipped}/${warmResult.total} ` +
                "planned cache entries because Cloudflare refused cache admission.";
              if (!allowUnverifiedPromotion) {
                throw new Error(message);
              }
              console.warn(`  ${message} Promoting because the dangerous override is enabled.`);
            }
            if (optionalSkipped > 0) {
              console.log(
                `  CDN warmup: ${optionalSkipped} paired representation${optionalSkipped === 1 ? " remained" : "s remained"} private after ${optionalSkipped === 1 ? "its" : "their"} final render and will not be cached.`,
              );
            }
            remainingWarmPlan = {
              loadingShellPaths: warmResult.retryPlan.loadingShellPaths,
              pagesDataPaths: warmResult.retryPlan.pagesDataPaths,
              paths: warmResult.retryPlan.paths,
              routeHandlerPaths: warmResult.retryPlan.routeHandlerPaths,
              routePatterns: warmResult.retryPlan.routePatterns,
              rscPaths: warmResult.retryPlan.rscPaths,
            };
            if (options.warmCdnCertify && warmResult.warmed > 0) {
              console.log(
                `  CDN warmup: certifying ${warmResult.warmed} staged cache entr${warmResult.warmed === 1 ? "y" : "ies"} before promotion...`,
              );
              const certification = await warmUploadedVersion(
                targetUrl,
                headers,
                true,
                warmResult.warmedPlan,
                true,
              );
              if (certification.warmed !== warmResult.warmed) {
                throw new Error(
                  `CDN warmup certified ${certification.warmed}/${warmResult.warmed} staged cache entries as reusable.`,
                );
              }
              stagedCacheFilled = true;
            } else {
              stagedCacheFilled = warmResult.warmed > 0;
            }
          }
        }
      } catch (error) {
        throw withStagedVersionCleanupNote(error);
      }
    } else if (initialWarmRequests > 0) {
      const message =
        "CDN warmup failed: pre-traffic warmup needs a production URL and Worker name for version overrides. " +
        "Configure a route/custom domain and Worker name, or deploy without --warm-cache.";
      if (!allowUnverifiedPromotion) {
        throw new StagedWarmupError(`${message} ${getStagedVersionCleanupNote()}`);
      }
      console.warn(`  ${message} Promoting because the dangerous override is enabled.`);
    }
  } else {
    if (initialWarmRequests > 0) {
      const message =
        "CDN warmup cannot stage the uploaded Worker at 0% because the current deployment is not exactly one version serving 100% traffic.";
      if (!allowUnverifiedPromotion) {
        throw new Error(`${message} No traffic or triggers were changed.`);
      }
      console.warn(`  ${message} Promoting because the dangerous override is enabled.`);
    }
    console.warn(
      "  CDN warmup: pre-traffic version override skipped because the current deployment is not one version serving 100% traffic.",
    );
  }

  if (options.selectWarmPlan && options.warmCdnCertify && !stagedCacheFilled) {
    const error = new Error("CDN warmup cannot succeed because no cache entries were certified.");
    throw staged ? withStagedVersionCleanupNote(error) : error;
  }

  const countRemainingWarmRequests = (): number =>
    remainingWarmPlan.paths.length +
    remainingWarmPlan.pagesDataPaths.length +
    (remainingWarmPlan.routeHandlerPaths?.length ?? 0) +
    remainingWarmPlan.rscPaths.length +
    remainingWarmPlan.loadingShellPaths.length;

  if (options.warmCdnPromote === false) {
    if (!staged) {
      throw new Error(
        "CDN warmup cannot skip promotion because the uploaded Worker version could not be staged at 0% traffic. " +
          "The current deployment must have exactly one version serving 100% traffic.",
      );
    }
    const remainingWarmRequests = countRemainingWarmRequests();
    if (
      !options.allowEmptyWarmPlan &&
      !hasPreparedWarmPlan &&
      options.discoverWarmPlan &&
      discoveredWarmRequests === 0
    ) {
      throw withStagedVersionCleanupNote(
        new Error(
          "CDN warmup cannot skip promotion because no build-discovered requests were found to warm.",
        ),
      );
    }
    if (remainingWarmRequests > 0) {
      throw withStagedVersionCleanupNote(
        new Error(
          `CDN warmup cannot skip promotion because ${remainingWarmRequests} request(s) remain unwarmed.`,
        ),
      );
    }
    if (hasPreparedWarmPlan && stagedDeploymentState) {
      let currentDeployment: WranglerDeploymentStatus;
      try {
        currentDeployment = runDeploymentStatus(root, wranglerOptions);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new StagedWarmupError(
          `${message} CDN warmup cannot confirm that the uploaded Worker remains staged at 0% traffic; ` +
            "production Worker triggers/routes remain applied. Inspect the active Worker deployment before continuing.",
          { cause: error },
        );
      }
      if (!deploymentStateEquals(currentDeployment, stagedDeploymentState)) {
        throw new StagedWarmupError(
          "Two-stage CDN warming stopped because Worker deployment traffic or deployment identity changed before the no-promote handoff. " +
            "The uploaded Worker is not confirmed staged at 0% traffic; production Worker triggers/routes remain applied.",
        );
      }
    }
    console.log(
      `  CDN warmup: promotion disabled; uploaded Worker version ${upload.versionId} remains staged at 0% traffic and production Worker triggers/routes remain applied.`,
    );
    return (
      staged.deployedUrl ??
      triggersDeployedUrl ??
      upload.previewUrl ??
      "(URL not detected in wrangler output)"
    );
  }

  let deployed: ReturnType<typeof runWranglerVersionDeploy>;
  let prePromotionState: WranglerDeploymentStatus | null = null;
  const promotionTraffic = [{ versionId: upload.versionId, percentage: 100 }];
  let promotionAttempted = false;
  try {
    if (stagedCacheFilled && options.statusSource !== "vinext") {
      const promotionDelay = options.warmCdnPromotionDelay ?? DEFAULT_CDN_WARM_PROMOTION_DELAY_MS;
      if (promotionDelay > 0) {
        console.log(
          `  CDN warmup: waiting ${promotionDelay / 1_000} seconds for cache propagation before promotion...`,
        );
        await delay(promotionDelay);
      }
    }
    if (hasPreparedWarmPlan && stagingTraffic) {
      prePromotionState = runDeploymentStatus(root, wranglerOptions);
      if (
        !deploymentTrafficEquals(prePromotionState.versions, stagingTraffic) ||
        (stagedDeploymentState && !deploymentStateEquals(prePromotionState, stagedDeploymentState))
      ) {
        throw new Error(
          "Two-stage CDN warming stopped because Worker deployment traffic or deployment identity changed before the final version could be promoted. No final version was promoted.",
        );
      }
    }
    promotionAttempted = true;
    deployed = runVersionDeploy(
      root,
      promotionTraffic,
      wranglerOptions,
      stagedCacheFilled ? "promote-warmed" : "promote-uploaded",
    );
  } catch (error) {
    if (promotionAttempted) {
      throw reconcileVersionDeployFailure(root, wranglerOptions, error, {
        desiredTraffic: promotionTraffic,
        desiredDescription:
          "The uploaded version is already promoted to 100%; Worker triggers/routes may already have changed.",
        priorState:
          prePromotionState ??
          (stagingTraffic
            ? { deploymentId: null, output: "", versions: stagingTraffic }
            : deploymentStatus),
        priorDescription:
          "The uploaded version remains staged at 0% with the previous version still serving 100% traffic; Worker triggers/routes may already have changed.",
      });
    }
    throw staged ? withStagedVersionCleanupNote(error) : error;
  }
  try {
    applyTriggers();
  } catch (error) {
    throw withPromotedVersionTriggerNote(error);
  }
  let postPromotionTargetUrl =
    resolveCdnWarmupTargetUrl(root, triggersDeployedUrl, options) ?? deployed.deployedUrl;
  // A version that couldn't be staged is seeded once it serves.
  if (options.seedUploadedVersion && !uploadedVersionSeeded && postPromotionTargetUrl) {
    uploadedVersionSeeded = true;
    await options.seedUploadedVersion({
      targetUrl: postPromotionTargetUrl,
      headers: withWarmCacheRequestHeaders(options.warmCdnHeaders),
    });
  }
  if (!warmPlanDiscovered && postPromotionTargetUrl) {
    try {
      console.log("  CDN warmup: discovering paths from the promoted Worker version...");
      await discoverWarmPlan(
        postPromotionTargetUrl,
        withWarmCacheRequestHeaders(options.warmCdnHeaders),
      );
      remainingWarmPlan = prepareWarmPlan(remainingWarmPlan);
    } catch (error) {
      throw withPromotedVersionWarmupNote(error);
    }
  }
  const remainingWarmRequests = countRemainingWarmRequests();
  if (remainingWarmRequests > 0) {
    const targetUrl = postPromotionTargetUrl;
    if (targetUrl) {
      try {
        await warmUploadedVersion(
          targetUrl,
          withWarmCacheRequestHeaders(options.warmCdnHeaders),
          true,
          remainingWarmPlan,
        );
      } catch (error) {
        throw withPromotedVersionWarmupNote(error);
      }
    } else if (!allowUnverifiedPromotion) {
      throw withPromotedVersionWarmupNote(
        new Error(
          "CDN warmup failed: no production URL could be inferred from wrangler config or output. " +
            "Configure a route/custom domain, ensure Wrangler prints a workers.dev URL, or deploy without --warm-cache.",
        ),
      );
    } else {
      console.warn(
        "  CDN warmup skipped: no production URL could be inferred after promotion; the dangerous override was enabled.",
      );
    }
  }
  return (
    deployed.deployedUrl ??
    triggersDeployedUrl ??
    staged?.deployedUrl ??
    upload.previewUrl ??
    "(URL not detected in wrangler output)"
  );
}

function deploymentTrafficEquals(
  actual: readonly WranglerVersionTraffic[],
  expected: readonly WranglerVersionTraffic[],
): boolean {
  const normalize = (traffic: readonly WranglerVersionTraffic[]) =>
    [...traffic].sort((a, b) => a.versionId.localeCompare(b.versionId));
  const normalizedActual = normalize(actual);
  const normalizedExpected = normalize(expected);
  return (
    normalizedActual.length === normalizedExpected.length &&
    normalizedActual.every(
      (version, index) =>
        version.versionId === normalizedExpected[index]?.versionId &&
        version.percentage === normalizedExpected[index]?.percentage,
    )
  );
}

function deploymentStateEquals(
  actual: WranglerDeploymentStatus,
  expected: WranglerDeploymentStatus,
): boolean {
  if (expected.deploymentId !== null && actual.deploymentId !== expected.deploymentId) {
    return false;
  }
  return deploymentTrafficEquals(actual.versions, expected.versions);
}

function reconcileVersionDeployFailure(
  root: string,
  options: DeploymentControlPlaneOptions,
  error: unknown,
  expected: {
    desiredTraffic: readonly WranglerVersionTraffic[];
    desiredDescription: string;
    priorState: WranglerDeploymentStatus;
    priorDescription: string;
  },
): Error {
  const message = error instanceof Error ? error.message : String(error);
  let reconciliation: string;
  let mayNeedCleanup = true;
  try {
    const current = runDeploymentStatus(root, options);
    if (deploymentTrafficEquals(current.versions, expected.desiredTraffic)) {
      reconciliation = expected.desiredDescription;
    } else if (deploymentStateEquals(current, expected.priorState)) {
      reconciliation = expected.priorDescription;
      mayNeedCleanup = false;
    } else {
      reconciliation =
        "Worker deployment state differs from both the requested and prior state, so the deployment outcome is unknown or another deployment changed it.";
    }
  } catch (reconciliationError) {
    const detail =
      reconciliationError instanceof Error
        ? reconciliationError.message
        : String(reconciliationError);
    reconciliation = `Worker deployment status could not be read after the command failed, so the deployment outcome is unknown (${detail}).`;
  }
  const detail = `${message} ${reconciliation}`;
  return mayNeedCleanup
    ? new StagedWarmupError(detail, { cause: error })
    : new Error(detail, { cause: error });
}

function assertDeploymentStateUnchanged(
  root: string,
  options: DeploymentControlPlaneOptions,
  expected: WranglerDeploymentStatus,
  message: string,
): void {
  const current = runDeploymentStatus(root, options);
  if (!deploymentStateEquals(current, expected)) {
    throw new Error(message);
  }
}

async function deployWithCacheabilityProbe(
  root: string,
  options: CdnWarmDeployOptions,
): Promise<string> {
  if (!options.discoverWarmPlan) {
    throw new Error(
      "Two-stage CDN warming requires staged Worker route discovery before cacheability probing.",
    );
  }

  const serverDir = path.resolve(root, options.outDir ?? "dist", "server");
  const prerenderSecret = readPrerenderSecret(root, serverDir);

  const probeUpload = runVersionUpload(root, options);
  const wranglerOptions = resolveDeploymentControlPlaneOptions(options, probeUpload);
  const initialDeployment = runDeploymentStatus(root, wranglerOptions);
  const probeTraffic = getZeroPercentStagingTraffic(initialDeployment, probeUpload.versionId);
  if (!probeTraffic) {
    throw new Error(
      "Two-stage CDN warming cannot stage the probe Worker at 0% because the current deployment is not exactly one version serving 100% traffic. No traffic or triggers were changed.",
    );
  }

  let stagedProbe: ReturnType<typeof runWranglerVersionDeploy>;
  try {
    stagedProbe = runVersionDeploy(root, probeTraffic, wranglerOptions, "stage");
  } catch (error) {
    throw reconcileVersionDeployFailure(root, wranglerOptions, error, {
      desiredTraffic: probeTraffic,
      desiredDescription:
        "The probe version is staged at 0% with the previous version still serving 100% traffic; production Worker triggers/routes were not changed.",
      priorState: initialDeployment,
      priorDescription:
        "Worker deployment traffic was not changed and production Worker triggers/routes were not changed.",
    });
  }
  let stagedProbeDeployment: WranglerDeploymentStatus;
  try {
    stagedProbeDeployment = runDeploymentStatus(root, wranglerOptions);
    if (!deploymentTrafficEquals(stagedProbeDeployment.versions, probeTraffic)) {
      throw new Error(
        "Two-stage CDN warming stopped because Worker deployment traffic changed immediately after the probe version was staged.",
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new StagedWarmupError(
      `${message} The probe staging command completed, but its current deployment state could not be confirmed; ` +
        "production Worker triggers/routes were not changed. Inspect the active Worker deployment and remove the staged probe version if necessary.",
      { cause: error },
    );
  }
  let prepared:
    | {
        optionalWarmTargetKeys: ReadonlySet<string>;
        plan: PrerenderWarmPlan;
        prerenderSecret: string;
        upload: WranglerVersionUploadResult;
      }
    | undefined;
  try {
    // Probe through a URL returned by the non-traffic upload/staging commands.
    // Production triggers stay untouched until the manifest-bearing upload succeeds.
    const targetUrl = resolveCdnWarmupTargetUrl(
      root,
      stagedProbe.deployedUrl ?? probeUpload.previewUrl,
      options,
    );
    const wranglerConfig =
      options.deploymentTool === "cf" ? null : parseWranglerConfig(root, wranglerOptions.config);
    const workerName =
      options.name ??
      probeUpload.workerName ??
      resolveWorkerNameForVersionOverride(wranglerConfig, wranglerOptions);
    const versionHeaders = buildVersionOverrideHeaders(workerName, probeUpload.versionId);
    if (!targetUrl || !versionHeaders) {
      throw new Error(
        "Two-stage CDN warming needs a production URL and Worker name for version-overridden cacheability probes.",
      );
    }
    const headers = withWarmCacheRequestHeaders(options.warmCdnHeaders, versionHeaders);

    console.log("  CDN warmup: discovering paths from the staged probe Worker...");
    const discovered = await options.discoverWarmPlan({ headers, targetUrl });
    if (!discovered.buildId) {
      throw new Error(
        `Two-stage CDN warming requires the staged discovery result to match ${path.relative(root, path.join(serverDir, "BUILD_ID"))}.`,
      );
    }
    if (!discovered.buildIdentity) {
      throw new Error(
        "Two-stage CDN warming requires a CDN adapter that exposes the application build identity.",
      );
    }
    const plan: PrerenderWarmPlan & CdnWarmRequestPlan = {
      ...discovered,
      appPaths: discovered.appPaths ? [...discovered.appPaths] : undefined,
      fallbackRoutePatterns: discovered.fallbackRoutePatterns
        ? [...discovered.fallbackRoutePatterns]
        : undefined,
      loadingShellPaths: [...discovered.loadingShellPaths],
      pagesDataPaths: [...(discovered.pagesDataPaths ?? [])],
      pagesPaths: discovered.pagesPaths ? [...discovered.pagesPaths] : undefined,
      paths: [...discovered.paths],
      routeHandlerPaths: [...(discovered.routeHandlerPaths ?? [])],
      routePatterns: discovered.routePatterns ? { ...discovered.routePatterns } : undefined,
      rscPaths: [...discovered.rscPaths],
    };
    if (!plan.appPaths && !plan.pagesPaths) {
      throw new Error(
        "Two-stage CDN warming requires staged discovery to report App or Pages route ownership.",
      );
    }
    const ownedHtmlPaths = new Set([...(plan.appPaths ?? []), ...(plan.pagesPaths ?? [])]);
    plan.paths = plan.paths.filter((pathname) => ownedHtmlPaths.has(pathname));
    const targets = await createCdnWarmTargets({
      deploymentId: plan.deploymentId,
      headers,
      loadingShellPaths: plan.loadingShellPaths,
      pagesDataPaths: plan.pagesDataPaths,
      paths: plan.paths,
      routeHandlerPaths: plan.routeHandlerPaths,
      routePatterns: plan.routePatterns,
      rscPaths: plan.rscPaths,
    });
    const routePatternCount = new Set(
      targets.flatMap((target) =>
        target.route ? [`${target.route.kind}\0${target.route.pattern}`] : [],
      ),
    ).size;
    const concreteRoutePathCount = new Set(
      targets.flatMap((target) =>
        target.route
          ? [
              `${target.route.kind}\0${target.route.pattern}\0${
                target.route.cacheabilityProbe?.concretePathname ??
                cacheabilityRoutePathname(target.pathname, target.kind)
              }`,
            ]
          : [],
      ),
    ).size;
    if (targets.length > 0) {
      console.log("  CDN warmup: waiting for the staged probe Worker to become stable...");
      const readiness = await waitForCdnWarmTargetReadiness({
        targetUrl,
        headers,
        plan,
        prerenderSecret,
        deploymentId: plan.deploymentId,
        expectedBuildId: plan.buildIdentity,
        expectedRscBuildId: plan.rscBuildId,
        phaseTimeoutMs: options.warmCdnReadinessTimeout,
        probeIntervalMs: options.warmCdnReadinessProbeDelay,
        requiredConsecutiveSuccesses: options.warmCdnReadinessProbes,
        retries: options.warmCdnReadinessRetries ?? options.warmCdnRetries,
        timeoutMs: options.warmCdnTimeout,
      });
      if (!readiness.ready) {
        throw new Error(
          `Two-stage CDN warming could not verify staged probe Worker readiness: ${readiness.error}.`,
        );
      }

      console.log(
        `  CDN warmup: probing ${concreteRoutePathCount} concrete route path${concreteRoutePathCount === 1 ? "" : "s"} once across ${routePatternCount} pattern${routePatternCount === 1 ? "" : "s"}; filtering ${targets.length} candidate warm request identit${targets.length === 1 ? "y" : "ies"}...`,
      );
    } else {
      const fallbackPatternCount = plan.fallbackRoutePatterns?.length ?? 0;
      console.log(
        fallbackPatternCount > 0
          ? `  CDN warmup: embedding ${fallbackPatternCount} on-demand static route pattern${fallbackPatternCount === 1 ? "" : "s"} without a speculative render.`
          : "  CDN warmup: no page request identities were discovered; embedding an empty fail-closed cacheability manifest.",
      );
    }
    const probeProgress = new CdnOperationProgress();
    let probe: Awaited<ReturnType<typeof probeStagedWorkerCacheability>>;
    try {
      probe = await probeStagedWorkerCacheability({
        buildId: discovered.buildId,
        serverDir,
        concurrency: options.warmCdnConcurrency,
        expectedResponseBuildId: plan.buildIdentity,
        fallbackRoutePatterns: plan.fallbackRoutePatterns,
        loadingBoundaryRoutePatterns: plan.loadingBoundaryRoutePatterns,
        phaseTimeoutMs: options.warmCdnProbeTimeout ?? DEFAULT_CACHEABILITY_PROBE_PHASE_TIMEOUT_MS,
        retries:
          options.warmCdnProbeRetries ??
          options.warmCdnRetries ??
          DEFAULT_CACHEABILITY_PROBE_RETRIES,
        retryDelayMs: DEFAULT_CACHEABILITY_PROBE_RETRY_DELAY_MS,
        root,
        targets,
        targetUrl,
        timeoutMs: options.warmCdnTimeout,
        onProgress(progress) {
          probeProgress.update(
            progress.completed,
            progress.total,
            `${progress.static} static, ${progress.dynamic} dynamic, ${progress.skipped} skipped`,
            "Probing route cacheability",
          );
        },
      });
    } finally {
      probeProgress.finish();
    }
    console.log(
      `  CDN warmup: classified ${probe.classified} route pattern${probe.classified === 1 ? "" : "s"} with ${probe.probed} render probe${probe.probed === 1 ? "" : "s"}; ${probe.dynamic} observed dynamic and ${probe.skipped} excluded by pattern-wide proof.`,
    );
    if (probe.failures.length > 0) {
      throw new Error(
        `Two-stage CDN warming failed to classify ${probe.failures.length}/${concreteRoutePathCount} concrete route paths after ${probe.probed} render probe(s). First failure: ${probe.failures[0]}`,
      );
    }
    const finalPlan: PrerenderWarmPlan & CdnWarmRequestPlan = {
      ...plan,
      loadingShellPaths: probe.cacheableTargets
        .filter((target) => target.kind === "rsc-loading-shell")
        .map((target) => target.sourcePathname),
      pagesDataPaths: probe.cacheableTargets
        .filter((target) => target.kind === "pages-data")
        .map((target) => target.sourcePathname),
      paths: probe.cacheableTargets
        .filter((target) => target.kind === "html")
        .map((target) => target.sourcePathname),
      routeHandlerPaths: probe.cacheableTargets
        .filter((target) => target.kind === "app-route")
        .map((target) => target.sourcePathname),
      rscPaths: probe.cacheableTargets
        .filter((target) => target.kind === "rsc-full")
        .map((target) => target.sourcePathname),
    };
    const selectedFinalPlan = options.selectWarmPlan?.(finalPlan) ?? finalPlan;
    // A concurrent deployment invalidates the probe. Avoid creating an orphan
    // final version when the probe is already stale. The final deployment path
    // checks this state again immediately before it stages the uploaded version.
    assertDeploymentStateUnchanged(
      root,
      wranglerOptions,
      stagedProbeDeployment,
      "Two-stage CDN warming stopped because Worker deployment traffic or deployment identity changed while cacheability was being probed. No final version was promoted.",
    );
    const finalConfig = writeCacheabilityManifestArtifact(
      root,
      options.config,
      probe.manifest,
      options.deploymentTool,
      options.outDir,
    );
    const finalUpload = runVersionUpload(root, {
      ...options,
      config: options.deploymentTool === "cf" ? options.config : finalConfig,
    });
    prepared = {
      optionalWarmTargetKeys: new Set(probe.speculativeTargets.map(cdnWarmTargetKey)),
      prerenderSecret,
      plan: selectedFinalPlan,
      upload: finalUpload,
    };
  } catch (error) {
    throw withStagedProbeVersionCleanupNote(error);
  }

  return deployUploadedVersionWithCdnWarmup(root, prepared.plan.paths, {
    ...options,
    deploymentId: prepared.plan.deploymentId,
    expectedBuildId: prepared.plan.buildIdentity,
    expectedRscBuildId: prepared.plan.rscBuildId,
    expectedDeploymentState: stagedProbeDeployment,
    loadingShellPaths: prepared.plan.loadingShellPaths,
    optionalWarmTargetKeys: prepared.optionalWarmTargetKeys,
    pagesDataPaths: prepared.plan.pagesDataPaths,
    prerenderSecret: prepared.prerenderSecret,
    routeHandlerPaths: prepared.plan.routeHandlerPaths,
    routePatterns: prepared.plan.routePatterns,
    rscPaths: prepared.plan.rscPaths,
    uploadedVersion: prepared.upload,
  });
}

export function resolveCdnWarmupTargetUrl(root: string, deployedUrl: string | null): string | null;
export function resolveCdnWarmupTargetUrl(
  root: string,
  deployedUrl: string | null,
  options: Pick<DeployOptions, "preview" | "env" | "config" | "warmCdnTarget">,
): string | null;
export function resolveCdnWarmupTargetUrl(
  _root: string,
  deployedUrl: string | null,
  options?: Pick<DeployOptions, "preview" | "env" | "config" | "warmCdnTarget">,
): string | null {
  return options?.warmCdnTarget ?? deployedUrl;
}

export function getZeroPercentStagingTraffic(
  deployment: WranglerDeploymentStatus | null,
  versionId: string,
): WranglerVersionTraffic[] | null {
  const current = deployment?.versions ?? [];
  const serving = current.filter((version) => version.percentage > 0);
  if (serving.length !== 1 || serving[0].percentage !== 100) {
    return null;
  }
  if (serving[0].versionId === versionId) {
    return null;
  }
  return [serving[0], { versionId, percentage: 0 }];
}

function getWranglerTargetEnv(options: Pick<DeployOptions, "preview" | "env">): string | undefined {
  return options.env || (options.preview ? "preview" : undefined);
}

type ParsedWranglerConfig = NonNullable<ReturnType<typeof parseWranglerConfig>>;

export function resolveDeploymentControlPlaneOptions(
  options: DeploymentControlPlaneOptions,
  upload: Pick<WranglerVersionUploadResult, "workerName">,
): DeploymentControlPlaneOptions {
  if (options.deploymentTool !== "cf") return options;

  const name = upload.workerName ?? options.name;
  if (!name) {
    throw new Error("Could not detect the uploaded Worker name needed for staged CDN warming.");
  }

  return { ...options, name };
}

export function resolveWorkerNameForVersionOverride(
  config: ParsedWranglerConfig | null,
  options: Pick<DeployOptions, "preview" | "env" | "name">,
): string | undefined {
  if (options.name) {
    return options.name;
  }

  const env = getWranglerTargetEnv(options);
  if (!env) {
    return config?.name;
  }

  if (config?.legacyEnv === false) {
    return config.name;
  }

  return config?.env?.[env]?.name ?? (config?.name ? `${config.name}-${env}` : undefined);
}

function quoteStructuredHeaderString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function buildVersionOverrideHeaders(
  workerName: string | undefined,
  versionId: string,
): HeadersInit | undefined {
  if (!workerName) return undefined;
  return {
    "Cloudflare-Workers-Version-Overrides": `${workerName}=${quoteStructuredHeaderString(versionId)}`,
    [VINEXT_EXPECTED_WORKER_VERSION_HEADER]: versionId,
  };
}

function withStagedVersionCleanupNote(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new StagedWarmupError(`${message} ${getStagedVersionCleanupNote()}`, {
    cause: error,
  });
}

function withStagedProbeVersionCleanupNote(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new StagedWarmupError(
    `${message} The probe version may remain staged at 0% with the previous version still serving 100% traffic; ` +
      "production Worker triggers/routes were not changed.",
    { cause: error },
  );
}

function getStagedVersionCleanupNote(): string {
  return (
    "The uploaded version may remain staged at 0% with the previous version still serving 100% traffic; " +
    "Worker triggers/routes may also have changed because trigger deployment runs before warming. " +
    "Rerun deploy to promote it or create a deployment with the desired version split."
  );
}

function withPromotedVersionTriggerNote(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(
    `${message} The uploaded version may already be promoted to 100%, but Worker triggers/routes may not be updated; ` +
      "rerun deploy or apply the Worker triggers after fixing the trigger error.",
    {
      cause: error,
    },
  );
}

function withPromotedVersionWarmupNote(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(
    `${message} The uploaded version is already promoted to 100% and its Worker triggers/routes were updated; ` +
      "rerun deploy to retry cache warming or create a deployment for the previous version.",
    { cause: error },
  );
}

// ─── Main Entry ──────────────────────────────────────────────────────────────

/** Worker Previews skip production-only steps, so reject options that would otherwise be ignored. */
function assertPreviewDeployOptions(options: DeployOptions): void {
  const unsupported = Object.entries({
    preview: options.preview,
    name: options.name !== undefined,
    config: options.config !== undefined,
    message: options.message !== undefined,
    tag: options.tag !== undefined,
    warmCdnCache: options.warmCdnCache,
    warmCdnTarget: options.warmCdnTarget !== undefined,
    warmCdnHeaders: options.warmCdnHeaders !== undefined,
    warmCdnCertify: options.warmCdnCertify,
    warmCdnPromote: options.warmCdnPromote === false,
    experimentalTPR: options.experimentalTPR,
    skewProtection: options.skewProtection,
  })
    .filter(([, isSet]) => isSet)
    .map(([option]) => option);
  if (unsupported.length > 0) {
    throw new Error(`Worker Preview deployments do not support: ${unsupported.join(", ")}.`);
  }
}

export async function deploy(options: DeployOptions): Promise<void> {
  const isPreview = options.target?.type === "preview";
  if (isPreview) assertPreviewDeployOptions(options);
  if (options.warmCdnTarget !== undefined && !options.warmCdnCache && !options.experimentalTPR) {
    throw new Error("--warm-cache-target requires --warm-cache or --traffic-aware-warm-cache.");
  }
  if (options.warmCdnHeaders !== undefined && !options.warmCdnCache && !options.experimentalTPR) {
    throw new Error("--warm-cache-header requires --warm-cache or --traffic-aware-warm-cache.");
  }
  const warmCdnTarget =
    options.warmCdnTarget === undefined ? undefined : validateCdnWarmTarget(options.warmCdnTarget);
  const deployEnv = options.env || (options.preview ? "preview" : undefined);
  if (deployEnv) validateWranglerEnvName(deployEnv);
  const root = path.resolve(options.root);
  const deploymentTool = resolveDeploymentTool(root);
  if (isPreview && deploymentTool !== "cf") {
    throw new Error("Worker Previews require a cloudflare.config.ts project and the cf CLI.");
  }
  if (deploymentTool === "cf" && options.name) {
    throw new Error(
      "--name is not supported for cloudflare.config.ts projects. Set `name` in cloudflare.config.ts instead.",
    );
  }
  if (deploymentTool === "cf" && options.config) {
    throw new Error(
      "--config is not supported for cloudflare.config.ts projects. cf always uses cloudflare.config.ts in the project root; select a mode with --env instead.",
    );
  }
  if (deploymentTool === "cf" && options.mode !== undefined) {
    throw new Error(
      "--mode is not supported for cloudflare.config.ts projects. Select the mode with --env instead.",
    );
  }
  // Staged warming and --no-promote upload with `versions upload`, never `wrangler deploy`.
  // Traffic-aware warming decides later and re-checks before falling back to `wrangler deploy`.
  const mayRunWranglerDeploy =
    deploymentTool === "wrangler" && !options.warmCdnCache && options.warmCdnPromote !== false;
  if (mayRunWranglerDeploy && !options.experimentalTPR) {
    assertWranglerDeployAnnotations(options, readWranglerVersion(root));
  }
  const versionAnnotations = isPreview ? {} : resolveVersionAnnotations(root, options);
  const viteMode = resolveViteBuildMode(deploymentTool, deployEnv, options.mode);
  // Undefined keeps Vite's default vite.config.* lookup in the root.
  const viteConfigFile = options.viteConfig ? path.resolve(root, options.viteConfig) : undefined;
  const wranglerFallbackEnv = deploymentTool === "cf" ? undefined : deployEnv;
  // Like `next build`, default NODE_ENV to production for the whole command.
  // Vite's config loading otherwise sets an unset NODE_ENV to development, so
  // next.config, its callbacks and config plugins would take their dev paths
  // (fumadocs-mdx starts a file watcher and the deploy never exits).
  if (!process.env.NODE_ENV) Reflect.set(process.env, "NODE_ENV", "production");
  loadDotenv({ root, mode: viteMode });
  // Read after loadDotenv so a .env file can hold the secret headers. Only a
  // deploy that warms reads it, so a CI-wide value cannot break other deploys.
  const warmCdnHeaders =
    options.warmCdnCache || options.experimentalTPR
      ? resolveWarmCacheRequestHeaders(
          process.env[VINEXT_WARM_CACHE_HEADERS_ENV],
          options.warmCdnHeaders,
        )
      : options.warmCdnHeaders;

  // The Preview flag must be present before Vite loads the configuration,
  // including the eager metadata pass, and while the multi-environment build runs.
  // Like `cf previews deploy`, Previews select only the Vite mode and leave CLOUDFLARE_ENV alone.
  const cloudflareEnv = isPreview ? undefined : deployEnv;
  const withBuildContext = <T>(fn: () => Promise<T>): Promise<T> =>
    withCloudflareEnv(cloudflareEnv, () => (isPreview ? withCloudflarePreviewBuild(fn) : fn()));

  console.log(
    isPreview ? "\n  vinext-cloudflare previews deploy\n" : "\n  vinext-cloudflare deploy\n",
  );

  // Step 1: Detect project structure
  const info = detectProject(root);

  if (!info.isAppRouter && !info.isPagesRouter) {
    console.error("  Error: No app/ or pages/ directory found.");
    console.error(
      "  vinext-cloudflare deploy requires a Next.js project with an app/ or pages/ directory",
    );
    console.error("  (also checks src/app/ and src/pages/).\n");
    process.exit(1);
  }

  if (options.name) {
    info.projectName = options.name;
  }

  console.log(`  Project: ${info.projectName}`);
  console.log(`  Router:  ${info.isAppRouter ? "App Router" : "Pages Router"}`);
  console.log(`  ISR:     ${info.hasISR ? "detected" : "none"}`);

  // Step 2: Validate init-owned dependencies and deployment scaffolding.
  if (viteConfigFile && !fs.existsSync(viteConfigFile)) {
    throw new Error(`Vite config file not found: ${viteConfigFile}`);
  }
  const hasViteConfig = Boolean(viteConfigFile) || info.hasViteConfig;
  // A static export ships no Worker script (#566), so the Cloudflare Vite
  // plugin, the cache adapter and the image optimizer are not needed. The
  // config file decides this early; an inline `vinext({ nextConfig })` can
  // only be read once the Vite config is loaded, and is re-checked there.
  const fileNextConfig = await withBuildContext(() =>
    loadNextConfig(info.root, PHASE_PRODUCTION_BUILD),
  );
  const exportsStatically = fileNextConfig?.output === "export";
  // cf deploys the Build Output the Cloudflare Vite plugin writes, so a
  // cf project's static export still needs the plugin to build it.
  const skipsCloudflarePlugin = exportsStatically && deploymentTool !== "cf";
  const missingScaffolding = [
    !hasViteConfig && "Vite config",
    !info.hasWranglerConfig && "Wrangler config",
  ].filter((value): value is string => Boolean(value));
  if (missingScaffolding.length > 0) {
    throw new Error(
      `Missing Cloudflare deployment setup: ${missingScaffolding.join(", ")}. Run \`vinext init --platform=cloudflare\` first.`,
    );
  }
  const missingDeps = getMissingDeps(info).filter(
    (dependency) => !(skipsCloudflarePlugin && dependency.name === "@cloudflare/vite-plugin"),
  );
  if (missingDeps.length > 0) {
    throw new Error(
      `Missing deployment dependencies: ${missingDeps.map((dependency) => dependency.name).join(", ")}. Run \`vinext init --platform=cloudflare\` first.`,
    );
  }
  if (deploymentTool === "cf" && !isCfCliInstalled(root)) {
    throw new Error(
      "Missing deployment dependencies: cf. Run `vinext init --platform=cloudflare` first.",
    );
  }

  // Fail if an existing Vite config is missing the Cloudflare plugin.
  // This is the most common cause of "could not resolve virtual:vinext-rsc-entry"
  // errors — `vinext init --platform=cloudflare` adds it via an AST update.
  const assertCloudflarePlugin = () => {
    if (hasViteConfig && !viteConfigHasCloudflarePlugin(root, viteConfigFile)) {
      throw new Error(
        formatMissingCloudflarePluginError({
          isAppRouter: info.isAppRouter,
          configFile: viteConfigFile,
          initUpdatesConfig: !viteConfigFile,
        }),
      );
    }
  };
  if (!skipsCloudflarePlugin) assertCloudflarePlugin();

  // Fail if the app uses ISR/caching but no cache adapter is configured. vinext
  // no longer scaffolds a KV cache handler into the Worker entry — the backend
  // must be declared via `vinext({ cache })` so deploys don't silently fall
  // back to the in-memory handler (which loses all cached data per isolate).
  //
  // For backwards compat, older apps that wired a cache backend imperatively in
  // their Worker entry (setCacheHandler / setDataCacheHandler / setCdnCacheAdapter)
  // are still considered configured and must not be blocked.
  if (
    !exportsStatically &&
    info.hasISR &&
    !viteConfigHasCacheAdapter(root, viteConfigFile) &&
    !workerEntryHasCacheHandler(root)
  ) {
    throw new Error(
      formatMissingCacheAdapterError({
        configFile: viteConfigFile,
        typedConfig: deploymentTool === "cf",
      }),
    );
  }

  if (!exportsStatically && !viteConfigHasImageAdapter(root, viteConfigFile)) {
    console.log();
    console.log(formatImageOptimizationHint(deploymentTool === "cf", viteConfigFile));
  }

  if (options.dryRun) {
    console.log("\n  Dry run complete. No build or deploy performed.\n");
    return;
  }

  // Like `cf previews deploy --prebuilt`, upload the existing Preview Build Output
  // without evaluating the current config or post-processing the output.
  if (isPreview && options.skipBuild) {
    console.log("\n  Skipping build (--skip-build)");
    printDeployUrl(
      "Preview URL",
      await runCfDeploy(root, { env: viteMode, target: options.target }),
    );
    return;
  }

  // This load is intentionally eager: inline `vinext({ nextConfig })` can decide
  // export/prerender behavior, so deploy cannot safely short-circuit before reading it.
  const viteConfigMetadata = await withBuildContext(() =>
    loadDeployViteConfigMetadata(info.root, viteMode, viteConfigFile),
  );
  const cdnAdapterConfig = resolveCdnAdapterConfig(viteConfigMetadata.cacheConfig);
  const nextConfig = await withBuildContext(async () => {
    const inlineNextConfig = viteConfigMetadata.nextConfig;
    const rawNextConfig = inlineNextConfig
      ? await resolveNextConfigInput(inlineNextConfig, PHASE_PRODUCTION_BUILD)
      : await loadNextConfig(info.root, PHASE_PRODUCTION_BUILD);
    return resolveNextConfig(rawNextConfig, info.root);
  });
  // An inline nextConfig replaces the file's: if it turns the static export
  // off, the guards skipped above apply after all.
  if (skipsCloudflarePlugin && nextConfig.output !== "export") assertCloudflarePlugin();

  const shouldLoadVinextPrerenderConfig = !options.prerenderAll && nextConfig.output !== "export";
  const vinextPrerenderConfig = shouldLoadVinextPrerenderConfig
    ? viteConfigMetadata.prerenderConfig
    : null;
  const prerenderDecision = resolveVinextPrerenderDecision({
    prerenderAllFlag: options.prerenderAll,
    vinextPrerenderConfig,
    nextOutput: nextConfig.output,
  });
  const shouldPrerenderLocally = Boolean(
    prerenderDecision &&
    (nextConfig.output === "export" ||
      hasCacheAdapterPrerenderOutput(viteConfigMetadata.cacheConfig)),
  );
  const hasStrictResponseVary = hasVerbatimResponseVary(viteConfigMetadata.cacheConfig);
  const warmupStatusSource = cacheWarmupStatusSource(viteConfigMetadata.cacheConfig);
  const hasStagedRequestRouting =
    hasUncachedRequestRouting(viteConfigMetadata.cacheConfig) ||
    warmupStatusSource === "data-cache";
  const hasBuildIdentityHeader = hasBuildIdentityResponseHeader(viteConfigMetadata.cacheConfig);
  const hasCanonicalRscWarmup = supportsCanonicalRscWarmup(viteConfigMetadata.cacheConfig);
  const needsCacheabilityProbeManifest = projectRequiresRouteCacheabilityProbeManifest(
    info,
    viteConfigMetadata.cacheConfig,
  );
  const shouldEmitPrerenderPathManifest = !options.skipBuild && shouldPrerenderLocally;
  if (prerenderDecision && !shouldPrerenderLocally) {
    const trigger =
      prerenderDecision.reason === "flag" ? "--prerender-all" : "vinext prerender config";
    const replacement = isPreview
      ? "Preview deployments render these routes on request."
      : options.warmCdnCache
        ? "Routes will be rendered and warmed through the staged Worker instead."
        : "Use --warm-cache to render and warm routes through the deployed Worker instead.";
    console.warn(`\n  Warning: ${trigger} is ignored by Cloudflare deploy. ${replacement}`);
  }
  // Step 5: Build
  if (!options.skipBuild) {
    const outDir = await withBuildContext(() =>
      runBuild(info, cloudflareEnv, viteMode, viteConfigFile),
    );
    // A plugin's config hook may set `build.outDir`, which the config file
    // alone does not show.
    viteConfigMetadata.routeRootConfig = { ...viteConfigMetadata.routeRootConfig, outDir };
  } else {
    console.log("\n  Skipping build (--skip-build)");
  }
  const prerenderOutputDirs = resolvePrerenderOutputDirs(
    info.root,
    deploymentTool,
    viteConfigMetadata.routeRootConfig,
  );

  const prerenderHoldsPages = localPrerenderHoldsPages({
    cacheConfig: viteConfigMetadata.cacheConfig,
    nextOutput: nextConfig.output,
    shouldPrerenderLocally,
  });
  const canWarmTpr = options.experimentalTPR && !prerenderHoldsPages && hasBuildIdentityHeader;
  if (options.experimentalTPR && prerenderHoldsPages) {
    console.log("  TPR: Skipping route selection (all-route prerendering configured)");
  } else if (options.experimentalTPR && !hasBuildIdentityHeader) {
    console.log(
      workerEntryHasCacheHandler(root)
        ? "  TPR: Skipping pre-warm (legacy imperative cache handlers must migrate to declarative vinext({ cache }) for standard warming)"
        : "  TPR: Skipping pre-warm (configured cache does not expose build identity)",
    );
  }
  const tpr = canWarmTpr
    ? await resolveTPRRoutes({
        root,
        config: options.config,
        env: wranglerFallbackEnv,
        hostname: warmCdnTarget ? new URL(warmCdnTarget).hostname : undefined,
        typedConfig: deploymentTool === "cf",
        window: Math.max(1, options.tprWindow ?? 24),
        assetsDir: path.resolve(
          info.root,
          prerenderOutputDirs?.clientOutDir ??
            path.join(prerenderOutputDirs?.outDir ?? "dist", "client"),
        ),
        basePath: nextConfig.basePath,
      })
    : null;
  if (tpr?.skipped) console.log(`  TPR: Skipped (${tpr.skipped})`);
  const tprRoutes = tpr?.routes ?? [];
  const tprMetadataCandidates = tpr?.metadataCandidates ?? [];
  // Skew protection: the version this deploy uploads carries which Worker
  // version serves each recent deploymentId. OpenNext passes it with
  // `--var CF_DEPLOYMENT_MAPPING:...` (src/cli/commands/deploy.ts and
  // upload.ts); cf uploads the Build Output config, so it goes in there.
  let skewProtectionVars: Record<string, string> | undefined;
  if (options.skewProtection && nextConfig.output === "export") {
    console.warn(
      "\n  Warning: --skew-protection is ignored for a static export: no Worker serves its requests.",
    );
  } else if (options.skewProtection) {
    const value = await prepareSkewProtection(root, deploymentTool, nextConfig.deploymentId, {
      ...options,
      env: deployEnv,
    });
    if (deploymentTool === "cf") writeBuildOutputSkewProtectionVar(root, value);
    else skewProtectionVars = { [VINEXT_SKEW_PROTECTION_VAR]: value };
  }
  const wranglerOptions = {
    env: deploymentTool === "cf" ? viteMode : deployEnv,
    name: deploymentTool === "cf" ? readBuildOutputWorkerName(root) : options.name,
    config: options.config,
    verbose: options.verbose,
    deploymentTool,
    vars: skewProtectionVars,
    ...versionAnnotations,
  };
  let shouldWarmTpr = tprRoutes.length + tprMetadataCandidates.length > 0;
  if (shouldWarmTpr && !options.warmCdnCache) {
    try {
      const deployment = runDeploymentStatus(root, wranglerOptions);
      shouldWarmTpr = getZeroPercentStagingTraffic(deployment, "tpr-preflight") !== null;
    } catch {
      shouldWarmTpr = false;
    }
    if (!shouldWarmTpr) {
      console.log("  TPR: Skipping pre-warm (current deployment cannot be staged safely)");
    }
  }
  const shouldWarmCdnCache = options.warmCdnCache || shouldWarmTpr;
  if (options.warmCdnCertify && !shouldWarmCdnCache) {
    throw new Error("Cannot certify traffic-aware warming because pre-warming was skipped.");
  }
  const shouldSelectTpr = shouldWarmTpr && !options.warmCdnCache;
  const candidatePathsOnly = shouldSelectTpr && !needsCacheabilityProbeManifest;
  if (shouldWarmCdnCache && cdnAdapterConfig) {
    if (deploymentTool === "cf") {
      const configPath = resolveBuildOutputDefaultWorkerConfigPath(root);
      const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
        env?: Record<string, { type?: string }>;
      };
      const binding = cdnAdapterConfig.versionMetadataBinding;
      if (config.env?.[binding]?.type !== "version-metadata") {
        throw new Error(
          `[vinext] Cloudflare CDN warmup requires version metadata binding ${JSON.stringify(binding)} in the generated Build Output Worker config ${configPath}.`,
        );
      }
    } else {
      const wrangler = await loadProjectWranglerApi(info.root);
      const previousCwd = process.cwd();
      try {
        // Wrangler resolves its generated deploy redirect relative to cwd.
        process.chdir(info.root);
        const config = wrangler.unstable_readConfig(
          { config: options.config, env: wranglerFallbackEnv },
          {
            hideWarnings: true,
            preserveOriginalMain: true,
            useRedirectIfAvailable: true,
          },
        );
        assertCdnVersionMetadataConfig({
          binding: cdnAdapterConfig.versionMetadataBinding,
          configuredBinding: config.version_metadata?.binding,
          configPath: config.configPath,
        });
      } finally {
        process.chdir(previousCwd);
      }
    }
  }

  if (shouldEmitPrerenderPathManifest) {
    await emitPrerenderPathManifest({
      root: info.root,
      nextConfig,
      buildIdentity: hasBuildIdentityHeader ? "response-header" : undefined,
      requestRouting: hasStagedRequestRouting ? "uncached-stage" : undefined,
      responseVary: hasStrictResponseVary ? "verbatim" : undefined,
      isResponsePolicyHeader: (name) =>
        isConfiguredCdnResponsePolicyHeader(viteConfigMetadata.cacheConfig, name),
      routeRootConfig: prerenderOutputDirs,
    });
  }

  // Step 6a: static exports and adapters that package prerender output still
  // require local artifacts. Other Worker deployments render during cache warming.
  let prerenderResult: Awaited<ReturnType<typeof runPrerender>> | undefined = undefined;
  if (shouldPrerenderLocally && prerenderDecision) {
    console.log(`\n  ${formatVinextPrerenderLabel(prerenderDecision)}`);
    if (nextConfig.enablePrerenderSourceMaps) {
      process.setSourceMapsEnabled(true);
      Error.stackTraceLimit = Math.max(Error.stackTraceLimit, 50);
    }
    prerenderResult = await runPrerender({
      root: info.root,
      concurrency: options.prerenderConcurrency ?? viteConfigMetadata.prerenderConfig?.concurrency,
      nextConfig,
      routeRootConfig: prerenderOutputDirs,
    });
    if (nextConfig.output !== "export") {
      await finalizeCacheAdapterPrerenderOutput(viteConfigMetadata.cacheConfig, info.root, {
        clientOutDir: prerenderOutputDirs?.clientOutDir,
        outDir: prerenderOutputDirs?.outDir,
      });
      await uploadPrerenderedKvEntries(
        root,
        path.join(path.resolve(info.root, prerenderOutputDirs?.outDir ?? "dist"), "server"),
        {
          config: wranglerOptions.config,
          env: deploymentTool === "cf" ? undefined : wranglerOptions.env,
        },
      );
    }
  }

  if (!options.skipBuild) {
    await printBuildReport({
      root: info.root,
      pageExtensions: nextConfig.pageExtensions,
      prerenderResult: prerenderResult ?? undefined,
    });
    console.log("\n  Build complete.\n");
  }

  // Step 7a: a static export has no Worker to run (#566). Deploy the exported
  // directory with an assets-only config derived from the project's own: the
  // cf Build Output's default Worker becomes an assets-only Worker, and
  // Wrangler gets a generated assets-only config.
  if (
    nextConfig.output === "export" &&
    deploymentTool === "cf" &&
    convertBuildOutputWorkerToStaticExport(resolveBuildOutputDefaultWorkerDir(root))
  ) {
    if (options.warmCdnCache) {
      console.log("  Skipping cache warming: a static export is served as static assets.");
    }
    console.log(
      "\n  Static export: deploying the exported files as static assets (assets-only Build Output Worker).",
    );
    if (options.warmCdnPromote === false) {
      const upload = runCfVersionUpload(root, wranglerOptions);
      printDeployUrl("Version URL", upload.previewUrl ?? "(Preview URL not detected in cf output)");
    } else {
      printDeployUrl(
        "Deployed to",
        await runCfDeploy(root, { ...wranglerOptions, target: options.target }),
      );
    }
    return;
  }
  if (nextConfig.output === "export" && deploymentTool === "wrangler") {
    const wranglerApi = await loadProjectWranglerApi(root).catch(() => null);
    const staticExportConfig = writeStaticExportWranglerConfig({
      root,
      configPath: options.config,
      readToml: wranglerApi?.experimental_readRawConfig
        ? (configPath) => wranglerApi.experimental_readRawConfig!({ config: configPath }).rawConfig
        : undefined,
      exportDir: path.resolve(
        info.root,
        prerenderOutputDirs?.clientOutDir ??
          path.join(prerenderOutputDirs?.outDir ?? "dist", "client"),
      ),
    });
    if (staticExportConfig) {
      if (options.warmCdnCache) {
        console.log("  Skipping cache warming: a static export is served as static assets.");
      }
      console.log(
        `\n  Static export: deploying the exported files as static assets (${path.relative(root, staticExportConfig)}).`,
      );
      assertWranglerDeployAnnotations(options, readWranglerVersion(root));
      const url = await runWranglerDeploy(root, {
        ...wranglerOptions,
        config: staticExportConfig,
        promote: options.warmCdnPromote,
      });
      printDeployUrl(options.warmCdnPromote === false ? "Version URL" : "Deployed to", url);
      return;
    }
    console.warn(
      "\n  Warning: could not read the Wrangler config for an assets-only static export deploy" +
        " (a TOML config needs a Wrangler with `experimental_readRawConfig`);" +
        " deploying the project's Wrangler config as it is.",
    );
  }

  // Step 7: Deploy the entry Worker via the selected CLI.
  let url: string | undefined;
  // A Response Store data cache's prerendered fallback shells, seeded into
  // the version this deploy uploads.
  const seedUploadedVersion =
    shouldPrerenderLocally && prerenderDecision && nextConfig.output !== "export"
      ? createResponseStoreSeeder(
          root,
          path.join(path.resolve(info.root, prerenderOutputDirs?.outDir ?? "dist"), "server"),
        )
      : undefined;

  if (shouldWarmCdnCache) {
    try {
      url = await deployWithCdnWarmup(root, [], {
        ...wranglerOptions,
        allowEmptyWarmPlan:
          tprRoutes.length + tprMetadataCandidates.length > 0 && !options.warmCdnCache,
        outDir: viteConfigMetadata.routeRootConfig?.outDir,
        cacheabilityProbe: needsCacheabilityProbeManifest,
        discoverWarmPlan: async ({ headers, targetUrl }) => {
          const discovery = await discoverPrerenderPathManifest({
            root: info.root,
            candidatePaths: tprRoutes.map(({ path }) => path),
            candidatePathsOnly,
            nextConfig,
            buildIdentity: hasBuildIdentityHeader ? "response-header" : undefined,
            includeCanonicalRsc: hasCanonicalRscWarmup,
            requestRouting: hasStagedRequestRouting ? "uncached-stage" : undefined,
            responseVary: hasStrictResponseVary ? "verbatim" : undefined,
            isResponsePolicyHeader: (name) =>
              isConfiguredCdnResponsePolicyHeader(viteConfigMetadata.cacheConfig, name),
            routeRootConfig: viteConfigMetadata.routeRootConfig,
            pathDiscoveryTarget: {
              baseUrl: targetUrl,
              headers,
              phaseTimeoutMs:
                options.warmCdnDiscoveryTimeout ?? DEFAULT_REMOTE_PATH_DISCOVERY_PHASE_TIMEOUT_MS,
              retries: options.warmCdnDiscoveryRetries,
              retryDelayMs: DEFAULT_REMOTE_PATH_DISCOVERY_RETRY_DELAY_MS,
            },
          });
          if (!discovery) return { loadingShellPaths: [], paths: [], rscPaths: [] };
          return createPrerenderWarmPlan(root, discovery, {
            includeCanonicalRsc: hasCanonicalRscWarmup,
            serverDir: path.resolve(
              info.root,
              viteConfigMetadata.routeRootConfig?.outDir ?? "dist",
              "server",
            ),
            strict: options.warmCdnCertify === true || !options.dangerouslyPromoteOnCdnWarmError,
          });
        },
        selectWarmPlan: shouldSelectTpr
          ? (plan) =>
              selectTPRWarmPlan(
                plan,
                tprRoutes,
                Math.max(1, Math.min(100, options.tprCoverage ?? 90)),
                Math.max(1, options.tprLimit ?? 1000),
                tprMetadataCandidates,
              )
          : undefined,
        seedUploadedVersion,
        statusSource: warmupStatusSource,
        warmCdnConcurrency: options.warmCdnConcurrency,
        warmCdnTarget: warmCdnTarget ?? tpr?.targetUrl,
        warmCdnHeaders,
        warmCdnTimeout: options.warmCdnTimeout,
        warmCdnRetries: options.warmCdnRetries,
        warmCdnDiscoveryTimeout: options.warmCdnDiscoveryTimeout,
        warmCdnDiscoveryRetries: options.warmCdnDiscoveryRetries,
        warmCdnProbeTimeout: options.warmCdnProbeTimeout,
        warmCdnProbeRetries: options.warmCdnProbeRetries,
        warmCdnCertify: options.warmCdnCertify,
        warmCdnReadinessTimeout: options.warmCdnReadinessTimeout,
        warmCdnReadinessRetries: options.warmCdnReadinessRetries,
        warmCdnReadinessProbes: options.warmCdnReadinessProbes,
        warmCdnReadinessProbeDelay: options.warmCdnReadinessProbeDelay,
        dangerouslyPromoteOnCdnWarmError: options.dangerouslyPromoteOnCdnWarmError,
        warmCdnPromote: options.warmCdnPromote,
        warmCdnPromotionDelay: options.warmCdnPromotionDelay,
      });
    } catch (error) {
      if (
        options.warmCdnCache ||
        options.warmCdnCertify ||
        (options.warmCdnPromote === false && error instanceof StagedWarmupError)
      ) {
        throw error;
      }
      console.log(
        `  TPR: Skipping pre-warm (${formatUnknownError(error)}). Continuing with deploy.`,
      );
    }
  }
  if (url === undefined) {
    if (deploymentTool === "cf" && options.warmCdnPromote === false) {
      const upload = runCfVersionUpload(root, wranglerOptions);
      url = upload.previewUrl ?? "(Preview URL not detected in cf output)";
    } else if (deploymentTool === "cf") {
      url = await runCfDeploy(root, { ...wranglerOptions, target: options.target });
    } else {
      if (mayRunWranglerDeploy) {
        assertWranglerDeployAnnotations(options, readWranglerVersion(root));
      }
      url = await runWranglerDeploy(root, {
        ...wranglerOptions,
        promote: options.warmCdnPromote,
      });
    }
    if (seedUploadedVersion) {
      // Without a staged version, the seed reaches the new version once it
      // serves the production URL. A version uploaded without traffic, or a
      // preview, has no URL that reaches it: seed it with --warm-cache, which
      // stages it.
      const seedTargetUrl = warmCdnTarget ?? (url.startsWith("https://") ? url : undefined);
      if (isPreview || options.warmCdnPromote === false || !seedTargetUrl) {
        console.log(
          "\n  Skipping the Response Store fallback shell seed: no production URL reaches the uploaded version. They render on their first request; deploy with --warm-cache to seed the staged version.",
        );
      } else {
        await seedUploadedVersion({
          targetUrl: seedTargetUrl,
          headers: withWarmCacheRequestHeaders(warmCdnHeaders),
        });
      }
    }
  }

  printDeployUrl(
    isPreview ? "Preview URL" : options.warmCdnPromote === false ? "Version URL" : "Deployed to",
    url,
  );
}

function printDeployUrl(label: string, url: string): void {
  console.log("\n  ─────────────────────────────────────────");
  console.log(`  ${label}: ${url}`);
  console.log("  ─────────────────────────────────────────\n");
}
