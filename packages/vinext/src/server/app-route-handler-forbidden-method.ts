import type { BasePathMatchState } from "../config/config-matchers.js";
import type {
  NextHeader,
  NextI18nConfig,
  NextRedirect,
  NextRewrite,
} from "../config/next-config.js";
import { normalizeHost, parseCookies, type RequestContext } from "../config/request-context.js";
import { normalizePathnameForRouteMatchStrict } from "../routing/utils.js";
import { hasBasePath, stripBasePath } from "../utils/base-path.js";
import { isExternalUrl } from "../utils/external-url.js";
import { resolvePublicFileUrlPathname } from "../utils/public-file-path.js";
import { mergeRewriteQuery } from "../utils/query.js";
import {
  isFetchForbiddenMethod,
  type FetchForbiddenMethodRequest,
  type FetchForbiddenRouteHandlerResolver,
} from "./fetch-forbidden-method.js";
import { badRequestResponse } from "./http-error-responses.js";
import { mergeVaryHeader } from "./middleware-response-headers.js";
import {
  normalizeDefaultLocalePathname,
  shouldRestoreLocaleRootTrailingSlash,
} from "./pages-i18n.js";
import { guardProtocolRelativeUrl, normalizeTrailingSlash } from "./request-pipeline.js";

const ADDITIVE_CONFIG_HEADER_NAMES = new Set(["set-cookie", "vary"]);
const HAS_CONFIG_HEADERS = process.env.__VINEXT_HAS_CONFIG_HEADERS !== "false";
const HAS_CONFIG_REDIRECTS = process.env.__VINEXT_HAS_CONFIG_REDIRECTS !== "false";
const HAS_CONFIG_REWRITES = process.env.__VINEXT_HAS_CONFIG_REWRITES !== "false";

export type { FetchForbiddenMethodRequest, FetchForbiddenRouteHandlerResolver };
export { isFetchForbiddenMethod };

export type FetchForbiddenAppRouteMatch = {
  isDynamic: boolean;
  isRouteHandler: boolean;
  pattern: string;
};

export type ResolveFetchForbiddenAppRouteOptions = {
  basePath?: string;
  configHeaders?: readonly NextHeader[];
  configRedirects?: readonly NextRedirect[];
  configRewrites?: {
    beforeFiles?: readonly NextRewrite[];
    afterFiles?: readonly NextRewrite[];
    fallback?: readonly NextRewrite[];
  };
  hasHigherPriorityPagesRoute?: (
    pathname: string,
    appRoute: FetchForbiddenAppRouteMatch,
    request: { headers: Headers; url: string },
  ) => boolean | Promise<boolean>;
  i18nConfig?: NextI18nConfig | null;
  matchAppRoute: (pathname: string) => FetchForbiddenAppRouteMatch | null;
  onMatchedRoute?: (pattern: string) => void;
  publicFiles?: ReadonlySet<string> | null;
  skipProxyUrlNormalize?: boolean;
  skipTrailingSlashRedirect?: boolean;
  trailingSlash?: boolean;
};

function createRequestContext(
  headers: Headers,
  url: URL,
  query: URLSearchParams = url.searchParams,
): RequestContext {
  let cookies: Record<string, string> | undefined;
  return {
    headers,
    get cookies() {
      return (cookies ??= parseCookies(headers.get("cookie")));
    },
    query,
    host: normalizeHost(headers.get("host"), url.hostname),
  };
}

function resolveRewriteTargetPathname(
  resolvedTarget: string,
  originUrl: URL,
  basePath: string,
  ruleBasePath: false | undefined,
): { hasBasePath: boolean; pathname: string } | null {
  const pathnameOnly = resolvedTarget.split("#", 1)[0].split("?", 1)[0];
  let parsedPathname: string;
  try {
    parsedPathname = new URL(pathnameOnly, originUrl).pathname;
    normalizePathnameForRouteMatchStrict(parsedPathname);
  } catch {
    return null;
  }
  const targetHasBasePath =
    !basePath || ruleBasePath !== false || hasBasePath(parsedPathname, basePath);
  if (ruleBasePath === false && basePath && targetHasBasePath) {
    parsedPathname = stripBasePath(parsedPathname, basePath);
  }
  return {
    hasBasePath: targetHasBasePath,
    pathname: parsedPathname,
  };
}

function retainLastSingularConfigHeaders(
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

function applyMatchedConfigHeaders(
  responseHeaders: Headers,
  matched: Array<{ key: string; value: string }>,
): void {
  for (const header of retainLastSingularConfigHeaders(matched)) {
    const lowerName = header.key.toLowerCase();
    if (lowerName === "set-cookie") {
      responseHeaders.append(header.key, header.value);
    } else if (lowerName === "vary") {
      mergeVaryHeader(responseHeaders, header.value);
    } else {
      responseHeaders.set(header.key, header.value);
    }
  }
}

function isKnownPublicFile(
  pathname: string,
  publicFiles: ReadonlySet<string> | null | undefined,
): boolean {
  if (!publicFiles || publicFiles.size === 0) return false;
  const file = resolvePublicFileUrlPathname(pathname);
  return file !== null && publicFiles.has(file.routeKey);
}

/**
 * Resolve a Fetch-forbidden HTTP method (`TRACE`, `TRACK`, `CONNECT`) against
 * App Router Route Handlers without constructing a Fetch `Request`.
 *
 * Returns a `405` (or an early `307`/`308`/`400`/`404` routing response) when the
 * target resolves to an App Router Route Handler or matching config redirect, or
 * `null` otherwise.
 */
export async function resolveFetchForbiddenAppRouteMethodResponse(
  request: FetchForbiddenMethodRequest,
  options: ResolveFetchForbiddenAppRouteOptions,
): Promise<Response | null> {
  if (!isFetchForbiddenMethod(request.method)) {
    return null;
  }

  const hashIndex = request.url.indexOf("#");
  const rawUrl = hashIndex === -1 ? request.url : request.url.slice(0, hashIndex);
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return badRequestResponse();
  }

  const protoGuard = guardProtocolRelativeUrl(url.pathname, url.search);
  if (protoGuard) {
    return protoGuard;
  }

  // Validate percent-encoding without decoding the pathname used for route,
  // rewrite, redirect, header, or public-file matching: Next.js keeps %2F and
  // literal %68 sequences encoded when matching routes and config rules.
  try {
    normalizePathnameForRouteMatchStrict(url.pathname);
  } catch {
    return badRequestResponse();
  }

  const basePath = options.basePath ?? "";
  let requestPathname = url.pathname;
  const hadBasePath = !basePath || hasBasePath(requestPathname, basePath);
  if (basePath && hadBasePath) {
    requestPathname = stripBasePath(requestPathname, basePath);
  }

  const configRedirects = HAS_CONFIG_REDIRECTS ? (options.configRedirects ?? []) : [];
  const beforeFiles = HAS_CONFIG_REWRITES ? (options.configRewrites?.beforeFiles ?? []) : [];
  const afterFiles = HAS_CONFIG_REWRITES ? (options.configRewrites?.afterFiles ?? []) : [];
  const fallback = HAS_CONFIG_REWRITES ? (options.configRewrites?.fallback ?? []) : [];
  const hasOutsideBasePathRule =
    !hadBasePath &&
    [...configRedirects, ...beforeFiles, ...afterFiles, ...fallback].some(
      (rule) => rule.basePath === false,
    );
  if (!hadBasePath && !hasOutsideBasePathRule) {
    return null;
  }

  const matchLocalePathname = (pathname: string): string =>
    normalizeDefaultLocalePathname(pathname, options.i18nConfig, { hostname: url.hostname });

  const trailingSlashRedirect = options.skipTrailingSlashRedirect
    ? null
    : normalizeTrailingSlash(
        requestPathname,
        hadBasePath ? basePath : "",
        options.trailingSlash ?? false,
        url.search,
      );

  const requestContext = createRequestContext(request.headers, url);

  if (HAS_CONFIG_REDIRECTS && configRedirects.length > 0) {
    const { encodeRedirectLocation, matchRedirect, preserveRedirectDestinationQuery } =
      await import("../config/config-matchers.js");
    const redirect = matchRedirect(
      matchLocalePathname(requestPathname),
      [...configRedirects],
      requestContext,
      { basePath, hadBasePath },
    );
    if (redirect) {
      if (trailingSlashRedirect) {
        return trailingSlashRedirect;
      }
      const location = encodeRedirectLocation(
        preserveRedirectDestinationQuery(
          redirect.destination,
          url.search,
          redirect.destinationQuery,
        ),
      );
      return new Response(null, {
        status: redirect.statusCode,
        headers: { Location: location },
      });
    }
  }

  let cleanPathname = requestPathname;
  let cleanPathnameIsRequestPathname = true;
  let resolvedUrl = `${requestPathname}${url.search}`;
  let resolvedPathnameHasBasePath = hadBasePath;

  const evaluateRewriteList = async (
    rules: readonly NextRewrite[],
    stopOnMatch: boolean,
  ): Promise<{
    aborted: boolean;
    didRewrite: boolean;
    matchedRoute: FetchForbiddenAppRouteMatch | null;
  }> => {
    if (!HAS_CONFIG_REWRITES || rules.length === 0) {
      return { aborted: false, didRewrite: false, matchedRoute: null };
    }
    const { matchRewrite } = await import("../config/config-matchers.js");
    let didRewrite = false;

    for (const rule of rules) {
      const basePathState: BasePathMatchState = {
        basePath,
        hadBasePath: resolvedPathnameHasBasePath,
      };
      const paramsPathname = matchLocalePathname(
        cleanPathnameIsRequestPathname ? requestPathname : cleanPathname,
      );
      let query: URLSearchParams;
      try {
        query = new URL(resolvedUrl, url).searchParams;
      } catch {
        query = url.searchParams;
      }
      const rewritten = matchRewrite(
        matchLocalePathname(cleanPathname),
        [rule],
        createRequestContext(request.headers, url, query),
        basePathState,
        paramsPathname,
      );
      if (!rewritten) continue;
      if (isExternalUrl(rewritten)) {
        return { aborted: true, didRewrite: true, matchedRoute: null };
      }

      didRewrite = true;
      resolvedUrl = mergeRewriteQuery(resolvedUrl, rewritten);
      const nextTarget = resolveRewriteTargetPathname(resolvedUrl, url, basePath, rule.basePath);
      if (nextTarget === null) {
        return { aborted: true, didRewrite: true, matchedRoute: null };
      }
      cleanPathname = nextTarget.pathname;
      cleanPathnameIsRequestPathname = false;
      resolvedPathnameHasBasePath = nextTarget.hasBasePath;

      if (!stopOnMatch) continue;
      if (!resolvedPathnameHasBasePath) continue;
      if (isKnownPublicFile(cleanPathname, options.publicFiles)) {
        return { aborted: true, didRewrite: true, matchedRoute: null };
      }
      const candidate = options.matchAppRoute(cleanPathname);
      if (candidate) {
        if (
          options.hasHigherPriorityPagesRoute &&
          (await options.hasHigherPriorityPagesRoute(cleanPathname, candidate, {
            headers: request.headers,
            url: url.toString(),
          }))
        ) {
          return { aborted: true, didRewrite: true, matchedRoute: null };
        }
        return { aborted: false, didRewrite: true, matchedRoute: candidate };
      }
    }

    return { aborted: false, didRewrite, matchedRoute: null };
  };

  if (HAS_CONFIG_REWRITES && beforeFiles.length > 0) {
    const beforeResult = await evaluateRewriteList(beforeFiles, false);
    if (beforeResult.aborted) return null;
  }

  let matchedRoute: FetchForbiddenAppRouteMatch | null = null;
  let matchedPublicFile = false;

  if (resolvedPathnameHasBasePath) {
    if (isKnownPublicFile(cleanPathname, options.publicFiles)) {
      matchedPublicFile = true;
    } else {
      matchedRoute = options.matchAppRoute(cleanPathname);
      if (
        matchedRoute &&
        options.hasHigherPriorityPagesRoute &&
        (await options.hasHigherPriorityPagesRoute(cleanPathname, matchedRoute, {
          headers: request.headers,
          url: url.toString(),
        }))
      ) {
        return null;
      }
    }
  }

  if (
    HAS_CONFIG_REWRITES &&
    !matchedPublicFile &&
    (!matchedRoute || matchedRoute.isDynamic) &&
    afterFiles.length > 0
  ) {
    const afterResult = await evaluateRewriteList(afterFiles, true);
    if (afterResult.aborted) return null;
    if (afterResult.didRewrite) {
      matchedRoute = afterResult.matchedRoute;
    }
  }

  if (HAS_CONFIG_REWRITES && !matchedPublicFile && !matchedRoute && fallback.length > 0) {
    const fallbackResult = await evaluateRewriteList(fallback, true);
    if (fallbackResult.aborted) return null;
    if (fallbackResult.didRewrite) {
      matchedRoute = fallbackResult.matchedRoute;
    }
  }

  if (!matchedRoute || !matchedRoute.isRouteHandler) {
    return null;
  }

  if (trailingSlashRedirect) {
    return trailingSlashRedirect;
  }

  options.onMatchedRoute?.(matchedRoute.pattern);

  const responseHeaders = new Headers();
  if (HAS_CONFIG_HEADERS && options.configHeaders && options.configHeaders.length > 0) {
    const { matchHeaders } = await import("../config/config-matchers.js");
    const restoreLocaleRootTrailingSlash = shouldRestoreLocaleRootTrailingSlash(url.pathname, {
      skipProxyUrlNormalize: options.skipProxyUrlNormalize,
      trailingSlash: options.trailingSlash,
    });
    const headerMatchPathname = normalizeDefaultLocalePathname(
      requestPathname,
      options.i18nConfig,
      {
        hostname: url.hostname,
        restoreRootTrailingSlash: restoreLocaleRootTrailingSlash,
      },
    );
    const matchedHeaders = matchHeaders(
      headerMatchPathname,
      [...options.configHeaders],
      requestContext,
      {
        basePath,
        hadBasePath,
      },
    );
    applyMatchedConfigHeaders(responseHeaders, matchedHeaders);
  }

  return new Response(null, { status: 405, headers: responseHeaders });
}
