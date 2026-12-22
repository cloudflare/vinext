import type { NextHeader } from "../config/next-config.js";
import {
  matchHeaders,
  type BasePathMatchState,
  type RequestContext,
} from "../config/config-matchers.js";
import type { HeaderRecord } from "./request-pipeline.js";
import {
  markRouteCacheabilityConfigCdnCachePolicy,
  markRouteCacheabilityDynamic,
  markRouteCacheabilityFinalResponseUncacheable,
} from "vinext/shims/cacheability-classification";
import { isCdnResponsePolicyHeader, isNonCacheableCdnResponsePolicy } from "./cache-control.js";
import {
  NEXTJS_CACHE_HEADER,
  VINEXT_CACHE_HEADER,
  VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
  VINEXT_PRERENDER_RESUMED_ROUTE_HEADER,
  VINEXT_PRERENDER_REWRITTEN_HEADER,
  VINEXT_ROUTE_MISS_HEADER,
  VINEXT_SPECIAL_ERROR_STATUS_HEADER,
} from "./headers.js";
import { mergeVaryHeader } from "./middleware-response-headers.js";

const ADDITIVE_CONFIG_HEADER_NAMES = new Set(["set-cookie", "vary"]);
// Next.js send-response.ts appends a Node Route Handler's own values for these
// after the staged config values instead of dropping them.
const ROUTE_HANDLER_APPENDED_HEADER_NAMES = new Set(["www-authenticate", "proxy-authenticate"]);

/**
 * Next.js sets x-nextjs-cache over config only on the responses its cache
 * manages, which vinext marks with x-vinext-cache too. A Route Handler's own
 * x-nextjs-cache meets config like any other header.
 */
function isFrameworkCacheStateHeader(headers: Headers, lowerName: string): boolean {
  return (
    lowerName === VINEXT_CACHE_HEADER.toLowerCase() ||
    (lowerName === NEXTJS_CACHE_HEADER && headers.has(VINEXT_CACHE_HEADER))
  );
}

export type RouteHandlerRuntime = "node" | "edge";

export type ResponseStageCachePolicyOptions = {
  basePathState?: BasePathMatchState;
  configHeaders: NextHeader[];
  pathname: string;
  requestContext: RequestContext;
};

/**
 * Resolve positive config cache policy that must accompany an inner artifact.
 * The request stage evaluates every condition. Shared stage transports must key
 * the complete serialized props, so the matched policy partitions the artifact
 * without exposing request-only header, cookie, or host values to the renderer.
 */
export function resolveResponseStageCachePolicy({
  basePathState,
  configHeaders,
  pathname,
  requestContext,
}: ResponseStageCachePolicyOptions): Array<[string, string]> | null {
  const matched = retainLastSingularConfigValues(
    matchHeaders(pathname, configHeaders, requestContext, basePathState),
  );
  const policy = matched
    .filter((header) => {
      const name = header.key.toLowerCase();
      return (
        name === "vary" ||
        (isCdnResponsePolicyHeader(name) && !isNonCacheableCdnResponsePolicy(name, header.value))
      );
    })
    .map((header) => [header.key, header.value] as [string, string]);
  return policy.length > 0 ? policy : null;
}

function markConditionalConfigHeaderCacheability(rule: NextHeader): void {
  if (
    [...(rule.has ?? []), ...(rule.missing ?? [])].some(
      (condition) =>
        condition.type === "header" || condition.type === "cookie" || condition.type === "host",
    )
  ) {
    // Legacy single-stage admission keys the public request rather than a
    // serialized stage envelope, so these conditions still require a veto.
    // Multi-stage callers set recordCacheability=false and carry the matched
    // policy in identity-keyed response-stage props instead.
    markRouteCacheabilityDynamic(
      "next.config headers depend on request headers, cookies, or hostnames",
    );
  }
}

function markExplicitConfigResponseVeto(
  matched: ReadonlyArray<{ key: string; value: string }>,
): void {
  for (const header of matched) {
    const name = header.key.toLowerCase();
    if (name === "set-cookie") {
      markRouteCacheabilityFinalResponseUncacheable("next.config headers set a cookie");
      continue;
    }
    if (isCdnResponsePolicyHeader(name)) {
      markRouteCacheabilityConfigCdnCachePolicy(name, header.value);
    }
    if (
      name !== "cache-control" &&
      isCdnResponsePolicyHeader(name) &&
      isNonCacheableCdnResponsePolicy(name, header.value)
    ) {
      markRouteCacheabilityFinalResponseUncacheable(
        `next.config headers set a non-cacheable ${header.key} policy`,
      );
    }
  }
}

type ApplyConfigHeadersOptions = {
  configHeaders: NextHeader[];
  pathname: string;
  requestContext: RequestContext;
  /**
   * basePath gating state. When omitted, every rule is treated as a default
   * (basePath: true) rule for backward compatibility — callers that need to
   * support `basePath: false` headers must pass this in.
   */
  basePathState?: BasePathMatchState;
  /** Existing framework-generated headers that matching config rules may replace. */
  overwriteExisting?: ReadonlySet<string> | ((name: string) => boolean);
  /** Renderer and Edge-handler Link values are emitted after config headers in Next.js. */
  appendToPostConfigLink?: boolean;
  /** Middleware response headers run after config and therefore suppress config values. */
  middlewareHeaders?: Headers | null;
  /** Whether this composition participates in response-cache admission. */
  recordCacheability?: boolean;
  /**
   * Set when a Route Handler produced the response. Next.js copies a Node
   * handler's headers only where config left none, and appends an edge
   * handler's after config. Cache policy headers keep their own rules.
   */
  routeHandlerRuntime?: RouteHandlerRuntime;
};

function retainLastSingularConfigValues(
  matched: Array<{ key: string; value: string }>,
): Array<{ key: string; value: string }> {
  const lastIndexByName = new Map<string, number>();
  for (const [index, header] of matched.entries()) {
    const lowerName = header.key.toLowerCase();
    if (!ADDITIVE_CONFIG_HEADER_NAMES.has(lowerName)) {
      lastIndexByName.set(lowerName, index);
    }
  }

  return matched.filter((header, index) => {
    const lowerName = header.key.toLowerCase();
    return ADDITIVE_CONFIG_HEADER_NAMES.has(lowerName) || lastIndexByName.get(lowerName) === index;
  });
}

function findHeaderRecordKey(headers: HeaderRecord, lowerName: string): string | undefined {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerName) return key;
  }
  return undefined;
}

function appendHeaderRecord(headers: HeaderRecord, lowerName: string, value: string): void {
  const key = findHeaderRecordKey(headers, lowerName) ?? lowerName;
  const existing = headers[key];
  if (existing === undefined) {
    headers[key] = value;
    return;
  }
  if (Array.isArray(existing)) {
    existing.push(value);
    return;
  }
  headers[key] = [existing, value];
}

function appendVaryHeaderRecord(headers: HeaderRecord, value: string): void {
  const key = findHeaderRecordKey(headers, "vary") ?? "vary";
  const existing = headers[key];
  if (existing === undefined) {
    headers[key] = value;
    return;
  }
  if (Array.isArray(existing)) {
    existing.push(value);
    return;
  }
  headers[key] = existing + ", " + value;
}

/** Apply matched next.config.js headers to a Web Headers object. */
export function applyConfigHeadersToResponse(
  responseHeaders: Headers,
  options: ApplyConfigHeadersOptions,
): void {
  const matched = retainLastSingularConfigValues(
    matchHeaders(
      options.pathname,
      options.configHeaders,
      options.requestContext,
      options.basePathState,
      options.recordCacheability === false ? undefined : markConditionalConfigHeaderCacheability,
    ),
  );
  if (options.recordCacheability !== false) markExplicitConfigResponseVeto(matched);
  const configCookies: string[] = [];
  const configVary: string[] = [];
  for (const header of matched) {
    const lowerName = header.key.toLowerCase();
    // vinext's own markers, which a config header can't forge.
    if (
      lowerName === VINEXT_SPECIAL_ERROR_STATUS_HEADER ||
      lowerName === VINEXT_ROUTE_MISS_HEADER ||
      lowerName === VINEXT_PRERENDER_RENDER_ERROR_HEADER ||
      lowerName === VINEXT_PRERENDER_RESUMED_ROUTE_HEADER ||
      lowerName === VINEXT_PRERENDER_REWRITTEN_HEADER ||
      lowerName === VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER
    ) {
      continue;
    }
    if (lowerName === "set-cookie") {
      configCookies.push(header.value);
    } else if (lowerName === "link") {
      if (options.middlewareHeaders?.get(lowerName)) continue;

      const postConfigLink = options.appendToPostConfigLink ? responseHeaders.get(lowerName) : null;
      responseHeaders.set(
        header.key,
        postConfigLink ? `${header.value}, ${postConfigLink}` : header.value,
      );
    } else if (
      !ADDITIVE_CONFIG_HEADER_NAMES.has(lowerName) &&
      options.middlewareHeaders?.has(lowerName)
    ) {
      // Middleware runs after next.config headers in Next.js, so it remains
      // authoritative even when this config field may replace a renderer-owned
      // default (notably Cache-Control).
      continue;
    } else if (lowerName === "vary") {
      configVary.push(header.value);
    } else if (ADDITIVE_CONFIG_HEADER_NAMES.has(lowerName)) {
      responseHeaders.append(header.key, header.value);
    } else if (
      (typeof options.overwriteExisting === "function"
        ? options.overwriteExisting(lowerName)
        : options.overwriteExisting?.has(lowerName)) ||
      !responseHeaders.has(lowerName)
    ) {
      responseHeaders.set(header.key, header.value);
    } else if (
      options.routeHandlerRuntime &&
      !isFrameworkCacheStateHeader(responseHeaders, lowerName) &&
      !isCdnResponsePolicyHeader(lowerName)
    ) {
      const handlerValue = responseHeaders.get(lowerName);
      // Next.js appends a handler value only when it differs from config's.
      responseHeaders.set(
        header.key,
        handlerValue !== header.value &&
          (options.routeHandlerRuntime === "edge" ||
            ROUTE_HANDLER_APPENDED_HEADER_NAMES.has(lowerName))
          ? `${header.value}, ${handlerValue}`
          : header.value,
      );
    }
  }

  if (configVary.length > 0) {
    // A Route Handler's own Vary follows config's, as in Next.js.
    const routeHandlerVary = options.routeHandlerRuntime ? responseHeaders.get("vary") : null;
    if (routeHandlerVary) responseHeaders.delete("vary");
    for (const value of [...configVary, ...(routeHandlerVary ? [routeHandlerVary] : [])]) {
      mergeVaryHeader(responseHeaders, value);
    }
  }

  // Next.js stages config headers before middleware and replaces the staged
  // Set-Cookie with middleware's own, so config cookies only reach the
  // response when middleware sets none. Every cookie already on the response
  // then comes from the handler or renderer, which Next.js appends after the
  // staged headers.
  // Like Next.js, an empty middleware Set-Cookie is not staged.
  if (configCookies.length > 0 && !options.middlewareHeaders?.get("set-cookie")) {
    const responseCookies = responseHeaders.getSetCookie();
    responseHeaders.delete("set-cookie");
    for (const cookie of [...configCookies, ...responseCookies]) {
      responseHeaders.append("set-cookie", cookie);
    }
  }
}

/** Apply matched next.config.js headers to an early response header record. */
export function applyConfigHeadersToHeaderRecord(
  headers: HeaderRecord,
  options: ApplyConfigHeadersOptions,
): void {
  const matched = retainLastSingularConfigValues(
    matchHeaders(
      options.pathname,
      options.configHeaders,
      options.requestContext,
      options.basePathState,
      options.recordCacheability === false ? undefined : markConditionalConfigHeaderCacheability,
    ),
  );
  if (options.recordCacheability !== false) markExplicitConfigResponseVeto(matched);
  // Next.js replaces staged config Set-Cookie values with middleware's own.
  // Callers either stage config into the middleware header record or pass the
  // middleware response's headers.
  const middlewareSetsCookie =
    Boolean(options.middlewareHeaders?.get("set-cookie")) ||
    findHeaderRecordKey(headers, "set-cookie") !== undefined;
  for (const header of matched) {
    const lowerName = header.key.toLowerCase();
    // vinext's build-prerender markers, which a config header can't forge
    // onto a page response: the page response's own value wins over the
    // pipeline's, so a staged rewritten marker would hide a render error.
    if (
      lowerName === VINEXT_PRERENDER_RENDER_ERROR_HEADER ||
      lowerName === VINEXT_PRERENDER_REWRITTEN_HEADER
    ) {
      continue;
    }
    if (lowerName === "set-cookie") {
      if (!middlewareSetsCookie) appendHeaderRecord(headers, lowerName, header.value);
    } else if (lowerName === "vary") {
      appendVaryHeaderRecord(headers, header.value);
    } else if (findHeaderRecordKey(headers, lowerName) === undefined) {
      headers[lowerName] = header.value;
    }
  }
}
