import type { NextHeader, NextI18nConfig } from "../config/next-config.js";
import type { RequestContext } from "../config/request-context.js";
import type { RouteHandlerRuntime } from "./config-headers.js";
import { isStaticFileSignal } from "./static-file-signal.js";
import {
  applyCdnResponseHeaders,
  captureCdnResponsePolicyHeaders,
  hasExplicitNonCacheableResponsePolicy,
  isCdnResponsePolicyHeader,
  isNonCacheableCacheControl,
  NO_STORE_CACHE_CONTROL,
} from "./cache-control.js";
import { VINEXT_RSC_VARY_HEADER } from "./app-rsc-cache-busting.js";
import { mergeVaryHeader } from "./middleware-response-headers.js";
import { hasBasePath, stripBasePath } from "../utils/base-path.js";
import { normalizeDefaultLocalePathname } from "./pages-i18n.js";
import { sanitizeMethodNotAllowedHeaders } from "./http-error-responses.js";
import {
  copyLinkHeaderProvenance,
  hasPostConfigLinkHeaders,
} from "./app-response-header-provenance.js";
import { preserveFullyBufferedBodyMetadata } from "./fully-buffered-response.js";
import { isWebSocketUpgradeResponse } from "./websocket-upgrade-response.js";
import { captureRouteCacheabilityResponsePolicy } from "vinext/shims/cacheability-classification";
import { memoizeModuleLoader } from "../utils/memoize-module-loader.js";

// Memoized lazy loaders (cloudflare/vinext#2663, @jlucaso1). The dynamic
// imports keep these chunks out of the startup graph, but the module never
// changes at runtime, so re-running import() on every request only pays
// resolution again: with ESM loader hooks registered (Sentry, OpenTelemetry
// via module.register()), each one is a synchronous hooks-thread round trip.
// The RSC handler shares this loader rather than memoizing the module twice.
export const loadConfigHeaders = memoizeModuleLoader(() => import("./config-headers.js"));

type FinalizeAppRscResponseOptions = {
  basePath: string;
  configHeaders: NextHeader[];
  /**
   * i18n config used to splice the default locale into unprefixed paths
   * before config header matching, so locale-aware `has`/`missing` rules
   * with `:locale` placeholders or `locale: false` overrides still match
   * default-locale URLs (issue #1336, item 4).
   */
  i18nConfig: NextI18nConfig | null;
  /**
   * Whether the root keeps its trailing slash when the default locale is
   * spliced in (`shouldRestoreLocaleRootTrailingSlash` on the raw request).
   */
  restoreLocaleRootTrailingSlash?: boolean;
  /**
   * Original pre-middleware request context.
   * Next.js evaluates config header has/missing conditions against the
   * unmodified incoming request, so callers must pass the snapshot taken
   * before middleware runs.
   */
  requestContext: RequestContext;
  /** Existing response headers that matching next.config rules may replace. */
  overwriteExisting?: ReadonlySet<string> | ((name: string) => boolean);
  /** Response headers emitted by middleware after config matching. */
  middlewareHeaders?: Headers | null;
  /** Whether config matching should update the active cacheability classification. */
  recordCacheability?: boolean;
  /** The runtime of the Route Handler that produced the response, if one did. */
  routeHandlerRuntime?: RouteHandlerRuntime;
};

const HAS_CONFIG_HEADERS = process.env.__VINEXT_HAS_CONFIG_HEADERS !== "false";
const configHeadersAlreadyApplied = new WeakSet<Response>();
const applicationResponses = new WeakSet<Response>();
const routeHandlerResponses = new WeakMap<Response, RouteHandlerRuntime>();

function normalizeExplicitNonCacheablePolicy(headers: Headers): void {
  if (!hasExplicitNonCacheableResponsePolicy(headers)) return;
  const cacheControl = headers.get("Cache-Control");
  applyCdnResponseHeaders(headers, {
    cacheControl:
      cacheControl && isNonCacheableCacheControl(cacheControl)
        ? cacheControl
        : NO_STORE_CACHE_CONTROL,
    browserCacheControl: cacheControl ?? undefined,
  });
}

/** Mark a response whose final target pipeline has already applied config headers. */
export function markAppRscResponseConfigHeadersApplied(response: Response): Response {
  configHeadersAlreadyApplied.add(response);
  return response;
}

const streamedActionRedirects = new WeakSet<Response>();

/** Mark a Server Action redirect that streams its target's render, and so keeps its policy. */
export function markStreamedActionRedirectResponse(response: Response): Response {
  streamedActionRedirects.add(response);
  return response;
}

export function isStreamedActionRedirectResponse(response: Response): boolean {
  return streamedActionRedirects.has(response);
}

/**
 * Mark a response that a page, Route Handler, Server Action or Pages route
 * produced. Next.js stages next.config headers before application code runs,
 * so the redirects these return carry them. Redirects that routing answers
 * itself (next.config redirects, trailing slash, middleware) go out without.
 */
export function markAppRscApplicationResponse(response: Response): Response {
  applicationResponses.add(response);
  return response;
}

/** Mark a response a Route Handler produced, so its own headers meet config as in Next.js. */
export function markAppRscRouteHandlerResponse(
  response: Response,
  runtime: RouteHandlerRuntime,
): Response {
  routeHandlerResponses.set(response, runtime);
  return markAppRscApplicationResponse(response);
}

/** Response.redirect() creates immutable headers; copy them only when needed. */
function withMutableHeaders(response: Response): Response {
  // A write that leaves the headers as they were tells the two apart.
  const probe = "x-vinext-mutable-headers-probe";
  const probeValue = response.headers.get(probe);
  try {
    if (probeValue === null) response.headers.delete(probe);
    else response.headers.set(probe, probeValue);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    copyLinkHeaderProvenance(response.headers, headers);
    return preserveFullyBufferedBodyMetadata(
      response,
      new Response(response.body, {
        headers,
        status: response.status,
        statusText: response.statusText,
      }),
    );
  }
}

/** Whether a response's final target pipeline has already applied config headers. */
export function isAppRscResponseConfigHeadersApplied(response: Response): boolean {
  return configHeadersAlreadyApplied.has(response);
}

/** Apply only the matching next.config headers for an App Router request. */
export async function applyAppRscConfigHeaders(
  headers: Headers,
  request: Request,
  options: FinalizeAppRscResponseOptions,
): Promise<void> {
  if (!HAS_CONFIG_HEADERS || !options.configHeaders.length) return;

  const url = new URL(request.url);
  let pathname = url.pathname;
  const hadBasePath = !options.basePath || hasBasePath(pathname, options.basePath);
  pathname = stripBasePath(pathname, options.basePath);
  const matchPathname = options.i18nConfig
    ? normalizeDefaultLocalePathname(pathname, options.i18nConfig, {
        hostname: url.hostname,
        restoreRootTrailingSlash: options.restoreLocaleRootTrailingSlash,
      })
    : pathname;

  const { applyConfigHeadersToResponse } = await loadConfigHeaders();
  applyConfigHeadersToResponse(headers, {
    configHeaders: options.configHeaders,
    pathname: matchPathname,
    requestContext: options.requestContext,
    basePathState: { basePath: options.basePath, hadBasePath },
    appendToPostConfigLink: hasPostConfigLinkHeaders(headers),
    middlewareHeaders: options.middlewareHeaders,
    recordCacheability: options.recordCacheability,
    routeHandlerRuntime: options.routeHandlerRuntime,
    // Next.js next.config headers override its renderer-owned Cache-Control,
    // including for force-dynamic App Pages. Other response headers retain
    // the existing merge precedence.
    // test/e2e/app-dir/custom-cache-control/custom-cache-control.test.ts
    overwriteExisting: options.overwriteExisting ?? isCdnResponsePolicyHeader,
  });
}

/**
 * Apply App Router response finalization that must happen outside individual
 * route dispatchers.
 *
 * Called once per request in the outer handler() wrapper, after all route
 * handling, so that every response path (page, route handler, server action,
 * metadata, not-found) gets headers applied consistently.
 *
 * Skips 3xx responses that routing answered itself, as Next.js does not
 * apply config headers to those. A 3xx that application code returned is
 * finalized like any other response.
 */
export async function finalizeAppRscResponse(
  response: Response,
  request: Request,
  options: FinalizeAppRscResponseOptions,
): Promise<Response> {
  // A Route Handler's WebSocket upgrade can carry a fetch() response's
  // immutable headers, and no response header policy applies to it.
  if (isWebSocketUpgradeResponse(response)) return response;
  const routeHandlerRuntime = routeHandlerResponses.get(response);
  if (response.status >= 300 && response.status < 400) {
    if (!applicationResponses.has(response) || configHeadersAlreadyApplied.has(response)) {
      return response;
    }
    response = withMutableHeaders(response);
  }

  if (!isStaticFileSignal(response)) {
    const varyHeader = response.headers.get("Vary");
    if (varyHeader === null) {
      response.headers.set("Vary", VINEXT_RSC_VARY_HEADER);
    } else if (varyHeader !== VINEXT_RSC_VARY_HEADER) {
      mergeVaryHeader(response.headers, VINEXT_RSC_VARY_HEADER);
    }
  }

  // The CDN cache adapter owns the *default* Cache-Control. If no route path
  // stamped one (e.g. a dynamic page whose policy produced no cacheable value),
  // let the adapter decide the default: the edge adapter emits `no-store` (so an
  // unspecified response is never accidentally edge-cached), while the default
  // origin-managed adapter leaves it absent (unchanged behavior). This runs only
  // when Cache-Control is absent, so it never clobbers a policy a renderer
  // already applied. Routing redirects are already skipped above.
  if (!response.headers.has("Cache-Control")) {
    applyCdnResponseHeaders(response.headers, { cacheControl: "" });
    // This is the adapter's fail-closed provisional policy, not an
    // application opt-out. Admission may replace it only after the body has
    // completed and the render has proved reusable. Capture before config
    // headers run so any later private/no-store override still vetoes.
    captureRouteCacheabilityResponsePolicy(captureCdnResponsePolicyHeaders(response.headers));
    // A static-file signal carries only a Cache-Control that middleware or
    // config headers set; otherwise the file layer supplies the default.
    if (isStaticFileSignal(response)) response.headers.delete("Cache-Control");
  }

  if (configHeadersAlreadyApplied.has(response)) {
    normalizeExplicitNonCacheablePolicy(response.headers);
    return response;
  }
  await applyAppRscConfigHeaders(response.headers, request, { ...options, routeHandlerRuntime });
  normalizeExplicitNonCacheablePolicy(response.headers);

  // Static-file 405 responses are synthesized before config headers run.
  // Reassert their body metadata afterward so a matching headers() rule cannot
  // describe a different body or replace the canonical Allow value.
  if (response.status === 405 && response.headers.get("Allow") === "GET, HEAD") {
    sanitizeMethodNotAllowedHeaders(response.headers, "GET, HEAD");
  }

  return response;
}
