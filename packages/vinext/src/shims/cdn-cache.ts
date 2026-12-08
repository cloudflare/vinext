/**
 * CDN cache adapter — owns the *page-level ISR serving strategy*.
 *
 * This is deliberately distinct from the data cache handler (see `./cache.ts`):
 *
 * - The **data cache** stores cached data (fetch, `"use cache"`,
 *   `unstable_cache`, route-handler data). It is a pure key/value store.
 *
 * - The **CDN cache adapter** decides *how page-level ISR is served*: where the
 *   rendered page/route/image artifacts live, what cache headers the response
 *   carries, whether the origin runs background regeneration, and how
 *   invalidation propagates to a CDN edge.
 *
 * Two strategies sit behind one interface:
 *
 * | Concern            | DefaultCdnCacheAdapter (origin-managed) | Edge adapter (CDN-managed)                  |
 * | ------------------ | --------------------------------------- | ------------------------------------------- |
 * | Serve from store?  | Yes — reads the data cache              | No — origin renders fresh, edge caches      |
 * | Background regen   | In-process via `waitUntil`              | Edge re-requests origin                     |
 * | Response headers   | Framework cache policy                  | Provider-specific cache policy                         |
 * | Invalidation       | (data cache handles tag invalidation)   | purge / revalidate via request context      |
 *
 * The default adapter is a thin shim over the data cache + the framework's
 * existing header logic, so default behavior is byte-for-byte identical to the
 * pre-split implementation.
 */

import type { CacheHandlerValue, IncrementalCacheValue } from "./cache-handler.js";
import type { VinextAssetFetcher } from "../server/multi-stage.js";
import { getExplicitCdnCacheAdapter } from "./cdn-cache-state.js";
export { setCdnCacheAdapter } from "./cdn-cache-state.js";

/** A map of response header name -> value the adapter wants applied or removed. */
export type CdnResponseHeaders = Record<string, string | null>;

export type CdnCacheableHeaderInput = {
  /**
   * The cacheable `Cache-Control` value the framework computed for shared
   * caches (e.g. `s-maxage=60, stale-while-revalidate`). May be an empty string
   * when no cacheable policy applies.
   */
  cacheControl: string;
  /** Explicit endpoint policy returned to clients, independent of shared admission. */
  browserCacheControl?: string;
  /**
   * True when this is a freshly-rendered **streaming** response whose
   * dynamic-ness is not yet proven (late Server Component request-API usage can
   * only be detected after the stream drains).
   *
   * The default adapter forces `no-store` for the browser in this case — the
   * page is instead served from the origin store on subsequent requests. Edge
   * adapters may instead emit edge-only cache headers so the CDN performs SWR
   * while the browser receives a separate policy.
   */
  pendingDynamicCheck?: boolean;
  /**
   * The cache tags associated with this page/route, already canonicalised
   * (e.g. via `encodeCacheTag`). Edge adapters use these to emit a tag header
   * so tag-based purging can target the response.
   * The default adapter ignores them.
   */
  tags?: readonly string[];
};

/** A page's document, rendered from an RSC request's payload. */
export type CdnAppPageDocument = {
  html: string;
  /** The renderer's own `Link` header. */
  linkHeader?: string;
};

export type CdnResponsePolicy = {
  /** Whether a provider-specific response header controls shared caching. */
  isHeader(name: string): boolean;
  /**
   * Read the effective shared-cache policy from a response. The returned value
   * uses Cache-Control syntax so core can apply the framework's cacheability
   * rules without knowing which provider header carried it.
   */
  readCacheControl(headers: Headers): string | null;
  /**
   * Name the response header `readCacheControl` interpreted, or `null` when
   * none did. Core uses it to tell which stage owns the effective policy;
   * without it, core cannot attribute that policy to next.config.
   */
  readCacheControlHeaderName?(headers: Headers): string | null;
  /** Whether provider policy explicitly opts out of storage. */
  hasExplicitNonCacheablePolicy(headers: Headers, baseline?: Headers): boolean;
};

/** Split Cache-Control directives without treating quoted commas as separators. */
export function splitCacheControlDirectives(cacheControl: string): string[] {
  const directives: string[] = [];
  let start = 0;
  let quoted = false;
  let escaped = false;

  for (let index = 0; index <= cacheControl.length; index++) {
    const char = cacheControl[index];
    if (index === cacheControl.length || (char === "," && !quoted)) {
      const directive = cacheControl.slice(start, index).trim();
      if (directive) directives.push(directive);
      start = index + 1;
      continue;
    }

    if (quoted && char === "\\" && !escaped) {
      escaped = true;
      continue;
    }
    if (char === '"' && !escaped) quoted = !quoted;
    escaped = false;
  }

  return directives;
}

/** Whether a Cache-Control value contains an exact non-cacheable directive. */
export function isNonCacheableCacheControl(
  cacheControl: string,
  scope: "shared" | "browser" = "shared",
): boolean {
  return splitCacheControlDirectives(cacheControl).some((directive) => {
    const equals = directive.indexOf("=");
    const name = (equals === -1 ? directive : directive.slice(0, equals)).trim().toLowerCase();
    return (
      name === "no-store" ||
      (equals === -1 && (name === "no-cache" || (scope === "shared" && name === "private")))
    );
  });
}

/**
 * Request headers that identify the caller. A shared response cache never
 * admits a Route Handler or API response's own policy for a request carrying
 * them, and never replays such a render to refill its data entries.
 * `x-api-key` matches the fetch cache's credential headers.
 */
const SHARED_CACHE_CREDENTIAL_HEADERS = [
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-api-key",
] as const;

/** Whether a request carries credentials a shared response cache must not capture. */
export function hasSharedCacheCredentials(headers: Headers): boolean {
  return SHARED_CACHE_CREDENTIAL_HEADERS.some((name) => headers.has(name));
}

/**
 * The serving strategy for page-level ISR. Implement this to delegate
 * page/route/image caching to a CDN edge instead of the origin store.
 */
// Method names mirror the data cache adapter (`CacheHandler` in `./cache.ts`:
// `get` / `set` / `revalidateTag`) so the two adapters read consistently.
// `buildResponseHeaders` / `ownsBackgroundRevalidation` have no data-cache
// equivalent and stay CDN-specific.
export type CdnCacheAdapter = {
  /**
   * The shared cache selects response variants using every request header
   * named by `Vary`, comparing values verbatim.
   */
  readonly responseVary?: "verbatim";

  /** Provider-specific response-policy interpretation, when the adapter has one. */
  readonly responsePolicy?: CdnResponsePolicy;

  /**
   * Fresh App Page responses must reach clean EOF before this adapter may emit
   * shared-cache headers. Used by edge adapters whose cache sits in front of
   * the Worker; origin-managed adapters can stream privately and persist only
   * the completed artifact.
   */
  readonly requiresCompletedResponseAdmission?: boolean;

  /**
   * This adapter's response-stage transport keys shared dispatches by
   * `VinextResponseStageDispatchOptions.cacheIdentity` when core supplies
   * one. Core supplies it only when completed-response admission is also
   * required, because that admission is what makes a host-free identity, and
   * a page's query-free one, safe. `"query-free"` also drops the user query
   * from App page identities; `"host-free"` keeps every dispatch's query, for
   * a transport whose cache keys the dispatched query itself.
   */
  readonly responseStageCacheIdentity?: "host-free" | "query-free";

  /**
   * Optionally return a foreground page response while completed-response
   * admission continues on an independent body branch. Returning `null` keeps
   * the normal blocking admission path. API responses are never passed here.
   */
  deferCompletedPageResponseAdmission?(
    response: Response,
    complete: (response: Response) => Promise<Response>,
  ): Response | null;

  /** Capture the full-route RSC side stream while admitting a completed HTML response. */
  captureAppPageRscData?(rscData: Promise<ArrayBuffer>): void;

  /**
   * Store the page's document beside an RSC request's completed response, as
   * Next.js keeps a page's document and RSC payload in one entry. Returns the
   * callback admission calls with the document the render rendered from its
   * payload, or with `null` when the page has no document to store, or
   * `undefined` when this render's response stores no document.
   */
  captureAppPageDocument?(): ((document: CdnAppPageDocument | null) => void) | undefined;

  /**
   * Whether the edge's page read also finds a path's own PPR shell and hands
   * it to the render's read of the shell instead of serving it. The data cache
   * stores the shell under the page's document and RSC keys when its reads
   * and writes name that part (`appPageShellPart`).
   */
  readonly pageReadsOwnShells?: boolean;

  /**
   * Whether this adapter sends the 304 for a Pages render whose If-None-Match
   * matches. When it does, the render returns the page, so an adapter that
   * stores completed responses stores the page rather than the 304.
   */
  deferNotModifiedResponse?(): boolean;

  /**
   * Told when completed-response admission answers an App page whose render
   * reported an error with a 500, as Next.js answers a failed prerender. An
   * adapter that sends its MISS after admission sends that 500.
   */
  captureFailedRender?(): void;

  /**
   * Told, before an App page renders, whether the build generated its route
   * statically, read from the prerender manifest (or, without one, the
   * cacheability manifest). Next.js sends the MISS of such a page once it is
   * stored and streams any other, so an adapter that sends its MISS after
   * admission waits only for a static one. Not called when no manifest was
   * loaded, where the adapter keeps its own rule.
   */
  captureStaticGeneration?(isStatic: boolean): void;

  /**
   * Validate provider-specific request routing before the application handles
   * the request. Returning a response short-circuits the request pipeline;
   * returning `null` continues normally.
   *
   * Core deliberately passes the untouched request and does not interpret any
   * provider headers or bindings itself.
   */
  validateRequest?(request: Request): Response | null | Promise<Response | null>;

  /**
   * Read a page-level artifact. Returning a value lets the origin serve it
   * (HIT/STALE); returning `null` makes the origin render fresh.
   *
   * Default: reads the data cache. Edge adapters typically return `null` so the
   * edge owns serving.
   */
  get(key: string, ctx?: Record<string, unknown>): Promise<CacheHandlerValue | null>;

  /**
   * Read one segment response of the APP_PAGE entry this adapter's `get()`
   * returned for `key` marked `segmentDataStoredApart`, as
   * `CacheHandler.getSegment` does: the bytes, null when the entry has no
   * such segment, a throw when the read fails.
   *
   * Default: the data cache's.
   */
  getSegment?(key: string, segmentKey: string): Promise<ArrayBuffer | null>;

  /** Also supplies build-time PAGES entries for pages without getStaticProps. */
  readonly hasPrerenderedPages?: boolean;

  /** Optional host asset fetcher resolved by the adapter's platform bindings. */
  readonly assets?: VinextAssetFetcher;

  /**
   * Persist a freshly-rendered page-level artifact.
   *
   * Default: writes to the data cache. Edge adapters that rely entirely on the
   * CDN may make this a no-op.
   */
  set(
    key: string,
    data: IncrementalCacheValue | null,
    ctx?: Record<string, unknown>,
  ): Promise<void>;

  /**
   * Build the response cache headers for a given policy. Returns a map so an
   * adapter can emit more than one header and remove stale adapter-owned
   * headers with `null`. Adapters must return `null` for every header they own
   * when the input policy should remove it; core never infers provider header
   * names or deletes headers the active adapter did not claim.
   */
  buildResponseHeaders(input: CdnCacheableHeaderInput): CdnResponseHeaders;

  /**
   * Build adapter-owned headers that identify the deployed application build.
   * Core applies these at the outer page-response boundary, including response
   * paths that do not pass through cache-policy finalization.
   */
  buildResponseIdentityHeaders?(): CdnResponseHeaders;

  /**
   * Whether the **origin** runs in-process background regeneration when a stale
   * entry is served. Edge adapters set this to `false` because the CDN
   * revalidates by re-requesting the origin.
   */
  readonly ownsBackgroundRevalidation: boolean;

  /**
   * Propagate a tag/path invalidation to the CDN edge (purge). Called *in
   * addition to* the data cache's own tag invalidation, so the default
   * implementation is a no-op (the data cache already invalidated its entries).
   *
   * Edge adapters implement this to purge the edge cache — typically firing the
   * purge through the request execution context (`ctx.waitUntil`).
   */
  revalidateTag(tags: string | string[], durations?: { expire?: number }): Promise<void>;

  /**
   * Pages Router `res.revalidate()` regenerated a page: its data cache entry
   * is already fresh, and `tag` is the page's path tag. Drop the responses
   * the adapter stores for the page under that tag, so the next request
   * renders from the fresh entry, as Next.js serves the regenerated page.
   * Unlike `revalidateTag`, no data cache invalidation runs alongside it, and
   * this must not touch the page's data cache entry.
   *
   * Default: `revalidateTag(tag)`, for an adapter whose stored responses live
   * outside the data cache (an edge cache).
   */
  revalidateRegeneratedPage?(tag: string): Promise<void>;
};

// `finalizeAppPage*CacheResponse` historically stamped this exact value on the
// streamed MISS response. Keep it identical so default behavior is unchanged.
const PENDING_DYNAMIC_CACHE_CONTROL = "no-store, must-revalidate";

// A brand rather than an `instanceof` check, since duplicated stage modules
// each have their own class. A subclass may store pages elsewhere, so only the
// default itself carries it.
const READS_DATA_CACHE = Symbol.for("vinext.cdnCacheAdapter.readsDataCache");

/** Whether an adapter's page reads are the data cache's, as the default's are. */
export function cdnCacheAdapterReadsDataCache(adapter: CdnCacheAdapter): boolean {
  return (adapter as { [READS_DATA_CACHE]?: unknown })[READS_DATA_CACHE] === true;
}

/**
 * Default origin-managed ISR strategy: store page artifacts in the data cache,
 * serve HIT/STALE from it, run in-process background regeneration, and emit the
 * framework's standard `Cache-Control` headers. It deliberately leaves unknown
 * response headers alone. Deployments where provider headers carry cache
 * semantics must configure the adapter that owns those headers.
 */
export class DefaultCdnCacheAdapter implements CdnCacheAdapter {
  readonly ownsBackgroundRevalidation = true;
  readonly [READS_DATA_CACHE]: boolean;

  constructor(private readonly buildIdentity?: string) {
    this[READS_DATA_CACHE] = new.target === DefaultCdnCacheAdapter;
  }

  async get(key: string, ctx?: Record<string, unknown>): Promise<CacheHandlerValue | null> {
    const { getDataCacheHandler } = await import("./cache-handler.js");
    return getDataCacheHandler().get(key, ctx);
  }

  async getSegment(key: string, segmentKey: string): Promise<ArrayBuffer | null> {
    const { getDataCacheHandler } = await import("./cache-handler.js");
    const handler = getDataCacheHandler();
    return handler.getSegment ? handler.getSegment(key, segmentKey) : null;
  }

  async set(
    key: string,
    data: IncrementalCacheValue | null,
    ctx?: Record<string, unknown>,
  ): Promise<void> {
    const { getDataCacheHandler } = await import("./cache-handler.js");
    await getDataCacheHandler().set(key, data, ctx);
  }

  buildResponseHeaders(input: CdnCacheableHeaderInput): CdnResponseHeaders {
    if (input.pendingDynamicCheck) {
      // Until the stream proves the render was non-dynamic, browsers and shared
      // caches must not store it. The origin serves subsequent requests from the
      // data cache instead.
      return { "Cache-Control": PENDING_DYNAMIC_CACHE_CONTROL };
    }
    return { "Cache-Control": input.browserCacheControl ?? input.cacheControl };
  }

  buildResponseIdentityHeaders(): CdnResponseHeaders {
    return this.buildIdentity ? { "X-Vinext-Build-Id": this.buildIdentity } : {};
  }

  async revalidateTag(_tags: string | string[], _durations?: { expire?: number }): Promise<void> {
    // Purge-only hook. The default store is the data cache, which already
    // invalidated the matching tags, so there is nothing extra to do here.
  }
}

// ---------------------------------------------------------------------------
// Active adapter resolution.
//
// Precedence:
//   1. An adapter set explicitly via setCdnCacheAdapter() always wins. It is
//      stored on globalThis (Symbol.for) so a call in the worker entry is
//      visible across Vite environments (RSC + SSR), mirroring the data cache
//      handler resolution in cache.ts.
//   2. Otherwise, the origin-managed DefaultCdnCacheAdapter.
// ---------------------------------------------------------------------------

let _defaultAdapter: DefaultCdnCacheAdapter | null = null;

/**
 * Set a custom CDN cache adapter to delegate page-level ISR to a CDN edge. An
 * explicit adapter always wins over the built-in request-context / default
 * selection.
 *
 * @deprecated Don't wire up the CDN cache adapter imperatively. Configure it
 * declaratively via the `cache.cdn` option on the `vinext()` plugin in your
 * `vite.config.ts`, using a config-time adapter builder. On Cloudflare Workers:
 *
 * ```ts
 * import { vinext } from "vinext";
 * import { workersCacheCdnAdapter } from "@vinext/cloudflare/cache/workers-cache-cdn-adapter";
 *
 * export default defineConfig({
 *   plugins: [vinext({ cache: { cdn: workersCacheCdnAdapter() } })],
 * });
 * ```
 *
 * The plugin registers the adapter across every runtime/router entry, so you
 * don't have to call this from a worker entry. This setter remains for
 * backwards compatibility, but is not the recommended consumer API.
 */
/**
 * Get the active CDN cache adapter. An explicitly configured adapter wins;
 * otherwise the origin-managed {@link DefaultCdnCacheAdapter} is used.
 */
export function getCdnCacheAdapter(): CdnCacheAdapter {
  const active = getExplicitCdnCacheAdapter();
  if (active) return active;

  return (_defaultAdapter ??= new DefaultCdnCacheAdapter());
}
