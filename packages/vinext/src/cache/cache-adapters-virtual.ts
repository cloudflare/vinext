/**
 * Code generation for the `virtual:vinext-cache-adapters` module, resolved by
 * the vinext vite plugin from the user's `cache` config ({@link VinextCacheConfig}).
 *
 * The generated module exports `registerConfiguredCacheAdapters(env)`, which the
 * server entries call on each request. It self-guards (adapters instantiate once
 * per isolate) and is a no-op when nothing is configured. Registration is
 * resilient: a factory that throws (e.g. a KV adapter on the Node.js server,
 * where the binding can't exist) is logged and skipped rather than failing every
 * request, so the same config can be registered from every runtime/router entry.
 *
 * Descriptor `options` are inlined into the generated module and forwarded to the
 * factory at runtime, so a config-time builder like `kvDataAdapter({ binding })`
 * never touches the Workers runtime — instantiation is deferred to the first
 * request.
 */
import path from "pathslash";
import { flattenPluginOptions } from "../utils/plugin-options.js";
import type { VinextMultiStageOutput } from "../server/multi-stage.js";

/**
 * A serializable pointer to a cache adapter module — the shape of each `cache`
 * slot in the vinext() plugin config. Produced by an adapter builder (e.g.
 * `kvDataAdapter(...)` from `@vinext/cloudflare/cache/kv-data-adapter`) or written
 * by hand. `options` must be JSON-serializable: it is inlined into the generated
 * registration module and forwarded to the adapter factory at runtime.
 */
export type CdnCacheAdapterCapabilities = {
  /**
   * Page responses include the current application build identity in the
   * framework-owned `X-Vinext-Build-Id` response header, including responses
   * that are ultimately marked non-cacheable.
   *
   * Deploy adapters use this guarantee to distinguish the newly uploaded
   * Worker from an older version while staged traffic is propagating.
   */
  buildIdentity?: "response-header";
  /**
   * The shared cache selects response variants using every request header
   * named by `Vary`, comparing the header values verbatim.
   *
   * Deploy warmup can address the canonical full-route and loading-shell RSC
   * variants when this guarantee is present.
   */
  responseVary?: "verbatim";
  /** Warm by observing framework `X-Vinext-Cache` admission instead of an edge-cache header. */
  warmup?: "data-cache" | "response-store";
  /**
   * Rewrites and other request routing run before the shared response stage,
   * and the resolved response-stage invocation participates in cache identity.
   *
   * Warm planners may therefore request rewrite source paths: conditional and
   * default route resolutions cannot reuse one another's cached response.
   */
  requestRouting?: "uncached-stage";
  /**
   * Cacheable App Page responses require a build-bound probe manifest before
   * the adapter may emit public shared-cache policy. The adapter's deployment
   * integration is responsible for carrying that manifest into the runtime
   * that serves the corresponding application build.
   */
  routeCacheability?: "probe-manifest";
  /**
   * Whether a provider-specific response header controls the adapter's shared
   * cache. Prerender discovery calls this to avoid collapsing a dynamic route
   * pattern when next.config assigns different cache policy to its concrete
   * pathnames.
   */
  isResponsePolicyHeader?: (name: string) => boolean;
};

export type CacheAdapterBuildOutput = {
  /** Omitted for finalizer-only outputs; staged outputs use `multi-stage`. */
  type?: undefined;
  /** Whether this adapter owns output for the resolved build platform. */
  matchesBuild?: (build: { plugins: readonly { name?: string }[] }) => boolean;
  /** Finalize an emitted directory after other platform output hooks. */
  finalizeBuildOutput?: (output: {
    root: string;
    outDir: string;
    isPrimaryServerOutput: boolean;
  }) => Promise<void> | void;
  /** Package locally prerendered artifacts after the prerender phase completes. */
  finalizePrerenderOutput?: (output: {
    root: string;
    clientOutDir: string;
    /** Holds vinext-prerender.json and prerendered-routes/. */
    serverDir: string;
    /**
     * Whether a CDN adapter is configured. It then stores pages and route
     * responses, and the data cache keeps only fallback shells and data.
     */
    hasCdnAdapter: boolean;
  }) => Promise<void> | void;
};

export type CacheAdapterDescriptor<O extends Record<string, unknown> = Record<string, unknown>> = {
  /**
   * Module specifier (or absolute path, e.g. from `require.resolve(...)`) whose
   * default export creates the adapter from one `{ env, options }` argument:
   * either a factory `({ env, options }) => adapter` or a class
   * `new Adapter({ env, options })`. Class syntax is invoked with `new`; any
   * other function is called. For a constructor that is not class syntax (an
   * ES5-compiled, bound or Proxy-wrapped class), export
   * `(args) => new Adapter(args)`. The result must be the adapter object
   * itself, not a Promise.
   */
  adapter: string;
  /** JSON-serializable options forwarded to the factory at runtime. */
  options?: O;
  /** Optional adapter-owned platform finalization or generic staged output. */
  output?: CacheAdapterBuildOutput | VinextMultiStageOutput;
  /** Build-time cache semantics used by shared request protocol code. */
  capabilities?: CdnCacheAdapterCapabilities;
  /**
   * The adapter can only be constructed from a platform `env` (e.g. a Workers
   * binding). Runtimes that supply no env (the Node.js prerender and
   * production server) keep the default handler without a warning.
   */
  requiresEnv?: boolean;
};

export function hasVerbatimResponseVary(cache?: VinextCacheConfig | null): boolean {
  return cache?.cdn?.capabilities?.responseVary === "verbatim";
}

export function supportsCanonicalRscWarmup(cache?: VinextCacheConfig | null): boolean {
  return hasVerbatimResponseVary(cache);
}

export function cacheWarmupStatusSource(
  cache?: VinextCacheConfig | null,
): "cloudflare" | "data-cache" | "vinext" {
  if (cache?.cdn?.capabilities?.warmup === "response-store") return "vinext";
  if (cache?.cdn?.capabilities?.warmup === "data-cache") return "data-cache";
  if (!cache?.cdn?.adapter && cache?.data?.capabilities?.warmup === "data-cache") {
    return "data-cache";
  }
  return "cloudflare";
}

function prerenderOutputFinalizers(cache?: VinextCacheConfig | null) {
  return [cache?.data?.output, cache?.cdn?.output]
    .map((output) =>
      output && "finalizePrerenderOutput" in output ? output.finalizePrerenderOutput : undefined,
    )
    .filter(
      (finalize): finalize is NonNullable<CacheAdapterBuildOutput["finalizePrerenderOutput"]> =>
        Boolean(finalize),
    );
}

/** Whether a configured adapter consumes locally prerendered build artifacts. */
export function hasCacheAdapterPrerenderOutput(cache?: VinextCacheConfig | null): boolean {
  return prerenderOutputFinalizers(cache).length > 0;
}

/**
 * Whether the configured adapters' prerender output holds the build's pages,
 * so a deploy that prerenders locally starts with every page cached. Pages
 * belong to the CDN adapter when one is configured, and to the data adapter
 * otherwise: KV alone and Static Assets package them, while a data adapter
 * beside a CDN adapter (Response Store, KV with Workers Cache) packages only
 * fallback shells, leaving pages to warming.
 */
export function cacheAdapterPrerenderOutputHoldsPages(cache?: VinextCacheConfig | null): boolean {
  const pagesOutput = cache?.cdn?.adapter ? cache.cdn.output : cache?.data?.output;
  return Boolean(
    pagesOutput && "finalizePrerenderOutput" in pagesOutput && pagesOutput.finalizePrerenderOutput,
  );
}

/** Let configured adapters package locally prerendered build artifacts. */
export async function finalizeCacheAdapterPrerenderOutput(
  cache: VinextCacheConfig | null | undefined,
  root: string,
  output: { clientOutDir?: string; outDir?: string } = {},
): Promise<void> {
  // Vite's `build.outDir`, "dist" by default.
  const outDir = path.resolve(root, output.outDir ?? "dist");
  for (const finalize of new Set(prerenderOutputFinalizers(cache))) {
    await finalize({
      root,
      clientOutDir: path.resolve(root, output.clientOutDir ?? path.join(outDir, "client")),
      serverDir: path.join(outDir, "server"),
      hasCdnAdapter: Boolean(cache?.cdn?.adapter),
    });
  }
}

export function hasUncachedRequestRouting(cache?: VinextCacheConfig | null): boolean {
  return cache?.cdn?.capabilities?.requestRouting === "uncached-stage";
}

export function hasBuildIdentityResponseHeader(cache?: VinextCacheConfig | null): boolean {
  return (
    cache?.cdn?.capabilities?.buildIdentity === "response-header" ||
    (!cache?.cdn?.adapter && cache?.data?.capabilities?.buildIdentity === "response-header")
  );
}

export function requiresRouteCacheabilityProbeManifest(cache?: VinextCacheConfig | null): boolean {
  return cache?.cdn?.capabilities?.routeCacheability === "probe-manifest";
}

/** Whether a response header controls core or the configured CDN adapter. */
export function isConfiguredCdnResponsePolicyHeader(
  cache?: VinextCacheConfig | null,
  name?: string,
): boolean {
  if (!name) return false;
  return (
    name.trim().toLowerCase() === "cache-control" ||
    cache?.cdn?.capabilities?.isResponsePolicyHeader?.(name) === true
  );
}

/**
 * The `cache` option of the vinext() plugin: declaratively register cache
 * handlers instead of calling `setDataCacheHandler()` / `setCdnCacheAdapter()`
 * from a worker entry.
 */
export type VinextCacheConfig = {
  /** Page-level ISR serving strategy (CDN cache adapter). */
  cdn?: CacheAdapterDescriptor;
  /** Data cache (fetch / `"use cache"` / `unstable_cache`) handler. */
  data?: CacheAdapterDescriptor;
};

/** Public virtual module id imported by the server entries. */
export const VIRTUAL_CACHE_ADAPTERS = "virtual:vinext-cache-adapters";
/** Request-stage module that cannot retain the data-cache adapter graph. */
export const VIRTUAL_CDN_CACHE_ADAPTER = "virtual:vinext-cdn-cache-adapter";

// Custom metadata key attached to vinext's config plugin so deploy commands can
// inspect the normalized cache descriptors after loading the user's Vite config.
export const VINEXT_CACHE_CONFIG_PLUGIN_PROPERTY = "__vinextCacheConfig";

type VinextCacheConfigPlugin = {
  [VINEXT_CACHE_CONFIG_PLUGIN_PROPERTY]?: VinextCacheConfig | null;
};

type ViteConfigLoader = {
  loadConfigFromFile: typeof import("vite").loadConfigFromFile;
};

export async function findVinextCacheConfigInPlugins(
  plugins: import("vite").PluginOption[] | undefined,
): Promise<VinextCacheConfig | null> {
  const flattened = await flattenPluginOptions(plugins);

  for (const plugin of flattened) {
    if (!plugin || typeof plugin !== "object") continue;
    const cacheConfig = (plugin as VinextCacheConfigPlugin)[VINEXT_CACHE_CONFIG_PLUGIN_PROPERTY];
    if (cacheConfig) return cacheConfig;
  }

  return null;
}

export async function loadVinextCacheConfigFromViteConfig(
  vite: ViteConfigLoader,
  root: string,
): Promise<VinextCacheConfig | null> {
  const loaded = await vite.loadConfigFromFile(
    { command: "build", mode: "production" },
    undefined,
    root,
  );
  return await findVinextCacheConfigInPlugins(loaded?.config.plugins);
}

/**
 * Serialize descriptor options into a JS expression for inlining. Plain JSON is
 * a valid JS literal; `undefined` when there are no options. Throws a clear
 * config-time error (not a runtime one) if options are not serializable.
 */
function inlineOptions(adapter: string, options: Record<string, unknown> | undefined): string {
  if (options === undefined) return "undefined";
  try {
    return JSON.stringify(options);
  } catch (cause) {
    throw new Error(`[vinext] cache adapter "${adapter}" options must be JSON-serializable.`, {
      cause,
    });
  }
}

/** next.config's `cacheHandler`: the handler module's filesystem path. */
export type NextConfigCacheHandler = {
  path: string;
  /** next.config's `cacheMaxMemorySize`. */
  maxMemoryCacheSize?: number;
  /**
   * Load the module with Node's own `require` instead of a module import.
   * Set in dev for a JavaScript handler: Next.js imports `cacheHandler`
   * natively (next-server.ts `dynamicImportEsmDefault`), and Vite's module
   * runner has no `module` / `exports` for a CommonJS file. A build bundles
   * the module, which handles both formats.
   */
  loadNatively?: boolean;
};

/** JavaScript the running Node.js loads itself; TypeScript stays with Vite. */
export function canLoadCacheHandlerNatively(filePath: string): boolean {
  return /\.(?:c|m)?js$/.test(filePath);
}

/**
 * Registers next.config's `cacheHandler` as the data cache handler. Like
 * Next.js, which loads the module with `interopDefault` and constructs it with
 * the incremental cache's options (server/lib/incremental-cache/index.ts),
 * the class may be the module's default export, a CommonJS `module.exports`,
 * or a CommonJS `exports.default`.
 */
function generateNextConfigCacheHandlerRegistration(handler: NextConfigCacheHandler): string {
  return [
    "// vinext: next.config `cacheHandler`.",
    ...(handler.loadNatively
      ? [
          // Node's require loads CommonJS and, since Node 22.12, ES modules too.
          `import { createRequire as __vinextCreateRequire } from "node:module";`,
          `const __vinextNextCacheHandlerModule = __vinextCreateRequire(${JSON.stringify(handler.path)})(${JSON.stringify(handler.path)});`,
        ]
      : [`import * as __vinextNextCacheHandlerModule from ${JSON.stringify(handler.path)};`]),
    `import { registerDataCacheHandler as __vinextRegisterDataCacheHandler } from "vinext/shims/cache-handler";`,
    "",
    "function __vinextNextCacheHandlerClass() {",
    "  let value = __vinextNextCacheHandlerModule.default ?? __vinextNextCacheHandlerModule;",
    "  if (typeof value !== 'function' && value && typeof value.default === 'function') value = value.default;",
    "  if (typeof value !== 'function') {",
    `    throw new Error(${JSON.stringify(`[vinext] next.config cacheHandler ${handler.path} must export a cache handler class.`)});`,
    "  }",
    "  return value;",
    "}",
    "",
    "function __vinextRegisterNextConfigCacheHandler() {",
    "  if (typeof process !== 'undefined' && process.env?.__VINEXT_PRERENDER_PATH_DISCOVERY === '1') return;",
    "  __vinextRegisterDataCacheHandler(() => {",
    "    const CacheHandler = __vinextNextCacheHandlerClass();",
    "    return new CacheHandler({",
    "      dev: process.env.NODE_ENV !== 'production',",
    "      flushToDisk: false,",
    "      revalidatedTags: [],",
    `      maxMemoryCacheSize: ${JSON.stringify(handler.maxMemoryCacheSize)},`,
    "    });",
    "  });",
    "}",
    "",
  ].join("\n");
}

/**
 * Generate the source of the `virtual:vinext-cache-adapters` module for the
 * given config. Always exports `registerConfiguredCacheAdapters(env)`.
 */
export function generateCacheAdaptersModule(
  cache?: VinextCacheConfig,
  nextCacheHandler?: NextConfigCacheHandler,
): string {
  const data = cache?.data;
  const cdn = cache?.cdn;
  const dataProvidesBuildIdentity =
    !cdn?.adapter && data?.capabilities?.buildIdentity === "response-header";

  // A `cache.data` adapter is vinext's own declaration of the data cache, so
  // it takes the slot; otherwise next.config's `cacheHandler` fills it.
  if (!data?.adapter && nextCacheHandler) {
    return [
      generateNextConfigCacheHandlerRegistration(nextCacheHandler),
      cdn?.adapter
        ? generateCacheAdaptersModule({ cdn }).replace(
            "export function registerConfiguredCacheAdapters(env) {",
            "export function registerConfiguredCacheAdapters(env) {\n  __vinextRegisterNextConfigCacheHandler();",
          )
        : "export function registerConfiguredCacheAdapters() {\n  __vinextRegisterNextConfigCacheHandler();\n}\n",
    ].join("\n");
  }

  // Nothing configured → a no-op so the unconditional import in the server
  // entries stays valid and tree-shakes to almost nothing.
  if (!data?.adapter && !cdn?.adapter) {
    return [
      "// vinext: no cache.cdn/cache.data adapter configured — registration is a no-op.",
      "export function registerConfiguredCacheAdapters() {}",
      "",
    ].join("\n");
  }

  const lines: string[] = [
    "// vinext: generated from the `cache` option in your vinext() plugin config.",
    `import { instantiateCacheAdapter } from "vinext/shims/cache-adapter-instantiate";`,
  ];

  if (data?.adapter) {
    lines.push(`import __vinextDataAdapterFactory from ${JSON.stringify(data.adapter)};`);
    lines.push(`import { registerDataCacheHandler } from "vinext/shims/cache-handler";`);
  }
  if (cdn?.adapter) {
    lines.push(`import __vinextCdnAdapterFactory from ${JSON.stringify(cdn.adapter)};`);
    lines.push(`import { registerCdnCacheAdapter } from "vinext/shims/cdn-cache-state";`);
  } else if (dataProvidesBuildIdentity) {
    lines.push(
      `import { DefaultCdnCacheAdapter } from "vinext/shims/cdn-cache";`,
      `import { registerCdnCacheAdapter } from "vinext/shims/cdn-cache-state";`,
    );
  }

  lines.push(
    "",
    "// A factory that throws (e.g. a missing binding on an incompatible runtime)",
    "// is logged and skipped so the default handler stays in place.",
    "function __vinextFormatAdapterError(error) {",
    "  if (error instanceof Error && error.message) return error.message;",
    "  try {",
    "    return String(error);",
    "  } catch {",
    "    return '<unknown error>';",
    "  }",
    "}",
    "",
    "let __vinextCacheAdaptersRegistered = false;",
  );
  const dataRequiresEnv = Boolean(data?.adapter && data.requiresEnv);
  if (dataRequiresEnv) lines.push("let __vinextDataCacheAdapterRegistered = false;");
  lines.push(
    "",
    "export function registerConfiguredCacheAdapters(env) {",
    "  if (typeof process !== 'undefined' && process.env?.__VINEXT_PRERENDER_PATH_DISCOVERY === '1') return;",
  );
  const dataLines: string[] = [];
  if (data?.adapter) {
    dataLines.push(
      "  try {",
      `    registerDataCacheHandler(() => instantiateCacheAdapter(__vinextDataAdapterFactory, { env, options: ${inlineOptions(
        data.adapter,
        data.options,
      )} }, "data"));`,
    );
    if (dataProvidesBuildIdentity) {
      dataLines.push(
        "    registerCdnCacheAdapter(() => new DefaultCdnCacheAdapter(",
        "      process.env.__VINEXT_RSC_BUILD_IDENTITY || process.env.__VINEXT_BUILD_ID,",
        "    ));",
      );
    }
    dataLines.push(
      "  } catch (error) {",
      '    console.warn("[vinext] failed to initialize the configured data cache adapter; ' +
        'using the default handler.\\n" + __vinextFormatAdapterError(error));',
      "  }",
    );
  }
  if (dataRequiresEnv) {
    // Node.js runs (build prerender, `vinext start`) call without env, where a
    // binding-backed adapter cannot exist, so they keep the default handler
    // silently. The slot latches on its own so an env-less call that happens
    // first does not block the Workers call that supplies env.
    lines.push(
      "  if (env != null && !__vinextDataCacheAdapterRegistered) {",
      "    __vinextDataCacheAdapterRegistered = true;",
      ...dataLines.map((line) => `  ${line}`),
      "  }",
    );
  }
  lines.push(
    "  if (__vinextCacheAdaptersRegistered) return;",
    "  __vinextCacheAdaptersRegistered = true;",
  );
  if (!dataRequiresEnv) lines.push(...dataLines);
  if (cdn?.adapter) {
    lines.push(
      "  try {",
      `    registerCdnCacheAdapter(() => instantiateCacheAdapter(__vinextCdnAdapterFactory, { env, options: ${inlineOptions(
        cdn.adapter,
        cdn.options,
      )} }, "cdn"));`,
      "  } catch (error) {",
      '    console.warn("[vinext] failed to initialize the configured CDN cache adapter; ' +
        'using the default adapter.\\n" + __vinextFormatAdapterError(error));',
      "  }",
    );
  }
  lines.push("}", "");

  return lines.join("\n");
}

/** Generate request-stage registration without importing a configured data adapter. */
export function generateCdnCacheAdapterModule(cache?: VinextCacheConfig): string {
  return `${generateCacheAdaptersModule(cache?.cdn ? { cdn: cache.cdn } : undefined)}export const hasConfiguredDataCache = ${Boolean(cache?.data?.adapter)};\nexport const configuredCdnCacheAdapterOptions = ${inlineOptions(cache?.cdn?.adapter ?? "cdn", cache?.cdn?.options)};\n`;
}
