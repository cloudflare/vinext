/**
 * Unknown-key check for the user's next.config, ported from Next.js's
 * `validateConfigSchema` (packages/next/src/server/config.ts), which parses the
 * config against the zod schema in packages/next/src/server/config-schema.ts.
 *
 * Only the `unrecognized_keys` issues of the schema's `z.strictObject`s are
 * ported: the top level and the strict objects reached without a union. The
 * key lists below follow canary's schema, in its order, so issues come out in
 * the order zod reports them (a strict object's nested issues first, then its
 * own unrecognized keys).
 */
type StrictObjectSchema = {
  keys: readonly string[];
  /** Strict objects nested under a key, as the value itself, array items or record values. */
  nested?: Readonly<Record<string, NestedSchema>>;
};

type NestedSchema = {
  kind: "object" | "array" | "record";
  schema: StrictObjectSchema;
};

const EXPERIMENTAL_SCHEMA: StrictObjectSchema = {
  keys: [
    "agentUpgrade",
    "agentFeedback",
    "turbopackAdditionalRoots",
    "turbopackDetectGlobalVirtualStore",
    "outputHashSalt",
    "useSkewCookie",
    "after",
    "appNavFailHandling",
    "parallelRouteMetadata",
    "coldCacheBadge",
    "preloadEntriesOnStart",
    "allowedRevalidateHeaderKeys",
    "staleTimes",
    "cacheLife",
    "cacheHandlers",
    "clientRouterFilter",
    "clientRouterFilterRedirects",
    "clientRouterFilterAllowedRate",
    "cpus",
    "memoryBasedWorkersCount",
    "craCompat",
    "caseSensitiveRoutes",
    "clientParamParsingOrigins",
    "dynamicOnHover",
    "reactBrowserBailout",
    "useOffline",
    "optimisticRouting",
    "concurrentRouterQueue",
    "instrumentationClientRouterTransitionEvents",
    "varyParams",
    "prefetchInlining",
    "devMemoryThresholdRestart",
    "disableOptimizedLoading",
    "disablePostcssPresetEnv",
    "cacheComponents",
    "inlineCss",
    "esmExternals",
    "serverActions",
    "maxPostponedStateSize",
    "disableResumeDataCacheCompression",
    "extensionAlias",
    "externalDir",
    "externalMiddlewareRewritesResolve",
    "externalProxyRewritesResolve",
    "exposeTestingApiInProductionBuild",
    "requestInsights",
    "fallbackNodePolyfills",
    "fetchCacheKeyPrefix",
    "forceSwcTransforms",
    "fullySpecified",
    "gzipSize",
    "imgOptConcurrency",
    "imgOptOperationCache",
    "imgOptTimeoutInSeconds",
    "imgOptMaxInputPixels",
    "imgOptSequentialRead",
    "imgOptMozjpeg",
    "imgOptSafeMode",
    "isrFlushToDisk",
    "largePageDataBytes",
    "linkNoTouchStart",
    "manualClientBasePath",
    "middlewarePrefetch",
    "proxyPrefetch",
    "middlewareClientMaxBodySize",
    "proxyClientMaxBodySize",
    "multiZoneDraftMode",
    "cssChunking",
    "nextScriptWorkers",
    "optimizeCss",
    "optimisticClientCache",
    "parallelServerCompiles",
    "parallelServerBuildTraces",
    "ppr",
    "taint",
    "blockingSSR",
    "externalBrowserRuntime",
    "prerenderEarlyExit",
    "proxyTimeout",
    "rootParams",
    "mcpServer",
    "exposeRuntimeErrorsToHMR",
    "removeUncaughtErrorAndRejectionListeners",
    "validateRSCRequestHeaders",
    "scrollRestoration",
    "sri",
    "swcPlugins",
    "swcEnvOptions",
    "swcTraceProfiling",
    "urlImports",
    "workerThreads",
    "webVitalsAttribution",
    "mdxRs",
    "transitionIndicator",
    "gestureTransition",
    "hydrationChangeEvent",
    "prepareNavigation",
    "typedRoutes",
    "webpackBuildWorker",
    "webpackMemoryOptimizations",
    "turbopackMemoryEviction",
    "turbopackGc",
    "turbopackPluginRuntimeStrategy",
    "turbopackMinify",
    "goRoutes",
    "turbopackFileSystemCacheForDev",
    "turbopackFileSystemCacheForBuild",
    "turbopackSeedCacheFromWorktree",
    "turbopackStaleOutputMaxAge",
    "turbopackSourceMaps",
    "turbopackInputSourceMaps",
    "turbopackFileTracingForDev",
    "turbopackModuleFragments",
    "turbopackRemoveUnusedImports",
    "turbopackRemoveUnusedExports",
    "turbopackScopeHoisting",
    "turbopackSharedRuntime",
    "turbopackChunking",
    "turbopackWorkerAssetPrefix",
    "turbopackClientSideNestedAsyncChunking",
    "turbopackServerSideNestedAsyncChunking",
    "turbopackLazyDynamicImports",
    "turbopackLazyDynamicImportsSSR",
    "turbopackImportTypeBytes",
    "turbopackUseBuiltinBabel",
    "turbopackUseBuiltinSass",
    "turbopackLocalPostcssConfig",
    "turbopackModuleIds",
    "turbopackInferModuleSideEffects",
    "turbopackCjsTreeShaking",
    "turbopackMangleExportNames",
    "turbopackMangleViaMaterializedNamespaceObject",
    "turbopackCjsScopeHoisting",
    "turbopackCrossModuleConstants",
    "turbopackServerFastRefresh",
    "optimizePackageImports",
    "optimizeServerReact",
    "strictRouteTypes",
    "useTypeScriptCli",
    "clientTraceMetadata",
    "serverMinification",
    "serverSourceMaps",
    "useWasmBinary",
    "useLightningcss",
    "lightningCssFeatures",
    "testProxy",
    "defaultTestRunner",
    "allowDevelopmentBuild",
    "reactDebugChannel",
    "instantInsights",
    "devValidationWorker",
    "staticGenerationRetryCount",
    "staticGenerationMaxConcurrency",
    "staticGenerationMinPagesPerWorker",
    "staticGenerationAdaptive",
    "typedEnv",
    "serverComponentsHmrCache",
    "serverComponentsHmrCancellation",
    "sequentialTaskScheduling",
    "authInterrupts",
    "useCache",
    "durableUseCacheEntries",
    "useCacheStaticRootParamTracking",
    "useCacheTimeout",
    "slowModuleDetection",
    "globalNotFound",
    "explicitParallelRouteChildren",
    "strictRouteMatching",
    "turbopackRustReactCompiler",
    "browserDebugInfoInTerminal",
    "hideLogsAfterAbort",
    "runtimeServerDeploymentId",
    "supportsImmutableAssets",
    "deferredEntries",
    "onBeforeDeferredEntries",
    "reportSystemEnvInlining",
  ],
  nested: {
    turbopackAdditionalRoots: {
      kind: "record",
      schema: { keys: ["path", "ignoreIfMissing"] },
    },
  },
};

const I18N_SCHEMA: StrictObjectSchema = {
  keys: ["defaultLocale", "domains", "localeDetection", "locales"],
  nested: {
    domains: {
      kind: "array",
      schema: { keys: ["defaultLocale", "domain", "http", "locales"] },
    },
  },
};

// `images` is a strict object too, but Next.js exits the build on any issue
// under it (normalizeNextConfigZodErrors), so it never reaches the warning.
const NEXT_CONFIG_SCHEMA: StrictObjectSchema = {
  keys: [
    "adapterPath",
    "agentRules",
    "allowedDevOrigins",
    "assetPrefix",
    "basePath",
    "bundlePagesRouterDependencies",
    "cacheComponents",
    "cacheHandler",
    "cacheHandlers",
    "cacheLife",
    "cacheMaxMemorySize",
    "cleanDistDir",
    "compiler",
    "compress",
    "configOrigin",
    "crossOrigin",
    "deprecated",
    "deploymentId",
    "supportsImmutableAssets",
    "outputHashSalt",
    "devIndicators",
    "distDir",
    "env",
    "enablePrerenderSourceMaps",
    "excludeDefaultMomentLocales",
    "experimental",
    "exportPathMap",
    "generateBuildId",
    "generateEtags",
    "headers",
    "htmlLimitedBots",
    "httpAgentOptions",
    "i18n",
    "images",
    "logging",
    "modularizeImports",
    "onDemandEntries",
    "output",
    "outputFileTracingRoot",
    "outputFileTracingExcludes",
    "outputFileTracingIncludes",
    "pageExtensions",
    "instrumentationClientInject",
    "instrumentationInject",
    "partialPrefetching",
    "poweredByHeader",
    "productionBrowserSourceMaps",
    "reactCompiler",
    "reactProductionProfiling",
    "reactStrictMode",
    "reactMaxHeadersLength",
    "redirects",
    "rewrites",
    "sassOptions",
    "serverExternalPackages",
    "skipMiddlewareUrlNormalize",
    "skipProxyUrlNormalize",
    "skipTrailingSlashRedirect",
    "staticPageGenerationTimeout",
    "expireTime",
    "target",
    "trailingSlash",
    "transpilePackages",
    "turbopack",
    "typescript",
    "typedRoutes",
    "useFileSystemPublicRoutes",
    "webpack",
    "watchOptions",
  ],
  nested: {
    compiler: {
      kind: "object",
      schema: {
        keys: [
          "emotion",
          "reactRemoveProperties",
          "relay",
          "removeConsole",
          "styledComponents",
          "styledJsx",
          "define",
          "defineServer",
          "runAfterProductionCompile",
        ],
      },
    },
    deprecated: { kind: "object", schema: { keys: ["looseRouteMatching"] } },
    experimental: { kind: "object", schema: EXPERIMENTAL_SCHEMA },
    httpAgentOptions: { kind: "object", schema: { keys: ["keepAlive"] } },
    i18n: { kind: "object", schema: I18N_SCHEMA },
    onDemandEntries: {
      kind: "object",
      schema: { keys: ["maxInactiveAge", "pagesBufferLength"] },
    },
    turbopack: {
      kind: "object",
      schema: {
        keys: [
          "rules",
          "resolveAlias",
          "resolveExtensions",
          "root",
          "debugIds",
          "chunkLoadingGlobal",
          "ignoreIssue",
        ],
      },
    },
    typescript: { kind: "object", schema: { keys: ["ignoreBuildErrors", "tsconfigPath"] } },
    watchOptions: { kind: "object", schema: { keys: ["pollIntervalMs"] } },
  },
};

type ConfigPath = ReadonlyArray<string | number>;

type UnrecognizedKeysIssue = {
  path: ConfigPath;
  keys: string[];
};

function collectUnrecognizedKeys(
  value: Record<string, unknown>,
  schema: StrictObjectSchema,
  configPath: ConfigPath,
  issues: UnrecognizedKeysIssue[],
): void {
  for (const key of schema.keys) {
    const nested = schema.nested?.[key];
    const child = value[key];
    if (!nested) continue;
    if (nested.kind === "object") {
      if (isZodObject(child)) {
        collectUnrecognizedKeys(child, nested.schema, [...configPath, key], issues);
      }
    } else if (nested.kind === "array") {
      if (Array.isArray(child)) {
        child.forEach((item: unknown, index) => {
          if (isZodObject(item)) {
            collectUnrecognizedKeys(item, nested.schema, [...configPath, key, index], issues);
          }
        });
      }
    } else if (isZodObject(child)) {
      for (const recordKey of enumerableKeys(child)) {
        const item = child[recordKey];
        if (isZodObject(item)) {
          collectUnrecognizedKeys(item, nested.schema, [...configPath, key, recordKey], issues);
        }
      }
    }
  }
  const known = new Set(schema.keys);
  const unrecognized = enumerableKeys(value).filter((key) => !known.has(key));
  if (unrecognized.length > 0) issues.push({ path: configPath, keys: unrecognized });
}

/**
 * Whether zod parses the value as an object (`getParsedType` in zod v3), so a
 * strict object or record schema checks its keys. Class instances and RegExps
 * count; arrays, promises, Maps, Sets and Dates don't, and get a type issue
 * instead, which this check doesn't port.
 */
function isZodObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const thenable = value as { then?: unknown; catch?: unknown };
  if (typeof thenable.then === "function" && typeof thenable.catch === "function") return false;
  return !(value instanceof Map || value instanceof Set || value instanceof Date);
}

/**
 * zod's object and record parsers read keys with `for...in`, so inherited
 * enumerable keys count too (Next.js's cloneObject keeps a non-plain object's
 * prototype as is).
 */
function enumerableKeys(value: Record<string, unknown>): string[] {
  const keys: string[] = [];
  // oxlint-disable-next-line guard-for-in -- inherited keys are wanted, as in zod.
  for (const key in value) keys.push(key);
  return keys;
}

/** Port of `processZodErrorMessage`'s path formatting (packages/next/src/shared/lib/zod.ts). */
function formatIssuePath(configPath: ConfigPath): string {
  if (configPath.length === 0) return "";
  if (configPath.length === 1) {
    const identifier = configPath[0];
    return typeof identifier === "number" ? `index ${identifier}` : `"${identifier}"`;
  }
  const joined = configPath.reduce<string>((acc, cur) => {
    if (typeof cur === "number") return `${acc}[${cur}]`;
    if (cur.includes('"')) return `${acc}["${cur.replaceAll('"', '\\"')}"]`;
    return acc + (acc.length === 0 ? "" : ".") + cur;
  }, "");
  return `"${joined}"`;
}

/**
 * Port of `normalizeNextConfigZodErrors`'s fatal cases for unrecognized keys:
 * Next.js exits the build for these instead of warning. vinext doesn't port
 * the fatal errors, so they are left out of the warning.
 */
function isFatalIssue(issue: UnrecognizedKeysIssue, message: string): boolean {
  return (
    issue.path[0] === "experimental" &&
    (message.includes("turbopackPersistentCaching") || message.includes("dynamicIO"))
  );
}

/**
 * Next.js's loadConfig throws for these moved `experimental` keys, when set to
 * anything but `undefined`, before it validates the schema, so it prints no
 * schema warning at all. vinext doesn't port those errors, so it stays silent.
 */
const MOVED_EXPERIMENTAL_KEYS = ["turbopackGenerateComponentChunks", "turbopackChunkingHeuristics"];

function throwsBeforeValidation(config: Record<string, unknown>): boolean {
  // `userConfig.experimental?.<key>`: any non-nullish value, functions included.
  const experimental = config.experimental;
  if (experimental == null) return false;
  return MOVED_EXPERIMENTAL_KEYS.some(
    (key) => (experimental as Record<string, unknown>)[key] !== undefined,
  );
}

/**
 * Port of Next.js's cloneObject (packages/next/src/server/lib/clone-object.ts),
 * which loadConfig applies before validating: plain objects and arrays are
 * copied (own data properties by assignment, so they become enumerable;
 * accessors as they are), a RegExp is recreated without extra properties, and
 * functions and class instances are kept as they are.
 */
function cloneObject(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (Array.isArray(value)) return value.map(cloneObject);
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const result = Object.create(proto) as Record<PropertyKey, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && (descriptor.get || descriptor.set)) {
      Object.defineProperty(result, key, descriptor);
    } else {
      result[key] = cloneObject((value as Record<PropertyKey, unknown>)[key]);
    }
  }
  return result;
}

/**
 * Returns the `Invalid <configFileName> options detected` warning Next.js
 * prints for the config's unrecognized keys, or `null` when it has none.
 */
export function formatUnrecognizedNextConfigKeysWarning(
  config: unknown,
  configFileName: string,
): string | null {
  const userConfig = cloneObject(config);
  if (!isZodObject(userConfig) || throwsBeforeValidation(userConfig)) return null;
  const issues: UnrecognizedKeysIssue[] = [];
  collectUnrecognizedKeys(userConfig, NEXT_CONFIG_SCHEMA, [], issues);

  const warnings: string[] = [];
  for (const issue of issues) {
    // zod's unrecognized_keys message, with processZodErrorMessage's path suffix.
    const keys = issue.keys.map((key) => `'${key}'`).join(", ");
    const issuePath = formatIssuePath(issue.path);
    const message = `Unrecognized key(s) in object: ${keys}${issuePath ? ` at ${issuePath}` : ""}`;
    if (!isFatalIssue(issue, message)) warnings.push(message);
  }
  if (warnings.length === 0) return null;

  return [
    `Invalid ${configFileName} options detected: `,
    ...warnings.map((warning) => `    ${warning}`),
    "See more info here: https://nextjs.org/docs/messages/invalid-next-config",
  ].join("\n");
}
