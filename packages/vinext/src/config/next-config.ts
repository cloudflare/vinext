/**
 * next.config.js / next.config.mjs / next.config.ts parser
 *
 * Loads the Next.js config file (if present) and extracts supported options.
 * Unsupported options are logged as warnings.
 */
import path, { toSlash } from "pathslash";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire, Module } from "node:module";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { PluginOption } from "vite";
import commonjs from "vite-plugin-commonjs";
import { PHASE_DEVELOPMENT_SERVER } from "vinext/shims/constants";
import { DEFAULT_PAGE_EXTENSIONS, normalizePageExtensions } from "../routing/file-matcher.js";
import { getHtmlLimitedBotRegex } from "../utils/html-limited-bots.js";
import { flattenPluginOptions } from "../utils/plugin-options.js";
import { type CacheLifeConfig, resolveCacheLifeProfiles } from "../utils/cache-life-profiles.js";
import { isUnknownRecord } from "../utils/record.js";
import { escapeRegExp } from "../utils/regex.js";
import { applyLocaleToRoutes, configSourceError, isExternalUrl } from "./config-matchers.js";
import { parsePathPattern, type PathToken } from "../utils/path-to-regexp.js";
import { loadTsconfigResolutionForRoot } from "./tsconfig-paths.js";
import { loadCommonJsModule, shouldRetryAsCommonJs } from "../utils/commonjs-loader.js";
import { isGeneratedNextConfigCjsLoader } from "../utils/project.js";
import { resolveInstalledPackage } from "../utils/installed-package.js";
import {
  MDX_IMPORT_SOURCE_FILE,
  TURBOPACK_MDX_IMPORT_SOURCE,
} from "../plugins/mdx-import-source.js";
import {
  DEFAULT_STATIC_GENERATION_CONFIG,
  readStaticGenerationConfig,
  type StaticGenerationConfig,
} from "../build/static-generation-schedule.js";
export const VINEXT_NEXT_CONFIG_PLUGIN_PROPERTY = "__vinextNextConfig";

type ResolveFilename = (
  request: string,
  parent?: Module | null,
  isMain?: boolean,
  options?: { paths?: string[] },
) => string;

const CommonJsModule = Module as typeof Module & { _resolveFilename: ResolveFilename };
const vinextNextPackageJson = fileURLToPath(new URL("../../next-package.json", import.meta.url));
let nextPackageIdentityUsers = 0;
let originalResolveFilename: ResolveFilename | undefined;
type ConfigRootState = {
  storage: AsyncLocalStorage<ConfigRootLease>;
  queue: Promise<void>;
};
type ConfigRootLease = {
  active: boolean;
  queue: Promise<void>;
};
const processWithConfigRootState = process as NodeJS.Process & {
  __vinextConfigRootState?: ConfigRootState;
};
const configRootState = (processWithConfigRootState.__vinextConfigRootState ??= {
  storage: new AsyncLocalStorage<ConfigRootLease>(),
  queue: Promise.resolve(),
});

// Next.js config wrappers commonly scan with relative fs/glob calls, so changing
// process.cwd itself is required; overriding process.cwd() would not root those
// operations. Serialize top-level loads because cwd is process-wide. Each ALS
// lease owns a child queue so nested sibling loads are serialized, while an
// escaped descendant of a completed load falls back to the process queue.
async function withConfigRoot<T>(root: string, callback: () => T | Promise<T>): Promise<T> {
  const inheritedLease = configRootState.storage.getStore();
  const lock = inheritedLease?.active ? inheritedLease : configRootState;
  const waitForTurn = lock.queue;
  let release = () => {};
  lock.queue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await waitForTurn;

  const lease: ConfigRootLease = { active: true, queue: Promise.resolve() };
  const run = async () => {
    const previousCwd = process.cwd();
    process.chdir(root);
    try {
      return await callback();
    } finally {
      lease.active = false;
      await lease.queue;
      process.chdir(previousCwd);
    }
  };

  try {
    return await configRootState.storage.run(lease, run);
  } finally {
    release();
  }
}

/**
 * Let Next.js config wrappers inspect the framework compatibility version even
 * after an app has replaced the `next` package with vinext.
 *
 * Existing `next` installations always win. The fallback is active only while
 * evaluating next.config, where wrappers such as next-intl and Sentry call
 * `require.resolve("next/package.json")` synchronously.
 */
/**
 * `next dev` and `next build` choose their bundler before they load
 * next.config, and with no bundler flag choose Turbopack and set
 * `TURBOPACK=auto` (packages/next/src/lib/bundler.ts, `parseBundlerArgs`).
 * Config wrappers read that variable to decide what to add:
 * `withSentryConfig` adds Turbopack rules, or else a webpack() hook whose
 * wrapping loader bundles every App Router module with Rollup (and fails on
 * untranspiled TSX); next-intl adds a Turbopack rule or a webpack() hook.
 * vinext runs `turbopack.rules` the way Turbopack does, so it makes the same
 * choice. An explicit bundler variable is kept, as Next keeps it.
 */
function selectDefaultBundler(): void {
  const env = process.env;
  if (env.TURBOPACK || env.IS_TURBOPACK_TEST) {
    env.TURBOPACK ??= "1";
    return;
  }
  if (env.IS_WEBPACK_TEST || env.NEXT_RSPACK || env.NEXT_TEST_USE_RSPACK) return;
  env.TURBOPACK = "auto";
}

async function withNextPackageIdentity<T>(callback: () => T | Promise<T>): Promise<T> {
  if (nextPackageIdentityUsers++ === 0) {
    originalResolveFilename = CommonJsModule._resolveFilename;
    CommonJsModule._resolveFilename = function resolveFilename(request, ...args) {
      try {
        return originalResolveFilename!.call(this, request, ...args);
      } catch (error) {
        if (
          request === "next/package.json" &&
          error instanceof Error &&
          "code" in error &&
          error.code === "MODULE_NOT_FOUND"
        ) {
          return vinextNextPackageJson;
        }
        throw error;
      }
    };
  }

  try {
    return await callback();
  } finally {
    nextPackageIdentityUsers -= 1;
    if (nextPackageIdentityUsers === 0 && originalResolveFilename) {
      CommonJsModule._resolveFilename = originalResolveFilename;
      originalResolveFilename = undefined;
    }
  }
}

const BODY_SIZE_UNITS = {
  b: 1,
  kb: 1 << 10,
  mb: 1 << 20,
  gb: 1 << 30,
  tb: 1024 ** 4,
  pb: 1024 ** 5,
} as const;
const BODY_SIZE_PATTERN = /^([+-]?\d+(?:\.\d+)?) *(kb|mb|gb|tb|pb)$/i;

/**
 * Parse a body size limit value (string or number) into bytes.
 * Mirrors Next.js's vendored bytes.parse() behavior for strings and passes
 * numeric values through directly.
 * Returns the default 1MB if the value is not provided.
 * Throws Next.js's canonical config error if the value is invalid or less than 1 byte.
 */
export function parseBodySizeLimit(value: unknown): number {
  if (value === undefined) return 1 * 1024 * 1024;
  if (typeof value === "number") {
    if (Number.isNaN(value) || value < 1) throwInvalidServerActionsBodySizeLimit();
    return value;
  }
  if (typeof value !== "string") throwInvalidServerActionsBodySizeLimit();
  const match = BODY_SIZE_PATTERN.exec(value);
  const amount = match ? Number.parseFloat(match[1]) : Number.parseInt(value, 10);
  const unit = (match ? match[2].toLowerCase() : "b") as keyof typeof BODY_SIZE_UNITS;
  const bytes = Math.floor(BODY_SIZE_UNITS[unit] * amount);
  if (Number.isNaN(bytes) || bytes < 1) throwInvalidServerActionsBodySizeLimit();
  return bytes;
}

function throwInvalidServerActionsBodySizeLimit(): never {
  throw new Error(
    "Server Actions Size Limit must be a valid number or filesize format larger than 1MB: " +
      "https://nextjs.org/docs/app/api-reference/next-config-js/serverActions#bodysizelimit",
  );
}

export type HasCondition = {
  type: "header" | "cookie" | "query" | "host";
  key: string;
  value?: string;
};

export type NextRedirect = {
  source: string;
  destination: string;
  /** `true` answers 308, `false` 307. Ignored when `statusCode` is set. */
  permanent?: boolean;
  /**
   * Explicit redirect status, taking precedence over `permanent` as in Next.js
   * `getRedirectStatus` (lib/redirect-status.ts).
   */
  statusCode?: 301 | 302 | 303 | 307 | 308;
  has?: HasCondition[];
  missing?: HasCondition[];
  /**
   * When true (the default with i18n configured), Next.js prepends an internal
   * locale alternation to the source so the rule matches locale-prefixed paths.
   * When `false`, the source is left untouched and matches the raw path,
   * letting user-supplied `:locale` segments capture the prefix themselves.
   * See https://nextjs.org/docs/app/api-reference/config/next-config-js/redirects#locale
   */
  locale?: false;
  /**
   * When `false`, the rule is NOT prefixed with `basePath`. Source and
   * destination are matched/applied verbatim. Mirrors Next.js's
   * `Redirect.basePath: false` opt-out — see
   * `.nextjs-ref/packages/next/src/lib/load-custom-routes.ts:26`.
   */
  basePath?: false;
  /**
   * Internal: set by `applyLocaleToRoutes` on the `/${defaultLocale}` variant.
   * Next.js `processRoutes` prefixes that variant's destination with the
   * basePath without turning a bare `/` into the bare basePath.
   */
  defaultLocaleVariant?: true;
};

export type NextRewrite = {
  source: string;
  destination: string;
  has?: HasCondition[];
  missing?: HasCondition[];
  /** See {@link NextRedirect.locale}. */
  locale?: false;
  /** See {@link NextRedirect.basePath}. */
  basePath?: false;
};

export type NextHeader = {
  source: string;
  has?: HasCondition[];
  missing?: HasCondition[];
  headers: Array<{ key: string; value: string }>;
  /** See {@link NextRedirect.basePath}. */
  basePath?: false;
  /** See {@link NextRedirect.locale}. */
  locale?: false;
};

export type NextI18nConfig = {
  /** List of supported locales */
  locales: string[];
  /** The default locale (used when no locale prefix is in the URL) */
  defaultLocale: string;
  /**
   * Whether to auto-detect locale from Accept-Language header.
   * Defaults to true in Next.js.
   */
  localeDetection?: boolean;
  /**
   * Domain-based routing. Each domain maps to a specific locale.
   */
  domains?: Array<{
    domain: string;
    defaultLocale: string;
    locales?: string[];
    http?: true;
  }>;
};

/**
 * MDX compilation options extracted from @next/mdx config.
 * These are passed through to @mdx-js/rollup so that custom
 * remark/rehype/recma plugins configured in next.config work with Vite.
 */
export type MdxOptions = {
  remarkPlugins?: unknown[];
  rehypePlugins?: unknown[];
  recmaPlugins?: unknown[];
};

/**
 * The webpack/Turbopack rule `createNextIntlPlugin` adds for its
 * `experimental.messages` catalogs. vinext runs the same loader on the files it matches.
 */
export type NextIntlCatalogLoader = {
  /** Absolute catalog directories (the rule's `include`). */
  include: string[];
  /** Catalog file extension test (the rule's `test`). */
  test: RegExp;
  /** The loader's `options`. */
  options: Record<string, unknown>;
};

/** A webpack loader and its options, from a `turbopack.rules` entry. */
export type TurbopackLoaderItem = {
  loader: string;
  options: Record<string, unknown>;
};

/**
 * One `turbopack.rules` item. A rule key with an array of items gives one
 * rule per item, in order, as Next.js passes them to Turbopack.
 */
export type TurbopackRule = {
  /** The rule's key: a basename glob, or a project-relative path glob if it has a `/`. */
  glob: string;
  loaders: TurbopackLoaderItem[];
  /** `as`: renames the module after its loaders run (each `*` is the module's path). */
  as: string | null;
  /** The raw `condition`, matched like Turbopack's `ConditionItem`. */
  condition: unknown;
  /** `type`: the module type the rule gives the module after its loaders. */
  type: string | null;
};

/** Hash algorithms Next.js accepts for `experimental.sri.algorithm`. */
export type SriAlgorithm = "sha256" | "sha384" | "sha512";

export type PrefetchInliningConfig =
  | false
  | {
      maxBundleSize: number;
      maxSize: number;
    };

export type NextConfig = {
  /** Additional env variables */
  env?: Record<string, string>;
  /** Base URL path prefix */
  basePath?: string;
  /**
   * Prefix applied to every emitted JS/CSS/image/static asset URL.
   * Accepts a path prefix (e.g. `/custom-asset-prefix`) or an absolute
   * URL (e.g. `https://cdn.example.com`). Distinct from `basePath`:
   * `basePath` affects route URLs; `assetPrefix` only affects asset URLs.
   * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/assetPrefix
   */
  assetPrefix?: string;
  /** Cross-origin mode applied to framework scripts and preload links. */
  crossOrigin?: "anonymous" | "use-credentials";
  /** Whether to add trailing slashes */
  trailingSlash?: boolean;
  /**
   * Skip the automatic trailing-slash redirects and keep `<Link>`/router
   * hrefs exactly as written.
   * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/skipTrailingSlashRedirect
   */
  skipTrailingSlashRedirect?: boolean;
  /**
   * Compress responses from the Node production server. Defaults to true.
   * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/compress
   */
  compress?: boolean;
  /**
   * Give pages, and the Node production server's static files, an ETag.
   * Defaults to true.
   * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/generateEtags
   */
  generateEtags?: boolean;
  /** Keep the original request URL visible to middleware/proxy. */
  skipProxyUrlNormalize?: boolean;
  /** @deprecated Use `skipProxyUrlNormalize` instead. */
  skipMiddlewareUrlNormalize?: boolean;
  /** TypeScript build settings. */
  typescript?: {
    /** Project-relative path to the TypeScript configuration file. */
    tsconfigPath?: string;
    [key: string]: unknown;
  };
  /** Internationalization routing config */
  i18n?: NextI18nConfig;
  /** URL redirect rules */
  redirects?: () => Promise<NextRedirect[]> | NextRedirect[];
  /** URL rewrite rules */
  rewrites?: () =>
    | Promise<
        | NextRewrite[]
        | {
            beforeFiles: NextRewrite[];
            afterFiles: NextRewrite[];
            fallback: NextRewrite[];
          }
      >
    | NextRewrite[]
    | {
        beforeFiles: NextRewrite[];
        afterFiles: NextRewrite[];
        fallback: NextRewrite[];
      };
  /** Custom response headers */
  headers?: () => Promise<NextHeader[]> | NextHeader[];
  /** Image optimization config */
  images?: {
    /**
     * URL prefix next/image's default loader emits. Defaults to `/_next/image`
     * under basePath; a custom path is emitted as-is, and the server keeps
     * serving the optimizer at `/_next/image`, as in Next.js.
     */
    path?: string;
    /** Image loader. Defaults to "default"; only "default" and "custom" can be combined with `loaderFile`. */
    loader?: "default" | "imgix" | "cloudinary" | "akamai" | "custom";
    /** Path (relative to the project root) to a module whose default export is the image loader. */
    loaderFile?: string;
    remotePatterns?: Array<
      | URL
      | {
          protocol?: string;
          hostname: string;
          port?: string;
          pathname?: string;
          search?: string;
        }
    >;
    domains?: string[];
    /**
     * Local sources the image optimization endpoint may serve. Statically
     * imported images are allowed too, except under a basePath (the added
     * pattern is unprefixed, as in Next.js). When unset, any local path
     * without a query string is allowed (matches Next.js).
     */
    localPatterns?: Array<{ pathname?: string; search?: string }>;
    unoptimized?: boolean;
    /** Allowed device widths for image optimization. Defaults to Next.js defaults: [640, 750, 828, 1080, 1200, 1920, 2048, 3840] */
    deviceSizes?: number[];
    /** Allowed image sizes for fixed-width images. Defaults to Next.js defaults: [32, 48, 64, 96, 128, 256, 384] */
    imageSizes?: number[];
    /**
     * Allowed image qualities. When set, the endpoint accepts only these and the
     * default loader rounds `quality` to the closest entry, as in Next.js. When
     * unset, any quality from 1-100 is permitted: a deliberate divergence from
     * Next.js 16's `[75]` default that keeps Next.js 14/15 apps working.
     */
    qualities?: number[];
    /** Allow SVG images through the image optimization endpoint. SVG can contain scripts, so only enable if you trust all image sources. */
    dangerouslyAllowSVG?: boolean;
    /** Allow image optimization for hostnames that resolve to private IP addresses. This is a security risk (SSRF) — only enable for private networks when you understand the risk. */
    dangerouslyAllowLocalIP?: boolean;
    /** Content-Disposition header for image responses. Defaults to "inline". */
    contentDispositionType?: "inline" | "attachment";
    /** Content-Security-Policy header for image responses. Defaults to "script-src 'none'; frame-src 'none'; sandbox;" */
    contentSecurityPolicy?: string;
    /**
     * Formats the optimizer may serve, chosen from the Accept header in this
     * order. Defaults to `["image/webp"]`, as in Next.js.
     */
    formats?: Array<"image/avif" | "image/webp">;
    /**
     * Bytes of optimized images the Node.js server keeps in
     * `<outDir>/cache/images`. `0` disables the cache, as in Next.js.
     */
    maximumDiskCacheSize?: number;
    /** Redirects the Node.js server follows for a remote image source. Defaults to 3. */
    maximumRedirects?: number;
    /** Least max-age, in seconds, of an image the endpoint serves as-is. Defaults to 14400. */
    minimumCacheTTL?: number;
    /**
     * Most bytes the endpoint reads of a GIF, PNG or WebP source bound for an
     * image optimizer (while detecting animation and while streaming to the
     * optimizer) before answering 413. Other sources stream unbounded.
     * Defaults to 50000000.
     */
    maximumResponseBody?: number;
  };
  /**
   * Enable React Strict Mode. When `true`, the client root is wrapped in
   * `<React.StrictMode>` so React runs its dev-only strict checks (double-
   * invoked effects/render, deprecation warnings). `null`/unset resolves per
   * router: OFF for the Pages Router, ON for the App Router — matching Next.js.
   * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/reactStrictMode
   */
  reactStrictMode?: boolean | null;
  /** Build output mode: 'export' for full static export, 'standalone' for single server */
  output?: "export" | "standalone";
  /** Seconds a static page may take to generate. Next.js defaults it to 60. */
  staticPageGenerationTimeout?: number;
  /**
   * Next.js build directory (default `.next`). vinext builds into `dist/`, so
   * the option only matters with `output: "export"`, where a custom value names
   * the export destination, like Next.js.
   */
  distDir?: string;
  /** File extensions treated as routable pages/routes (Next.js pageExtensions) */
  pageExtensions?: string[];
  /** The workspace root file tracing (and Turbopack) start from. */
  outputFileTracingRoot?: string;
  /** Turbopack-compatible module resolution options. */
  turbopack?: {
    root?: string;
    resolveAlias?: Record<string, unknown>;
    resolveExtensions?: string[];
    [key: string]: unknown;
  };
  /**
   * Module specifiers that are required for side effects on the client before
   * hydration, in array order, ahead of the user's `instrumentation-client.{ts,js}`.
   * Each entry may be a bare npm package name or a path relative to the project root.
   */
  instrumentationClientInject?: string[];
  /** Extra origins allowed to access the dev server. */
  allowedDevOrigins?: string[];
  /** Maximum age in seconds for stale ISR entries before blocking regeneration. */
  expireTime?: number;
  /**
   * Maximum total length (in characters) of the preload `Link` header emitted
   * during App Router SSR. React drops whole entries once the limit is
   * exceeded; `0` disables emission entirely. Defaults to 6000.
   * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/reactMaxHeadersLength
   */
  reactMaxHeadersLength?: number;
  /** User agents that require blocking metadata in the initial head. */
  htmlLimitedBots?: RegExp | string;
  /**
   * Enable Cache Components (Next.js 16).
   * When true, enables the "use cache" directive for pages, components, and functions.
   * Replaces the removed experimental.ppr and experimental.dynamicIO flags.
   */
  cacheComponents?: boolean;
  /**
   * Partial Prefetching (Next.js 16): with Cache Components, a `<Link>`
   * prefetches only the App Shell of its target, and `<Link prefetch={true}>`
   * prefetches the page's cached content without its dynamic data. A segment
   * opts in alone with `export const prefetch = "partial"`.
   */
  partialPrefetching?: boolean;
  /**
   * Enables source maps while generating static pages.
   * Helps with errors during the prerender phase in `vite build`.
   * Defaults to `true`. Set to `false` to disable.
   */
  enablePrerenderSourceMaps?: boolean;
  /** Transpile packages (Vite handles this natively) */
  transpilePackages?: string[];
  /**
   * Packages that should be treated as server-external (not bundled by Vite).
   * Corresponds to Next.js `serverExternalPackages` (or the legacy
   * `experimental.serverComponentsExternalPackages`).
   */
  serverExternalPackages?: string[];
  /**
   * Bundle the Pages Router server's `node_modules` dependencies instead of
   * loading them from `node_modules` at runtime. Next.js defaults it to
   * `false` (packages/next/src/server/config-shared.ts:2506).
   */
  bundlePagesRouterDependencies?: boolean;
  /**
   * Extra files to include in (or exclude from) traced server output, keyed by
   * route glob. Values are globs relative to the project root.
   */
  outputFileTracingIncludes?: Record<string, string[]>;
  outputFileTracingExcludes?: Record<string, string[]>;
  /** Webpack config (ignored — we use Vite) */
  webpack?: unknown;
  /**
   * Compiler options for build-time code transforms.
   * vinext supports the subset that maps to Vite-compatible transforms.
   */
  compiler?: {
    /** Remove `console.*` calls from the client bundle. */
    removeConsole?: boolean | { exclude?: string[] };
    /**
     * Emotion's SWC transform and `@emotion/react` JSX runtime.
     * Mirrors Next.js `compiler.emotion`.
     * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/compiler#emotion
     */
    emotion?: EmotionConfig;
    /**
     * Inline compile-time constants in both client and server bundles.
     * Mirrors Next.js `compiler.define`.
     * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/compiler#define
     */
    define?: Record<string, string | number | boolean>;
    /**
     * Inline compile-time constants in server bundles only (not client).
     * Mirrors Next.js `compiler.defineServer`.
     */
    defineServer?: Record<string, string | number | boolean>;
  };
  /** Temporary opt-outs Next.js keeps for deprecated behavior. */
  deprecated?: {
    /**
     * Restore loose App Router matching instead of requiring every URL to
     * build a complete parallel route tree. Only `true` is accepted.
     */
    looseRouteMatching?: true;
  };
  experimental?: {
    /** Enables hard-navigation recovery when App Router navigation rendering fails. */
    appNavFailHandling?: boolean;
    /**
     * Enables the experimental App Router gesture transition API:
     * `useRouter().experimental_gesturePush()`.
     */
    gestureTransition?: boolean;
    /**
     * Passes a start event (`id`, `timestamp`, `fromRoutes`, `prefetchIntent`)
     * as the third argument of the instrumentation-client
     * `onRouterTransitionStart` hook. Without it the hook receives `null`.
     */
    instrumentationClientRouterTransitionEvents?: boolean;
    /**
     * Swaps the App Router's entry points (the navigator operations and the
     * Server Action door) for the concurrent router queue in the browser
     * bundle. In Next.js 16.4.6 the concurrent side is a stub whose every
     * operation throws (client/components/concurrent-router-queue.ts).
     */
    concurrentRouterQueue?: boolean;
    /**
     * Resolves each parallel route's metadata on its own branch and shows one
     * branch's head, as Next.js 16.4's opt-in resolver does
     * (lib/metadata/resolve-metadata-parallel.ts).
     */
    parallelRouteMetadata?: boolean;
    /**
     * Enables `useOffline()` from `next/offline` and the App Router's offline
     * retry: a navigation, Server Action or prefetch that loses the network
     * waits for it to return and runs again.
     */
    useOffline?: boolean;
    /**
     * Lets the client segment cache plan a route it has no entry for from a
     * known URL of the same route (Next.js's `matchKnownRoute`). On unless
     * set to `false` (server/config-shared.ts:2411, v16.4.6).
     */
    optimisticRouting?: boolean;
    /** Enables `with { type: "bytes" }` on ESM imports, as Turbopack does. */
    turbopackImportTypeBytes?: boolean;
    /** SWC Wasm plugins as `[name, options]`, run on app code (config-shared.ts:717). */
    swcPlugins?: Array<[string, Record<string, unknown>]>;
    /**
     * Enables App Router Segment Cache prefetch inlining. When provided as an
     * object, thresholds are resolved with Next.js defaults and non-finite
     * values are clamped to Number.MAX_SAFE_INTEGER.
     */
    prefetchInlining?: boolean | { maxBundleSize?: number; maxSize?: number };
    /**
     * Seconds before a `"use cache"` fill is considered stalled. Defaults to
     * 90% of `staticPageGenerationTimeout`. A prerender clamps it to that.
     */
    useCacheTimeout?: number;
    /** Header names forwarded by Pages Router `res.revalidate()` internal requests. */
    allowedRevalidateHeaderKeys?: string[];
    /**
     * Subresource Integrity for App Router script tags. When `algorithm` is
     * set, production HTML carries an `integrity` attribute on the bootstrap
     * module and the chunks it preloads.
     */
    sri?: { algorithm?: SriAlgorithm };
    /** Static generation workers (Next.js defaults to cores - 1). */
    cpus?: number;
    /** One static generation worker per free GB of memory, at least 4. */
    memoryBasedWorkersCount?: boolean;
    /** Attempts per route during static generation (default 1). */
    staticGenerationRetryCount?: number;
    /** Routes each static generation worker renders at once (default 8). */
    staticGenerationMaxConcurrency?: number;
    /** Minimum routes given to each static generation worker (default 25). */
    staticGenerationMinPagesPerWorker?: number;
    [key: string]: unknown;
  };
  /**
   * Path to a custom cache handler module (e.g., KV, Redis, DynamoDB).
   * Accepts relative paths, absolute paths, or file:// URLs from import.meta.resolve().
   * When "type": "module" is set in package.json, use import.meta.resolve() instead of
   * require.resolve() to get a valid path.
   */
  cacheHandler?: string;
  /**
   * Maximum memory size (bytes) for the default in-memory cache handler.
   * Set to 0 to disable in-memory caching entirely.
   */
  cacheMaxMemorySize?: number;
  /**
   * Custom build ID generator. If provided, called once at build/dev start.
   * Must return a non-empty string, or null to use the default random ID.
   */
  generateBuildId?: () => string | null | Promise<string | null>;
  /** Identifier for deployment-aware cache keys and version skew protection. */
  deploymentId?: string;
  /** Any other options */
  [key: string]: unknown;
};

type NextConfigFactory = (
  phase: string,
  opts: { defaultConfig: NextConfig },
) => NextConfig | Promise<NextConfig>;

export type NextConfigInput = NextConfig | NextConfigFactory;

type VinextNextConfigPlugin = {
  [VINEXT_NEXT_CONFIG_PLUGIN_PROPERTY]?: NextConfigInput | null;
};

export async function findVinextNextConfigInPlugins(
  plugins: PluginOption[] | undefined,
): Promise<NextConfigInput | null> {
  const flattened = await flattenPluginOptions(plugins);

  for (const plugin of flattened) {
    if (!isUnknownRecord(plugin)) continue;
    const nextConfig = (plugin as VinextNextConfigPlugin)[VINEXT_NEXT_CONFIG_PLUGIN_PROPERTY];
    if (nextConfig) return nextConfig;
  }

  return null;
}

/**
 * Resolved configuration with all async values awaited.
 */
export type ResolvedNextConfig = {
  env: Record<string, string>;
  basePath: string;
  /**
   * Resolved `assetPrefix` from next.config.
   *
   * Empty string when unset. Trailing slashes are trimmed. May be either:
   *  - a path prefix beginning with `/` (e.g. `"/custom-asset-prefix"`), or
   *  - an absolute URL with `http(s)://` origin (e.g. `"https://cdn.example.com"`
   *    or `"https://cdn.example.com/sub"`).
   *
   * Mirrors Next.js semantics — `assetPrefix` controls emitted asset URLs
   * only; route URLs continue to live under `basePath`.
   *
   * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/assetPrefix
   */
  assetPrefix: string;
  trailingSlash: boolean;
  skipTrailingSlashRedirect: boolean;
  /** Whether the Node production server compresses responses (`compress`, default true). */
  compress: boolean;
  /** Whether pages and static files get an ETag (`generateEtags`, default true). */
  generateEtags: boolean;
  skipProxyUrlNormalize: boolean;
  /**
   * The build's TypeScript step (build/typescript/type-check.ts). Each flag is
   * present only when it departs from Next.js's default.
   */
  typescript: {
    tsconfigPath?: string;
    /** `typescript.ignoreBuildErrors`: skip the type check, still complete the tsconfig. */
    ignoreBuildErrors?: true;
    /** `experimental.useTypeScriptCli: false`: check with the compiler API instead of `tsc`. */
    useTypeScriptApi?: true;
    /** `experimental.strictRouteTypes`: leave the generated route types out of the default include. */
    strictRouteTypes?: true;
  };
  output: "" | "export" | "standalone";
  /** Configured `distDir`, as written by the user (default `.next`). */
  distDir: string;
  /**
   * The configured workspace root: `outputFileTracingRoot`, else
   * `turbopack.root`, made absolute. Unset when neither is configured; Next.js
   * then infers it (see `utils/find-root.ts`).
   */
  outputFileTracingRoot: string | undefined;
  pageExtensions: string[];
  resolveExtensions: string[] | null;
  serverResolveExtensions: string[] | null;
  instrumentationClientInject: string[];
  /** Route manifest injected by Next.js-compatible instrumentation plugins. */
  instrumentationClientRouteManifest: string | undefined;
  /** Server globals injected into instrumentation.ts by wrapped webpack configs. */
  instrumentationServerValueInjections: Record<string, unknown>;
  /**
   * Server instrumentation modules adapters and config wrappers contribute,
   * run before the project's instrumentation file (vercel/next.js#100658).
   */
  instrumentationInject: string[];
  cacheComponents: boolean;
  /**
   * `experimental.useCache`, which Next.js backfills from `cacheComponents`
   * when unset (server/config.ts). Only the route segment config check reads
   * it: vinext compiles `"use cache"` either way.
   */
  useCache: boolean;
  /**
   * Strict App Router route matching (Next.js's default since
   * vercel/next.js#97397): on unless `deprecated.looseRouteMatching` is set or
   * `experimental.explicitParallelRouteChildren` is `false`.
   */
  strictRouteMatching: boolean;
  /**
   * `typedRoutes` (or its moved `experimental.typedRoutes` alias): typegen also
   * writes typed links (`link.d.ts`).
   */
  typedRoutes: boolean;
  /**
   * Only include `children` in a parallel route layout when an ordinary
   * branch declares content for it (`experimental.explicitParallelRouteChildren`,
   * default `true`).
   */
  explicitParallelRouteChildren: boolean;
  /** `partialPrefetching`, which only takes effect with `cacheComponents`. */
  partialPrefetching: boolean;
  /**
   * `experimental.cachedNavigations`: lets the client cache the static stage of
   * navigation responses. Requires `cacheComponents`.
   */
  cachedNavigations: boolean;
  appNavFailHandling: boolean;
  /** `experimental.instrumentationClientRouterTransitionEvents`. */
  instrumentationClientRouterTransitionEvents: boolean;
  /** `experimental.concurrentRouterQueue`. */
  concurrentRouterQueue: boolean;
  /**
   * Enables the experimental App Router gesture transition API:
   * `useRouter().experimental_gesturePush()`.
   */
  gestureTransition: boolean;
  /** `experimental.parallelRouteMetadata`: resolve metadata per parallel branch. */
  parallelRouteMetadata: boolean;
  /** `experimental.useOffline`: `next/offline` and the App Router's offline retry. */
  useOffline: boolean;
  /** `experimental.optimisticRouting`, on by default as in Next.js. */
  optimisticRouting: boolean;
  /** `experimental.turbopackImportTypeBytes`: `import x from "./f" with { type: "bytes" }`. */
  turbopackImportTypeBytes: boolean;
  /**
   * `experimental.swcPlugins`, keeping only `[name, options]` pairs as
   * Next.js's `getBaseSWCOptions` does (`filter(Array.isArray)`,
   * build/swc/options.ts:118). Names are resolved when the transform runs.
   */
  swcPlugins: Array<[string, unknown]>;
  /**
   * Resolved `experimental.prefetchInlining` config. Next.js normalizes `true`
   * and partial object config into concrete thresholds.
   */
  prefetchInlining: PrefetchInliningConfig;
  /** Seconds a static page may take to generate (`staticPageGenerationTimeout`). */
  staticPageGenerationTimeout: number;
  /**
   * Seconds before a `"use cache"` fill is considered stalled
   * (`experimental.useCacheTimeout`, else 90% of `staticPageGenerationTimeout`).
   */
  useCacheTimeout: number;
  redirects: NextRedirect[];
  /**
   * Redirect sources the Pages Router's client router filter holds, set only
   * with `experimental.clientRouterFilterRedirects`. Like Next.js
   * (`createClientRouterFilter`), these are the sources of the user's own
   * redirects, before i18n and basePath processing, that have no params,
   * without a trailing slash.
   */
  clientRouterFilterRedirects: string[];
  /**
   * `experimental.clientRouterFilter` (default true). Like Next.js's
   * `__NEXT_CLIENT_ROUTER_FILTER_ENABLED` (build/define-env.ts:245), false
   * turns the Pages Router's client router filter off entirely.
   */
  clientRouterFilter: boolean;
  rewrites: {
    beforeFiles: NextRewrite[];
    afterFiles: NextRewrite[];
    fallback: NextRewrite[];
  };
  headers: NextHeader[];
  images: NextConfig["images"];
  i18n: NextI18nConfig | null;
  /** MDX remark/rehype/recma plugins extracted from @next/mdx config */
  mdx: MdxOptions | null;
  /** next-intl's message catalog loader rule from `createNextIntlPlugin`. */
  nextIntlCatalogLoader: NextIntlCatalogLoader | null;
  /** Explicit module aliases preserved from wrapped next.config plugins. */
  aliases: Record<string, string>;
  /**
   * Alias keys mapped to `false` (`turbopack.resolveAlias` or the webpack
   * `resolve.alias`): the request resolves to an empty module. A key with a
   * `*` is a wildcard, like the string aliases.
   */
  emptyAliases: string[];
  /**
   * `experimental.turbopackLocalPostcssConfig`: a CSS file uses the PostCSS
   * config nearest to it, falling back to the project root's.
   */
  turbopackLocalPostcssConfig: boolean;
  /** Extra allowed origins for dev server access (from allowedDevOrigins). */
  allowedDevOrigins: string[];
  /** Extra allowed origins for server action CSRF validation (from experimental.serverActions.allowedOrigins). */
  serverActionsAllowedOrigins: string[];
  /** Header names forwarded by Pages Router `res.revalidate()` internal requests. */
  allowedRevalidateHeaderKeys: string[];
  /** Packages whose barrel imports should be optimized (from experimental.optimizePackageImports). */
  optimizePackageImports: string[];
  /** Packages explicitly requested for server/client transpilation. */
  transpilePackages: string[];
  /** Allow source imports from outside the project root (experimental.externalDir). */
  externalDir: boolean;
  /** Ignore a project Babel config (experimental.forceSwcTransforms). */
  forceSwcTransforms: boolean;
  /** Packages treated as application code by Turbopack's foreign-code condition. */
  turbopackTranspilePackages: string[];
  /** Globs of `turbopack.rules` (and `experimental.turbo.rules`). */
  turbopackRuleGlobs: string[];
  /** `turbopack.rules`, one entry per rule item. vinext runs their loaders and module types. */
  turbopackRules: TurbopackRule[];
  /**
   * The `module.rules` the `webpack()` callback adds, from the client and the
   * server probe. Empty when the config has a Turbopack config, which makes
   * `next build` ignore the webpack config.
   */
  webpackLoaderRules: { client: unknown[]; server: unknown[] };
  /** Whether next.config has a `webpack` function, which may add loaders vinext doesn't run. */
  customWebpackConfig: boolean;
  /** Inline app CSS into production HTML (from experimental.inlineCss). */
  inlineCss: boolean;
  /** Whether `experimental.nextScriptWorkers` (Partytown for next/script) is on. */
  nextScriptWorkers: boolean;
  /** Enable standalone route-miss 404 handling (from experimental.globalNotFound). */
  globalNotFound: boolean;
  /** Parsed body size limit for server actions in bytes (from experimental.serverActions.bodySizeLimit). Defaults to 1MB. */
  serverActionsBodySizeLimit: number;
  /** Verbatim body size limit config value (e.g. "2mb") for the "Body exceeded {limit} limit" error. Defaults to "1 MB". */
  serverActionsBodySizeLimitLabel: string;
  /** Route-level expire fallback in seconds for ISR entries with numeric revalidate. */
  expireTime: number;
  /**
   * Maximum total length (in characters) of the preload `Link` header emitted
   * during App Router SSR. `0` disables emission. Defaults to 6000.
   */
  reactMaxHeadersLength: number;
  /** Serialized htmlLimitedBots regexp source from next.config. */
  htmlLimitedBots: string | undefined;
  /**
   * Packages that should be treated as server-external (not bundled by Vite).
   * Sourced from `serverExternalPackages` or the legacy
   * `experimental.serverComponentsExternalPackages` in next.config.
   */
  serverExternalPackages: string[];
  /**
   * `bundlePagesRouterDependencies` (or the deprecated
   * `experimental.bundlePagesExternals`). When `false`, the default, the
   * Pages Router server keeps its `node_modules` dependencies external, as
   * Next.js does (packages/next/src/build/handle-externals.ts:387,
   * crates/next-core/src/next_server/context.rs:209).
   */
  bundlePagesRouterDependencies: boolean;
  /**
   * `outputFileTracingIncludes` / `outputFileTracingExcludes`: route-glob keys
   * mapped to project-root-relative file globs. Malformed values are dropped.
   */
  outputFileTracingIncludes: Record<string, string[]>;
  outputFileTracingExcludes: Record<string, string[]>;
  /** Enable sourcemaps for prerender error stack traces. Defaults to true. */
  enablePrerenderSourceMaps: boolean;
  /**
   * How the prerender phase schedules routes: `experimental.cpus`,
   * `memoryBasedWorkersCount` and the `staticGeneration*` keys.
   */
  staticGeneration: StaticGenerationConfig;
  /**
   * Enable App Shell prefetching (from experimental.appShells).
   * Plumbing-only in vinext — the flag is accepted and forwarded to the client
   * bundle via `process.env.__NEXT_APP_SHELLS`, but actual App Shell behavior
   * requires the segment-cache architecture which is not yet implemented.
   */
  appShells: boolean;
  /**
   * `experimental.prepareNavigation`: exposes `router.experimental_prepare()`
   * (vercel/next.js#101050).
   */
  prepareNavigation: boolean;
  /** Resolved build ID (from generateBuildId, or a random UUID if not provided). */
  buildId: string;
  /** Resolved deployment ID from next.config.js or NEXT_DEPLOYMENT_ID. */
  deploymentId: string | undefined;
  /**
   * Path to a custom cache handler module. file:// URLs are resolved to
   * filesystem paths via fileURLToPath() during config resolution.
   */
  cacheHandler: string | undefined;
  /**
   * Maximum memory size (bytes) for the default in-memory cache handler.
   * Set to 0 to disable in-memory caching entirely.
   */
  cacheMaxMemorySize: number | undefined;
  /**
   * Concatenated hash salt from `experimental.outputHashSalt` config option
   * and `NEXT_HASH_SALT` environment variable. Empty string when neither is set.
   * When non-empty, mix into content-addressed output filenames so hash values
   * change without modifying source — useful for cache-busting after CDN poisoning.
   */
  hashSalt: string;
  /**
   * Raw `sassOptions` object from next.config (or `null` when unset). vinext
   * passes the relevant keys through to Vite's `css.preprocessorOptions.scss`
   * so SCSS variables defined via `additionalData` / `prependData`, partials
   * resolved via `includePaths` / `loadPaths`, and a custom `implementation`
   * all behave the same as in Next.js.
   *
   * Kept loose (`Record<string, unknown> | null`) to match Next.js's typing —
   * the object is forwarded to Sass and may contain any modern Sass option.
   */
  sassOptions: Record<string, unknown> | null;
  /**
   * When enabled, strip `console.*` calls from the client bundle.
   * Mirrors Next.js `compiler.removeConsole` option.
   * `true` strips all console calls; `{ exclude: ["error"] }` strips all
   * except the specified method names (case-insensitive).
   */
  removeConsole: boolean | { exclude: string[] };
  /** Mirrors Next.js `compiler.emotion`; `false` when unset. */
  emotion: EmotionConfig;
  /**
   * Mirrors Next.js `experimental.disableOptimizedLoading`. When `false`
   * (the default), Pages Router page scripts are emitted with `defer` in
   * `<head>` so the browser can prefetch them in parallel with HTML parsing.
   * When `true`, scripts are emitted without `defer` (legacy behaviour).
   *
   * See `.nextjs-ref/packages/next/src/pages/_document.tsx` (`getScripts` →
   * `defer={!disableOptimizedLoading}`) and the upstream
   * `test/e2e/optimized-loading` test fixture.
   */
  disableOptimizedLoading: boolean;
  /** Cross-origin mode applied to framework scripts and preload links. */
  crossOrigin: "anonymous" | "use-credentials" | undefined;
  /**
   * Subresource Integrity hash algorithm for App Router script tags (from
   * `experimental.sri.algorithm`). `undefined` emits no `integrity` attributes.
   */
  sriAlgorithm: SriAlgorithm | undefined;
  /**
   * Resolved `reactStrictMode` from next.config, preserved as `boolean | null`
   * so each router can apply its own default (Next.js resolves `null` to OFF
   * for the Pages Router and ON for the App Router). When the effective value
   * is `true`, the client root is wrapped in `<React.StrictMode>`.
   *
   * See `.nextjs-ref/packages/next/src/build/define-env.ts`
   * (`__NEXT_STRICT_MODE` / `__NEXT_STRICT_MODE_APP`).
   */
  reactStrictMode: boolean | null;
  /**
   * Mirrors Next.js `experimental.scrollRestoration`. When true, the Pages
   * Router client takes ownership of browser history scroll restoration by
   * setting `window.history.scrollRestoration = "manual"` and snapshotting
   * scroll positions per history entry.
   */
  scrollRestoration: boolean;
  /**
   * Build-time constant replacement map applied to BOTH client and server
   * bundles. Sourced from `compiler.define` in next.config. Values are
   * pre-serialized via `JSON.stringify` so they can be fed straight into
   * Vite's `define` config (which expects strings of source code).
   *
   * Mirrors Next.js — strings, numbers, and booleans are accepted; other
   * value shapes are dropped.
   * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/compiler#define
   */
  compilerDefine: Record<string, string>;
  /**
   * Build-time constant replacement map applied to SERVER bundles only
   * (RSC + SSR + middleware). Sourced from `compiler.defineServer` in
   * next.config. Same serialization rules as `compilerDefine`. Client
   * bundles intentionally never see these substitutions, so referencing
   * a `defineServer` identifier from the browser stays as the raw
   * identifier (typically resolving to `undefined`).
   */
  compilerDefineServer: Record<string, string>;
  /**
   * Allow-list of keys, sourced from `experimental.clientTraceMetadata`,
   * to forward from the active OpenTelemetry context into the SSR HTML head
   * as `<meta>` tags. `undefined` (or empty) disables injection.
   *
   * Mirrors Next.js: packages/next/src/server/lib/trace/utils.ts (getTracedMetadata).
   */
  clientTraceMetadata: string[] | undefined;
  /**
   * App Router client cache freshness windows in seconds, sourced from
   * `experimental.staleTimes`. Controls how long prefetched route segments
   * are considered fresh in the client-side router cache.
   *
   * `dynamic` applies to partial/dynamic prefetches (default 0 — no reuse).
   * `static` applies to full-route prefetches (default 300 — 5 minutes).
   * Mirrors Next.js' `process.env.__NEXT_CLIENT_ROUTER_{DYNAMIC,STATIC}_STALETIME`.
   */
  staleTimes: { dynamic: number; static: number };
  /**
   * `cacheLife` profiles (or legacy `experimental.cacheLife`) merged over the
   * built-ins with Next.js's rules; read by the `cacheLife()` shim.
   */
  cacheLife: Record<string, CacheLifeConfig>;
  /**
   * Mirrors Next.js `experimental.useLightningcss`. When `true`, switch
   * Vite's CSS pipeline from PostCSS to lightningcss for both transforms
   * and minification, so the user's `lightningCssFeatures` config takes
   * effect (without this flag set, Next.js's own
   * `lightningCssFeatures` option is also a no-op).
   *
   * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/useLightningcss
   */
  useLightningcss: boolean;
  /**
   * Resolved `experimental.lightningCssFeatures` from next.config, converted
   * from dash-case feature names into the numeric bitmask form expected by
   * the lightningcss `transform()` API (`include` / `exclude` options). When
   * the user did not supply the option, both masks are `0` (a no-op).
   *
   * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/lightningCssFeatures
   */
  lightningCssFeatures: { include: number; exclude: number };
};

// Mirrors Next.js's accepted set in packages/next/src/shared/lib/constants.ts
// (`.js`/`.mjs`/`.ts`/`.mts`) and adds `.cjs` for parity with vinext's own
// loader, which has historically accepted CJS configs as well. The order is
// significant: findNextConfigPath returns the first match, so prefer the more
// modern flavours first.
const CONFIG_FILES = [
  "next.config.ts",
  "next.config.mts",
  "next.config.mjs",
  "next.config.js",
  "next.config.cjs",
];
const DEFAULT_EXPIRE_TIME = 31_536_000;
const DEFAULT_TRANSPILED_PACKAGES = ["geist"];

/**
 * Default cap for the App Router preload `Link` header length, matching the
 * Next.js `defaultConfig.reactMaxHeadersLength`.
 * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/reactMaxHeadersLength
 */
const DEFAULT_REACT_MAX_HEADERS_LENGTH = 6000;
// Next.js's `staticPageGenerationTimeout` default (config-shared.ts).
const DEFAULT_STATIC_PAGE_GENERATION_TIMEOUT = 60;

/**
 * Check whether an error indicates a CJS module was loaded in an ESM context
 * (i.e. the file uses `require()` which is not available in ESM).
 */
function isCjsError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const msg = e.message;
  return (
    msg.includes("require is not a function") ||
    msg.includes("require is not defined") ||
    msg.includes("exports is not defined") ||
    msg.includes("module is not defined") ||
    msg.includes("__dirname is not defined") ||
    msg.includes("__filename is not defined")
  );
}

function readConfigSource(configPath: string): string {
  try {
    return fs.readFileSync(configPath, "utf8");
  } catch {
    return "";
  }
}

// Dev-server phase is the safe default for config loading: it enables all
// optional config sections (headers, redirects, rewrites) without triggering
// build-only behaviour. Used in two default parameter values below to avoid
// repeating PHASE_DEVELOPMENT_SERVER inline.
const DEFAULT_PHASE = PHASE_DEVELOPMENT_SERVER;

/**
 * Emit a warning when config loading fails, with a targeted hint for
 * known plugin wrappers that are unnecessary in vinext.
 */
function warnConfigLoadFailure(filename: string, err: Error): void {
  const msg = err.message ?? "";
  const stack = err.stack ?? "";
  const isNextIntlPlugin =
    msg.includes("next-intl") ||
    stack.includes("next-intl/plugin") ||
    stack.includes("next-intl/dist");

  console.log();
  console.error(`[vinext] Failed to load ${filename}: ${msg}`);
  console.log();
  if (isNextIntlPlugin) {
    console.warn(
      "[vinext] Hint: createNextIntlPlugin() is not needed with vinext. " +
        "Remove the next-intl/plugin wrapper from your next.config — " +
        "vinext auto-detects next-intl and registers the i18n config alias automatically.",
    );
  }
}

/**
 * The `defaultConfig` handed to a function-form next.config. Next.js passes
 * its full `defaultConfig` (packages/next/src/server/config-shared.ts); vinext
 * passes the subset configs are known to read, with values matching Next.js,
 * so `[...defaultConfig.pageExtensions, "page.js"]` works. Fresh per call so a
 * config that mutates it cannot leak into later loads.
 */
function createFunctionConfigDefaults(): NextConfig {
  return { pageExtensions: [...DEFAULT_PAGE_EXTENSIONS], compress: true, generateEtags: true };
}

/**
 * Resolve a Next-style config value, calling it if it's a function-form config
 * (Next.js supports `module.exports = (phase, opts) => config`).
 */
async function resolveConfigValue(
  config: unknown,
  phase: string = DEFAULT_PHASE,
): Promise<NextConfig> {
  if (typeof config === "function") {
    const result = await config(phase, {
      defaultConfig: createFunctionConfigDefaults(),
    });
    return result as NextConfig;
  }
  return config as NextConfig;
}

/**
 * Named export attached by `cjsGlobalsInjectorPlugin` when the source
 * statically looks like it assigns to `module.exports`. Holds the wrapper
 * `module` object so {@link unwrapConfig} can read back the user's CJS-style
 * export. Pure-ESM configs skip the wrapper entirely and rely on the ESM
 * `default` export instead.
 */
const VINEXT_CJS_EXPORTS_KEY = "__vinext_cjs_exports";

/**
 * Companion named export pointing at the initial empty `{}` that the wrapper
 * is constructed with. Lets {@link unwrapConfig} distinguish "user reassigned
 * or mutated module.exports" from "module.exports is still the untouched
 * empty wrapper" — the latter happens when {@link reassignsModuleExports}
 * matches inside a string or comment (a harmless false positive that should
 * still fall through to the ESM `default` export).
 */
const VINEXT_CJS_INITIAL_KEY = "__vinext_cjs_initial_exports";

/**
 * Unwrap the config value from a loaded module namespace.
 *
 * Prefers `module.exports` (CJS style) when the config file reassigned it,
 * otherwise falls back to `default`/the namespace itself. Mirrors Next.js's
 * behaviour, where the config is loaded through `Module._compile` and CJS
 * assignments override any ESM-style exports.
 *
 * The presence of the `__vinext_cjs_exports` named export is the static
 * signal (set by `cjsGlobalsInjectorPlugin` when `reassignsModuleExports`
 * matched) that this file might use CJS-style exports. We then disambiguate
 * "user actually touched module.exports" from "static heuristic was a false
 * positive" by comparing identity against the initial empty wrapper: if
 * `module.exports` is still the original `{}`, fall back to ESM `default`.
 */
async function unwrapConfig(
  // oxlint-disable-next-line typescript/no-explicit-any
  mod: any,
  phase: string = PHASE_DEVELOPMENT_SERVER,
): Promise<NextConfig> {
  const cjsModule = mod?.[VINEXT_CJS_EXPORTS_KEY];
  const cjsExports = cjsModule?.exports;
  const cjsInitial = mod?.[VINEXT_CJS_INITIAL_KEY];
  const userTouchedExports =
    cjsExports !== undefined &&
    cjsExports !== null &&
    // Either reassigned outright, or mutated keys on the initial object.
    (cjsExports !== cjsInitial ||
      (typeof cjsExports === "object" && Object.keys(cjsExports).length > 0));
  if (userTouchedExports) {
    return await resolveConfigValue(cjsExports, phase);
  }
  return await resolveConfigValue(mod.default ?? mod, phase);
}

/**
 * Resolve a path through filesystem symlinks, falling back to the original
 * path when the file does not exist (e.g. virtual ids, query-suffixed ids).
 * Output is forward-slashed so it compares consistently with pathslash
 * results (fs.realpathSync returns backslashes on Windows).
 */
function safeRealpath(p: string): string {
  try {
    return toSlash(fs.realpathSync(p));
  } catch {
    return p;
  }
}

/**
 * Whole-word substring check for any of the CJS-style globals that the
 * injector plugin would shim. Used to skip the transform entirely for the
 * common case where the config is pure ESM (no `__filename`, `__dirname`,
 * `require`, `module`, or `exports` references).
 *
 * False positives are harmless: a comment, string literal, or unrelated
 * identifier like `node:module` will trigger the transform unnecessarily,
 * but the resulting injection is idempotent and the loaded config is
 * unaffected. False negatives would be a correctness bug, so we err on the
 * side of matching too eagerly.
 *
 * Note: `\bexports\b` does not match `export default` (different word
 * boundaries), and `\brequire\b` does not match `requireSomething`.
 */
export function referencesCjsGlobals(source: string): boolean {
  return /\b(?:__filename|__dirname|require|module|exports)\b/.test(source);
}

/**
 * Static heuristic: returns true when the source appears to assign to
 * `module.exports` — either via `module.exports = …`, `module.exports.foo = …`,
 * or `module.exports[…] = …`. Used to decide whether the injector plugin
 * needs to wire up the wrapper `module` object so {@link unwrapConfig} can
 * read back the user's CJS-style export.
 *
 * Pure-ESM configs skip the wrapper entirely, which means a faster transform
 * (no extra `export const` line) and a simpler unwrap path (no need to
 * disambiguate "initial empty object" from "user reassigned to {}").
 *
 * Like {@link referencesCjsGlobals}, false positives are harmless: at worst
 * we emit an unused `__vinext_cjs_exports` named export, and `unwrapConfig`
 * still prefers it (it points at an empty object, which then gets treated
 * as the config — equivalent to today's sentinel logic for pure-ESM files
 * that happen to mention `module.exports` only in a string).
 */
export function reassignsModuleExports(source: string): boolean {
  // Match `module.exports` followed by `=` (not `==` / `===`), `.identifier =`,
  // or `[...] =`. Whitespace allowed around the dot.
  return /\bmodule\s*\.\s*exports\b\s*(?:=(?!=)|\.\s*[A-Za-z_$][\w$]*\s*=(?!=)|\[)/.test(source);
}

/**
 * Vite plugin that prepends CJS-style globals (`__filename`, `__dirname`,
 * `module`, `exports`, `require`) to the next.config.* source before
 * Vite's module runner evaluates it.
 *
 * Next.js's `next.config.ts` loader (packages/next/src/build/next-config-ts/
 * transpile-config.ts → require-hook.ts) feeds the file through Node's
 * `Module._compile`, which provides these CJS globals even when the source
 * uses ESM syntax. Upstream test fixtures in `test/e2e/app-dir/next-config-ts*`
 * rely on that, e.g. `node-api-cjs/next.config.ts` reads
 * `fs.readFileSync(path.join(__dirname, 'foo.txt'), 'utf8')`. vinext loads
 * configs through Vite's ESM-only module runner, so we inject the same
 * globals as plain `const` declarations.
 *
 * For configs that don't reference any CJS global (the common case — every
 * upstream `next-config-ts` fixture except `node-api-cjs` is pure ESM) we
 * skip the transform entirely; see {@link referencesCjsGlobals}.
 *
 * `module.exports` reassignment is preserved by exposing the injected
 * `module` object as a named export (see {@link VINEXT_CJS_EXPORTS_KEY}) and
 * reading it back in {@link unwrapConfig}.
 */
function cjsGlobalsInjectorPlugin(configPath: string): {
  name: string;
  enforce: "pre";
  // oxlint-disable-next-line typescript/no-explicit-any
  transform(this: unknown, code: string, id: string): any;
} {
  // Resolve symlinks once so we can compare against the (possibly
  // symlink-resolved) id Vite passes to `transform`. On macOS, `/var/folders`
  // is a symlink to `/private/var/folders`, so the temp-dir path in tests
  // would otherwise mismatch.
  const normalizedTarget = safeRealpath(path.resolve(configPath));
  return {
    name: "vinext:next-config-cjs-globals",
    enforce: "pre",
    transform(code: string, id: string) {
      // Vite may pass an id with a query suffix (?v=...) or as a file URL.
      const idPath = id.startsWith("file://") ? fileURLToPath(id) : id.split("?")[0];
      const resolvedId = safeRealpath(path.resolve(idPath));
      if (resolvedId !== normalizedTarget) return null;

      // Fast path: skip the transform when the source contains no bareword
      // reference to any of the shimmed globals. The vast majority of
      // `next.config.ts` files are pure ESM (`export default { ... }`) and
      // pay no cost from this plugin.
      if (!referencesCjsGlobals(code)) return null;

      const dirname = path.dirname(normalizedTarget);
      // JSON.stringify produces safe JS string literals for paths.
      const filenameLiteral = JSON.stringify(normalizedTarget);
      const dirnameLiteral = JSON.stringify(dirname);
      const requireBaseLiteral = JSON.stringify(path.join(dirname, "package.json"));
      const hasOwnDirname = /\b(?:const|let|var)\s+__dirname\b/.test(code);
      const hasOwnFilename = /\b(?:const|let|var)\s+__filename\b/.test(code);
      const hasOwnRequire = /\b(?:const|let|var)\s+require\b/.test(code);

      // Only wire up the wrapper `module` object — and the corresponding
      // named export read by unwrapConfig — when the source statically looks
      // like it assigns to module.exports. Pure-ESM configs avoid the extra
      // export and the unwrap-by-wrapper code path.
      const needsModuleWrapper = reassignsModuleExports(code);
      const moduleLines = needsModuleWrapper
        ? `const __vinextInitialExports = {};\n` +
          `const module = { exports: __vinextInitialExports };\n` +
          `const exports = module.exports;\n` +
          `export const ${VINEXT_CJS_EXPORTS_KEY} = module;\n` +
          `export const ${VINEXT_CJS_INITIAL_KEY} = __vinextInitialExports;\n`
        : "";

      // Preamble runs after ESM imports are hoisted; the const bindings shadow
      // any global lookups the source would otherwise perform.
      const preamble =
        (hasOwnRequire
          ? ""
          : `import { createRequire as __vinextCreateRequire } from "node:module";\n`) +
        (hasOwnFilename ? "" : `const __filename = ${filenameLiteral};\n`) +
        (hasOwnDirname ? "" : `const __dirname = ${dirnameLiteral};\n`) +
        (hasOwnRequire ? "" : `const require = __vinextCreateRequire(${requireBaseLiteral});\n`) +
        moduleLines;

      return {
        code: preamble + code,
        map: null,
      };
    },
  };
}

export function findNextConfigPath(root: string): string | null {
  for (const filename of CONFIG_FILES) {
    const configPath = path.join(root, filename);
    if (fs.existsSync(configPath)) return configPath;
  }
  return null;
}

function hasConfigProperty(config: NextConfig, propertyPath: string): boolean {
  let current: unknown = config;
  for (const property of propertyPath.split(".")) {
    if (!isUnknownRecord(current) || current[property] === undefined) return false;
    current = current[property];
  }
  return true;
}

/**
 * The top-level keys of Next.js 16.4.6's next.config schema, a strictObject
 * (packages/next/src/server/config-schema.ts:539-700).
 */
const NEXT_CONFIG_SCHEMA_KEYS = new Set([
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
]);

/**
 * Next.js validates the user config against its schema and warns about what
 * fails (server/config.ts validateConfigSchema, :2667-2697). For a key the
 * strict top-level object doesn't know, zod's `unrecognized_keys` issue reads
 * "Unrecognized key(s) in object: 'a', 'b'", with no path at the top level
 * (shared/lib/zod.ts processZodErrorMessage). Nested objects aren't checked
 * here.
 */
export function unrecognizedNextConfigKeysWarning(
  config: NextConfig,
  configFileName: string,
): string | null {
  const unknownKeys = Object.keys(config).filter((key) => !NEXT_CONFIG_SCHEMA_KEYS.has(key));
  if (unknownKeys.length === 0) return null;
  return (
    `Invalid ${configFileName} options detected: \n` +
    `    Unrecognized key(s) in object: ${unknownKeys.map((key) => `'${key}'`).join(", ")}\n` +
    "See more info here: https://nextjs.org/docs/messages/invalid-next-config"
  );
}

const emittedConfigWarnings = new Set<string>();

function warnConfigOnce(message: string): void {
  if (emittedConfigWarnings.has(message)) return;
  emittedConfigWarnings.add(message);
  console.warn(message);
}

/** Names the active config source in messages: an inline config skips the disk file. */
function describeConfigSource(root: string, configSource: string | undefined): string {
  return configSource ?? path.basename(findNextConfigPath(root) ?? "next.config.js");
}

function warnDeprecatedConfigOptions(config: NextConfig, configFileName: string): void {
  const warnings = [
    [
      "experimental.middlewarePrefetch",
      `\`experimental.middlewarePrefetch\` is deprecated. Please use \`experimental.proxyPrefetch\` instead in ${configFileName}.`,
    ],
    [
      "experimental.middlewareClientMaxBodySize",
      `\`experimental.middlewareClientMaxBodySize\` is deprecated. Please use \`experimental.proxyClientMaxBodySize\` instead in ${configFileName}.`,
    ],
    [
      "experimental.externalMiddlewareRewritesResolve",
      `\`experimental.externalMiddlewareRewritesResolve\` is deprecated. Please use \`experimental.externalProxyRewritesResolve\` instead in ${configFileName}.`,
    ],
    [
      "skipMiddlewareUrlNormalize",
      `\`skipMiddlewareUrlNormalize\` is deprecated. Please use \`skipProxyUrlNormalize\` instead in ${configFileName}.`,
    ],
    [
      "experimental.instrumentationHook",
      `\`experimental.instrumentationHook\` is no longer needed, because \`instrumentation.js\` is available by default. You can remove it from ${configFileName}.`,
    ],
  ] as const;

  for (const [propertyPath, warning] of warnings) {
    if (hasConfigProperty(config, propertyPath)) warnConfigOnce(warning);
  }
  // Only a list with entries, as `userConfig.images?.domains?.length` in
  // Next.js's checkDeprecations (server/config.ts).
  if (config.images?.domains?.length) {
    warnConfigOnce(
      `\`images.domains\` is deprecated in favor of \`images.remotePatterns\`. Please update ${configFileName} to protect your application from malicious users.`,
    );
  }
  // Next.js drops nullish nested values before warning about a moved key.
  const experimental = readOptionalRecord(config.experimental);
  for (const key of [
    "skipTrailingSlashRedirect",
    "cacheComponents",
    "cacheLife",
    "typedRoutes",
  ] as const) {
    if (experimental?.[key] != null) {
      warnConfigOnce(
        `\`experimental.${key}\` has been moved to \`${key}\`. Please update your ${configFileName} file accordingly.`,
      );
    }
  }
}

/**
 * Next.js validates next.config against its schema before every build and dev
 * start, with either bundler, and turns the unrecognized
 * `experimental.turbopackPersistentCaching*` keys (renamed to
 * `turbopackFileSystemCacheFor{Dev,Build}`) into fatal errors instead of
 * warnings. Ported from `normalizeNextConfigZodErrors` and
 * `validateConfigSchema` in packages/next/src/server/config.ts.
 */
function rejectRemovedExperimentalOptions(config: NextConfig, configFileName: string): void {
  const experimental = readOptionalRecord(config.experimental);
  if (!experimental) return;
  // Zod reports every unrecognized key of `experimental` in one message, and
  // Next.js matches the old option names inside that message.
  const removedKeys = Object.keys(experimental).filter((key) =>
    key.includes("turbopackPersistentCaching"),
  );
  if (removedKeys.length === 0) return;

  const replacement = removedKeys.some((key) => key.includes("turbopackPersistentCachingForBuild"))
    ? "turbopackFileSystemCacheForBuild"
    : "turbopackFileSystemCacheForDev";
  const error = [
    `Unrecognized key(s) in object: ${removedKeys.map((key) => `'${key}'`).join(", ")} at "experimental"`,
    `Use 'experimental.${replacement}' instead.`,
    "Learn more: https://nextjs.org/docs/app/api-reference/config/next-config-js/turbopackFileSystemCache",
  ];
  throw new Error(
    [
      `Fatal next config errors found in ${configFileName} that must be fixed:`,
      ...error.map((line) => `    ${line}`),
      "These configuration options are required or have been migrated. Please update your configuration.",
      "See more info here: https://nextjs.org/docs/messages/invalid-next-config",
    ].join("\n"),
  );
}

export async function resolveNextConfigInput(
  config: NextConfigInput,
  phase: string = PHASE_DEVELOPMENT_SERVER,
): Promise<NextConfig> {
  // Inline vinext({ nextConfig }) already receives the config value itself,
  // not a module namespace object, so do not treat a "default" key specially.
  return await resolveConfigValue(config, phase);
}

/**
 * Load a CJS-flavoured next.config.{js,cjs} via createRequire.
 *
 * For `.cjs` (or `.js` in a non-type-module package) Node's loader picks the
 * right format automatically and `require()` just works. For `.js` in a
 * `"type": "module"` package, retry through the shared in-memory CommonJS
 * loader so nested local `.js` dependencies retain CommonJS semantics too.
 */
async function loadConfigViaRequire(
  configPath: string,
  root: string,
  phase: string,
): Promise<NextConfig> {
  const require = createRequire(path.join(root, "package.json"));
  try {
    return await unwrapConfig(require(configPath), phase);
  } catch (e) {
    // A `.cjs` config is CommonJS already, but a local `.js` file it requires
    // (`require("./relay.config")`) is an ES module to Node in a
    // `"type": "module"` package and throws "module is not defined". The
    // shared loader compiles such dependencies as CommonJS, as Next.js loads
    // them in the project vinext init made an ES module.
    const nestedCommonJs = configPath.endsWith(".cjs") && isCjsError(e);
    if (!nestedCommonJs && !shouldRetryAsCommonJs(e, configPath)) throw e;
    return await unwrapConfig(loadCommonJsModule(configPath), phase);
  }
}

/**
 * Find and load the next.config file from the project root.
 * Returns null if no config file is found.
 *
 * Attempts Vite's module runner first so TS configs and extensionless local
 * imports (e.g. `import "./env"`) resolve consistently. If loading fails due
 * to CJS constructs (`require`, `module.exports`), falls back to `createRequire`
 * so common CJS plugin wrappers (nextra, @next/mdx, etc.) still work, including
 * `next.config.js` files written in CJS syntax inside a `"type": "module"`
 * package (the common shape after `vinext init`).
 */
export async function loadNextConfig(
  root: string,
  phase: string = DEFAULT_PHASE,
): Promise<NextConfig | null> {
  selectDefaultBundler();
  return withConfigRoot(root, () =>
    withNextPackageIdentity(() => loadNextConfigWithPackageIdentity(root, phase)),
  );
}

async function loadNextConfigWithPackageIdentity(
  root: string,
  phase: string,
): Promise<NextConfig | null> {
  const configPath = findNextConfigPath(root);
  if (!configPath) return null;

  const filename = path.basename(configPath);
  const isTypeScriptConfig = /\.[cm]?ts$/.test(configPath);

  // Mirror Next.js: read `compilerOptions.paths` from the project's
  // tsconfig.json so aliased imports inside next.config.ts (e.g.
  // `import { foo } from '@/foo'`) resolve at config-load time. Next.js
  // passes `paths` and `baseUrl` to SWC; we thread both into Vite's resolver.
  // See packages/next/src/build/next-config-ts/transpile-config.ts.
  const tsconfigResolution = loadTsconfigResolutionForRoot(root);
  const tsconfigBaseUrl = isTypeScriptConfig ? tsconfigResolution.baseUrl : null;

  // Vite 8 (Rolldown) resolves tsconfig `baseUrl` bare imports natively via
  // `resolve.tsconfigPaths` (oxc-resolver). `paths` aliases are materialized
  // into `resolve.alias` so import.meta.glob and dynamic imports can see them.
  //
  // Note: installed packages stay externalized (so CJS config plugins like
  // `@next/mdx` that call `require`/`require.resolve` at runtime keep working).
  // baseUrl resolves bare imports that have no installed package of the same
  // name; it does not shadow an installed package with a baseUrl-local file.
  const useNativeTsconfigPaths = !!tsconfigBaseUrl;

  // Symlink-resolved config path, used by the `commonjs()` filter below to
  // exclude the config file itself. macOS uses /private/var symlinks, so
  // string-compare without realpath would falsely include the config.
  const normalizedConfigPath = safeRealpath(path.resolve(configPath));

  try {
    // Resolve and invoke the config inside the temporary Vite runner. This
    // keeps the runner alive while an async config performs deferred imports,
    // while preserving Vite's TS aliases, CJS shims, and fresh evaluation on
    // every load.
    const { runnerImport } = await import("vite");
    const virtualConfigId = "virtual:vinext-resolved-next-config";
    const resolvedVirtualConfigId = `\0${virtualConfigId}`;
    const configPathLiteral = JSON.stringify(configPath);
    const phaseLiteral = JSON.stringify(phase);
    const { module: mod } = await runnerImport<{ default: NextConfig }>(virtualConfigId, {
      root,
      logLevel: "error",
      clearScreen: false,
      resolve: {
        alias: tsconfigResolution.aliases,
        // On Vite 8, use native tsconfig resolution (oxc-resolver
        // `tsconfig: 'auto'`), which mirrors Next.js's SWC `paths` + `baseUrl`
        // handling: it follows `extends` and resolves baseUrl-local bare imports
        // via per-importer tsconfig discovery. Installed packages stay
        // externalized, so a baseUrl-local file does not shadow a package of the
        // same name.
        ...(useNativeTsconfigPaths ? { tsconfigPaths: true } : {}),
        // Include `.cjs` and `.cts` so `vite-plugin-commonjs` recognises
        // those extensions (the plugin keys off `config.resolve.extensions`,
        // which on Vite defaults to `[.mjs, .js, .mts, .ts, .jsx, .tsx,
        // .json]` — no CJS extensions). This also lets the runner's resolver
        // find `./foo` style imports that resolve to a `.cjs`/`.cts` sibling.
        extensions: [".mjs", ".js", ".cjs", ".mts", ".ts", ".cts", ".jsx", ".tsx", ".json"],
      },
      // Only inject CJS globals for TypeScript config flavours. Next.js
      // applies its `Module._compile` / SWC pipeline (which exposes the
      // CJS globals) exclusively to `.ts`/`.mts`/`.cts`; legacy `.js`/`.cjs`
      // configs are loaded through Node and already have `require`/`module`,
      // and `.mjs` configs are explicitly ESM-only.
      //
      // Pair that with `vite-plugin-commonjs` (the same plugin used for
      // application code in index.ts) so sibling imports like `.cjs`/`.cts`,
      // or `.js`/`.ts` files that assign to `module.exports`, are converted
      // to ESM before Vite's runner evaluates them. The default `filter`
      // skips `node_modules`; we opt back in so bare-import packages
      // imported by next.config.* (e.g. CJS plugin wrappers) keep working —
      // this mirrors how Next.js's SWC pipeline handles those imports too.
      //
      // The config file itself is excluded from `commonjs()`: when it needs
      // CJS globals it goes through `cjsGlobalsInjectorPlugin`, which sets
      // up a specific `__vinext_cjs_exports` wiring that `unwrapConfig` reads
      // back. Letting both plugins inject `module = { exports: {} }` for the
      // same source produces an `Identifier 'module' has already been
      // declared` syntax error.
      plugins: [
        {
          name: "vinext:resolve-next-config-value",
          resolveId(id: string) {
            if (id === virtualConfigId) return resolvedVirtualConfigId;
          },
          load(id: string) {
            if (id !== resolvedVirtualConfigId) return;
            return (
              `import * as configModule from ${configPathLiteral};\n` +
              `const cjsModule = configModule[${JSON.stringify(VINEXT_CJS_EXPORTS_KEY)}];\n` +
              `const cjsInitial = configModule[${JSON.stringify(VINEXT_CJS_INITIAL_KEY)}];\n` +
              `const cjsExports = cjsModule && cjsModule.exports;\n` +
              `const cjsValue = cjsExports != null && (cjsExports !== cjsInitial || (typeof cjsExports === "object" && Object.keys(cjsExports).length > 0)) ? cjsExports : undefined;\n` +
              `const value = cjsValue ?? configModule.default ?? configModule;\n` +
              `export default typeof value === "function" ? await value(${phaseLiteral}, { defaultConfig: ${JSON.stringify(createFunctionConfigDefaults())} }) : value;\n`
            );
          },
        },
        ...(isTypeScriptConfig ? [cjsGlobalsInjectorPlugin(configPath)] : []),
        commonjs({
          filter: (id: string) => {
            const idPath = id.startsWith("file://") ? fileURLToPath(id) : id.split("?")[0];
            const resolvedId = safeRealpath(path.resolve(idPath));
            if (resolvedId === normalizedConfigPath) return false;
            // Returning `true` forces the transform to run even for ids
            // inside `node_modules` (default behaviour skips them);
            // `undefined` falls through to the plugin's default for
            // user code.
            return id.includes("node_modules") ? true : undefined;
          },
        }),
      ],
    });
    return mod.default as NextConfig;
  } catch (e) {
    // If the error indicates a CJS file loaded in ESM context, retry with
    // createRequire which provides a proper CommonJS environment.
    // The next.config.mjs vinext init writes in front of a CommonJS config
    // only requires next.config.cjs, so the retry loads that file.
    const requirePath =
      filename.endsWith(".js") || filename.endsWith(".cjs")
        ? configPath
        : filename === "next.config.mjs" &&
            isGeneratedNextConfigCjsLoader(readConfigSource(configPath))
          ? path.join(path.dirname(configPath), "next.config.cjs")
          : null;
    if (isCjsError(e) && requirePath !== null) {
      try {
        return await loadConfigViaRequire(requirePath, root, phase);
      } catch (e2) {
        warnConfigLoadFailure(filename, e2 as Error);
        throw e2;
      }
    }

    warnConfigLoadFailure(filename, e as Error);
    throw e;
  }
}

/**
 * Generate a UUID that doesn't contain "ad" to avoid false-positive ad-blocker hits.
 * Mirrors Next.js's own nanoid retry loop.
 */
function safeUUID(): string {
  let id = randomUUID();
  while (/ad/i.test(id)) id = randomUUID();
  return id;
}

/**
 * Call the user's generateBuildId function and validate its return value.
 * Follows Next.js semantics: null return falls back to a random UUID; any
 * other non-string throws. Leading/trailing whitespace is trimmed.
 *
 * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/generateBuildId
 */
async function resolveBuildId(
  generate: (() => string | null | Promise<string | null>) | undefined,
): Promise<string> {
  if (!generate) return safeUUID();

  const result = await generate();

  if (result === null) return safeUUID();

  if (typeof result !== "string") {
    throw new Error(
      "generateBuildId did not return a string. https://nextjs.org/docs/messages/generatebuildid-not-a-string",
    );
  }

  const trimmed = result.trim();
  if (trimmed.length === 0) {
    throw new Error(
      "generateBuildId returned an empty string. https://nextjs.org/docs/messages/generatebuildid-not-a-string",
    );
  }

  return trimmed;
}

/**
 * Mirror Next.js's config resolution of `images.localPatterns`: statically
 * imported images (`/_next/static/media/**`) stay allowed whatever the app
 * lists, though like Next.js the pattern is unprefixed, so it never matches
 * under a basePath. An unset list stays unset; the image endpoint then applies the
 * Next.js default.
 */
function resolveImageLocalPatterns(
  localPatterns: unknown,
): Array<{ pathname?: string; search?: string }> | undefined {
  if (localPatterns === undefined) return undefined;
  if (!Array.isArray(localPatterns)) {
    throw new Error(
      `Specified images.localPatterns should be an Array received ${localPatterns === null ? "null" : typeof localPatterns}.\n` +
        "See more info here: https://nextjs.org/docs/messages/invalid-images-config",
    );
  }
  // Next.js rejects anything else with its config schema (fatal for
  // `images`). A malformed entry must not become `{}`, which matches every
  // local URL.
  if (localPatterns.length > 25) {
    throw new Error("Specified images.localPatterns can have at most 25 entries.");
  }
  // Array.from visits sparse holes, which map would skip.
  const patterns = Array.from(localPatterns, (pattern: unknown, index) => {
    // Next.js's zod strictObject: any object zod doesn't type as an array,
    // date, map, set or promise, whose enumerable keys (inherited ones too,
    // so a URL fails) are only `pathname` and `search`, read as strings.
    const entry = pattern as { pathname?: unknown; search?: unknown; then?: unknown };
    let valid =
      typeof pattern === "object" &&
      pattern !== null &&
      !Array.isArray(pattern) &&
      !(pattern instanceof Date) &&
      !(pattern instanceof Map) &&
      !(pattern instanceof Set) &&
      !(
        typeof entry.then === "function" &&
        typeof (pattern as Promise<unknown>).catch === "function"
      ) &&
      (entry.pathname === undefined || typeof entry.pathname === "string") &&
      (entry.search === undefined || typeof entry.search === "string");
    if (valid) {
      for (const key in pattern as object) {
        if (key !== "pathname" && key !== "search") valid = false;
      }
    }
    if (!valid) {
      throw new Error(
        `Specified images.localPatterns[${index}] should be an object with optional string ` +
          "`pathname` and `search` fields.",
      );
    }
    const resolved: { pathname?: string; search?: string } = {};
    if (entry.pathname !== undefined) resolved.pathname = entry.pathname as string;
    if (entry.search !== undefined) resolved.search = entry.search as string;
    return resolved;
  });
  if (
    !patterns.some(
      (pattern) => pattern.pathname === "/_next/static/media/**" && pattern.search === "",
    )
  ) {
    patterns.push({ pathname: "/_next/static/media/**", search: "" });
  }
  return patterns;
}

/**
 * Normalize the `assetPrefix` option from next.config.
 *
 * Accepts both absolute URLs (`https://cdn.example.com[/subpath]`) and
 * path prefixes (`/custom-asset-prefix`). Trailing slashes are trimmed.
 * Empty/whitespace-only strings are treated as unset and return `""`.
 *
 * Path prefixes that omit the leading slash get one added so they always
 * begin with `/` — this matches how Next.js routes match against them.
 *
 * Non-string values are rejected to surface config mistakes early.
 *
 * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/assetPrefix
 */
export function normalizeAssetPrefix(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";

  if (typeof value !== "string") {
    throw new Error(
      `Invalid \`assetPrefix\` configuration: must be a string, got ${typeof value}. ` +
        `Accepts a path prefix ("/custom-asset-prefix") or an absolute URL ` +
        `("https://cdn.example.com").`,
    );
  }

  // Avoid `replace(/\/+$/, "")` — CodeQL flags it as polynomial backtracking
  // on uncontrolled input. An explicit loop has the same effect with linear time.
  let trimmed = value.trim();
  while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  if (trimmed === "") return "";

  // Absolute URL — keep origin verbatim, validate parseability so a typo
  // surfaces at config-load time instead of as a confusing build error.
  if (/^https?:\/\//i.test(trimmed)) {
    if (!URL.canParse(trimmed)) {
      throw new Error(`Invalid \`assetPrefix\` configuration: "${value}" is not a parseable URL.`);
    }
    return trimmed;
  }

  // Path prefix — always begin with "/", consistent with basePath.
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function resolveDeploymentId(configDeploymentId: unknown): string | undefined {
  const deploymentId =
    configDeploymentId !== undefined ? configDeploymentId : process.env.NEXT_DEPLOYMENT_ID;
  if (deploymentId === undefined || deploymentId === "") return undefined;

  if (typeof deploymentId !== "string") {
    throw new Error(
      "Invalid `deploymentId` configuration: must be a string. https://nextjs.org/docs/messages/deploymentid-not-a-string",
    );
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(deploymentId)) {
    throw new Error(
      "Invalid `deploymentId` configuration: contains invalid characters. Only alphanumeric characters, hyphens, and underscores are allowed. https://nextjs.org/docs/messages/deploymentid-invalid-characters",
    );
  }

  return deploymentId;
}

/**
 * Resolve the App Router RSC compatibility identity for a build.
 *
 * The server sends this token with each page (the navigation bootstrap) and in
 * the `X-Vinext-RSC-Compatibility-Id` response header; browser navigation
 * rejects RSC payloads whose token differs from its page's (deploy skew)
 * without exposing the raw build ID. It is never inlined into the client
 * bundle, where a per-build value would rename chunks on every build. When
 * the user pins a `deploymentId` we reuse it (already stable across plugin
 * instances); otherwise we mint a random UUID.
 *
 * NOTE: like `resolveBuildId`, this is non-deterministic in the no-deploymentId
 * case, so a single `vite build` that instantiates the plugin more than once
 * (App Router `buildApp()` + the hybrid Pages Router `vite.build()`) must
 * resolve it once and share it — see `__VINEXT_SHARED_RSC_COMPATIBILITY_ID`.
 */
export function createRscCompatibilityId(
  nextConfig: Pick<ResolvedNextConfig, "deploymentId">,
): string {
  if (nextConfig.deploymentId) return nextConfig.deploymentId;
  return randomUUID();
}

/**
 * Converts a cache handler path to a filesystem path.
 * ESM's import.meta.resolve() returns file:// URLs which break when concatenated
 * with path operations like path.join or path.relative.
 * @param filePath - Absolute path, relative path, or file:// URL (e.g. from import.meta.resolve)
 * @returns A filesystem path suitable for path operations
 */
function resolveCacheHandlerPathToFilesystem(filePath: string): string {
  // toSlash: fileURLToPath and user-supplied require.resolve() results are
  // backslash-separated on Windows; normalize into slash space.
  if (filePath.startsWith("file://")) {
    return toSlash(fileURLToPath(filePath));
  }
  return toSlash(filePath);
}

function resolveHtmlLimitedBots(value: NextConfig["htmlLimitedBots"]): string | undefined {
  const source =
    value instanceof RegExp ? value.source : typeof value === "string" ? value : undefined;
  if (!source) return undefined;

  try {
    getHtmlLimitedBotRegex(source);
  } catch (error) {
    throw new Error(
      'Invalid next.config option "htmlLimitedBots": expected a valid regular expression source',
      { cause: error },
    );
  }

  return source;
}

/** Next.js `compiler.emotion`: `true` or an options object. */
export type EmotionConfig =
  | boolean
  | {
      autoLabel?: "never" | "dev-only" | "always";
      labelFormat?: unknown;
      importMap?: unknown;
      sourceMap?: unknown;
    };

const EMOTION_AUTO_LABELS = new Set(["never", "dev-only", "always"]);

function readEmotionConfig(value: unknown): EmotionConfig {
  if (value === true) return true;
  if (!isUnknownRecord(value)) return false;
  return {
    ...(typeof value.autoLabel === "string" && EMOTION_AUTO_LABELS.has(value.autoLabel)
      ? { autoLabel: value.autoLabel as "never" | "dev-only" | "always" }
      : {}),
    // Next.js's config schema only warns about invalid values, and
    // `getEmotionOptions` (build/swc/options.ts) passes these to SWC as
    // written, so SWC rejects invalid ones under vinext as it does under Next.
    ...(value.labelFormat !== undefined ? { labelFormat: value.labelFormat } : {}),
    ...(value.importMap !== undefined ? { importMap: value.importMap } : {}),
    ...(value.sourceMap !== undefined ? { sourceMap: value.sourceMap } : {}),
  };
}

function readOptionalRecord(value: unknown): Record<string, unknown> | undefined {
  return isUnknownRecord(value) ? value : undefined;
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/**
 * Keep the route keys of an `outputFileTracing*` map whose value has string
 * globs, dropping malformed values.
 */
function readOutputFileTracingMap(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .map(([routeGlob, globs]) => [routeGlob, readStringArray(globs)] as const)
      .filter(([, globs]) => globs.length > 0),
  );
}

/**
 * Read an option that moved out of `experimental`. Like Next.js's
 * `warnOptionHasBeenMovedOutOfExperimental`, a value under the old
 * `experimental` key replaces the top-level one.
 */
function readMovedExperimentalOption(
  config: NextConfig,
  experimental: Record<string, unknown> | undefined,
  key: "outputFileTracingIncludes" | "outputFileTracingExcludes",
): unknown {
  return experimental && key in experimental ? experimental[key] : config[key];
}

/**
 * Convert lightningcss feature names from `experimental.lightningCssFeatures`
 * into a numeric bitmask consumable by the `lightningcss` `transform()` /
 * `bundle()` API (the `include` / `exclude` options).
 *
 * The mapping mirrors Next.js exactly so the same dash-case feature names
 * accepted by `next.config` produce the same bits on both sides. See:
 *  - `.nextjs-ref/packages/next/src/server/config-shared.ts` (`LIGHTNINGCSS_FEATURE_NAMES`)
 *  - `.nextjs-ref/crates/next-core/src/next_config.rs` (`lightningcss_feature_names_to_mask`)
 *  - `lightningcss/node/targets.d.ts` (`Features` enum bits)
 *
 * Unknown names emit a warning (matching the Next.js Rust path, which errors;
 * we warn instead so a stray name doesn't break the whole build).
 */
const LIGHTNINGCSS_FEATURE_BITS: Record<string, number> = {
  // Individual features (bits 0–20)
  nesting: 1,
  "not-selector-list": 2,
  "dir-selector": 4,
  "lang-selector-list": 8,
  "is-selector": 16,
  "text-decoration-thickness-percent": 32,
  "media-interval-syntax": 64,
  "media-range-syntax": 128,
  "custom-media-queries": 256,
  "clamp-function": 512,
  "color-function": 1024,
  "oklab-colors": 2048,
  "lab-colors": 4096,
  "p3-colors": 8192,
  "hex-alpha-colors": 16384,
  "space-separated-color-notation": 32768,
  "font-family-system-ui": 65536,
  "double-position-gradients": 131072,
  "vendor-prefixes": 262144,
  "logical-properties": 524288,
  "light-dark": 1048576,
  // Composite groups (OR of their constituent individual feature bits)
  selectors: 31,
  "media-queries": 448,
  colors: 1113088,
};

export function lightningCssFeatureNamesToMask(names: readonly string[]): number {
  let mask = 0;
  for (const name of names) {
    const bit = LIGHTNINGCSS_FEATURE_BITS[name];
    if (bit === undefined) {
      console.warn(
        `[vinext] Unknown lightningcss feature name "${name}" in experimental.lightningCssFeatures — ignoring.`,
      );
      continue;
    }
    mask |= bit;
  }
  return mask;
}

/**
 * Serialize a `compiler.define` / `compiler.defineServer` map into the
 * Vite-friendly `Record<string, string>` shape where each value is already
 * a JSON-encoded literal of source code. Entries whose values are not a
 * string/number/boolean are silently dropped, matching how Next.js types
 * the API (other shapes are not part of the contract).
 *
 * Mirrors Next.js: packages/next/src/build/define-env.ts (serializeDefineEnv).
 */
function serializeCompilerDefine(value: unknown): Record<string, string> {
  if (!isUnknownRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") {
      out[key] = JSON.stringify(raw);
    }
  }
  return out;
}

/**
 * Defaults for `experimental.staleTimes` (in seconds), matching Next.js'
 * `config-shared.ts` defaults.
 */
const DEFAULT_STALE_TIMES = { dynamic: 0, static: 300 };

/**
 * Parse `experimental.staleTimes` from a raw next.config object.
 *
 * Mirrors Next.js' `build/define-env.ts` parsing logic:
 *   - missing / NaN / negative values fall back to the documented defaults
 *     (`dynamic: 0`, `static: 300`) — matching Next.js parity and the
 *     non-negative guard in `resolvePrefetchCacheTtl`
 *   - all values are in seconds
 *
 * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/staleTimes
 */
function resolveStaleTimes(experimental: Record<string, unknown> | undefined): {
  dynamic: number;
  static: number;
} {
  const staleTimes = readOptionalRecord(experimental?.staleTimes);
  const dynamicRaw = Number(staleTimes?.dynamic);
  const staticRaw = Number(staleTimes?.static);

  return {
    dynamic:
      Number.isFinite(dynamicRaw) && dynamicRaw >= 0 ? dynamicRaw : DEFAULT_STALE_TIMES.dynamic,
    static: Number.isFinite(staticRaw) && staticRaw >= 0 ? staticRaw : DEFAULT_STALE_TIMES.static,
  };
}

function normalizePrefetchInliningConfig(value: unknown): PrefetchInliningConfig {
  // Next.js 16.4.6 enables prefetch inlining by default
  // (config-shared.ts `prefetchInlining: true`); only an explicit `false`
  // turns it off.
  if (value === undefined) value = true;
  if (!value) return false;
  const raw = isUnknownRecord(value) ? value : null;
  const maxSize = raw ? (raw.maxSize ?? 2048) : 2048;
  const maxBundleSize = raw ? (raw.maxBundleSize ?? 10240) : 10240;
  const normalizedMaxSize = Number(maxSize);
  const normalizedMaxBundleSize = Number(maxBundleSize);
  return {
    maxBundleSize: Number.isFinite(normalizedMaxBundleSize)
      ? normalizedMaxBundleSize
      : Number.MAX_SAFE_INTEGER,
    maxSize: Number.isFinite(normalizedMaxSize) ? normalizedMaxSize : Number.MAX_SAFE_INTEGER,
  };
}

function normalizeI18nConfig(value: unknown): NextI18nConfig | null {
  if (!value) return null;

  const i18nType = typeof value;
  if (i18nType !== "object") {
    throw new Error(
      `Specified i18n should be an object received ${i18nType}.\nSee more info here: https://nextjs.org/docs/messages/invalid-i18n-config`,
    );
  }

  const i18n = value as Record<string, unknown>;
  if (!Array.isArray(i18n.locales)) {
    throw new Error(
      `Specified i18n.locales should be an Array received ${typeof i18n.locales}.\nSee more info here: https://nextjs.org/docs/messages/invalid-i18n-config`,
    );
  }

  if (i18n.locales.length > 100) {
    console.warn(
      `Received ${i18n.locales.length} i18n.locales items which exceeds the recommended max of 100.\nSee more info here: https://nextjs.org/docs/advanced-features/i18n-routing#how-does-this-work-with-static-generation`,
    );
  }

  if (!i18n.defaultLocale || typeof i18n.defaultLocale !== "string") {
    throw new Error(
      "Specified i18n.defaultLocale should be a string.\nSee more info here: https://nextjs.org/docs/messages/invalid-i18n-config",
    );
  }

  if (i18n.domains !== undefined && !Array.isArray(i18n.domains)) {
    throw new Error(
      `Specified i18n.domains must be an array of domain objects e.g. [ { domain: 'example.fr', defaultLocale: 'fr', locales: ['fr'] } ] received ${typeof i18n.domains}.\nSee more info here: https://nextjs.org/docs/messages/invalid-i18n-config`,
    );
  }

  if (i18n.domains) {
    const invalidDomainItems = i18n.domains.filter((item) => {
      if (!isUnknownRecord(item) || !item.defaultLocale) return true;
      if (!item.domain || typeof item.domain !== "string") return true;

      if (item.domain.includes(":")) {
        console.warn(
          `i18n domain: "${item.domain}" is invalid it should be a valid domain without protocol (https://) or port (:3000) e.g. example.vercel.sh`,
        );
        return true;
      }

      const defaultLocaleDuplicate = (i18n.domains as unknown[]).find(
        (other) =>
          isUnknownRecord(other) &&
          other.defaultLocale === item.defaultLocale &&
          other.domain !== item.domain,
      );
      if (defaultLocaleDuplicate && isUnknownRecord(defaultLocaleDuplicate)) {
        console.warn(
          `Both ${item.domain} and ${String(defaultLocaleDuplicate.domain)} configured the defaultLocale ${item.defaultLocale as string} but only one can. Change one item's default locale to continue`,
        );
        return true;
      }

      let hasInvalidLocale = false;
      if (Array.isArray(item.locales)) {
        for (const locale of item.locales) {
          if (typeof locale !== "string") hasInvalidLocale = true;

          for (const domainItem of i18n.domains as unknown[]) {
            if (domainItem === item || !isUnknownRecord(domainItem)) continue;
            const domainLocales = domainItem.locales as
              | { includes(value: unknown): boolean }
              | undefined;
            if (domainLocales && domainLocales.includes(locale)) {
              console.warn(
                `Both ${item.domain} and ${String(domainItem.domain)} configured the locale (${String(locale)}) but only one can. Remove it from one i18n.domains config to continue`,
              );
              hasInvalidLocale = true;
              break;
            }
          }
        }
      }

      return hasInvalidLocale;
    });

    if (invalidDomainItems.length > 0) {
      throw new Error(
        `Invalid i18n.domains values:\n${invalidDomainItems.map((item) => JSON.stringify(item)).join("\n")}\n\ndomains value must follow format { domain: 'example.fr', defaultLocale: 'fr', locales: ['fr'] }.\nSee more info here: https://nextjs.org/docs/messages/invalid-i18n-config`,
      );
    }
  }

  const invalidLocales = i18n.locales.filter((locale) => typeof locale !== "string");
  if (invalidLocales.length > 0) {
    throw new Error(
      `Specified i18n.locales contains invalid values (${invalidLocales.map(String).join(", ")}), locales must be valid locale tags provided as strings e.g. "en-US".\n` +
        "See here for list of valid language sub-tags: http://www.iana.org/assignments/language-subtag-registry/language-subtag-registry",
    );
  }

  const locales = i18n.locales as string[];
  if (!locales.includes(i18n.defaultLocale)) {
    throw new Error(
      "Specified i18n.defaultLocale should be included in i18n.locales.\nSee more info here: https://nextjs.org/docs/messages/invalid-i18n-config",
    );
  }

  const normalizedLocales = new Set<string>();
  const duplicateLocales = new Set<string>();
  for (const locale of locales) {
    const localeLower = locale.toLowerCase();
    if (normalizedLocales.has(localeLower)) duplicateLocales.add(locale);
    normalizedLocales.add(localeLower);
  }
  if (duplicateLocales.size > 0) {
    throw new Error(
      `Specified i18n.locales contains the following duplicate locales:\n${[...duplicateLocales].join(", ")}\nEach locale should be listed only once.\nSee more info here: https://nextjs.org/docs/messages/invalid-i18n-config`,
    );
  }

  const localeDetectionType = typeof i18n.localeDetection;
  if (localeDetectionType !== "boolean" && localeDetectionType !== "undefined") {
    throw new Error(
      `Specified i18n.localeDetection should be undefined or a boolean received ${localeDetectionType}.\nSee more info here: https://nextjs.org/docs/messages/invalid-i18n-config`,
    );
  }

  return {
    locales: [i18n.defaultLocale, ...locales.filter((locale) => locale !== i18n.defaultLocale)],
    defaultLocale: i18n.defaultLocale,
    localeDetection: (i18n.localeDetection as boolean | undefined) ?? true,
    domains: i18n.domains as NextI18nConfig["domains"],
  };
}

/**
 * Fail config loading on an invalid source, as Next.js fails the build
 * (load-custom-routes.ts checkCustomRoutes), instead of silently skipping a
 * redirect or security header per request.
 */
function validateConfigSources(type: string, routes: ReadonlyArray<{ source: unknown }>): void {
  const invalid: string[] = [];
  for (const route of routes) {
    const error = configSourceError(route?.source);
    if (!error) continue;
    invalid.push(`  ${describeSource(route?.source)}: ${error}`);
  }
  if (invalid.length > 0) {
    throw new Error(
      `Invalid next.config.js ${type} source${invalid.length === 1 ? "" : "s"}:\n${invalid.join("\n")}`,
    );
  }
}

/**
 * A route source for an error message. Only a string is shown as is; any
 * other value, such as a BigInt, may not serialize.
 */
function describeSource(source: unknown): string {
  return typeof source === "string"
    ? JSON.stringify(source)
    : `(${source === null ? "null" : typeof source})`;
}

const CONDITION_TYPES = new Set(["header", "cookie", "query", "host"]);

/**
 * Fail config loading on a malformed has/missing list or item, with the rules
 * of Next.js's checkCustomRoutes (load-custom-routes.ts). The matchers rely on
 * these shapes.
 */
function validateConfigConditions(
  type: string,
  routes: ReadonlyArray<{ source: unknown; has?: unknown; missing?: unknown }>,
): void {
  const invalid: string[] = [];
  for (const route of routes) {
    const source = describeSource(route?.source);
    for (const field of ["has", "missing"] as const) {
      const items = route?.[field];
      if (items === undefined) continue;
      if (!Array.isArray(items)) {
        invalid.push(`  ${source}: \`${field}\` must be undefined or an array`);
        continue;
      }
      for (const item of items as unknown[]) {
        const condition = (item ?? {}) as { type?: unknown; key?: unknown; value?: unknown };
        const parts: string[] = [];
        if (!CONDITION_TYPES.has(condition.type as string)) parts.push("invalid type");
        if (typeof condition.key !== "string" && condition.type !== "host") {
          parts.push("invalid key");
        }
        if (condition.value !== undefined && typeof condition.value !== "string") {
          parts.push("invalid value");
        }
        if (condition.value === undefined && condition.type === "host") {
          parts.push('value is required for "host" type');
        }
        if (parts.length > 0) {
          invalid.push(
            `  ${source}: \`${field}\` item: ${parts.join(", ")} for ${describeConfigValue(item)}`,
          );
        }
      }
    }
  }
  if (invalid.length > 0) {
    throw new Error(
      `Invalid next.config.js ${type} has/missing condition${invalid.length === 1 ? "" : "s"}:\n` +
        `${invalid.join("\n")}\n` +
        "Each item must be { type: header, cookie, query or host, key: string, value?: string }, " +
        "with a value and no key required for host.",
    );
  }
}

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

/**
 * The static redirect sources Next.js adds to the client router filter's
 * static set (`createClientRouterFilter` in
 * packages/next/src/lib/create-client-router-filter.ts): a source whose
 * path-to-regexp tokens are all strings, with one trailing slash removed.
 */
function resolveClientRouterFilterRedirects(redirects: ReadonlyArray<NextRedirect>): string[] {
  const paths = new Set<string>();
  for (const { source } of redirects) {
    let tokens: PathToken[] = [];
    try {
      tokens = parsePathPattern(source);
    } catch {}
    if (tokens.every((token) => typeof token === "string")) {
      paths.add(source.replace(/\/$/, "") || "/");
    }
  }
  return [...paths];
}

/**
 * Fail config loading on a redirect without a valid status, with the rules of
 * Next.js's checkRedirect (load-custom-routes.ts): `statusCode` must be one of
 * the redirect statuses, and `permanent` a boolean when it is absent.
 */
function validateRedirectStatuses(redirects: ReadonlyArray<NextRedirect>): void {
  const invalid: string[] = [];
  for (const redirect of redirects) {
    const parts: string[] = [];
    if (redirect.statusCode && !REDIRECT_STATUS_CODES.has(redirect.statusCode)) {
      parts.push("`statusCode` is not undefined or valid statusCode");
    }
    if (typeof redirect.permanent !== "boolean" && !redirect.statusCode) {
      parts.push("`permanent` is not set to `true` or `false`");
    }
    if (parts.length > 0) {
      invalid.push(`  ${describeSource(redirect.source)}: ${parts.join(", ")}`);
    }
  }
  if (invalid.length > 0) {
    throw new Error(
      `Invalid next.config.js redirect${invalid.length === 1 ? "" : "s"}:\n` +
        `${invalid.join("\n")}\n` +
        `Valid redirect statusCode values are ${[...REDIRECT_STATUS_CODES].join(", ")}`,
    );
  }
}

/** JSON for a config value, or its type when JSON cannot serialize it. */
function describeConfigValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? `(${typeof value})`;
  } catch {
    return `(${typeof value})`;
  }
}

/**
 * The sources Next.js's processRoutes builds from `routes` by adding the
 * basePath and locale prefixes, which checkCustomRoutes then checks again
 * (load-custom-routes.ts). vinext adds basePath at match time instead, so
 * these exist only for that check.
 */
function processedRouteSources(
  routes: ReadonlyArray<NextRedirect | NextRewrite | NextHeader>,
  type: "redirect" | "rewrite" | "header",
  options: { basePath: string; i18n: NextI18nConfig | null; trailingSlash: boolean },
): Array<{ source: string }> {
  const { basePath, i18n, trailingSlash } = options;
  // escapeStringRegexp, which also escapes "-".
  const escape = (value: string) => value.replace(/[|\\{}()[\]^$+*?.-]/g, "\\$&");
  const suffixFor = (source: string) => (source === "/" && !trailingSlash ? "" : source);
  const defaultLocales =
    i18n && type === "redirect"
      ? [...(i18n.domains ?? []).map((domain) => domain.defaultLocale), i18n.defaultLocale]
      : [];
  const sources: Array<{ source: string }> = [];
  for (const route of routes) {
    const sourceBasePath = basePath && route.basePath !== false ? basePath : "";
    let source = route.source;
    if (i18n && route.locale !== false) {
      if ("destination" in route && route.destination?.startsWith("/")) {
        for (const locale of defaultLocales) {
          sources.push({ source: `${sourceBasePath}/${locale}${suffixFor(source)}` });
        }
      }
      source = `/:nextInternalLocale(${i18n.locales.map(escape).join("|")})${suffixFor(source)}`;
    }
    sources.push({ source: `${sourceBasePath}${source === "/" && sourceBasePath ? "" : source}` });
  }
  return sources;
}

/**
 * Resolve a NextConfig into a fully-resolved ResolvedNextConfig.
 * Awaits async functions for redirects/rewrites/headers.
 */
const EXPERIMENTAL_REACT_FLAGS = [
  "blockingSSR",
  "taint",
  "transitionIndicator",
  "gestureTransition",
  "hydrationChangeEvent",
  "externalBrowserRuntime",
  "useExperimentalReact",
] as const;

/**
 * The enabled `experimental` flags that need React's experimental channel.
 * Ported from Next.js: packages/next/src/lib/needs-experimental-react.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/needs-experimental-react.ts
 */
export function getExperimentalReactFlags(
  experimental: Record<string, unknown> | undefined,
): string[] {
  if (!experimental) return [];
  return EXPERIMENTAL_REACT_FLAGS.filter((flag) => Boolean(experimental[flag]));
}

function readInstalledReactVersion(root: string): string | null {
  try {
    const require = createRequire(path.join(root, "package.json"));
    const pkg = require("react/package.json") as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

/**
 * Resolve `staticPageGenerationTimeout` and `experimental.useCacheTimeout`
 * (seconds) like Next.js: the page timeout defaults to 60, and the cache-fill
 * timeout to 90% of it, which leaves the fill error room to surface first.
 * Next.js's schema takes any number for the first and a positive number for
 * the second; other values fall back to the defaults.
 */
function resolveUseCacheTimeouts(
  config: Pick<NextConfig, "staticPageGenerationTimeout">,
  experimental: Record<string, unknown> | undefined,
): { staticPageGenerationTimeout: number; useCacheTimeout: number } {
  const pageTimeout = config.staticPageGenerationTimeout;
  const staticPageGenerationTimeout =
    typeof pageTimeout === "number" && Number.isFinite(pageTimeout)
      ? pageTimeout
      : DEFAULT_STATIC_PAGE_GENERATION_TIMEOUT;
  const fillTimeout = experimental?.useCacheTimeout;
  const useCacheTimeout =
    typeof fillTimeout === "number" && Number.isFinite(fillTimeout) && fillTimeout > 0
      ? fillTimeout
      : staticPageGenerationTimeout * 0.9;
  return { staticPageGenerationTimeout, useCacheTimeout };
}

/**
 * Next.js resolves strict route matching from two settings
 * (server/config.ts): it is on unless `deprecated.looseRouteMatching` is
 * `true`, and the legacy implicit `children` slot
 * (`experimental.explicitParallelRouteChildren: false`) turns it off, since
 * pruning assumes `children` exists only when an ordinary branch backs it.
 * The config schema accepts only `true` for `looseRouteMatching`.
 */
export function resolveStrictRouteMatching(
  config: Pick<NextConfig, "deprecated">,
  experimental: Record<string, unknown> | undefined,
): { strictRouteMatching: boolean; explicitParallelRouteChildren: boolean } {
  const looseRouteMatching = config.deprecated?.looseRouteMatching;
  if (looseRouteMatching !== undefined && looseRouteMatching !== true) {
    throw new Error(
      `Invalid next.config option "deprecated.looseRouteMatching": expected \`true\`, received ${JSON.stringify(looseRouteMatching)}. Remove it to keep strict route matching.`,
    );
  }
  const explicitParallelRouteChildren = experimental?.explicitParallelRouteChildren !== false;
  return {
    explicitParallelRouteChildren,
    strictRouteMatching: looseRouteMatching !== true && explicitParallelRouteChildren,
  };
}

export async function resolveNextConfig(
  config: NextConfig | null,
  root: string = toSlash(process.cwd()),
  options: {
    dev?: boolean;
    /** Label for a config that does not come from `next.config.*` on disk. */
    configSource?: string;
  } = {},
): Promise<ResolvedNextConfig> {
  if (!config) {
    const buildId = await resolveBuildId(undefined);
    const deploymentId = resolveDeploymentId(undefined);
    const resolved: ResolvedNextConfig = {
      env: {},
      basePath: "",
      assetPrefix: "",
      trailingSlash: false,
      skipTrailingSlashRedirect: false,
      compress: true,
      generateEtags: true,
      skipProxyUrlNormalize: false,
      typescript: {},
      output: "",
      distDir: ".next",
      outputFileTracingRoot: undefined,
      pageExtensions: normalizePageExtensions(),
      resolveExtensions: null,
      serverResolveExtensions: null,
      cacheComponents: false,
      useCache: false,
      strictRouteMatching: true,
      explicitParallelRouteChildren: true,
      typedRoutes: false,
      partialPrefetching: false,
      cachedNavigations: false,
      appNavFailHandling: false,
      instrumentationClientRouterTransitionEvents: false,
      concurrentRouterQueue: false,
      gestureTransition: false,
      parallelRouteMetadata: false,
      useOffline: false,
      optimisticRouting: true,
      turbopackImportTypeBytes: false,
      swcPlugins: [],
      prefetchInlining: normalizePrefetchInliningConfig(undefined),
      staticPageGenerationTimeout: DEFAULT_STATIC_PAGE_GENERATION_TIMEOUT,
      useCacheTimeout: DEFAULT_STATIC_PAGE_GENERATION_TIMEOUT * 0.9,
      redirects: [],
      clientRouterFilterRedirects: [],
      clientRouterFilter: true,
      rewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
      headers: [],
      images: undefined,
      i18n: null,
      mdx: null,
      nextIntlCatalogLoader: null,
      aliases: {},
      emptyAliases: [],
      turbopackLocalPostcssConfig: false,
      allowedDevOrigins: [],
      serverActionsAllowedOrigins: [],
      allowedRevalidateHeaderKeys: [],
      optimizePackageImports: [],
      transpilePackages: [],
      externalDir: false,
      forceSwcTransforms: false,
      turbopackTranspilePackages: [...DEFAULT_TRANSPILED_PACKAGES],
      turbopackRuleGlobs: [],
      turbopackRules: [],
      webpackLoaderRules: { client: [], server: [] },
      customWebpackConfig: false,
      inlineCss: false,
      nextScriptWorkers: false,
      globalNotFound: false,
      serverActionsBodySizeLimit: 1 * 1024 * 1024,
      serverActionsBodySizeLimitLabel: "1 MB",
      expireTime: DEFAULT_EXPIRE_TIME,
      reactMaxHeadersLength: DEFAULT_REACT_MAX_HEADERS_LENGTH,
      htmlLimitedBots: undefined,
      serverExternalPackages: [],
      bundlePagesRouterDependencies: false,
      outputFileTracingIncludes: {},
      outputFileTracingExcludes: {},
      cacheHandler: undefined,
      cacheMaxMemorySize: undefined,
      enablePrerenderSourceMaps: true,
      staticGeneration: { ...DEFAULT_STATIC_GENERATION_CONFIG },
      appShells: false,
      prepareNavigation: false,
      hashSalt: process.env.NEXT_HASH_SALT ?? "",
      buildId,
      deploymentId,
      sassOptions: null,
      removeConsole: false,
      emotion: false,
      disableOptimizedLoading: false,
      crossOrigin: undefined,
      sriAlgorithm: undefined,
      reactStrictMode: null,
      scrollRestoration: false,
      compilerDefine: {},
      compilerDefineServer: {},
      instrumentationClientInject: [],
      instrumentationClientRouteManifest: undefined,
      instrumentationServerValueInjections: {},
      instrumentationInject: [],
      clientTraceMetadata: undefined,
      staleTimes: { ...DEFAULT_STALE_TIMES },
      cacheLife: resolveCacheLifeProfiles(
        undefined,
        { expireTime: DEFAULT_EXPIRE_TIME, staticStaleTime: DEFAULT_STALE_TIMES.static },
        warnConfigOnce,
      ),
      useLightningcss: false,
      lightningCssFeatures: { include: 0, exclude: 0 },
    };
    detectNextIntlConfig(root, resolved);
    return resolved;
  }

  if (
    config.crossOrigin !== undefined &&
    config.crossOrigin !== "anonymous" &&
    config.crossOrigin !== "use-credentials"
  ) {
    console.warn(
      "Invalid next.config options detected:\n" +
        '    Invalid option at "crossOrigin": expected "anonymous" or "use-credentials"\n' +
        "See more info here: https://nextjs.org/docs/messages/invalid-next-config",
    );
  }

  if (
    config.skipProxyUrlNormalize !== undefined &&
    config.skipMiddlewareUrlNormalize !== undefined
  ) {
    throw new Error(
      "Config options `skipProxyUrlNormalize` and `skipMiddlewareUrlNormalize` cannot be set at the same time. Please use `skipProxyUrlNormalize` instead.",
    );
  }

  const configFileName = describeConfigSource(root, options.configSource);
  const schemaWarning = unrecognizedNextConfigKeysWarning(config, configFileName);
  if (schemaWarning) warnConfigOnce(schemaWarning);
  warnDeprecatedConfigOptions(config, configFileName);
  rejectRemovedExperimentalOptions(config, configFileName);

  const i18n = normalizeI18nConfig(config.i18n);

  // Resolve redirects
  let redirects: NextRedirect[] = [];
  if (config.redirects) {
    const result = await config.redirects();
    redirects = Array.isArray(result) ? result : [];
  }

  // Resolve rewrites
  let rewrites: {
    beforeFiles: NextRewrite[];
    afterFiles: NextRewrite[];
    fallback: NextRewrite[];
  } = {
    beforeFiles: [],
    afterFiles: [],
    fallback: [],
  };
  if (config.rewrites) {
    const result = await config.rewrites();
    if (Array.isArray(result)) {
      rewrites.afterFiles = result;
    } else {
      rewrites = {
        beforeFiles: result.beforeFiles ?? [],
        afterFiles: result.afterFiles ?? [],
        fallback: result.fallback ?? [],
      };
    }
  }

  {
    const allRewrites = [...rewrites.beforeFiles, ...rewrites.afterFiles, ...rewrites.fallback];
    // Before the checks below read their fields, so a missing entry is
    // reported rather than crashing them.
    validateConfigSources("redirect", redirects);
    validateConfigSources("rewrite", allRewrites);
    validateConfigConditions("redirect", redirects);
    validateRedirectStatuses(redirects);
    validateConfigConditions("rewrite", allRewrites);

    // Like Next.js' checkCustomRoutes (packages/next/src/lib/load-custom-routes.ts),
    // reject a `basePath: false` rewrite to an internal destination: nothing
    // outside the basePath resolves, so only an external URL is valid there.
    const invalidBasePathRewrites = allRewrites.filter(
      (rewrite) =>
        rewrite.basePath === false &&
        !(rewrite.destination.startsWith("http://") || rewrite.destination.startsWith("https://")),
    );
    if (invalidBasePathRewrites.length > 0) {
      throw new Error(
        invalidBasePathRewrites
          .map(
            (rewrite) =>
              `The route ${rewrite.source} rewrites urls outside of the basePath. Please use a destination that starts with \`http://\` or \`https://\` https://nextjs.org/docs/messages/invalid-external-rewrite`,
          )
          .concat(`Invalid rewrite${invalidBasePathRewrites.length === 1 ? "" : "s"} found`)
          .join("\n"),
      );
    }

    const externalRewrites = allRewrites.filter((rewrite) => isExternalUrl(rewrite.destination));

    if (externalRewrites.length > 0) {
      const noun = externalRewrites.length === 1 ? "external rewrite" : "external rewrites";
      const listing = externalRewrites
        .map((rewrite) => `  ${rewrite.source} → ${rewrite.destination}`)
        .join("\n");

      console.warn(
        `[vinext] Found ${externalRewrites.length} ${noun} that proxy requests to external origins:\n` +
          `${listing}\n` +
          `Request headers, including credential headers (cookie, authorization, proxy-authorization, x-api-key), ` +
          `are forwarded to the external origin to match Next.js behavior. ` +
          `If you do not want to forward credentials, use an API route or route handler where you control exactly which headers are sent.`,
      );
    }
  }

  // Resolve headers
  let headers: NextHeader[] = [];
  if (config.headers) {
    headers = await config.headers();
  }

  validateConfigSources("header", headers);
  validateConfigConditions("header", headers);
  // Next.js checks the routes again after adding the basePath and locale
  // prefixes.
  if (config.basePath || i18n) {
    const processOptions = {
      basePath: config.basePath ?? "",
      i18n,
      trailingSlash: config.trailingSlash ?? false,
    };
    validateConfigSources("redirect", processedRouteSources(redirects, "redirect", processOptions));
    validateConfigSources(
      "rewrite",
      processedRouteSources(
        [...rewrites.beforeFiles, ...rewrites.afterFiles, ...rewrites.fallback],
        "rewrite",
        processOptions,
      ),
    );
    validateConfigSources("header", processedRouteSources(headers, "header", processOptions));
  }

  // Probe wrapped webpack config for client and server resolution. Alias and
  // MDX extraction use the client result, matching the previous behavior.
  const webpackProbe = await probeWebpackConfig(config, root, options.dev ?? false);
  const mdx = webpackProbe.mdx;
  const aliases = {
    ...extractTurboAliases(config, root),
    ...webpackProbe.aliases,
  };

  const allowedDevOrigins = Array.isArray(config.allowedDevOrigins) ? config.allowedDevOrigins : [];

  // Resolve serverActions.allowedOrigins and bodySizeLimit from experimental config
  const experimental = readOptionalRecord(config.experimental);
  // Next.js copies a set legacy `experimental.cacheComponents` over the
  // top-level key (warnOptionHasBeenMovedOutOfExperimental).
  const cacheComponents = (experimental?.cacheComponents ?? config.cacheComponents) === true;
  const expireTime =
    typeof config.expireTime === "number" ? config.expireTime : DEFAULT_EXPIRE_TIME;
  const staleTimes = resolveStaleTimes(experimental);
  const serverActionsConfig = readOptionalRecord(experimental?.serverActions);
  const serverActionsAllowedOrigins = readStringArray(serverActionsConfig?.allowedOrigins);
  const serverActionsBodySizeLimitConfig = serverActionsConfig?.bodySizeLimit;
  if (
    serverActionsBodySizeLimitConfig !== undefined &&
    typeof serverActionsBodySizeLimitConfig !== "string" &&
    typeof serverActionsBodySizeLimitConfig !== "number"
  ) {
    throwInvalidServerActionsBodySizeLimit();
  }
  const serverActionsBodySizeLimit = parseBodySizeLimit(serverActionsBodySizeLimitConfig);
  // Preserve the verbatim config value (e.g. "2mb") for the "Body exceeded
  // {limit} limit" error message. Next.js surfaces the original string rather
  // than a value reconstructed from the parsed byte count, so reusing it keeps
  // the error/log text byte-identical. When unset, Next.js uses its
  // `defaultBodySizeLimit = '1 MB'` literal (uppercase, spaced) — mirror it.
  const serverActionsBodySizeLimitLabel =
    serverActionsBodySizeLimitConfig === undefined
      ? "1 MB"
      : String(serverActionsBodySizeLimitConfig);

  // Resolve hashSalt from experimental.outputHashSalt config + NEXT_HASH_SALT env var.
  // Next.js concatenates them: config value first, then env var.
  const configOutputHashSalt = readOptionalString(experimental?.outputHashSalt);
  const hashSalt = (configOutputHashSalt ?? "") + (process.env.NEXT_HASH_SALT ?? "");
  const htmlLimitedBots = resolveHtmlLimitedBots(config.htmlLimitedBots);

  // Resolve optimizePackageImports from experimental config
  const rawOptimize = experimental?.optimizePackageImports;
  const optimizePackageImports = Array.isArray(rawOptimize)
    ? rawOptimize.filter((x): x is string => typeof x === "string")
    : [];
  const inlineCss = experimental?.inlineCss === true;
  const nextScriptWorkers = Boolean(experimental?.nextScriptWorkers);
  const globalNotFound = experimental?.globalNotFound === true;
  const prefetchInlining = normalizePrefetchInliningConfig(experimental?.prefetchInlining);

  // Resolve experimental.sri. Next.js's config schema (server/config-schema.ts)
  // only accepts the three SHA algorithms browsers support for `integrity`,
  // and `sri: {}` without an algorithm leaves Subresource Integrity off.
  const sriConfig = readOptionalRecord(experimental?.sri);
  const sriAlgorithm: SriAlgorithm | undefined =
    sriConfig?.algorithm === "sha256" ||
    sriConfig?.algorithm === "sha384" ||
    sriConfig?.algorithm === "sha512"
      ? sriConfig.algorithm
      : undefined;
  if (sriConfig?.algorithm !== undefined && sriAlgorithm === undefined) {
    console.warn(
      "Invalid next.config options detected:\n" +
        '    Invalid option at "experimental.sri.algorithm": expected "sha256", "sha384" or "sha512"\n' +
        "See more info here: https://nextjs.org/docs/messages/invalid-next-config",
    );
  }

  // Validate experimental.appShells co-flags. Next.js requires all of the
  // following to be enabled when appShells is true:
  //   cacheComponents, prefetchInlining, varyParams, optimisticRouting, cachedNavigations
  // vinext does not yet implement varyParams or optimisticRouting, and supports
  // cachedNavigations only partially (it advertises staleTimes.static on
  // unclaimed cache hits but has no static-stage client cache), so we warn when
  // appShells is enabled and explain which co-flags are missing.
  const appShells = experimental?.appShells === true;
  if (appShells) {
    const missingCoFlags: string[] = [];
    if (!cacheComponents) {
      missingCoFlags.push("cacheComponents");
    }
    if (!prefetchInlining) {
      missingCoFlags.push("experimental.prefetchInlining");
    }
    if (experimental?.varyParams !== true) {
      missingCoFlags.push("experimental.varyParams");
    }
    if (experimental?.optimisticRouting !== true) {
      missingCoFlags.push("experimental.optimisticRouting");
    }
    if (experimental?.cachedNavigations !== true) {
      missingCoFlags.push("experimental.cachedNavigations");
    }
    if (missingCoFlags.length > 0) {
      // Next.js throws here; vinext warns because the feature is plumbing-only.
      console.warn(
        `[vinext] experimental.appShells is enabled but requires the following co-flags which are not yet supported or not enabled: ${missingCoFlags.join(", ")}. ` +
          "App Shell prefetching behavior is not implemented in vinext (see issue #1614). " +
          "The flag will be accepted for config compatibility but has no functional effect.",
      );
    }
  }

  // Resolve serverExternalPackages — support the current top-level key and the
  // legacy experimental.serverComponentsExternalPackages name that Next.js still
  // accepts (it moved out of experimental in Next.js 14.2).
  const topLevelServerExternalPackages = Array.isArray(config.serverExternalPackages)
    ? readStringArray(config.serverExternalPackages)
    : undefined;
  const legacyServerComponentsExternal = readStringArray(
    experimental?.serverComponentsExternalPackages,
  );
  const serverExternalPackages = topLevelServerExternalPackages ?? legacyServerComponentsExternal;
  // Next.js copies the deprecated `experimental.bundlePagesExternals` onto
  // `bundlePagesRouterDependencies` whenever the old key is present, so it wins
  // over the new one (packages/next/src/server/config.ts:915 and
  // warnOptionHasBeenMovedOutOfExperimental at :288). Default `false`
  // (packages/next/src/server/config-shared.ts:2506).
  const bundlePagesRouterDependencies =
    experimental && "bundlePagesExternals" in experimental
      ? experimental.bundlePagesExternals === true
      : config.bundlePagesRouterDependencies === true;
  const transpilePackages = readStringArray(config.transpilePackages);
  const externalDir = experimental?.externalDir === true;
  const forceSwcTransforms = experimental?.forceSwcTransforms === true;
  const turbopackTranspilePackages = [...transpilePackages, ...DEFAULT_TRANSPILED_PACKAGES];

  // Warn about unsupported experimental.swcEnvOptions. vinext uses Vite for
  // transforms, not SWC, so automatic polyfill injection is not applicable.
  if (experimental?.swcEnvOptions !== undefined) {
    console.warn(
      '[vinext] next.config option "experimental.swcEnvOptions" is not applicable and will be ignored (vinext uses Vite, not SWC). ' +
        "A Vite-compatible polyfill solution may be explored in the future.",
    );
  }

  // Next.js switches its bundled React to the experimental channel for these
  // flags (lib/needs-experimental-react.ts). vinext renders with the app's own
  // React, so it can only check that the installed copy is experimental and say
  // how to get it (#2109, #4390). `useExperimentalReact` is the legacy switch.
  const experimentalReactFlags = getExperimentalReactFlags(experimental);
  if (experimentalReactFlags.length > 0) {
    const reactVersion = readInstalledReactVersion(root);
    if (reactVersion !== null && !/-(?:experimental|canary)-/.test(reactVersion)) {
      console.warn(
        `[vinext] next.config ${experimentalReactFlags.map((flag) => `"experimental.${flag}"`).join(", ")} ` +
          `needs React's experimental channel, but react@${reactVersion} is installed. ` +
          "Install react@experimental and react-dom@experimental to use it.",
      );
    }
  }

  // `next/root-params` is now stable — no longer requires an experimental flag.
  if (experimental?.rootParams !== undefined) {
    console.warn(
      "[vinext] `experimental.rootParams` is no longer needed, because `next/root-params` is available by default. " +
        "You can remove it from next.config.(js|mjs|ts).",
    );
  }

  // Resolve experimental.useLightningcss + experimental.lightningCssFeatures.
  // The two options are paired: `lightningCssFeatures` is only honoured when
  // `useLightningcss` is also set, matching Next.js (see Next.js
  // packages/next/src/server/config.ts which warns otherwise).
  const useLightningcss = experimental?.useLightningcss === true;
  const rawLightningCssFeatures = readOptionalRecord(experimental?.lightningCssFeatures);
  const lightningCssFeatures = {
    include: lightningCssFeatureNamesToMask(readStringArray(rawLightningCssFeatures?.include)),
    exclude: lightningCssFeatureNamesToMask(readStringArray(rawLightningCssFeatures?.exclude)),
  };
  if (rawLightningCssFeatures && !useLightningcss) {
    console.warn(
      "[vinext] experimental.lightningCssFeatures is set but experimental.useLightningcss is not enabled. " +
        "The lightningCssFeatures option has no effect without useLightningcss.",
    );
  }

  // Warn when experimental.cachedNavigations is set without cacheComponents.
  // Next.js throws in this case; vinext warns because the feature is a no-op without it.
  if (experimental?.cachedNavigations === true && !cacheComponents) {
    console.warn(
      "[vinext] `experimental.cachedNavigations` requires `cacheComponents: true` to have any effect. " +
        "Set `cacheComponents: true` in your next.config, or remove `experimental.cachedNavigations`.",
    );
  }

  // Warn about unsupported webpack usage. We preserve alias injection,
  // resolve.extensions, MDX settings, and next-intl's catalog loader, but other
  // customization is ignored.
  if (config.webpack !== undefined) {
    if (
      mdx ||
      Object.keys(webpackProbe.aliases).length > 0 ||
      webpackProbe.resolveExtensionsCustomized ||
      webpackProbe.instrumentationClientRouteManifest !== undefined ||
      webpackProbe.nextIntlCatalogLoader !== null ||
      (!hasTurbopackConfig(config, experimental) &&
        (webpackProbe.loaderRules.client.length > 0 || webpackProbe.loaderRules.server.length > 0))
    ) {
      console.warn(
        '[vinext] next.config option "webpack" is only partially supported. ' +
          "vinext preserves resolve.alias, resolve.extensions, MDX loader settings, next-intl message catalog loaders, instrumentation-client route manifests, and module.rules loaders (when there is no Turbopack config), but other webpack customization is ignored",
      );
    } else {
      console.warn(
        '[vinext] next.config option "webpack" is not yet supported and will be ignored',
      );
    }
  }

  const output = readOptionalString(config.output) ?? "";
  if (output && output !== "export" && output !== "standalone") {
    console.warn(`[vinext] Unknown output mode "${output}", ignoring`);
  }

  const pageExtensions = normalizePageExtensions(config.pageExtensions);
  const experimentalTurbo = readOptionalRecord(experimental?.turbo);
  const turbopack = readOptionalRecord(config.turbopack);
  // Next.js copies the moved `experimental.outputFileTracingRoot` over the
  // top-level option, resolves a relative root against the working directory,
  // and prefers `outputFileTracingRoot` over `turbopack.root` when both are set
  // (packages/next/src/server/config.ts).
  const configuredRoot =
    readOptionalString(experimental?.outputFileTracingRoot ?? config.outputFileTracingRoot) ||
    readOptionalString(turbopack?.root);
  const outputFileTracingRoot = configuredRoot ? path.resolve(configuredRoot) : undefined;
  const resolveExtensions = Array.isArray(turbopack?.resolveExtensions)
    ? readStringArray(turbopack.resolveExtensions)
    : Array.isArray(experimentalTurbo?.resolveExtensions)
      ? readStringArray(experimentalTurbo.resolveExtensions)
      : null;
  const turbopackRuleGlobs = [
    ...Object.keys(readOptionalRecord(turbopack?.rules) ?? {}),
    ...Object.keys(readOptionalRecord(experimentalTurbo?.rules) ?? {}),
  ];
  const nextIntlCatalogLoader =
    webpackProbe.nextIntlCatalogLoader ?? extractTurbopackNextIntlCatalogLoader(config, root);
  // `next build` runs Turbopack, which ignores the `webpack()` callback; with
  // a webpack config and no Turbopack config it refuses to build, so such an
  // app builds with `--webpack` (packages/next/src/lib/turbopack-warning.ts
  // uses the same test). vinext applies the webpack rules only in that case,
  // so a config with both (as Next's own fixtures have) runs each loader once.
  const webpackLoaderRules = hasTurbopackConfig(config, experimental)
    ? { client: [], server: [] }
    : webpackProbe.loaderRules;

  const buildId = await resolveBuildId(config.generateBuildId);
  const deploymentId = resolveDeploymentId(config.deploymentId);

  // Resolve cacheHandler path — handle file:// URLs from import.meta.resolve()
  const cacheHandler: string | undefined =
    typeof config.cacheHandler === "string"
      ? resolveCacheHandlerPathToFilesystem(config.cacheHandler)
      : undefined;

  // Resolve cacheMaxMemorySize
  const cacheMaxMemorySize: number | undefined =
    typeof config.cacheMaxMemorySize === "number" ? config.cacheMaxMemorySize : undefined;

  // Before the i18n processing below: Next.js feeds `_originalRedirects`, the
  // redirects as the user returned them, to the client router filter.
  const clientRouterFilterRedirects =
    experimental?.clientRouterFilter !== false && experimental?.clientRouterFilterRedirects === true
      ? resolveClientRouterFilterRedirects(redirects)
      : [];

  // Apply Next.js i18n locale-prefix transformation to redirects, rewrites,
  // and headers.
  // When i18n is configured and a rule does NOT carry `locale: false`, the
  // source is rewritten to match locale-prefixed URLs. Rules with
  // `locale: false` are left untouched so user-supplied `:locale` segments
  // can capture the prefix themselves. Mirrors processRoutes() in
  // packages/next/src/lib/load-custom-routes.ts.
  if (i18n) {
    const opts = { trailingSlash: config.trailingSlash ?? false, basePath: config.basePath ?? "" };
    redirects = applyLocaleToRoutes(redirects, i18n, "redirect", opts);
    rewrites = {
      beforeFiles: applyLocaleToRoutes(rewrites.beforeFiles, i18n, "rewrite", opts),
      afterFiles: applyLocaleToRoutes(rewrites.afterFiles, i18n, "rewrite", opts),
      fallback: applyLocaleToRoutes(rewrites.fallback, i18n, "rewrite", opts),
    };
    headers = applyLocaleToRoutes(headers, i18n, "header", opts);
  }

  const images = config.images
    ? {
        ...config.images,
        remotePatterns: config.images.remotePatterns?.map((pattern) =>
          pattern instanceof URL
            ? {
                protocol: pattern.protocol.slice(0, -1),
                hostname: pattern.hostname,
                port: pattern.port,
                pathname: pattern.pathname,
                search: pattern.search,
              }
            : { ...pattern },
        ),
        localPatterns: resolveImageLocalPatterns(config.images.localPatterns),
      }
    : undefined;

  const resolved: ResolvedNextConfig = {
    env: config.env ?? {},
    basePath: config.basePath ?? "",
    assetPrefix: normalizeAssetPrefix(config.assetPrefix),
    trailingSlash: config.trailingSlash ?? false,
    // Next.js copies the legacy `experimental.skipTrailingSlashRedirect` over
    // the top-level key (warnOptionHasBeenMovedOutOfExperimental), after
    // dropping nullish nested values, so only a set legacy value overrides it.
    skipTrailingSlashRedirect:
      (experimental?.skipTrailingSlashRedirect ?? config.skipTrailingSlashRedirect) === true,
    // Next.js disables compression only for an explicit `compress: false`.
    compress: config.compress !== false,
    // Like Next.js (config-shared.ts defaults it to true), only an explicit
    // `generateEtags: false` turns ETags off.
    generateEtags: config.generateEtags !== false,
    skipProxyUrlNormalize:
      config.skipProxyUrlNormalize ?? config.skipMiddlewareUrlNormalize ?? false,
    // Next.js reads these as Boolean(config.typescript.ignoreBuildErrors),
    // experimental.useTypeScriptCli (default true) and
    // Boolean(experimental.strictRouteTypes) (build/type-check.ts).
    typescript: {
      ...(typeof config.typescript?.tsconfigPath === "string"
        ? { tsconfigPath: config.typescript.tsconfigPath }
        : {}),
      ...(config.typescript?.ignoreBuildErrors ? { ignoreBuildErrors: true as const } : {}),
      ...(experimental?.useTypeScriptCli === false ? { useTypeScriptApi: true as const } : {}),
      ...(experimental?.strictRouteTypes ? { strictRouteTypes: true as const } : {}),
    },
    output: output === "export" || output === "standalone" ? output : "",
    distDir: typeof config.distDir === "string" && config.distDir.trim() ? config.distDir : ".next",
    outputFileTracingRoot,
    pageExtensions,
    resolveExtensions: resolveExtensions ?? webpackProbe.resolveExtensions,
    serverResolveExtensions: resolveExtensions ?? webpackProbe.serverResolveExtensions,
    instrumentationClientInject: Array.isArray(config.instrumentationClientInject)
      ? (config.instrumentationClientInject as unknown[]).filter(
          (x): x is string => typeof x === "string",
        )
      : [],
    instrumentationClientRouteManifest: webpackProbe.instrumentationClientRouteManifest,
    instrumentationServerValueInjections: webpackProbe.instrumentationServerValueInjections,
    instrumentationInject: readStringArray(config.instrumentationInject),
    cacheComponents,
    useCache: typeof experimental?.useCache === "boolean" ? experimental.useCache : cacheComponents,
    ...resolveStrictRouteMatching(config, experimental),
    // Next.js copies a moved `experimental.typedRoutes` over the top-level key
    // (warnOptionHasBeenMovedOutOfExperimental).
    typedRoutes:
      (experimental?.typedRoutes ?? (config as { typedRoutes?: unknown }).typedRoutes) === true,
    partialPrefetching: cacheComponents && config.partialPrefetching === true,
    cachedNavigations: cacheComponents && experimental?.cachedNavigations === true,
    appNavFailHandling: experimental?.appNavFailHandling === true,
    instrumentationClientRouterTransitionEvents:
      experimental?.instrumentationClientRouterTransitionEvents === true,
    concurrentRouterQueue: experimental?.concurrentRouterQueue === true,
    gestureTransition: experimental?.gestureTransition === true,
    parallelRouteMetadata: experimental?.parallelRouteMetadata === true,
    useOffline: experimental?.useOffline === true,
    optimisticRouting: experimental?.optimisticRouting !== false,
    turbopackImportTypeBytes: experimental?.turbopackImportTypeBytes === true,
    swcPlugins: Array.isArray(experimental?.swcPlugins)
      ? experimental.swcPlugins
          .filter((entry): entry is [string, Record<string, unknown>] => Array.isArray(entry))
          .map(([name, options]) => [name, options] as [string, unknown])
      : [],
    prefetchInlining,
    ...resolveUseCacheTimeouts(config, experimental),
    redirects,
    clientRouterFilterRedirects,
    clientRouterFilter: experimental?.clientRouterFilter !== false,
    rewrites,
    headers,
    images,
    i18n,
    mdx,
    nextIntlCatalogLoader,
    aliases,
    emptyAliases: extractTurboEmptyAliases(config),
    turbopackLocalPostcssConfig: experimental?.turbopackLocalPostcssConfig === true,
    allowedDevOrigins,
    serverActionsAllowedOrigins,
    allowedRevalidateHeaderKeys: Array.isArray(experimental?.allowedRevalidateHeaderKeys)
      ? (experimental.allowedRevalidateHeaderKeys as unknown[])
          .filter((value): value is string => typeof value === "string")
          .map((value) => value.toLowerCase())
      : [],
    optimizePackageImports,
    transpilePackages,
    externalDir,
    forceSwcTransforms,
    turbopackTranspilePackages,
    turbopackRuleGlobs,
    turbopackRules: extractTurbopackRules(config, nextIntlCatalogLoader !== null),
    webpackLoaderRules,
    customWebpackConfig: typeof config.webpack === "function",
    inlineCss,
    nextScriptWorkers,
    globalNotFound,
    serverActionsBodySizeLimit,
    serverActionsBodySizeLimitLabel,
    expireTime,
    reactMaxHeadersLength:
      typeof config.reactMaxHeadersLength === "number"
        ? config.reactMaxHeadersLength
        : DEFAULT_REACT_MAX_HEADERS_LENGTH,
    htmlLimitedBots,
    serverExternalPackages,
    bundlePagesRouterDependencies,
    outputFileTracingIncludes: readOutputFileTracingMap(
      readMovedExperimentalOption(config, experimental, "outputFileTracingIncludes"),
    ),
    outputFileTracingExcludes: readOutputFileTracingMap(
      readMovedExperimentalOption(config, experimental, "outputFileTracingExcludes"),
    ),
    cacheHandler,
    cacheMaxMemorySize,
    enablePrerenderSourceMaps: config.enablePrerenderSourceMaps ?? true,
    staticGeneration: readStaticGenerationConfig(experimental),
    appShells,
    prepareNavigation: experimental?.prepareNavigation === true,
    hashSalt,
    buildId,
    deploymentId,
    sassOptions: readOptionalRecord(config.sassOptions) ?? null,
    removeConsole:
      config.compiler?.removeConsole === true
        ? true
        : isUnknownRecord(config.compiler?.removeConsole)
          ? { exclude: readStringArray(config.compiler!.removeConsole.exclude) }
          : false,
    // Next.js copies a legacy `experimental.emotion` key, whatever its value,
    // over `compiler.emotion` (warnOptionHasBeenMovedOutOfExperimental).
    emotion: readEmotionConfig(
      experimental && "emotion" in experimental ? experimental.emotion : config.compiler?.emotion,
    ),
    // Next.js stores this under `experimental.disableOptimizedLoading`.
    // Default `false` matches Next.js: page scripts get `defer` in <head>.
    disableOptimizedLoading: experimental?.disableOptimizedLoading === true,
    crossOrigin:
      config.crossOrigin === "anonymous" || config.crossOrigin === "use-credentials"
        ? config.crossOrigin
        : undefined,
    sriAlgorithm,
    // Preserve `null` (unset) so each router applies its own default — Next.js
    // resolves `null` to OFF for Pages Router, ON for App Router.
    reactStrictMode: typeof config.reactStrictMode === "boolean" ? config.reactStrictMode : null,
    scrollRestoration: experimental?.scrollRestoration === true,
    compilerDefine: serializeCompilerDefine(config.compiler?.define),
    compilerDefineServer: serializeCompilerDefine(config.compiler?.defineServer),
    clientTraceMetadata: Array.isArray(experimental?.clientTraceMetadata)
      ? (experimental.clientTraceMetadata as unknown[]).filter(
          (value): value is string => typeof value === "string",
        )
      : undefined,
    staleTimes,
    // Next.js copies a set legacy `experimental.cacheLife` over the top-level
    // key (warnOptionHasBeenMovedOutOfExperimental).
    cacheLife: resolveCacheLifeProfiles(
      experimental?.cacheLife ?? config.cacheLife,
      { expireTime, staticStaleTime: staleTimes.static },
      warnConfigOnce,
    ),
    useLightningcss,
    lightningCssFeatures,
  };

  // Auto-detect next-intl (lowest priority — explicit aliases from
  // webpack/turbopack already in `aliases` take precedence)
  detectNextIntlConfig(root, resolved);

  // `precompile: true` aliases use-intl's formatter to one that only formats
  // precompiled messages; without the catalog loader, placeholders render as-is.
  if (
    resolved.aliases["use-intl/format-message"]?.includes("format-only") &&
    resolved.nextIntlCatalogLoader === null
  ) {
    console.warn(
      "[vinext] next-intl's `experimental.messages.precompile` is enabled, but vinext could not find next-intl's catalog loader in the webpack or Turbopack config. Messages with arguments or rich text will render their raw ICU source; remove `precompile` to format them at runtime",
    );
  }

  // Parity with Next.js: when `basePath` is configured but `assetPrefix` is
  // not, fall back to using `basePath` as the asset prefix. This ensures the
  // on-disk layout under `dist/client` is rooted at `<basePath>/_next/static/`
  // (matching the URL Vite emits via `base + assetsDir`), so Cloudflare's
  // ASSETS binding and the prod-server static layer can serve requests
  // verbatim without any runtime path rewriting.
  //
  // Mirrors Next.js: packages/next/src/server/config.ts:509-532
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/config.ts
  // Conditions copied verbatim:
  //   - `basePath !== ""` (skips when basePath is unset)
  //   - `basePath !== "/"` (Next.js rejects this earlier, but we mirror the
  //     guard so we don't silently produce `assetPrefix === "/"`)
  //   - `assetPrefix === ""` (user did not explicitly opt out by setting it)
  if (resolved.basePath !== "" && resolved.basePath !== "/" && resolved.assetPrefix === "") {
    resolved.assetPrefix = resolved.basePath;
  }

  return resolved;
}

/**
 * Whether an alias target is a relative filesystem path (`./foo`, `../foo`,
 * or a bare `.`/`..`) that should be resolved against the project root.
 *
 * Both Next.js Turbopack `resolveAlias` and webpack `resolve.alias` accept two
 * kinds of values: relative/absolute file paths AND bare package specifiers
 * (e.g. `react`, `preact/compat`, `@scope/pkg`). Bare specifiers must be left
 * verbatim so Vite/Rolldown re-resolves them through node_modules — resolving
 * them against `root` mangles them into bogus `<root>/react` paths and breaks
 * the build with "No such file or directory". See cloudflare/vinext#1507.
 */
function isRelativeAliasTarget(value: string): boolean {
  return value === "." || value === ".." || value.startsWith("./") || value.startsWith("../");
}

function normalizeAliasEntries(
  aliases: Record<string, unknown> | undefined,
  root: string,
): Record<string, string> {
  if (!aliases) return {};

  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(aliases)) {
    if (typeof value !== "string") continue;
    if (path.isAbsolute(value)) {
      normalized[key] = value;
    } else if (isRelativeAliasTarget(value)) {
      normalized[key] = path.resolve(root, value);
    } else {
      // Bare package specifier (e.g. `react`, `preact/compat`) — leave as-is so
      // Vite resolves it through node_modules rather than the filesystem.
      normalized[key] = value;
    }
  }
  return normalized;
}

function extractTurboAliases(config: NextConfig, root: string): Record<string, string> {
  const experimental = readOptionalRecord(config.experimental);
  const experimentalTurbo = readOptionalRecord(experimental?.turbo);
  const topLevelTurbopack = readOptionalRecord(config.turbopack);

  const aliases = {
    ...normalizeAliasEntries(readOptionalRecord(experimentalTurbo?.resolveAlias), root),
    ...normalizeAliasEntries(readOptionalRecord(topLevelTurbopack?.resolveAlias), root),
  };
  // `@next/mdx` points its provider import source at a package only
  // Turbopack provides. vinext resolves the provider import source itself
  // (plugins/mdx-import-source.ts), so an alias to that package becomes an
  // alias to the import source, and @next/mdx's own alias is left out.
  for (const [key, target] of Object.entries(aliases)) {
    if (target !== TURBOPACK_MDX_IMPORT_SOURCE) continue;
    if (key === MDX_IMPORT_SOURCE_FILE) delete aliases[key];
    else aliases[key] = MDX_IMPORT_SOURCE_FILE;
  }
  return aliases;
}

/**
 * `resolveAlias` keys mapped to `false`. Next.js gives Turbopack an
 * `ImportMapping::Empty` for them (next-core next_import_map.rs
 * `export_value_to_import_mapping`): the request resolves to an empty module.
 */
function extractTurboEmptyAliases(config: NextConfig): string[] {
  const experimental = readOptionalRecord(config.experimental);
  const merged = {
    ...readOptionalRecord(readOptionalRecord(experimental?.turbo)?.resolveAlias),
    ...readOptionalRecord(readOptionalRecord(config.turbopack)?.resolveAlias),
  };
  return Object.keys(merged).filter((key) => merged[key] === false);
}

/**
 * Whether the config configures Turbopack, by the test Next.js uses to decide
 * whether a `webpack()` callback is a mistake (packages/next/src/lib/
 * turbopack-warning.ts): a truthy `turbopack`, or any defined
 * `experimental.turbo*` value.
 */
function hasTurbopackConfig(
  config: NextConfig,
  experimental: Record<string, unknown> | undefined,
): boolean {
  if (config.turbopack) return true;
  const hasDefinedLeaf = (value: unknown): boolean =>
    value !== undefined &&
    (value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      Object.values(value).some(hasDefinedLeaf));
  return Object.entries(experimental ?? {}).some(
    ([key, value]) => key.startsWith("turbo") && hasDefinedLeaf(value),
  );
}

/**
 * `turbopack.rules` as Next.js passes them to Turbopack (`serializeTurbopackRules`
 * in packages/next/src/build/swc/index.ts, `webpack_rules` in next-core): a
 * key's array gives one rule per item, a bare loader item is a rule with just
 * that loader, and a loader string is a loader without options. Next.js 16.4
 * does not read `experimental.turbo.rules`. next-intl's catalog loader rule is
 * left to its own plugin.
 */
function extractTurbopackRules(
  config: NextConfig,
  hasNextIntlCatalogLoader: boolean,
): TurbopackRule[] {
  const rules = readOptionalRecord(readOptionalRecord(config.turbopack)?.rules);
  if (!rules) return [];
  const readLoader = (item: unknown): TurbopackLoaderItem | null => {
    if (typeof item === "string") return { loader: item, options: {} };
    if (!isUnknownRecord(item) || typeof item.loader !== "string") return null;
    return { loader: item.loader, options: readOptionalRecord(item.options) ?? {} };
  };
  const result: TurbopackRule[] = [];
  for (const [glob, entry] of Object.entries(rules)) {
    for (const item of Array.isArray(entry) ? entry : [entry]) {
      const isFullItem =
        isUnknownRecord(item) && ("loaders" in item || "type" in item || "condition" in item);
      const loaders = isFullItem
        ? (Array.isArray(item.loaders) ? item.loaders : []).map(readLoader)
        : [readLoader(item)];
      if (loaders.some((loader) => loader === null)) continue;
      const ruleLoaders = loaders as TurbopackLoaderItem[];
      const type = isFullItem ? (readOptionalString(item.type) ?? null) : null;
      if (ruleLoaders.length === 0 && type === null) continue;
      // Known limitation: vinext runs the catalog loader through its own
      // plugin, so a rule that chains other loaders with it runs only the
      // catalog loader.
      if (
        hasNextIntlCatalogLoader &&
        ruleLoaders.some((loader) => loader.loader === NEXT_INTL_CATALOG_LOADER)
      ) {
        continue;
      }
      result.push({
        glob,
        loaders: ruleLoaders,
        as: isFullItem ? (readOptionalString(item.as) ?? null) : null,
        condition: isFullItem ? item.condition : undefined,
        type,
      });
    }
  }
  return result;
}

// With `TURBOPACK` set, `createNextIntlPlugin` adds no webpack hook and only
// registers its catalog loader as a Turbopack rule:
// `"*.json": { loaders: [catalogLoader], condition: { path: "{a,b}/**/*" } }`.
function extractTurbopackNextIntlCatalogLoader(
  config: NextConfig,
  root: string,
): NextIntlCatalogLoader | null {
  const experimental = readOptionalRecord(config.experimental);
  for (const turbo of [
    readOptionalRecord(config.turbopack),
    readOptionalRecord(experimental?.turbo),
  ]) {
    const rules = readOptionalRecord(turbo?.rules);
    for (const [glob, entry] of Object.entries(rules ?? {})) {
      const extension = /^\*(\.[^*/{}]+)$/.exec(glob)?.[1];
      if (!extension) continue;
      for (const rule of Array.isArray(entry) ? entry : [entry]) {
        if (!isUnknownRecord(rule) || !Array.isArray(rule.loaders)) continue;
        const loader = rule.loaders.find(
          (use) => isUnknownRecord(use) && use.loader === NEXT_INTL_CATALOG_LOADER,
        );
        if (!isUnknownRecord(loader) || !isUnknownRecord(loader.options)) continue;
        const condition = readOptionalRecord(rule.condition);
        // next-intl 4.12+ lists several catalog paths as `{a,b}/**/*`.
        const dirs =
          typeof condition?.path === "string"
            ? /^(?:\{([^{}]+)\}|([^{}]+))\/\*\*\/\*$/.exec(condition.path)
            : null;
        const include = (dirs?.[1]?.split(",") ?? (dirs?.[2] ? [dirs[2]] : [])).map((dir) =>
          path.resolve(root, dir),
        );
        if (include.length === 0) continue;
        return {
          include,
          test: new RegExp(`${escapeRegExp(extension)}$`),
          options: loader.options,
        };
      }
    }
  }
  return null;
}

async function probeWebpackConfig(
  config: NextConfig,
  root: string,
  dev: boolean,
): Promise<{
  aliases: Record<string, string>;
  mdx: MdxOptions | null;
  nextIntlCatalogLoader: NextIntlCatalogLoader | null;
  resolveExtensions: string[] | null;
  serverResolveExtensions: string[] | null;
  resolveExtensionsCustomized: boolean;
  instrumentationClientRouteManifest: string | undefined;
  instrumentationServerValueInjections: Record<string, unknown>;
  loaderRules: { client: unknown[]; server: unknown[] };
}> {
  if (typeof config.webpack !== "function") {
    return {
      aliases: {},
      mdx: null,
      nextIntlCatalogLoader: null,
      resolveExtensions: null,
      serverResolveExtensions: null,
      resolveExtensionsCustomized: false,
      instrumentationClientRouteManifest: undefined,
      instrumentationServerValueInjections: {},
      loaderRules: { client: [], server: [] },
    };
  }

  try {
    const clientProbe = await runWebpackConfigProbe(config, root, { dev, isServer: false });
    const serverProbe = await runWebpackConfigProbe(config, root, {
      dev,
      isServer: true,
      nextRuntime: "nodejs",
    });
    // Invoke loader callbacks for any side effects on `process.env`.
    // Next.js webpack loaders sometimes mutate `process.env.X = ...` at
    // compile time (see issue #1500). vinext's loader runner only runs them
    // once the build reaches the module, after the defines are computed (and
    // not at all when a Turbopack config makes vinext skip webpack rules).
    // Calling each loader once with a dummy source lets build-time env
    // mutations land in the shared Node process so they become visible to
    // defines and server-side code during the same build.
    invokeLoaderSideEffects(clientProbe.rules, root);
    return {
      aliases: normalizeAliasEntries(clientProbe.config.resolve?.alias, root),
      mdx: extractMdxOptionsFromRules(clientProbe.rules),
      nextIntlCatalogLoader: extractNextIntlCatalogLoader(clientProbe.rules),
      resolveExtensions: clientProbe.resolveExtensions,
      serverResolveExtensions: serverProbe.resolveExtensions,
      resolveExtensionsCustomized:
        clientProbe.resolveExtensions !== null || serverProbe.resolveExtensions !== null,
      instrumentationClientRouteManifest: extractInstrumentationClientRouteManifest(
        clientProbe.rules,
      ),
      instrumentationServerValueInjections: extractInstrumentationServerValueInjections(
        serverProbe.rules,
        root,
      ),
      // The rules for vinext's loader runner (plugins/webpack-loaders.ts):
      // the server probe's for the RSC and SSR environments, as Next's server
      // compilation uses them for both layers.
      loaderRules: { client: clientProbe.rules, server: serverProbe.rules },
    };
  } catch {
    return {
      aliases: {},
      mdx: null,
      nextIntlCatalogLoader: null,
      resolveExtensions: null,
      serverResolveExtensions: null,
      resolveExtensionsCustomized: false,
      instrumentationClientRouteManifest: undefined,
      instrumentationServerValueInjections: {},
      loaderRules: { client: [], server: [] },
    };
  }
}

// Sentry's unchanged `withSentryConfig` emits its route manifest through the
// same webpack value-injection loader it uses with Next.js. Vinext does not run
// webpack loaders, so preserve that already-computed value during our existing
// config probe rather than independently rebuilding the manifest.
function isValueInjectionLoader(use: unknown): use is { options?: { values?: unknown } } {
  if (!isUnknownRecord(use) || typeof use.loader !== "string") return false;
  return /(?:^|[/\\])value-?injection-?loader\.[cm]?[jt]s$/i.test(use.loader);
}

// oxlint-disable-next-line typescript/no-explicit-any
function extractInstrumentationClientRouteManifest(rules: any[]): string | undefined {
  let manifest: string | undefined;

  // oxlint-disable-next-line typescript/no-explicit-any
  const visit = (rule: any): void => {
    if (!rule || typeof rule !== "object") return;
    if (Array.isArray(rule)) {
      for (const child of rule) visit(child);
      return;
    }
    if (Array.isArray(rule.oneOf)) for (const child of rule.oneOf) visit(child);
    if (Array.isArray(rule.rules)) for (const child of rule.rules) visit(child);
    const uses = Array.isArray(rule.use) ? rule.use : rule.use ? [rule.use] : [];
    for (const use of uses) {
      if (!isValueInjectionLoader(use) || !isUnknownRecord(use.options?.values)) continue;
      const value = use.options.values._sentryRouteManifest;
      if (typeof value === "string") manifest = value;
    }
  };

  for (const rule of rules) visit(rule);
  return manifest;
}

const NEXT_INTL_CATALOG_LOADER = "next-intl/extractor/catalogLoader";

// `createNextIntlPlugin` compiles its `experimental.messages` catalogs (and
// precompiles them for `precompile: true`, which also aliases use-intl's
// formatter to one that only reads precompiled messages) with a webpack loader.
// Keep that rule so vinext can run the loader on the same files.
function extractNextIntlCatalogLoader(rules: unknown[]): NextIntlCatalogLoader | null {
  let catalogLoader: NextIntlCatalogLoader | null = null;

  // oxlint-disable-next-line typescript/no-explicit-any
  const visit = (rule: any): void => {
    if (!rule || typeof rule !== "object") return;
    if (Array.isArray(rule)) {
      for (const child of rule) visit(child);
      return;
    }
    if (Array.isArray(rule.oneOf)) for (const child of rule.oneOf) visit(child);
    if (Array.isArray(rule.rules)) for (const child of rule.rules) visit(child);
    if (!(rule.test instanceof RegExp)) return;
    // next-intl 4.12+ accepts several catalog paths and passes them as an array.
    const include = typeof rule.include === "string" ? [rule.include] : rule.include;
    if (!Array.isArray(include) || include.length === 0) return;
    if (!include.every((dir) => typeof dir === "string")) return;
    const uses = Array.isArray(rule.use) ? rule.use : rule.use ? [rule.use] : [];
    for (const use of uses) {
      if (!isUnknownRecord(use) || use.loader !== NEXT_INTL_CATALOG_LOADER) continue;
      if (!isUnknownRecord(use.options)) continue;
      catalogLoader = { include, test: rule.test, options: use.options };
    }
  };

  for (const rule of rules) visit(rule);
  return catalogLoader;
}

// Preserve generic value-injection rules that wrapped Next.js configs target at
// the standard server instrumentation module. Vinext does not execute webpack
// loaders, so its Vite transform applies the already-computed JSON values.
function matchesWebpackCondition(condition: unknown, value: string): boolean {
  if (typeof condition === "string") return value.startsWith(condition);
  if (condition instanceof RegExp) {
    condition.lastIndex = 0;
    const matches = condition.test(value);
    condition.lastIndex = 0;
    return matches;
  }
  if (Array.isArray(condition)) {
    return condition.some((child) => matchesWebpackCondition(child, value));
  }
  return false;
}

function extractInstrumentationServerValueInjections(
  rules: unknown[],
  root: string,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  const candidates = ["instrumentation.ts", "src/instrumentation.ts"].flatMap((candidate) => [
    candidate,
    path.join(root, candidate),
  ]);

  // oxlint-disable-next-line typescript/no-explicit-any
  const visit = (rule: any): void => {
    if (!rule || typeof rule !== "object") return;
    if (Array.isArray(rule)) {
      for (const child of rule) visit(child);
      return;
    }
    if (Array.isArray(rule.oneOf)) for (const child of rule.oneOf) visit(child);
    if (Array.isArray(rule.rules)) for (const child of rule.rules) visit(child);

    const applies = candidates.some(
      (candidate) =>
        matchesWebpackCondition(rule.test, candidate) &&
        (rule.include === undefined || matchesWebpackCondition(rule.include, candidate)) &&
        (rule.exclude === undefined || !matchesWebpackCondition(rule.exclude, candidate)),
    );
    if (!applies) return;

    const uses = Array.isArray(rule.use) ? rule.use : rule.use ? [rule.use] : [];
    for (const use of uses) {
      if (!isValueInjectionLoader(use)) continue;
      const injected = use.options?.values;
      if (isUnknownRecord(injected)) {
        Object.assign(values, injected);
      }
    }
  };

  for (const rule of rules) visit(rule);
  return values;
}

const DEFAULT_WEBPACK_RESOLVE_EXTENSIONS = [".js", ".mjs", ".tsx", ".ts", ".jsx", ".json", ".wasm"];

async function runWebpackConfigProbe(
  config: NextConfig,
  root: string,
  options: { dev: boolean; isServer: boolean; nextRuntime?: "nodejs" | "edge" },
): Promise<{
  // oxlint-disable-next-line typescript/no-explicit-any
  config: any;
  // oxlint-disable-next-line typescript/no-explicit-any
  rules: any[];
  resolveExtensions: string[] | null;
}> {
  // oxlint-disable-next-line typescript/no-explicit-any
  const rules: any[] = [];
  class WebpackPluginStub {
    constructor(_options: unknown) {}
  }
  const mockConfig = {
    context: root,
    resolve: {
      alias: {} as Record<string, unknown>,
      extensions: [...DEFAULT_WEBPACK_RESOLVE_EXTENSIONS],
    },
    module: { rules },
    // oxlint-disable-next-line typescript/no-explicit-any
    plugins: [] as any[],
  };
  // oxlint-disable-next-line typescript/no-unsafe-function-type
  const result = await (config.webpack as Function)(mockConfig, {
    config,
    defaultLoaders: { babel: { loader: "next-babel-loader" } },
    ...options,
    dir: root,
    webpack: new Proxy({}, { get: () => WebpackPluginStub }),
  });
  const finalConfig = result ?? mockConfig;
  // oxlint-disable-next-line typescript/no-explicit-any
  const finalRules: any[] = finalConfig.module?.rules ?? rules;
  const extensions = Array.isArray(finalConfig.resolve?.extensions)
    ? readStringArray(finalConfig.resolve.extensions)
    : null;
  const customized =
    extensions !== null &&
    (extensions.length !== DEFAULT_WEBPACK_RESOLVE_EXTENSIONS.length ||
      extensions.some(
        (extension, index) => extension !== DEFAULT_WEBPACK_RESOLVE_EXTENSIONS[index],
      ));
  return {
    config: finalConfig,
    rules: finalRules,
    resolveExtensions: customized ? extensions : null,
  };
}

/**
 * Walk webpack module rules and invoke each referenced loader once with a
 * dummy source string. Loaders that mutate `process.env` at compile time (a
 * pattern supported by Next.js' webpack pipeline — see issue #1500) get a
 * chance to land their mutations before vinext computes its defines.
 * Failures are swallowed: a loader throwing on dummy input must not break
 * the build, since vinext doesn't actually use the loader's transform output.
 */
// oxlint-disable-next-line typescript/no-explicit-any
function invokeLoaderSideEffects(rules: any[], root: string): void {
  const require = createRequire(path.join(root, "package.json"));
  const seen = new Set<unknown>();

  // oxlint-disable-next-line typescript/no-explicit-any
  const invokeLoaderEntry = (entry: any, ruleOptions?: unknown): void => {
    if (!entry) return;
    let loaderPath: string | undefined;
    let loaderFn: unknown;
    let options: unknown = ruleOptions;
    if (typeof entry === "string") {
      loaderPath = entry;
    } else if (typeof entry === "function") {
      loaderFn = entry;
    } else if (typeof entry === "object") {
      // oxlint-disable-next-line typescript/no-explicit-any
      const e = entry as any;
      if (typeof e.loader === "string") loaderPath = e.loader;
      else if (typeof e.loader === "function") loaderFn = e.loader;
      if (e.options !== undefined) options = e.options;
    }
    if (loaderPath !== undefined) {
      if (seen.has(loaderPath)) return;
      seen.add(loaderPath);
      // Skip well-known framework loaders. These don't typically mutate
      // process.env and may pull in heavy dependencies or fail to resolve
      // outside webpack's loader runtime.
      if (
        loaderPath.includes("next-babel-loader") ||
        loaderPath.includes("mdx") ||
        loaderPath.startsWith("next/dist/build/webpack")
      ) {
        return;
      }
      try {
        loaderFn = require(loaderPath);
        if (
          loaderFn &&
          typeof loaderFn === "object" &&
          // oxlint-disable-next-line typescript/no-explicit-any
          typeof (loaderFn as any).default === "function"
        ) {
          // oxlint-disable-next-line typescript/no-explicit-any
          loaderFn = (loaderFn as any).default;
        }
      } catch {
        return;
      }
    }
    if (typeof loaderFn !== "function") return;
    if (seen.has(loaderFn)) return;
    seen.add(loaderFn);
    try {
      // Mimic the webpack loader runtime: `this` carries getOptions(),
      // query, callback(), async(), etc. We stub the minimum a typical
      // loader might touch. We don't care about the return value — only
      // side effects on process.env.
      const loaderThis = {
        async: () => () => {},
        callback: () => {},
        emitError: () => {},
        emitWarning: () => {},
        cacheable: () => {},
        getOptions: () => options ?? {},
        query: options ?? {},
        resourcePath: "",
        resource: "",
        rootContext: root,
        context: root,
        mode: "production",
      };
      // oxlint-disable-next-line typescript/no-unsafe-function-type
      (loaderFn as Function).call(loaderThis, "");
    } catch {
      // Ignore — the loader may have thrown on the dummy source.
      // process.env mutations made before the throw still apply.
    }
  };

  // oxlint-disable-next-line typescript/no-explicit-any
  const visit = (rule: any): void => {
    if (!rule || typeof rule !== "object") return;
    if (Array.isArray(rule)) {
      for (const child of rule) visit(child);
      return;
    }
    if (Array.isArray(rule.oneOf)) for (const child of rule.oneOf) visit(child);
    if (Array.isArray(rule.rules)) for (const child of rule.rules) visit(child);
    const uses = Array.isArray(rule.use) ? rule.use : rule.use ? [rule.use] : [];
    for (const use of uses) invokeLoaderEntry(use);
    if (rule.loader !== undefined) invokeLoaderEntry(rule.loader, rule.options);
  };

  for (const rule of rules) visit(rule);
}

/**
 * Extract MDX compilation options (remark/rehype/recma plugins) from
 * a Next.js config that uses @next/mdx.
 *
 * @next/mdx wraps the config with a webpack function that injects an MDX
 * loader rule. The remark/rehype plugins are captured in that closure.
 * We probe the webpack function with a mock config to extract them.
 */
export async function extractMdxOptions(
  config: NextConfig,
  root: string = toSlash(process.cwd()),
): Promise<MdxOptions | null> {
  return (await probeWebpackConfig(config, root, false)).mdx;
}

/**
 * Probe file candidates relative to root. Returns the first one that exists,
 * or null if none match.
 */
function probeFiles(root: string, candidates: string[]): string | null {
  for (const candidate of candidates) {
    const abs = path.resolve(root, candidate);
    if (fs.existsSync(abs)) return abs;
  }
  return null;
}

const I18N_REQUEST_CANDIDATES = [
  "i18n/request.ts",
  "i18n/request.tsx",
  "i18n/request.js",
  "i18n/request.jsx",
  "src/i18n/request.ts",
  "src/i18n/request.tsx",
  "src/i18n/request.js",
  "src/i18n/request.jsx",
];

/**
 * Detect next-intl in the project and auto-register the `next-intl/config`
 * alias if needed.
 *
 * next-intl's `createNextIntlPlugin()` crashes in vinext because it calls
 * `require('next/package.json')` to check the Next.js version. Instead,
 * vinext detects next-intl and registers the alias automatically.
 *
 * Note: `require.resolve('next-intl')` walks up to parent `node_modules`
 * directories via standard Node module resolution. In a monorepo, next-intl
 * installed at the workspace root will trigger detection even if not listed
 * in the project's own package.json. This is acceptable since a workspace-root
 * install implies the user wants it available. NODE_PATH, which pnpm's bin
 * shims point at every hoisted workspace package, does not count.
 *
 * Mutates `resolved.aliases` and `resolved.env` in place.
 */
export function detectNextIntlConfig(root: string, resolved: ResolvedNextConfig): void {
  // Explicit alias wins — user or plugin already set it
  if (resolved.aliases["next-intl/config"]) return;

  // Check if next-intl is installed (use main entry — some packages
  // don't expose ./package.json in their exports map)
  try {
    resolveInstalledPackage(root, "next-intl");
  } catch {
    return; // next-intl not installed
  }

  // Probe for the i18n request config file
  const configPath = probeFiles(root, I18N_REQUEST_CANDIDATES);
  if (!configPath) return;

  resolved.aliases["next-intl/config"] = configPath;

  if (resolved.trailingSlash) {
    resolved.env._next_intl_trailing_slash = "true";
  }
}

// oxlint-disable-next-line typescript/no-explicit-any
function extractMdxOptionsFromRules(rules: any[]): MdxOptions | null {
  // Search through webpack rules for the MDX loader injected by @next/mdx
  for (const rule of rules) {
    const loaders = extractMdxLoaders(rule);
    if (loaders) return loaders;
  }
  return null;
}

/**
 * Recursively search a webpack rule (which may have nested `oneOf` arrays)
 * for an MDX loader and extract its remark/rehype/recma plugin options.
 */
// oxlint-disable-next-line typescript/no-explicit-any
function extractMdxLoaders(rule: any): MdxOptions | null {
  if (!rule) return null;

  // Check `oneOf` arrays (Next.js uses these extensively)
  if (Array.isArray(rule.oneOf)) {
    for (const child of rule.oneOf) {
      const result = extractMdxLoaders(child);
      if (result) return result;
    }
  }

  // Check `use` array (loader chain)
  const use = Array.isArray(rule.use) ? rule.use : rule.use ? [rule.use] : [];
  for (const loader of use) {
    const loaderPath = typeof loader === "string" ? loader : loader?.loader;
    if (typeof loaderPath === "string" && isMdxLoader(loaderPath)) {
      const opts = typeof loader === "object" ? loader.options : {};
      return extractPluginsFromOptions(opts);
    }
  }

  // Check direct `loader` field
  if (typeof rule.loader === "string" && isMdxLoader(rule.loader)) {
    return extractPluginsFromOptions(rule.options);
  }

  return null;
}

function isMdxLoader(loaderPath: string): boolean {
  return (
    loaderPath.includes("mdx") &&
    (loaderPath.includes("@next") ||
      loaderPath.includes("@mdx-js") ||
      loaderPath.includes("mdx-js-loader") ||
      loaderPath.includes("next-mdx"))
  );
}

// oxlint-disable-next-line typescript/no-explicit-any
function extractPluginsFromOptions(opts: any): MdxOptions | null {
  if (!opts || typeof opts !== "object") return null;

  const remarkPlugins = Array.isArray(opts.remarkPlugins) ? opts.remarkPlugins : undefined;
  const rehypePlugins = Array.isArray(opts.rehypePlugins) ? opts.rehypePlugins : undefined;
  const recmaPlugins = Array.isArray(opts.recmaPlugins) ? opts.recmaPlugins : undefined;

  // Only return if at least one plugin array is non-empty
  if (
    (remarkPlugins && remarkPlugins.length > 0) ||
    (rehypePlugins && rehypePlugins.length > 0) ||
    (recmaPlugins && recmaPlugins.length > 0)
  ) {
    return {
      ...(remarkPlugins && remarkPlugins.length > 0 ? { remarkPlugins } : {}),
      ...(rehypePlugins && rehypePlugins.length > 0 ? { rehypePlugins } : {}),
      ...(recmaPlugins && recmaPlugins.length > 0 ? { recmaPlugins } : {}),
    };
  }

  return null;
}

export { PHASE_PRODUCTION_BUILD } from "vinext/shims/constants";
