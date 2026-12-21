/**
 * Unknown-key check for the user's next.config, ported from Next.js's
 * `validateConfigSchema` (packages/next/src/server/config.ts), which parses the
 * config against the zod schema in packages/next/src/server/config-schema.ts.
 *
 * Only the `unrecognized_keys` issues of the schema's `z.strictObject`s are
 * ported. The schema below follows canary's, in its order, so issues come out
 * in the order zod reports them (a strict object's nested issues first, then
 * its own unrecognized keys). Keys whose values hold no strict object are
 * `any`: their types aren't checked. Inside a union, the types that decide
 * which option zod takes are modelled, because zod v3 keeps only the issues of
 * the option it takes.
 */
type Schema =
  | { kind: "any" | "string" | "boolean" | "number" | "regexp" }
  | { kind: "literal"; values: readonly (string | boolean)[] }
  | { kind: "optional"; schema: Schema }
  | { kind: "array"; item: Schema }
  | { kind: "record"; value: Schema }
  | { kind: "union"; options: readonly Schema[] }
  | { kind: "lazy"; get: () => Schema }
  | { kind: "strictObject"; shape: ReadonlyMap<string, Schema> };

const any: Schema = { kind: "any" };
const string: Schema = { kind: "string" };
const boolean: Schema = { kind: "boolean" };
const number: Schema = { kind: "number" };
const regexp: Schema = { kind: "regexp" };
const literal = (...values: (string | boolean)[]): Schema => ({ kind: "literal", values });
const optional = (schema: Schema): Schema => ({ kind: "optional", schema });
const array = (item: Schema): Schema => ({ kind: "array", item });
const record = (value: Schema): Schema => ({ kind: "record", value });
const union = (...options: Schema[]): Schema => ({ kind: "union", options });
const lazy = (get: () => Schema): Schema => ({ kind: "lazy", get });

/** A `z.strictObject` with these keys, in order; a key not in `schemas` is `any`. */
function strictObject(
  keys: readonly string[],
  schemas: Readonly<Record<string, Schema>> = {},
): Schema {
  return { kind: "strictObject", shape: new Map(keys.map((key) => [key, schemas[key] ?? any])) };
}

const stringOrRegExp = optional(union(string, regexp));

const TURBOPACK_LOADER_ITEM = union(
  string,
  strictObject(["loader", "options"], { loader: string, options: optional(record(any)) }),
);

const TURBOPACK_CONDITION: Schema = union(
  strictObject(["all"], { all: lazy(() => array(TURBOPACK_CONDITION)) }),
  strictObject(["any"], { any: lazy(() => array(TURBOPACK_CONDITION)) }),
  strictObject(["not"], { not: lazy(() => TURBOPACK_CONDITION) }),
  literal("browser", "foreign", "development", "production", "node", "edge-light"),
  strictObject(["path", "content", "query", "contentType"], {
    path: stringOrRegExp,
    content: optional(regexp),
    query: stringOrRegExp,
    contentType: stringOrRegExp,
  }),
);

const TURBOPACK_RULE_CONFIG_ITEM = strictObject(["loaders", "as", "condition", "type"], {
  loaders: optional(array(TURBOPACK_LOADER_ITEM)),
  as: optional(string),
  condition: optional(TURBOPACK_CONDITION),
  type: optional(
    literal(
      "asset",
      "ecmascript",
      "typescript",
      "css",
      "css-module",
      "json",
      "wasm",
      "raw",
      "node",
      "bytes",
      "text",
    ),
  ),
});

const TURBOPACK_RULE_CONFIG_COLLECTION = union(
  TURBOPACK_RULE_CONFIG_ITEM,
  array(union(TURBOPACK_LOADER_ITEM, TURBOPACK_RULE_CONFIG_ITEM)),
);

const EXPERIMENTAL_SCHEMA = strictObject(
  [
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
  {
    turbopackAdditionalRoots: optional(
      record(
        strictObject(["path", "ignoreIfMissing"], {
          path: string,
          ignoreIfMissing: optional(boolean),
        }),
      ),
    ),
    imgOptSafeMode: optional(
      union(boolean, strictObject(["nextImage"], { nextImage: optional(boolean) })),
    ),
    cssChunking: optional(
      union(
        boolean,
        literal("strict"),
        literal("loose"),
        literal("graph"),
        strictObject(["type"], { type: literal("strict") }),
        strictObject(["type"], { type: literal("loose") }),
        strictObject(["type", "requestCost", "weightDistribution"], {
          type: literal("graph"),
          requestCost: optional(number),
          weightDistribution: optional(number),
        }),
      ),
    ),
    turbopackGc: optional(
      union(
        boolean,
        strictObject(["minProgressMs", "rootTtlMs"], {
          minProgressMs: optional(number),
          rootTtlMs: optional(number),
        }),
      ),
    ),
    turbopackMinify: optional(
      union(
        boolean,
        strictObject(["server", "client", "edge"], {
          server: optional(boolean),
          client: optional(boolean),
          edge: optional(boolean),
        }),
      ),
    ),
  },
);

const I18N_SCHEMA = strictObject(["defaultLocale", "domains", "localeDetection", "locales"], {
  domains: optional(array(strictObject(["defaultLocale", "domain", "http", "locales"]))),
});

// `images` is a strict object too, but Next.js exits the build on any issue
// under it (normalizeNextConfigZodErrors), so it never reaches the warning.
const NEXT_CONFIG_SCHEMA = strictObject(
  [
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
  {
    compiler: strictObject([
      "emotion",
      "reactRemoveProperties",
      "relay",
      "removeConsole",
      "styledComponents",
      "styledJsx",
      "define",
      "defineServer",
      "runAfterProductionCompile",
    ]),
    deprecated: strictObject(["looseRouteMatching"]),
    experimental: EXPERIMENTAL_SCHEMA,
    httpAgentOptions: strictObject(["keepAlive"]),
    i18n: I18N_SCHEMA,
    onDemandEntries: strictObject(["maxInactiveAge", "pagesBufferLength"]),
    turbopack: strictObject(
      [
        "rules",
        "resolveAlias",
        "resolveExtensions",
        "root",
        "debugIds",
        "chunkLoadingGlobal",
        "ignoreIssue",
      ],
      { rules: optional(record(TURBOPACK_RULE_CONFIG_COLLECTION)) },
    ),
    typescript: strictObject(["ignoreBuildErrors", "tsconfigPath"]),
    watchOptions: strictObject(["pollIntervalMs"]),
  },
);

type ConfigPath = ReadonlyArray<string | number>;

type UnrecognizedKeysIssue = {
  path: ConfigPath;
  keys: string[];
};

/**
 * zod v3's parse status: a strict object with only extra keys is `dirty`, a
 * value of the wrong type is `aborted`. Number checks (`min`, `finite`) only
 * make a value dirty in zod, and aren't modelled: they never change which
 * union option reports unrecognized keys.
 */
type Status = "valid" | "dirty" | "aborted";

type Result = { status: Status; issues: UnrecognizedKeysIssue[] };

const VALID: Result = { status: "valid", issues: [] };
const ABORTED: Result = { status: "aborted", issues: [] };

function merge(results: readonly Result[], dirty = false): Result {
  let status: Status = dirty ? "dirty" : "valid";
  const issues: UnrecognizedKeysIssue[] = [];
  for (const result of results) {
    if (result.status === "aborted") status = "aborted";
    else if (result.status === "dirty" && status === "valid") status = "dirty";
    issues.push(...result.issues);
  }
  return { status, issues };
}

/** Parses `value` as zod would, keeping only the `unrecognized_keys` issues. */
function evaluate(schema: Schema, value: unknown, configPath: ConfigPath): Result {
  switch (schema.kind) {
    case "any":
      return VALID;
    case "string":
    case "boolean":
      return typeof value === schema.kind ? VALID : ABORTED;
    case "number":
      return typeof value === "number" && !Number.isNaN(value) ? VALID : ABORTED;
    case "regexp":
      return value instanceof RegExp ? VALID : ABORTED;
    case "literal":
      return schema.values.some((candidate) => candidate === value) ? VALID : ABORTED;
    case "optional":
      return value === undefined ? VALID : evaluate(schema.schema, value, configPath);
    case "lazy":
      return evaluate(schema.get(), value, configPath);
    case "array":
      if (!Array.isArray(value)) return ABORTED;
      return merge(value.map((item, index) => evaluate(schema.item, item, [...configPath, index])));
    case "record":
      if (!isZodObject(value)) return ABORTED;
      return merge(
        enumerableKeys(value).map((key) =>
          evaluate(schema.value, value[key], [...configPath, key]),
        ),
      );
    case "union": {
      // ZodUnion: the first valid option wins, else the first dirty one with
      // its issues. When every option fails, zod reports `invalid_union` with
      // each option's issues as `unionErrors`, which normalizeZodErrors
      // flattens in order: their unrecognized keys are printed too, while the
      // type issues aren't ported.
      let dirty: Result | undefined;
      const results: Result[] = [];
      for (const option of schema.options) {
        const result = evaluate(option, value, configPath);
        if (result.status === "valid") return result;
        if (result.status === "dirty") dirty ??= result;
        results.push(result);
      }
      return dirty ?? { status: "aborted", issues: results.flatMap((result) => result.issues) };
    }
    case "strictObject": {
      if (!isZodObject(value)) return ABORTED;
      const results = [...schema.shape].map(([key, child]) =>
        evaluate(child, value[key], [...configPath, key]),
      );
      const unrecognized = enumerableKeys(value).filter((key) => !schema.shape.has(key));
      const result = merge(results, unrecognized.length > 0);
      if (unrecognized.length > 0) result.issues.push({ path: configPath, keys: unrecognized });
      return result;
    }
  }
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
  const { issues } = evaluate(NEXT_CONFIG_SCHEMA, userConfig, []);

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
