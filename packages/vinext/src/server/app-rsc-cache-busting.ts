import { fnv1a64 } from "../utils/hash.js";
import {
  createAppRscStateFingerprint,
  type AppRscStateFingerprintInput,
} from "./app-rsc-state-fingerprint.js";
import {
  APP_RSC_RENDER_MODE_NAVIGATION,
  APP_RSC_RENDER_MODE_PREFETCH_DYNAMIC_SHELL,
  APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
  parseAppRscRenderMode,
  type AppRscRenderMode,
} from "./app-rsc-render-mode.js";
import {
  NEXT_ROUTER_PREFETCH_HEADER,
  NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
  NEXT_ROUTER_STATE_TREE_HEADER,
  NEXT_URL_HEADER,
  RSC_HEADER,
  VINEXT_INTERCEPTION_CONTEXT_HEADER,
  VINEXT_INTERCEPTION_ID_HEADER,
  VINEXT_MOUNTED_LAYOUTS_HEADER,
  VINEXT_PREFETCH_SHELL_LAYOUTS_HEADER,
  VINEXT_MOUNTED_SLOTS_HEADER,
  NEXTJS_DEPLOYMENT_ID_HEADER,
  VINEXT_RSC_RENDER_MODE_HEADER,
  VINEXT_RSC_STATE_FINGERPRINT_HEADER,
} from "./headers.js";
import { applyDeploymentIdHeader, getDeploymentId } from "../utils/deployment-id.js";

/**
 * RSC cache-busting hashes cover the headers that make an RSC payload vary.
 * Client-side variant headers must survive transit through CDNs and reverse
 * proxies; stripping them changes the server hash and turns stale URLs into
 * repeated canonicalization redirects.
 */
export const VINEXT_RSC_CACHE_BUSTING_SEARCH_PARAM = "_rsc";
export const VINEXT_RSC_BUILD_ID_HEADER = "X-Vinext-RSC-Build-Id";
export const VINEXT_RSC_COMPATIBILITY_ID_HEADER = "X-Vinext-RSC-Compatibility-Id";
export const VINEXT_RSC_CONTENT_TYPE = "text/x-component";

// Re-export so existing consumers that import from this module keep working.
export { VINEXT_RSC_RENDER_MODE_HEADER, VINEXT_RSC_VARY_HEADER } from "./headers.js";

const CACHE_BUSTING_DIGEST_BYTES = 12;
const textEncoder = new TextEncoder();

type CreateRscRequestHeadersOptions = {
  interceptionContext?: string | null;
  interceptionId?: string | null;
  mountedSlotsHeader?: string | null;
  mountedLayoutsHeader?: string | null;
  includePrefetchHeader?: boolean;
  renderMode?: AppRscRenderMode;
  fetchPriority?: "auto" | "high" | "low";
  nextUrl?: string | null;
  prefetchRouterState?: {
    pathAndSearch: string;
    routeId: string;
  } | null;
  routerState?: AppRscStateFingerprintInput | null;
  deploymentId?: string | null;
};

type ResolveInvalidRscCacheBustingRequestOptions = {
  isRscRequest: boolean;
  request: Request;
};

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

// Escaping the separator keeps the values apart, and escaping a literal "0"
// keeps it apart from an absent header, so the hash input names exactly one
// set of header values.
function serializeHeaderValue(value: string | null): string {
  if (value === null) return "0";
  if (value === "0") return "\\0";
  return value.replaceAll("\\", "\\\\").replaceAll(",", "\\,");
}

function normalizeCompatibilityId(value: string | null | undefined): string | null {
  return value && value.length > 0 ? value : null;
}

export function getVinextRscCompatibilityId(): string | null {
  return normalizeCompatibilityId(process.env.__VINEXT_RSC_COMPATIBILITY_ID);
}

function getVinextRscBuildId(): string | null {
  return normalizeCompatibilityId(process.env.__VINEXT_RSC_BUILD_IDENTITY);
}

export function applyRscCompatibilityIdHeader(
  headers: Headers,
  compatibilityId: string | null | undefined = getVinextRscCompatibilityId(),
  buildId: string | null | undefined = getVinextRscBuildId(),
): void {
  const normalized = normalizeCompatibilityId(compatibilityId);
  if (normalized) {
    headers.set(VINEXT_RSC_COMPATIBILITY_ID_HEADER, normalized);
  } else {
    headers.delete(VINEXT_RSC_COMPATIBILITY_ID_HEADER);
  }

  const normalizedBuildId = normalizeCompatibilityId(buildId);
  if (normalizedBuildId) {
    headers.set(VINEXT_RSC_BUILD_ID_HEADER, normalizedBuildId);
  } else {
    headers.delete(VINEXT_RSC_BUILD_ID_HEADER);
  }
}

export function applyRscDeploymentIdHeader(headers: Headers): void {
  const deploymentId = getDeploymentId();
  if (deploymentId) {
    headers.set(NEXTJS_DEPLOYMENT_ID_HEADER, deploymentId);
  } else {
    headers.delete(NEXTJS_DEPLOYMENT_ID_HEADER);
  }
}

export function isRscCompatibilityIdCompatible(
  responseCompatibilityId: string | null | undefined,
  clientCompatibilityId: string | null | undefined = getVinextRscCompatibilityId(),
): boolean {
  const normalizedResponseCompatibilityId = normalizeCompatibilityId(responseCompatibilityId);
  const normalizedClientCompatibilityId = normalizeCompatibilityId(clientCompatibilityId);
  return (
    normalizedClientCompatibilityId === null ||
    (normalizedResponseCompatibilityId !== null &&
      normalizedResponseCompatibilityId === normalizedClientCompatibilityId)
  );
}

type RscCompatibilityNavigationDecision =
  | { kind: "compatible" }
  | { hardNavigationTarget: string; kind: "hard-navigate" };

export function resolveHardNavigationTargetFromRscResponse(
  responseUrl: string | null | undefined,
  currentHref: string,
  origin: string,
): string {
  if (!responseUrl) {
    return currentHref;
  }

  const parsed = new URL(responseUrl, origin);
  stripRscCacheBustingSearchParam(parsed);
  const origUrl = new URL(currentHref, origin);
  let pathname = parsed.pathname;
  if (origUrl.pathname.length > 1 && origUrl.pathname.endsWith("/") && !pathname.endsWith("/")) {
    pathname += "/";
  }

  let hardNavigationTarget = toPathAbsolutePathname(pathname) + parsed.search;
  if (origUrl.hash) hardNavigationTarget += origUrl.hash;
  return hardNavigationTarget;
}

export function resolveRscCompatibilityNavigationDecision(options: {
  clientCompatibilityId?: string | null;
  currentHref: string;
  origin: string;
  responseCompatibilityId: string | null | undefined;
  responseUrl?: string | null;
}): RscCompatibilityNavigationDecision {
  if (
    isRscCompatibilityIdCompatible(options.responseCompatibilityId, options.clientCompatibilityId)
  ) {
    return { kind: "compatible" };
  }

  return {
    hardNavigationTarget: resolveHardNavigationTargetFromRscResponse(
      options.responseUrl,
      options.currentHref,
      options.origin,
    ),
    kind: "hard-navigate",
  };
}

function normalizeRenderModeHeaderValue(value: string | null): string | null {
  const renderMode = parseAppRscRenderMode(value);
  return renderMode === APP_RSC_RENDER_MODE_NAVIGATION ? null : renderMode;
}

function createCacheBustingInput(headers: Headers): string | null {
  // The order of these values determines the hash. The server accepts only
  // this one layout, as Next.js does: an alternative layout would let a
  // request place the same values in other headers and select another payload
  // under the same URL.
  const values = [
    headers.get(NEXT_ROUTER_PREFETCH_HEADER),
    headers.get(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER),
    headers.get(NEXT_ROUTER_STATE_TREE_HEADER),
    headers.get(NEXT_URL_HEADER),
    headers.get(VINEXT_INTERCEPTION_CONTEXT_HEADER),
    headers.get(VINEXT_INTERCEPTION_ID_HEADER),
    headers.get(VINEXT_MOUNTED_SLOTS_HEADER),
    normalizeRenderModeHeaderValue(headers.get(VINEXT_RSC_RENDER_MODE_HEADER)),
  ];
  const stateFingerprint = headers.get(VINEXT_RSC_STATE_FINGERPRINT_HEADER);
  if (stateFingerprint !== null) {
    values.push(stateFingerprint);
  }

  if (values.every((value) => value === null)) {
    return null;
  }

  return values.map(serializeHeaderValue).join(",");
}

async function sha256CacheBustingHash(input: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  // `globalThis.crypto.subtle` is undefined in non-secure browser contexts
  // just fallback to legacy fnv1a64.
  if (!subtle) return fnv1a64(input);

  const digest = await subtle.digest("SHA-256", textEncoder.encode(input));
  return encodeBase64Url(new Uint8Array(digest).subarray(0, CACHE_BUSTING_DIGEST_BYTES));
}

function computeLegacyRscCacheBustingSearchParam(headers: Headers): string {
  const input = createCacheBustingInput(headers);
  return input === null ? "" : fnv1a64(input);
}

// Ported from Next.js: hexHash in packages/next/src/shared/lib/hash.ts.
function nextHexHash(input: string): string {
  let hash = 5381;
  for (let i = 0; i < input.length; i++) {
    hash = ((hash << 5) + hash + input.charCodeAt(i)) & 0xffffffff;
  }
  return (hash >>> 0).toString(36).slice(0, 5);
}

/**
 * Next.js's own `_rsc` hash input (createCacheBustingSearchParamInput in
 * packages/next/src/shared/lib/router/utils/cache-busting-search-param.ts),
 * which a Next.js client computes. It is accepted only where it names exactly
 * the header set vinext's layout would: no vinext-only selector header, and no
 * value whose `,` or literal `0` could be read in another position or as an
 * absent header.
 */
function createNextCacheBustingInput(headers: Headers): string | null {
  if (
    headers.has(VINEXT_INTERCEPTION_CONTEXT_HEADER) ||
    headers.has(VINEXT_INTERCEPTION_ID_HEADER) ||
    headers.has(VINEXT_MOUNTED_SLOTS_HEADER) ||
    headers.has(VINEXT_RSC_STATE_FINGERPRINT_HEADER) ||
    normalizeRenderModeHeaderValue(headers.get(VINEXT_RSC_RENDER_MODE_HEADER)) !== null
  ) {
    return null;
  }
  const rawPrefetch = headers.get(NEXT_ROUTER_PREFETCH_HEADER);
  // Next.js recognizes only these prefetch values and drops any other.
  const prefetch =
    rawPrefetch === "1" || rawPrefetch === "2" || rawPrefetch === "3" ? rawPrefetch : null;
  const values = [
    headers.get(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER),
    headers.get(NEXT_ROUTER_STATE_TREE_HEADER),
    headers.get(NEXT_URL_HEADER),
  ];
  if (prefetch === null && values.every((value) => value === null)) return null;
  if (values.some((value) => value !== null && (value === "0" || value.includes(",")))) {
    return null;
  }
  return [prefetch ?? "0", ...values.map((value) => value ?? "0")].join(",");
}

/**
 * Whether `_rsc` is the hash a Next.js client computes for these headers: the
 * truncated SHA-256 or, from a client without Web Crypto, the legacy hexHash.
 * Next.js's server accepts both (base-server.ts).
 */
async function matchesNextRscCacheBustingSearchParam(
  headers: Headers,
  actualHash: string,
): Promise<boolean> {
  const input = createNextCacheBustingInput(headers);
  if (input === null) return false;
  if (actualHash === nextHexHash(input)) return true;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return false;
  const digest = await subtle.digest("SHA-256", textEncoder.encode(input));
  return (
    actualHash === encodeBase64Url(new Uint8Array(digest).subarray(0, CACHE_BUSTING_DIGEST_BYTES))
  );
}

function getSearchPairsWithoutRscCacheBusting(url: URL): string[] {
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  return rawQuery
    .split("&")
    .filter((pair) => pair.length > 0 && !isRscCacheBustingSearchPair(pair));
}

function isRscCacheBustingSearchPair(pair: string): boolean {
  const separatorIndex = pair.indexOf("=");
  const rawKey = separatorIndex === -1 ? pair : pair.slice(0, separatorIndex);

  try {
    return (
      decodeURIComponent(rawKey.replaceAll("+", " ")) === VINEXT_RSC_CACHE_BUSTING_SEARCH_PARAM
    );
  } catch {
    return rawKey === VINEXT_RSC_CACHE_BUSTING_SEARCH_PARAM;
  }
}

/**
 * Detect the internal RSC cache-busting search param using the same
 * encoding-aware matching as `stripRscCacheBustingSearchParam`
 * (`isRscCacheBustingSearchPair`). The two share a single matcher so a guard
 * built on this helper and the stripper can never disagree on which pairs
 * count as `_rsc`, including encoded-key edge cases like `%5Frsc`.
 */
export function hasRscCacheBustingSearchParam(url: URL): boolean {
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  return rawQuery.split("&").some((pair) => pair.length > 0 && isRscCacheBustingSearchPair(pair));
}

export async function computeRscCacheBustingSearchParam(headers: Headers): Promise<string> {
  const input = createCacheBustingInput(headers);
  if (input === null) {
    return "";
  }

  return sha256CacheBustingHash(input);
}

export function setRscCacheBustingSearchParam(url: URL, hash: string): void {
  const pairs = getSearchPairsWithoutRscCacheBusting(url);

  pairs.push(
    hash.length > 0
      ? `${VINEXT_RSC_CACHE_BUSTING_SEARCH_PARAM}=${hash}`
      : VINEXT_RSC_CACHE_BUSTING_SEARCH_PARAM,
  );
  url.search = `?${pairs.join("&")}`;
}

export function stripRscCacheBustingSearchParam(url: URL): void {
  const pairs = getSearchPairsWithoutRscCacheBusting(url);
  url.search = pairs.length > 0 ? `?${pairs.join("&")}` : "";
}

/**
 * Reduce a URL's query to the one `_rsc` value that selects its representation.
 * For RSC requests that is the value `resolveInvalidRscCacheBustingRequest`
 * validated (the first pair), re-serialized; ignored duplicates and encodings
 * are dropped. Other requests keep no `_rsc`, because it selects nothing there.
 */
export function keepOnlyValidatedRscCacheBustingSearchParam(url: URL, isRscRequest: boolean): void {
  const hash = isRscRequest ? url.searchParams.get(VINEXT_RSC_CACHE_BUSTING_SEARCH_PARAM) : null;
  url.search = "";
  if (hash !== null) setRscCacheBustingSearchParam(url, hash);
}

export function createCanonicalRscRequestHeaders(
  deploymentId: string | null | undefined = getDeploymentId(),
): Headers {
  const headers = new Headers({
    Accept: VINEXT_RSC_CONTENT_TYPE,
    [RSC_HEADER]: "1",
  });
  applyDeploymentIdHeader(headers, deploymentId ?? undefined);
  return headers;
}

/** Headers for the deterministic loading-boundary prefetch representation. */
export function createCanonicalLoadingShellRscRequestHeaders(
  deploymentId: string | null | undefined = getDeploymentId(),
): Headers {
  const headers = createCanonicalRscRequestHeaders(deploymentId);
  headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
  headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "1");
  headers.set(VINEXT_RSC_RENDER_MODE_HEADER, APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL);
  return headers;
}

export function createRscRequestHeaders(options: CreateRscRequestHeadersOptions = {}): Headers {
  const headers = createCanonicalRscRequestHeaders(options.deploymentId);

  if (options.prefetchRouterState) {
    if (options.includePrefetchHeader !== false) {
      headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
    }
    headers.set(
      NEXT_ROUTER_STATE_TREE_HEADER,
      encodeURIComponent(JSON.stringify(options.prefetchRouterState)),
    );
  }

  const routerState = options.routerState ?? options.prefetchRouterState;
  if (routerState) {
    headers.set(VINEXT_RSC_STATE_FINGERPRINT_HEADER, createAppRscStateFingerprint(routerState));
  }

  if (options.nextUrl) {
    headers.set(NEXT_URL_HEADER, options.nextUrl);
  }

  if (process.env.__NEXT_TEST_MODE && options.fetchPriority) {
    headers.set("Next-Test-Fetch-Priority", options.fetchPriority);
  }

  if (options.interceptionContext !== undefined && options.interceptionContext !== null) {
    headers.set(VINEXT_INTERCEPTION_CONTEXT_HEADER, options.interceptionContext);
  }
  if (options.interceptionId !== undefined && options.interceptionId !== null) {
    headers.set(VINEXT_INTERCEPTION_ID_HEADER, options.interceptionId);
  }

  if (options.mountedSlotsHeader !== undefined && options.mountedSlotsHeader !== null) {
    headers.set(VINEXT_MOUNTED_SLOTS_HEADER, options.mountedSlotsHeader);
  }
  // Not part of the cache-busting hash: only a render that's never stored
  // reads it (see app-mounted-layouts.ts).
  if (options.mountedLayoutsHeader !== undefined && options.mountedLayoutsHeader !== null) {
    headers.set(VINEXT_MOUNTED_LAYOUTS_HEADER, options.mountedLayoutsHeader);
  }

  const renderMode = options.renderMode ?? APP_RSC_RENDER_MODE_NAVIGATION;
  if (renderMode !== APP_RSC_RENDER_MODE_NAVIGATION) {
    headers.set(VINEXT_RSC_RENDER_MODE_HEADER, renderMode);
  }

  return headers;
}

/**
 * Convert a full, non-contextual navigation request to the definitive ISR RSC
 * variant. Partial/intercepted/mounted-slot payloads remain contextual because
 * their bytes can legitimately differ from the destination's full route.
 *
 * The mounted layouts stay: they're in no cache key or Vary, and only a render
 * that's never stored reads them (see app-mounted-layouts.ts). A shared
 * dispatch that a next.config provider policy can store drops them before
 * this runs (app-rsc-handler.ts).
 */
export function canonicalizePrewarmableRscRequestHeaders(headers: Headers): boolean {
  if (
    headers.has(VINEXT_RSC_RENDER_MODE_HEADER) ||
    headers.has(VINEXT_INTERCEPTION_CONTEXT_HEADER) ||
    headers.has(VINEXT_INTERCEPTION_ID_HEADER) ||
    headers.has(VINEXT_MOUNTED_SLOTS_HEADER)
  ) {
    return false;
  }

  headers.delete(NEXT_ROUTER_PREFETCH_HEADER);
  headers.delete(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER);
  headers.delete(NEXT_ROUTER_STATE_TREE_HEADER);
  headers.delete(NEXT_URL_HEADER);
  headers.delete(VINEXT_RSC_STATE_FINGERPRINT_HEADER);
  return true;
}

/**
 * Convert a search-param shell prefetch to the canonical navigation of its
 * page. The shell renders the page with an empty query (app-page-dispatch.ts),
 * which is what the query-free navigation renders, as Next.js's static
 * prefetch of a page segment never varies on search params. The caller drops
 * the query from the URL.
 */
export function canonicalizeDynamicShellRscRequestHeaders(headers: Headers): boolean {
  if (
    headers.get(VINEXT_RSC_RENDER_MODE_HEADER) !== APP_RSC_RENDER_MODE_PREFETCH_DYNAMIC_SHELL ||
    headers.has(VINEXT_INTERCEPTION_CONTEXT_HEADER) ||
    headers.has(VINEXT_INTERCEPTION_ID_HEADER) ||
    headers.has(VINEXT_MOUNTED_SLOTS_HEADER)
  ) {
    return false;
  }
  headers.delete(VINEXT_RSC_RENDER_MODE_HEADER);
  // A prefetch seeds the client's prefetch cache, so it stays whole.
  headers.delete(VINEXT_MOUNTED_LAYOUTS_HEADER);
  headers.delete(VINEXT_PREFETCH_SHELL_LAYOUTS_HEADER);
  return canonicalizePrewarmableRscRequestHeaders(headers);
}

/**
 * Leave the client's router state out of a static-shell prefetch: the shell is
 * the same whatever page asks for it, so it mustn't split its cache key, as
 * Next.js keys a prefetched segment by its URL alone.
 */
export function omitStaticShellRouterStateHeaders(headers: Headers): void {
  headers.delete(NEXT_ROUTER_STATE_TREE_HEADER);
  headers.delete(NEXT_URL_HEADER);
  headers.delete(VINEXT_RSC_STATE_FINGERPRINT_HEADER);
}

/**
 * Convert an ordinary loading-boundary prefetch to the shared loading-shell
 * variant. The payload is selected by the three retained mode headers; visible
 * router state is transport context and must not fragment the shared response.
 */
export function canonicalizeLoadingShellRscRequestHeaders(headers: Headers): boolean {
  if (
    headers.get(VINEXT_RSC_RENDER_MODE_HEADER) !== APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL ||
    headers.has(VINEXT_INTERCEPTION_CONTEXT_HEADER) ||
    headers.has(VINEXT_INTERCEPTION_ID_HEADER) ||
    headers.has(VINEXT_MOUNTED_SLOTS_HEADER)
  ) {
    return false;
  }

  headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
  headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "1");
  headers.delete(NEXT_ROUTER_STATE_TREE_HEADER);
  headers.delete(NEXT_URL_HEADER);
  headers.delete(VINEXT_MOUNTED_LAYOUTS_HEADER);
  headers.delete(VINEXT_PREFETCH_SHELL_LAYOUTS_HEADER);
  headers.delete(VINEXT_RSC_STATE_FINGERPRINT_HEADER);
  return true;
}

const RSC_REQUEST_URL_BASE = "http://vinext.local";

/**
 * Callers pass a path (usually a parsed URL's pathname + search) or an
 * absolute URL. A pathname can begin with "//", and resolving that as a
 * relative reference would read its first segment as a host, so a path is
 * appended to the base instead of resolved against it.
 */
export function parseRscRequestPath(href: string): URL {
  const hashIndex = href.indexOf("#");
  const beforeHash = hashIndex === -1 ? href : href.slice(0, hashIndex);
  if (beforeHash.startsWith("/") || beforeHash.startsWith("\\")) {
    return new URL(`${RSC_REQUEST_URL_BASE}${beforeHash}`);
  }
  return new URL(beforeHash, RSC_REQUEST_URL_BASE);
}

/**
 * A pathname as the start of a path-absolute reference. One that begins with
 * "//" would serialize as a protocol-relative URL naming another host, so it
 * keeps a "/." prefix, as the WHATWG URL serializer does. URL resolution drops
 * the dot segment, so the reference still targets the same pathname on the
 * origin it is resolved against.
 */
export function toPathAbsolutePathname(pathname: string): string {
  return pathname.startsWith("//") ? `/.${pathname}` : pathname;
}

/**
 * Serialize the path-absolute reference callers fetch against the app origin.
 * A "//" pathname keeps its "/." prefix so the request still targets the same
 * pathname on the app origin, as Next.js's full-URL fetch does.
 */
export function formatRscRequestPath(url: URL): string {
  return `${toPathAbsolutePathname(url.pathname)}${url.search}`;
}

export async function createRscRequestUrl(href: string, headers: Headers): Promise<string> {
  const url = parseRscRequestPath(href);
  if (
    typeof window !== "undefined" &&
    process.env.NODE_ENV === "production" &&
    process.env.__NEXT_CONFIG_OUTPUT === "export"
  ) {
    // Ported from Next.js:
    // packages/next/src/client/components/router-reducer/fetch-server-response.ts
    // Static hosts cannot select Flight with request headers, so exported App
    // Router navigations address the prebuilt payload directly. The bytes are
    // still RSC; `.txt` supplies a portable MIME type across asset hosts.
    const basePath = process.env.__NEXT_ROUTER_BASEPATH ?? "";
    const isBasePathRoot = basePath !== "" && url.pathname === basePath;
    if (url.pathname.endsWith("/")) {
      url.pathname += "index.txt";
    } else {
      url.pathname += isBasePathRoot ? "/index.txt" : ".txt";
    }
    return formatRscRequestPath(url);
  }
  const hash = await computeRscCacheBustingSearchParam(headers);
  setRscCacheBustingSearchParam(url, hash);
  return formatRscRequestPath(url);
}

/** Build the definitive full-route RSC URL shared by prefetch and navigation. */
export function createCanonicalRscRequestUrl(href: string): string {
  const url = parseRscRequestPath(href);
  setRscCacheBustingSearchParam(url, "");
  return formatRscRequestPath(url);
}

export function createServerActionRequestUrl(href: string): string {
  return formatRscRequestPath(parseRscRequestPath(href));
}

export async function createRscRedirectLocation(
  location: string,
  request: Request,
): Promise<string> {
  const requestUrl = new URL(request.url);
  let destinationUrl: URL;
  try {
    destinationUrl = new URL(location, requestUrl);
  } catch {
    // A config redirect param can make an external host invalid (see
    // substituteDestinationParams). An unparsable Location is not a
    // same-origin RSC target, so send it as is, as a document request gets it.
    return location;
  }

  if (destinationUrl.origin !== requestUrl.origin) {
    return destinationUrl.toString();
  }

  const rscPath = await createRscRequestUrl(
    `${destinationUrl.pathname}${destinationUrl.search}`,
    request.headers,
  );
  return `${destinationUrl.origin}${rscPath}`;
}

export async function resolveInvalidRscCacheBustingRequest(
  options: ResolveInvalidRscCacheBustingRequestOptions,
): Promise<Response | null> {
  if (
    !options.isRscRequest ||
    (options.request.method !== "GET" && options.request.method !== "HEAD")
  ) {
    return null;
  }

  const url = new URL(options.request.url);
  const actualHash = url.searchParams.get(VINEXT_RSC_CACHE_BUSTING_SEARCH_PARAM);
  const expectedHash = await computeRscCacheBustingSearchParam(options.request.headers);

  if (
    actualHash !== null &&
    (actualHash === expectedHash ||
      actualHash === computeLegacyRscCacheBustingSearchParam(options.request.headers) ||
      (await matchesNextRscCacheBustingSearchParam(options.request.headers, actualHash)))
  ) {
    return null;
  }

  setRscCacheBustingSearchParam(url, expectedHash);
  return new Response(null, {
    status: 307,
    headers: {
      Location: formatRscRequestPath(url),
    },
  });
}
