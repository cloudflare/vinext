import {
  getCdnCacheAdapter,
  isNonCacheableCacheControl,
  splitCacheControlDirectives,
  type CdnCacheableHeaderInput,
} from "vinext/shims/cdn-cache";
import { recordRouteCacheabilityCdnTags } from "vinext/shims/cacheability-classification";
import { decodePercentEncodedUnreserved } from "../routing/utils.js";

export { isNonCacheableCacheControl } from "vinext/shims/cdn-cache";

export const NEVER_CACHE_CONTROL = "private, no-cache, no-store, max-age=0, must-revalidate";

/** The policy Next.js sends on every Server Action response. */
export const SERVER_ACTION_CACHE_CONTROL = "no-cache, no-store, max-age=0, must-revalidate";

export const BROWSER_REVALIDATE_CACHE_CONTROL = "public, max-age=0, must-revalidate";

export const STATIC_CACHE_CONTROL = "s-maxage=31536000, stale-while-revalidate";

const STALE_REVALIDATE_CACHE_CONTROL = "s-maxage=0, stale-while-revalidate";

export const NO_STORE_CACHE_CONTROL = "no-store, must-revalidate";

// RFC 9111 directives that a private cache applies. `public`, `s-maxage`,
// `proxy-revalidate`, a field-qualified `private` and unknown extensions are
// dropped: they apply to shared caches or have no known private meaning.
const PRIVATE_CACHE_DIRECTIVES = new Set([
  "immutable",
  "max-age",
  "must-revalidate",
  "must-understand",
  "no-cache",
  "no-transform",
  "stale-if-error",
  "stale-while-revalidate",
]);

/**
 * The browser-only form of a response's Cache-Control: `private` and the
 * directives a private cache applies. A value with bare `private` or with
 * `no-store` is returned unchanged. Returns `undefined` when the value gives
 * a browser neither `max-age` nor `no-cache`, so the caller keeps its own
 * never-cache policy instead of leaving browser freshness to heuristics.
 */
export function toBrowserOnlyCacheControl(cacheControl: string | null): string | undefined {
  if (!cacheControl) return undefined;
  const directives = splitCacheControlDirectives(cacheControl).map((directive) => {
    const equals = directive.indexOf("=");
    const name = (equals === -1 ? directive : directive.slice(0, equals)).trim().toLowerCase();
    return { directive, hasValue: equals !== -1, name };
  });
  if (
    directives.some(
      ({ hasValue, name }) => name === "no-store" || (name === "private" && !hasValue),
    )
  ) {
    return cacheControl;
  }
  const kept = directives.filter(({ name }) => PRIVATE_CACHE_DIRECTIVES.has(name));
  if (!kept.some(({ name }) => name === "max-age" || name === "no-cache")) return undefined;
  return ["private", ...kept.map(({ directive }) => directive)].join(", ");
}

const SHARED_CACHE_DIRECTIVE_RE = /(?:^|,)\s*s-maxage\s*=/i;
export function shouldUseNextDeployCacheControl(): boolean {
  return process.env.VINEXT_NEXT_DEPLOY_CACHE_CONTROL === "1";
}

function isSharedCacheControl(cacheControl: string): boolean {
  return SHARED_CACHE_DIRECTIVE_RE.test(cacheControl);
}

/**
 * Whether an existing response explicitly opted out of storage. Adapters may
 * inspect the provider-specific policy headers they own; the generic fallback
 * only understands the framework-owned `Cache-Control` header.
 */
export function hasExplicitNonCacheableResponsePolicy(
  headers: Headers,
  baseline?: Headers,
): boolean {
  const policy = getCdnCacheAdapter().responsePolicy;
  if (policy) {
    return policy.hasExplicitNonCacheablePolicy(headers, baseline);
  }
  const cacheControl = headers.get("Cache-Control");
  return Boolean(
    cacheControl &&
    cacheControl !== baseline?.get("Cache-Control") &&
    isNonCacheableCacheControl(cacheControl),
  );
}

/** Whether a response header controls core or the active CDN adapter. */
export function isCdnResponsePolicyHeader(name: string): boolean {
  return (
    name.toLowerCase() === "cache-control" ||
    getCdnCacheAdapter().responsePolicy?.isHeader(name) === true
  );
}

/** Whether a response declares any core- or adapter-owned cache policy. */
export function hasCdnResponsePolicy(headers: Headers): boolean {
  return [...headers.keys()].some(isCdnResponsePolicyHeader);
}

/** Read the effective shared-cache policy without interpreting provider headers in core. */
export function readCdnResponseCacheControl(headers: Headers | undefined): string | null {
  if (!headers) return null;
  const policy = getCdnCacheAdapter().responsePolicy;
  return policy ? policy.readCacheControl(headers) : headers.get("Cache-Control");
}

/** Name the lowercased policy header whose value `readCdnResponseCacheControl` read. */
export function readCdnResponsePolicyHeaderName(headers: Headers): string | null {
  const policy = getCdnCacheAdapter().responsePolicy;
  if (!policy) return headers.has("Cache-Control") ? "cache-control" : null;
  // Only the adapter knows which header its precedence picked; an adapter
  // that does not say leaves the policy unattributed.
  return policy.readCacheControlHeaderName?.(headers)?.toLowerCase() ?? null;
}

/** Ask the active adapter whether one policy header explicitly disables storage. */
export function isNonCacheableCdnResponsePolicy(name: string, value: string): boolean {
  if (name.toLowerCase() === "cache-control") return isNonCacheableCacheControl(value);
  return hasExplicitNonCacheableResponsePolicy(new Headers({ [name]: value }));
}

/** Capture only cache-policy provenance from an outer composition stage. */
export function captureCdnResponsePolicyHeaders(headers: Headers): Headers {
  const policy = new Headers();
  for (const [name, value] of headers) {
    if (isCdnResponsePolicyHeader(name)) policy.set(name, value);
  }
  return policy;
}

/** Capture policy values that were added above an already-transported baseline. */
export function captureCdnResponsePolicyOverrides(headers: Headers, baseline: Headers): Headers {
  const overrides = captureCdnResponsePolicyHeaders(headers);
  for (const [name, value] of overrides) {
    if (baseline.get(name) === value) overrides.delete(name);
  }
  return overrides;
}

/** Delegate provider-specific request routing validation to the CDN adapter. */
export async function validateCdnRequest(request: Request): Promise<Response | null> {
  return (await getCdnCacheAdapter().validateRequest?.(request)) ?? null;
}

/**
 * Route a cacheable response's headers through the active CDN cache adapter and
 * apply the result to `headers`. The default adapter yields a single
 * `Cache-Control` identical to `input.cacheControl` (no behavior change); edge
 * adapters may instead emit provider-specific cache and invalidation headers.
 *
 * The adapter owns its provider-specific output: returning a value sets it,
 * while returning `null` removes it. Core only clears the generic header it
 * owns before applying that map.
 */
export function applyCdnResponseHeaders(headers: Headers, input: CdnCacheableHeaderInput): void {
  recordRouteCacheabilityCdnTags(input.tags);
  headers.delete("Cache-Control");
  const useNextDeployPolicy =
    shouldUseNextDeployCacheControl() && isSharedCacheControl(input.cacheControl);
  // An empty policy tells the adapter to remove any provider-specific cache
  // metadata it owns before core applies the deployment-specific browser policy.
  const map = getCdnCacheAdapter().buildResponseHeaders(
    useNextDeployPolicy ? { ...input, cacheControl: "" } : input,
  );
  for (const [name, value] of Object.entries(map)) {
    if (value === null) {
      headers.delete(name);
      continue;
    }
    // Never stamp an empty header. An adapter returns an empty `Cache-Control`
    // only when it has no default for an empty policy (e.g. the default
    // origin-managed adapter), in which case the header should stay absent
    // rather than being emitted as a blank value.
    if (value === "") continue;
    headers.set(name, value);
  }
  if (useNextDeployPolicy) {
    headers.set("Cache-Control", input.browserCacheControl ?? BROWSER_REVALIDATE_CACHE_CONTROL);
  }
}

/**
 * Reconcile request-stage policy composed above a reusable response artifact.
 * A newly applied private policy must clear any cacheable provider headers that
 * belonged to the inner artifact before the final response leaves the gateway.
 * `outerPolicyHeaders` contains only policy set by the uncached request stage,
 * so an identical inner value cannot hide explicit outer provenance.
 */
export function reconcileCdnResponseHeadersAfterOuterPolicy(
  headers: Headers,
  outerPolicyHeaders: Headers,
): void {
  // Set-Cookie is additive and therefore is not part of the policy-only
  // provenance snapshot. It can still be introduced by the uncached request
  // stage after a shared artifact returns, and the completed response must not
  // retain that artifact's shared-cache policy.
  if (headers.has("set-cookie")) {
    applyCdnResponseHeaders(headers, { cacheControl: NO_STORE_CACHE_CONTROL });
    return;
  }
  const cacheControl = outerPolicyHeaders.get("cache-control");
  if (cacheControl !== null) headers.set("Cache-Control", cacheControl);
  for (const [name, value] of outerPolicyHeaders) {
    if (
      name !== "cache-control" &&
      isCdnResponsePolicyHeader(name) &&
      isNonCacheableCdnResponsePolicy(name, value)
    ) {
      applyCdnResponseHeaders(headers, { cacheControl: NO_STORE_CACHE_CONTROL });
      return;
    }
  }
}

/** Apply adapter-owned build identity to an HTML or RSC page response. */
export function applyCdnResponseIdentityHeaders(response: Response, request: Request): Response {
  const accept = request.headers.get("Accept")?.toLowerCase() ?? "";
  // Classify the pathname routing sees, so `/_next/%64ata/...` is data too.
  const isPagesDataRequest = /(?:^|\/)_next\/data\/[^/]+\/.+\.json$/.test(
    decodePercentEncodedUnreserved(new URL(request.url).pathname),
  );
  if (request.headers.get("RSC") !== "1" && !accept.includes("text/html") && !isPagesDataRequest) {
    return response;
  }
  return applyCdnResponseBuildIdentityHeaders(response);
}

/** Apply adapter-owned build identity to an already-classified response. */
export function applyCdnResponseBuildIdentityHeaders(response: Response): Response {
  const map = getCdnCacheAdapter().buildResponseIdentityHeaders?.();
  if (!map || Object.keys(map).length === 0) return response;

  try {
    applyResponseHeaderMap(response.headers, map);
    return response;
  } catch {
    // Response.redirect() and fetch() responses have immutable headers.
    // Recreate only those responses that need adapter identity so the outer
    // runtime boundary can stamp them. Using the response as the init keeps
    // workerd's webSocket, which a 101 upgrade cannot be constructed without.
    const rebuilt = new Response(response.body, response as ResponseInit);
    applyResponseHeaderMap(rebuilt.headers, map);
    return rebuilt;
  }
}

function applyResponseHeaderMap(headers: Headers, map: Record<string, string | null>): void {
  for (const [name, value] of Object.entries(map)) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
}

/**
 * Matches Next.js's `getCacheControlHeader` stale window semantics while
 * preserving vinext's legacy unbounded SWR header when no expire ceiling is
 * available yet.
 *
 * Next.js source:
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/cache-control.ts
 */
export function buildRevalidateCacheControl(
  revalidateSeconds: number | false,
  expireSeconds?: number,
): string {
  if (revalidateSeconds === false) return STATIC_CACHE_CONTROL;

  if (expireSeconds === undefined) {
    return `s-maxage=${revalidateSeconds}, stale-while-revalidate`;
  }

  // `expire <= revalidate` is a zero-width stale window: downstream caches
  // should refetch after s-maxage instead of serving stale.
  if (revalidateSeconds >= expireSeconds) {
    return `s-maxage=${revalidateSeconds}`;
  }

  return `s-maxage=${revalidateSeconds}, stale-while-revalidate=${
    expireSeconds - revalidateSeconds
  }`;
}

/**
 * Builds Cache-Control for ISR cache reads. HIT responses and STALE responses
 * with stored expire metadata use the same route policy because Next.js derives
 * this header from cache-control metadata, not from the cache hit/stale state.
 * STALE entries without expire metadata keep vinext's legacy `s-maxage=0`
 * fallback so older cache entries are not treated as newly fresh downstream.
 */
export function buildCachedRevalidateCacheControl(
  cacheState: "HIT" | "STALE",
  revalidateSeconds: number | false,
  expireSeconds?: number,
): string {
  if (revalidateSeconds === false || revalidateSeconds === Infinity) {
    return STATIC_CACHE_CONTROL;
  }

  // When expire is known, match Next.js and emit the route policy even for
  // vinext-served STALE entries. The hard-expire gate has already decided the
  // stale payload is still usable, and downstream caches should see the same
  // finite SWR window Next.js would emit from cacheControl metadata.
  if (cacheState === "STALE" && expireSeconds === undefined) {
    return STALE_REVALIDATE_CACHE_CONTROL;
  }

  return buildRevalidateCacheControl(revalidateSeconds, expireSeconds);
}
