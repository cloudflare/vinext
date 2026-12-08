/**
 * Config pattern matching and rule application utilities.
 *
 * Shared between the dev server (index.ts) and the production server
 * (prod-server.ts) so both apply next.config.js rules identically.
 */

import type {
  NextI18nConfig,
  NextRedirect,
  NextRewrite,
  NextHeader,
  HasCondition,
} from "./next-config.js";
import {
  MIDDLEWARE_CACHE_HEADER,
  MIDDLEWARE_HEADER_PREFIX,
  MIDDLEWARE_REQUEST_HEADER_PREFIX,
  PRERENDER_REVALIDATE_HEADER,
  PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER,
  VINEXT_MW_CTX_HEADER,
  VINEXT_PRERENDER_ROUTE_PARAMS_HEADER,
  VINEXT_PRERENDER_SECRET_HEADER,
  VINEXT_REVALIDATE_HOST_HEADER,
} from "../utils/protocol-headers.js";
import {
  buildRequestHeadersFromMiddlewareResponse,
  getUnconsumedMiddlewareRequestHeaders,
} from "../utils/middleware-request-headers.js";
import type { PathKey } from "../utils/path-to-regexp.js";
import { isFetchForbiddenStandIn } from "../server/fetch-forbidden-method.js";
import { compileConfigSource, execConfigSource, matchConfigPattern } from "./config-source.js";
import { requestContextFromRequest, type RequestContext } from "./request-context.js";
import { isExternalUrl } from "../utils/external-url.js";
import {
  getDomainLocaleOrigin,
  isDomainLocaleUrl,
  type DomainLocale,
} from "../utils/domain-locale.js";
import { canonicalizeLocalDestination } from "../routing/utils.js";
import { attachRequestCfMetadata } from "../server/request-pipeline.js";
import {
  substituteDestinationParams,
  substituteRedirectDestinationQuery,
  type RedirectDestinationQueryPart,
} from "./destination-params.js";
import {
  compileHeaderParamTemplate,
  isValidHeaderPair,
  type HeaderParams,
} from "./header-params.js";

export {
  normalizeHost,
  parseCookies,
  requestContextFromRequest,
  type RequestContext,
} from "./request-context.js";
export { isExternalUrl } from "../utils/external-url.js";
export { configSourceError, matchConfigPattern } from "./config-source.js";

/**
 * Cache for compiled has/missing condition value regexes in checkSingleCondition.
 *
 * Each has/missing condition may carry a `value` string that is compiled as a
 * regex for matching against header/cookie/query/host values. The condition
 * objects are static (from next.config.js) so the compiled RegExp never
 * changes. Without caching, the value is recompiled on every request for every
 * condition on every rule.
 *
 * Value is `null` when the value is not a valid regex (use exact string
 * comparison instead).
 */
const _compiledConditionCache = new Map<string, RegExp | null>();

/**
 * Generic helper for the regex compilation cache above.
 *
 * The cache stores the compiled artifact (or `null` when the pattern could
 * not be compiled) the first time a key is seen, and reuses it forever. The
 * `undefined` sentinel distinguishes "not yet seen" from "seen and rejected"
 * so we never recompile the same input.
 */
function getCachedRegex<K, V>(cache: Map<K, V | null>, key: K, compile: () => V | null): V | null {
  let value = cache.get(key);
  if (value === undefined) {
    value = compile();
    cache.set(key, value);
  }
  return value;
}

/**
 * Redirect index for O(1) locale-static rule lookup.
 *
 * Many Next.js apps generate 50-100 redirect rules of the form:
 *   /:locale(en|es|fr|...)?/some-static-path  →  /some-destination
 *
 * The compiled regex for each is like:
 *   ^/(en|es|fr|...)?/some-static-path$
 *
 * When no redirect matches (the common case for ordinary page loads),
 * matchRedirect previously ran exec() on every one of those regexes —
 * ~2ms per call, ~2992ms total self-time in profiles.
 *
 * The index splits rules into two buckets:
 *
 *   localeStatic — rules whose source is exactly /:paramName(alt1|alt2|...)?/suffix
 *     where `suffix` is a static path with no further params or regex groups.
 *     These are indexed in a Map<suffix, entry[]> for O(1) lookup after a
 *     single fast strip of the optional locale prefix.
 *
 *   linear — all other rules. Matched with the original O(n) loop.
 *
 * The index is stored in a WeakMap keyed by the redirects array so it is
 * computed once per config load and GC'd when the array is no longer live.
 *
 * ## Ordering invariant
 *
 * Redirect rules must be evaluated in their original order (first match wins).
 * Each locale-static entry stores its `originalIndex` so that, when a
 * locale-static fast-path match is found, any linear rules that appear earlier
 * in the array are still checked first.
 */

/**
 * Matches `/:param(alternation)?/static/suffix` — the locale-static pattern.
 *
 * The `?` after the capture group is itself optional so that both forms are
 * detected:
 *   - `/:locale(en|fr)?/foo` (locale segment optional — user-written rules)
 *   - `/:nextInternalLocale(en|fr)/foo` (locale segment mandatory — emitted
 *      by `applyLocaleToRoutes` for the locale-capture variant)
 * Both forms benefit from O(1) suffix lookup; the optionality is recorded
 * on the entry so we know whether to try the no-locale-prefix bucket.
 *
 * The index must match exactly what the compiled source would. So the param
 * name follows path-to-regexp's `\w` name lexer, the alternatives are plain
 * words, possibly empty (a `.*` alternative could span several segments), and
 * the suffix class only admits characters path-to-regexp treats as literals:
 * `:` (param), `*` and `+` (modifiers), `(`, `{`, `?` and `\` are excluded.
 */
const _LOCALE_STATIC_RE = /^\/:\w+\(([\w-]*(?:\|[\w-]*)*)\)(\??)\/([a-zA-Z0-9_~.%@!$&',;=/-]+)$/;

/**
 * ECMAScript's non-Unicode Canonicalize operation, which a RegExp with `i` and
 * without `u` compares characters by: it keeps the original UTF-16 code unit
 * when uppercasing expands it or maps a non-ASCII character to ASCII.
 */
function canonicalizeIgnoreCase(character: string): string {
  const upper = character.toUpperCase();
  if (upper.length !== 1) return character;
  if (character.charCodeAt(0) >= 0x80 && upper.charCodeAt(0) < 0x80) return character;
  return upper;
}

/**
 * Folds case as a RegExp with `i` and without `u` compares characters, as
 * the compiled source does: `toLowerCase()` would also read the Kelvin sign
 * as `k`.
 */
function foldCase(value: string): string {
  // Printable ASCII uppercases one character at a time.
  if (!/[^ -~]/.test(value)) return value.toUpperCase();
  let folded = "";
  for (let i = 0; i < value.length; i++) folded += canonicalizeIgnoreCase(value[i]!);
  return folded;
}

type LocaleStaticEntry = {
  /** The param name extracted from the source (e.g. "locale"). */
  paramName: string;
  /** The compiled regex matching just the alternation, used at match time. */
  altRe: RegExp;
  /** Whether the locale segment is optional (the source had `?` after the group). */
  optional: boolean;
  /** The original redirect rule. */
  redirect: NextRedirect;
  /** Position of this rule in the original redirects array. */
  originalIndex: number;
};

type RedirectIndex = {
  /** Fast-path map: strippedPath (e.g. "/security") → matching entries. */
  localeStatic: Map<string, LocaleStaticEntry[]>;
  /**
   * Linear fallback for rules that couldn't be indexed.
   * Each entry is [originalIndex, redirect].
   */
  linear: Array<[number, NextRedirect]>;
};

const _redirectIndexCache = new WeakMap<NextRedirect[], RedirectIndex>();

/**
 * Build (or retrieve from cache) the redirect index for a given redirects array.
 *
 * Called once per config load from matchRedirect. The WeakMap ensures the index
 * is recomputed if the config is reloaded (new array reference) and GC'd when
 * the array is collected.
 */
function _getRedirectIndex(redirects: NextRedirect[]): RedirectIndex {
  let index = _redirectIndexCache.get(redirects);
  if (index !== undefined) return index;

  const localeStatic = new Map<string, LocaleStaticEntry[]>();
  const linear: Array<[number, NextRedirect]> = [];

  for (let i = 0; i < redirects.length; i++) {
    const redirect = redirects[i];
    const m = _LOCALE_STATIC_RE.exec(redirect.source);
    // Lookups use the slash-stripped pathname, so a slash-ending suffix could
    // never be found; leave those rules to the linear scan.
    // An empty group is not a valid source at all.
    if (m && m[1] !== "" && !m[3].endsWith("/")) {
      const paramName = redirect.source.slice(2, redirect.source.indexOf("("));
      const alternation = m[1];
      const optional = m[2] === "?";
      const suffix = "/" + m[3]; // e.g. "/security"
      // Build a small regex to validate the captured locale value against the
      // alternation. Using anchored match to avoid partial matches.
      const altRe = compileRegExp("^(?:" + alternation + ")$", "i");
      if (!altRe) {
        // Invalid alternation — fall back to linear scan for this rule.
        linear.push([i, redirect]);
        continue;
      }
      const entry: LocaleStaticEntry = {
        paramName,
        altRe,
        optional,
        redirect,
        originalIndex: i,
      };
      const bucketKey = foldCase(suffix);
      const bucket = localeStatic.get(bucketKey);
      if (bucket) {
        bucket.push(entry);
      } else {
        localeStatic.set(bucketKey, [entry]);
      }
    } else {
      linear.push([i, redirect]);
    }
  }

  index = { localeStatic, linear };
  _redirectIndexCache.set(redirects, index);
  return index;
}

/** Hop-by-hop headers that should not be forwarded through a proxy. */
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

/**
 * Request hop-by-hop headers to strip before proxying with fetch().
 * Intentionally narrower than HOP_BY_HOP_HEADERS: external rewrite proxying
 * still forwards proxy auth credentials, while response sanitization strips
 * them before returning data to the client.
 */
const REQUEST_HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

/**
 * Strip the fixed request hop-by-hop list. Fields the client nominates in
 * `Connection` are forwarded, like Next.js: the headers here already include
 * middleware's request overrides, so honouring the client's list would let it
 * drop headers middleware set.
 */
function stripHopByHopRequestHeaders(headers: Headers): void {
  for (const header of REQUEST_HOP_BY_HOP_HEADERS) {
    headers.delete(header);
  }
}

/**
 * Compile a regex from next.config, or return null when it is invalid.
 *
 * Like Next.js, patterns are not checked for catastrophic backtracking: they
 * run as written.
 */
function compileRegExp(pattern: string, flags?: string): RegExp | null {
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

/**
 * basePath gating state passed alongside the pathname to every matcher.
 *
 * Rewrites/redirects/headers run with default `basePath: true` semantics in
 * Next.js: the rule only matches when the inbound request was under the
 * configured `basePath`. Rules with `basePath: false` opt out and match
 * the original (un-stripped) pathname regardless of prefix.
 *
 * When `basePath` is empty (not configured) every rule is treated as
 * basePath-defaulted: every request matches.
 *
 * @see .nextjs-ref/packages/next/src/lib/load-custom-routes.ts:198-220
 */
export type BasePathMatchState = {
  /** Configured `basePath` (without trailing slash) or "" when unset. */
  basePath: string;
  /**
   * True when the inbound request was originally under `basePath` (i.e.
   * the prod-server/handler stripped the prefix before the matcher runs).
   * Ignored when `basePath` is empty.
   */
  hadBasePath: boolean;
};

const _BASEPATH_DEFAULT: BasePathMatchState = { basePath: "", hadBasePath: true };

/**
 * Decide whether a rule should be evaluated at all given the current
 * basePath-gating state.
 *
 * Encodes the Next.js rules:
 *   - basePath: false rule → only when the request was NOT under basePath
 *     (i.e. it's the explicit opt-out path). When `basePath` itself is
 *     empty, basePath: false rules are still allowed to match — there's
 *     just no basePath to gate them.
 *   - default rule (basePath !== false) → only when the request WAS under
 *     basePath (or no basePath is configured).
 */
function shouldEvaluateRule(ruleBasePath: false | undefined, state: BasePathMatchState): boolean {
  if (!state.basePath) return true;
  return ruleBasePath === false ? !state.hadBasePath : state.hadBasePath;
}

/**
 * Unpack `x-middleware-request-*` headers from the collected middleware
 * response headers into the actual request, and strip all `x-middleware-*`
 * internal signals so they never reach clients.
 *
 * `middlewareHeaders` is mutated in-place (matching keys are deleted).
 * Returns a (possibly cloned) `Request` with the unpacked headers applied,
 * and a fresh `RequestContext` built from it — ready for post-middleware
 * config rule matching (beforeFiles, afterFiles, fallback).
 *
 * Works for both Node.js requests (mutable headers) and Workers requests
 * (immutable — cloned only when there are headers to apply).
 *
 * `x-middleware-request-*` values are always plain strings (they carry
 * individual header values), so the wider `string | string[]` type of
 * `middlewareHeaders` is safe to cast here.
 */
export function applyMiddlewareRequestHeaders(
  middlewareHeaders: Record<string, string | string[]>,
  request: Request,
): { request: Request; postMwReqCtx: RequestContext } {
  const nextHeaders = buildRequestHeadersFromMiddlewareResponse(request.headers, middlewareHeaders);
  const unconsumedRequestHeaders = getUnconsumedMiddlewareRequestHeaders(middlewareHeaders);

  for (const key of Object.keys(middlewareHeaders)) {
    if (
      key.startsWith(MIDDLEWARE_HEADER_PREFIX) &&
      key !== MIDDLEWARE_CACHE_HEADER &&
      !unconsumedRequestHeaders.has(key)
    ) {
      delete middlewareHeaders[key];
    }
  }

  if (nextHeaders) {
    // Headers may be immutable (Workers), so always clone via new Headers().
    const source = request;
    request = new Request(request.url, {
      method: request.method,
      headers: nextHeaders,
      body: request.body,
      // Keep observing client disconnects after the header override.
      signal: request.signal,
      // @ts-expect-error — duplex needed for streaming request bodies
      duplex: request.body ? "half" : undefined,
    });
    attachRequestCfMetadata(request, source);
  }

  return { request, postMwReqCtx: requestContextFromRequest(request) };
}

function _emptyParams(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

function _getSafeHasParamName(condition: HasCondition): string {
  // Mirrors Next.js matchHas/getSafeParamName: header keys are lowercased
  // before keeping only ASCII letters; query/cookie keys keep case.
  const key = condition.type === "header" ? condition.key.toLowerCase() : condition.key;
  return key.replace(/[^A-Za-z]/g, "");
}

function _matchConditionValue(
  actualValue: string,
  condition: HasCondition,
): Record<string, string> | null {
  const expectedValue = condition.value;
  // Next.js treats an omitted or empty condition value as a presence check.
  // Its matchHas helper also requires the actual value to be non-empty, and
  // captures the matched value under the sanitized key (except for host).
  if (!expectedValue) {
    if (!actualValue) return null;
    const params = _emptyParams();
    if (condition.type !== "host") {
      const paramName = _getSafeHasParamName(condition);
      if (paramName) params[paramName] = actualValue;
    }
    return params;
  }

  const re = _cachedConditionRegex(expectedValue);
  if (re) {
    const match = re.exec(actualValue);
    if (!match) return null;

    const params = _emptyParams();
    if (match.groups) {
      for (const [key, value] of Object.entries(match.groups)) {
        if (value !== undefined) params[key] = value;
      }
    } else if (condition.type === "host" && match[0]) {
      params.host = match[0];
    }
    return params;
  }

  return actualValue === expectedValue ? _emptyParams() : null;
}

/**
 * Check a single has/missing condition against request context.
 * Returns captured params when the condition is satisfied, or null otherwise.
 */
function matchSingleCondition(
  condition: HasCondition,
  ctx: RequestContext,
): Record<string, string> | null {
  switch (condition.type) {
    case "header": {
      const headerValue = ctx.headers.get(condition.key);
      if (headerValue === null) return null;
      return _matchConditionValue(headerValue, condition);
    }
    case "cookie": {
      if (!Object.hasOwn(ctx.cookies, condition.key)) return null;
      const cookieValue = ctx.cookies[condition.key];
      return _matchConditionValue(cookieValue, condition);
    }
    case "query": {
      const queryValues = ctx.query.getAll(condition.key);
      if (queryValues.length === 0) return null;
      // Next.js checks presence against the parsed value, and a duplicate key
      // is a truthy array even when its values are empty. Capture the first
      // value when non-empty to stay consistent with `#5094` and
      // `URLSearchParams.get()`.
      if (!condition.value && queryValues.length > 1) {
        const params = _emptyParams();
        const paramName = _getSafeHasParamName(condition);
        if (paramName && queryValues[0]) params[paramName] = queryValues[0];
        return params;
      }
      // A value condition tests the first duplicate, the one
      // `URLSearchParams.get()` returns to middleware, route handlers and
      // `request.nextUrl`, so the condition and the destination agree on
      // which value the request carries. This deliberately differs from
      // Next.js `matchHas`, which tests the last duplicate value.
      return _matchConditionValue(queryValues[0], condition);
    }
    case "host": {
      if (condition.value !== undefined) return _matchConditionValue(ctx.host, condition);
      return ctx.host === condition.key ? _emptyParams() : null;
    }
    default:
      return null;
  }
}

/**
 * Return a cached RegExp for a has/missing condition value string, compiling
 * on first use. Returns null if the value is not a valid regex (fall back to
 * exact string comparison).
 */
function _cachedConditionRegex(value: string): RegExp | null {
  return getCachedRegex(_compiledConditionCache, value, () =>
    // Anchor the regex to match the full value, not a substring.
    // Matches Next.js: new RegExp(`^${hasItem.value}$`)
    // Without anchoring, has:[cookie:role=admin] would match "not-admin".
    compileRegExp(`^${value}$`),
  );
}

/**
 * Check all has/missing conditions for a config rule.
 * Returns true if the rule should be applied (all has conditions pass, all missing conditions pass).
 *
 * - has: every condition must match (the request must have it)
 * - missing: every condition must NOT match (the request must not have it)
 */
function collectConditionParams(
  has: HasCondition[] | undefined,
  missing: HasCondition[] | undefined,
  ctx: RequestContext,
): Record<string, string> | null {
  const params = _emptyParams();

  if (has) {
    for (const condition of has) {
      const conditionParams = matchSingleCondition(condition, ctx);
      if (!conditionParams) return null;
      Object.assign(params, conditionParams);
    }
  }

  if (missing) {
    for (const condition of missing) {
      if (matchSingleCondition(condition, ctx)) return null;
    }
  }

  return params;
}

export function checkHasConditions(
  has: HasCondition[] | undefined,
  missing: HasCondition[] | undefined,
  ctx: RequestContext,
): boolean {
  return collectConditionParams(has, missing, ctx) !== null;
}

/**
 * Strip one trailing slash, preserving the root path `"/"`. Compiled sources
 * accept an optional trailing slash, so the redirect index looks up the
 * slash-free form.
 */
function stripTrailingSlashForConfigMatch(value: string): string {
  return value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value;
}

/**
 * A matched config redirect. `destinationQuery` holds the destination query's
 * parts, split before params were substituted, for merging the request query.
 */
export type RedirectMatch = {
  destination: string;
  statusCode: number;
  destinationQuery: RedirectDestinationQueryPart[];
};

/**
 * Apply redirect rules from next.config.js.
 * Returns the redirect info if a redirect was matched, or null.
 *
 * `ctx` provides the request context (cookies, headers, query, host) used
 * to evaluate has/missing conditions. Next.js always has request context
 * when evaluating redirects, so this parameter is required.
 *
 * ## Performance
 *
 * Rules with a locale-capture-group prefix (the dominant pattern in large
 * Next.js apps — e.g. `/:locale(en|es|fr|...)?/some-path`) are handled via
 * a pre-built index. Instead of running exec() on each locale regex
 * individually, we:
 *
 *   1. Strip the optional locale prefix from the pathname with one cheap
 *      string-slice check (no regex exec on the hot path).
 *   2. Look up the stripped suffix in a Map<suffix, entry[]>.
 *   3. For each matching entry, validate the captured locale string against
 *      a small, anchored alternation regex.
 *
 * This reduces the per-request cost from O(n × regex) to O(1) map lookup +
 * O(matches × tiny-regex), eliminating the ~2992ms self-time reported in
 * profiles for apps with 63+ locale-prefixed rules.
 *
 * Rules that don't fit the locale-static pattern fall back to the original
 * linear matchConfigPattern scan.
 *
 * ## Ordering invariant
 *
 * First match wins, preserving the original redirect array order. When a
 * locale-static fast-path match is found at position N, all linear rules with
 * an original index < N are checked via matchConfigPattern first — they are
 * few in practice (typically zero) so this is not a hot-path concern.
 */
export function matchRedirect(
  pathname: string,
  redirects: NextRedirect[],
  ctx: RequestContext,
  basePathState: BasePathMatchState = _BASEPATH_DEFAULT,
  onRuleSourceMatch?: (rule: NextRedirect) => void,
): RedirectMatch | null {
  if (redirects.length === 0) return null;

  // Strip trailing slash for the locale-static fast path (Map.get on the
  // pathname) matches keys derived from slash-free source patterns. The
  // linear fallback receives the original pathname; compiled sources accept
  // the optional trailing slash themselves.
  const normalizedPathname = stripTrailingSlashForConfigMatch(pathname);

  const index = _getRedirectIndex(redirects);

  // --- Locate the best locale-static candidate ---
  //
  // We look for the locale-static entry with the LOWEST originalIndex that
  // matches this pathname (and passes has/missing conditions).
  //
  // Strategy: try both the full pathname (locale omitted, e.g. "/security")
  // and the pathname with the first segment stripped (locale present, e.g.
  // "/en/security" → suffix "/security", locale "en").
  //
  // We do NOT use a regex here — just a single indexOf('/') to locate the
  // second slash, which is O(n) on the path length but far cheaper than
  // running 63 compiled regexes.

  // Resolved only once the linear scan below has confirmed no earlier rule
  // wins: resolving parses the destination, which can throw.
  let localeMatch: { redirect: NextRedirect; params: Record<string, string> } | null = null;
  let localeMatchIndex = Infinity;

  if (index.localeStatic.size > 0) {
    // Case 1: no locale prefix — pathname IS the suffix.
    // Only valid for entries whose source had `?` after the alternation
    // (the locale segment was optional). Mandatory-locale entries — emitted
    // by `applyLocaleToRoutes` as `/:nextInternalLocale(en|fr)/foo` — must
    // not match here because they require the locale segment to be present.
    const noLocaleBucket = index.localeStatic.get(foldCase(normalizedPathname));
    if (noLocaleBucket) {
      for (const entry of noLocaleBucket) {
        if (!entry.optional) continue; // mandatory-locale rule — skip
        if (entry.originalIndex >= localeMatchIndex) continue; // already have a better match
        const redirect = entry.redirect;
        if (!shouldEvaluateRule(redirect.basePath, basePathState)) continue;
        onRuleSourceMatch?.(redirect);
        const conditionParams =
          redirect.has || redirect.missing
            ? collectConditionParams(redirect.has, redirect.missing, ctx)
            : _emptyParams();
        if (!conditionParams) continue;
        // Locale was omitted (the `?` made it optional) — param value is "".
        localeMatch = { redirect, params: { [entry.paramName]: "", ...conditionParams } };
        localeMatchIndex = entry.originalIndex;
        break; // bucket entries are in insertion order = original order
      }
    }

    // Case 2: locale prefix present — first path segment is the locale.
    // Find the second slash: pathname = "/locale/rest/of/path"
    //                                         ^--- slashTwo
    const slashTwo = normalizedPathname.indexOf("/", 1);
    if (slashTwo !== -1) {
      const suffix = normalizedPathname.slice(slashTwo); // e.g. "/security"
      const localePart = normalizedPathname.slice(1, slashTwo); // e.g. "en"
      const localeBucket = index.localeStatic.get(foldCase(suffix));
      if (localeBucket) {
        for (const entry of localeBucket) {
          if (entry.originalIndex >= localeMatchIndex) continue;
          // Validate that `localePart` is one of the allowed alternation values.
          if (!entry.altRe.test(localePart)) continue;
          const redirect = entry.redirect;
          if (!shouldEvaluateRule(redirect.basePath, basePathState)) continue;
          onRuleSourceMatch?.(redirect);
          const conditionParams =
            redirect.has || redirect.missing
              ? collectConditionParams(redirect.has, redirect.missing, ctx)
              : _emptyParams();
          if (!conditionParams) continue;
          localeMatch = {
            redirect,
            params: { [entry.paramName]: localePart, ...conditionParams },
          };
          localeMatchIndex = entry.originalIndex;
          break; // bucket entries are in insertion order = original order
        }
      }
    }
  }

  // --- Linear fallback: all non-locale-static rules ---
  //
  // We only need to check linear rules whose originalIndex < localeMatchIndex.
  // If localeMatchIndex is Infinity (no locale match), we check all of them.
  for (const [origIdx, redirect] of index.linear) {
    if (origIdx >= localeMatchIndex) {
      // This linear rule comes after the best locale-static match —
      // the locale-static match wins. Stop scanning.
      break;
    }
    if (!shouldEvaluateRule(redirect.basePath, basePathState)) continue;
    const matched = execConfigSource(pathname, redirect.source);
    if (matched) {
      onRuleSourceMatch?.(redirect);
      const conditionParams =
        redirect.has || redirect.missing
          ? collectConditionParams(redirect.has, redirect.missing, ctx)
          : _emptyParams();
      if (!conditionParams) continue;
      return resolveRedirectMatch(
        redirect,
        {
          ...matched.params,
          ...conditionParams,
        },
        basePathState,
        matched.unmatched.filter((key) => !(key in conditionParams)),
      );
    }
  }

  // Return the locale-static match if found (no earlier linear rule matched).
  return (
    localeMatch && resolveRedirectMatch(localeMatch.redirect, localeMatch.params, basePathState)
  );
}

/**
 * Apply rewrite rules from next.config.js.
 * Returns the rewritten URL or null if no rewrite matched.
 *
 * `ctx` provides the request context (cookies, headers, query, host) used
 * to evaluate has/missing conditions. Next.js always has request context
 * when evaluating rewrites, so this parameter is required.
 */
export function matchRewrite(
  pathname: string,
  rewrites: NextRewrite[],
  ctx: RequestContext,
  basePathState: BasePathMatchState = _BASEPATH_DEFAULT,
  paramsPathname: string = pathname,
  onRuleSourceMatch?: (rule: NextRewrite) => void,
): string | null {
  for (const rewrite of rewrites) {
    if (!shouldEvaluateRule(rewrite.basePath, basePathState)) continue;
    const matched = execConfigSource(pathname, rewrite.source);
    if (matched) {
      onRuleSourceMatch?.(rewrite);
      // App request routing matches against a segment-normalized pathname but
      // Next.js prepareDestination substitutes the encoded source captures.
      // Prefer those captures when the caller retained the encoded pathname.
      const { params, unmatched } =
        paramsPathname === pathname
          ? matched
          : (execConfigSource(paramsPathname, rewrite.source) ?? matched);
      const conditionParams =
        rewrite.has || rewrite.missing
          ? collectConditionParams(rewrite.has, rewrite.missing, ctx)
          : _emptyParams();
      if (!conditionParams) continue;
      const rewriteParams = {
        ...params,
        ...conditionParams,
      };
      // Collapse protocol-relative URLs (e.g. //evil.com from decoded %2F in catch-all params).
      // A local destination is routed like a request to it, whose unreserved
      // escapes are decoded at the request boundary.
      return canonicalizeLocalDestination(
        substituteAndSanitizeRewriteDestination(
          serializeRewriteDestinationTemplate(rewrite.destination),
          rewriteParams,
          unmatched.filter((key) => !(key in conditionParams)),
        ),
      );
    }
  }
  return null;
}

/**
 * Next.js prepareDestination URL-parses the destination template before it
 * substitutes params, so a literal `é` routes as `%C3%A9` while substituted
 * values stay verbatim: a captured `../admin` is never resolved to `/admin`.
 *
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/shared/lib/router/utils/prepare-destination.ts
 */
function serializeRewriteDestinationTemplate(destination: string): string {
  if (!destination.startsWith("/") || destination.startsWith("//")) return destination;
  const parsed = new URL(destination, "http://n");
  return parsed.pathname + parsed.search + parsed.hash;
}

/**
 * Check whether a rewrite source can match a pathname without evaluating its
 * request-dependent `has` / `missing` conditions.
 *
 * Dev uses this only as a conservative preflight before middleware runs. The
 * conditions may become true after middleware overrides request headers, so
 * evaluating them against the original request would incorrectly skip the
 * Pages request pipeline for file-looking paths.
 */
export function matchesRewriteSource(
  pathname: string,
  rewrite: NextRewrite,
  basePathState: BasePathMatchState = _BASEPATH_DEFAULT,
): boolean {
  return (
    shouldEvaluateRule(rewrite.basePath, basePathState) &&
    matchConfigPattern(pathname, rewrite.source) !== null
  );
}

/**
 * Substitute params into a redirect/rewrite destination and sanitize the
 * result. Used by every redirect/rewrite branch — the substitution can
 * introduce protocol-relative URLs (e.g. `//evil.com` from a decoded `%2F`
 * in a catch-all param), which sanitizeDestination collapses.
 */
function substituteAndSanitizeDestination(
  destination: string,
  params: Record<string, string>,
  kind: "redirect" | "rewrite",
): string {
  return sanitizeDestination(substituteDestinationParams(destination, params, kind));
}

/**
 * Prepare a redirect destination template as Next.js does before substituting
 * params. processRoutes (load-custom-routes.ts) prefixes a local destination
 * with the basePath (a bare `/` becomes the basePath, except on the
 * default-locale variant), then parseDestination (prepare-destination.ts) parses it
 * with the URL parser, its param tokens escaped so they survive. This trims
 * whitespace, resolves dot segments and backslashes, percent-encodes the path
 * and hash, punycodes the host, drops an empty query or hash, and throws (a
 * 500) on an invalid absolute URL. Captures are substituted afterwards, so the
 * parser never sees them. The query text is kept verbatim, as
 * preserveRedirectDestinationQuery emits it.
 */
function parseRedirectDestinationTemplate(
  redirect: NextRedirect,
  params: Record<string, string>,
  { basePath, hadBasePath }: BasePathMatchState,
): { template: string; literalColon: string; parsed: boolean } {
  let template = redirect.destination;
  const isLocal = template.startsWith("/");
  if (isLocal && basePath && hadBasePath) {
    template = template === "/" && !redirect.defaultLocaleVariant ? basePath : basePath + template;
  }
  template = template.replace(LOCATION_STRIPPED_RE, "");

  // Next.js's param escape marker, lengthened until it cannot collide with
  // literal destination text. The host parser lowercases it, so it is
  // restored case-insensitively, as Next.js does.
  let marker = "__ESC_COLON_";
  while (template.toLowerCase().includes(marker.toLowerCase())) marker = `_${marker}`;
  // Stands in for a `\:` escaped colon until params have been substituted, so
  // it must not occur in the template or in any param value.
  const paramValues = Object.values(params);
  let literalColon = "__ESC_LITERAL_COLON_";
  while (
    template.includes(literalColon) ||
    paramValues.some((value) => value.includes(literalColon))
  ) {
    literalColon = `_${literalColon}`;
  }
  const keys = Object.keys(params).sort((a, b) => b.length - a.length);
  const keyPattern = keys.map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  // A `\`-escaped character is skipped, so `\:name` stays literal.
  const escaped =
    keys.length === 0
      ? template
      : template.replace(
          new RegExp(`\\\\.|:(${keyPattern})(?![A-Za-z0-9_])`, "gs"),
          (match, key: string | undefined) => (key ? `${marker}${key}` : match),
        );
  // path-to-regexp's compile consumes a `\` as an escape; an escaped `:` must
  // also survive substitution.
  const consumeEscapes = (value: string) =>
    value.replace(/\\(.)/gs, (_, char: string) => (char === ":" ? literalColon : char));
  let url: URL;
  try {
    url = isLocal ? new URL(`http://n${escaped}`) : new URL(escaped);
  } catch {
    // Next.js throws on a template it cannot parse (a relative `about`, a
    // param in the scheme or port); substituting it as written keeps the
    // redirect working instead.
    return { template, literalColon, parsed: false };
  }
  const hash = url.hash;
  url.search = "";
  url.hash = "";

  const hashIndex = template.indexOf("#");
  const beforeHash = hashIndex === -1 ? template : template.slice(0, hashIndex);
  const queryIndex = beforeHash.indexOf("?");
  const query = queryIndex === -1 ? "" : beforeHash.slice(queryIndex);
  let base = isLocal ? url.pathname : url.href;
  if (!isLocal && (url.username || url.password)) {
    // Next.js formatUrl re-encodes the parsed credentials with
    // encodeURIComponent, restoring only the first `:`, and drops a password
    // without a username.
    const auth = url.username
      ? `${encodeURIComponent(url.password ? `${url.username}:${url.password}` : url.username).replace(/%3A/i, ":")}@`
      : "";
    url.username = "";
    url.password = "";
    base = url.href.replace("//", `//${auth}`);
  }
  // Next.js then compiles the pathname and hash with path-to-regexp, which
  // consumes a `\` as an escape. A special-scheme pathname has none left: the
  // URL parser turned them into `/`.
  if (!isLocal && !SPECIAL_SCHEME_RE.test(url.protocol)) {
    base = base.slice(0, base.length - url.pathname.length) + consumeEscapes(url.pathname);
  }
  // The host parser lowercased any marker and param name in the host, where
  // Next.js then throws for a param that is not all lowercase; restore the
  // original name so the param is substituted.
  const markerRe = new RegExp(`${marker}(${keyPattern})`, "gi");
  const unescape = (value: string) =>
    keys.length === 0
      ? value
      : value.replace(
          markerRe,
          (_, key: string) =>
            `:${keys.includes(key) ? key : keys.find((k) => k.toLowerCase() === key.toLowerCase())}`,
        );
  return {
    template: `${unescape(base)}${/^\?&*$/.test(query) ? "" : query}${unescape(consumeEscapes(hash))}`,
    literalColon,
    parsed: true,
  };
}

const SPECIAL_SCHEME_RE = /^(?:https?|wss?|ftp|file):$/;

// The `scheme://authority` of an absolute destination template.
const REDIRECT_ORIGIN_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/;

/**
 * Next.js resolve-routes.ts runs normalizeRepeatedSlashes on the prepared
 * destination's pathname, after params are substituted: backslashes become
 * `/` and runs of slashes collapse, so a basePath-prefixed `//target`
 * becomes `/docs/target`. `destination` starts at the pathname.
 */
function normalizeRedirectPathnameSlashes(destination: string): string {
  return destination.replace(/^[^?#]*/, (pathname) =>
    pathname.replace(/\\/g, "/").replace(/\/\/+/g, "/"),
  );
}

/**
 * path-to-regexp compiles a repeat param with the `/` or `.` before it as one
 * token, so Next.js emits neither for a param that matched nothing: `/old`
 * redirects from `/old/:path*` to `/new`, not `/new/`. A pathname that is
 * only the param keeps its root.
 */
function dropUnmatchedRepeatParams(destination: string, unmatchedParams: string[]): string {
  if (unmatchedParams.length === 0) return destination;
  const names = unmatchedParams.map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const tokenRe = new RegExp(`[/.]:(?:${names})\\*(?![A-Za-z0-9_])`, "g");
  const pathStart = REDIRECT_ORIGIN_RE.exec(destination)?.[0].length ?? 0;
  const pathEnd = pathStart + destination.slice(pathStart).search(/[?#]|$/);
  const pathname = destination
    .slice(pathStart, pathEnd)
    .replace(tokenRe, (_token, offset: number) => (offset === 0 ? "/" : ""));
  return destination.slice(0, pathStart) + pathname + destination.slice(pathEnd);
}

function resolveRedirectMatch(
  redirect: NextRedirect,
  params: Record<string, string>,
  basePathState: BasePathMatchState,
  unmatchedParams: string[] = [],
): RedirectMatch {
  const { template, literalColon, parsed } = parseRedirectDestinationTemplate(
    redirect,
    params,
    basePathState,
  );
  const destination = dropUnmatchedRepeatParams(template, unmatchedParams);
  // The authority is split off before substitution, so captures in the host
  // are never mistaken for pathname slashes.
  const origin = REDIRECT_ORIGIN_RE.exec(destination)?.[0] ?? "";
  return {
    destination: (!parsed
      ? substituteAndSanitizeDestination(destination, params, "redirect")
      : origin
        ? substituteDestinationParams(origin, params, "redirect") +
          normalizeRedirectPathnameSlashes(
            substituteDestinationParams(destination.slice(origin.length), params, "redirect"),
          )
        : // Collapse protocol-relative URLs (e.g. //evil.com from decoded %2F in catch-all params).
          normalizeRedirectPathnameSlashes(
            substituteAndSanitizeDestination(destination, params, "redirect"),
          )
    ).replaceAll(literalColon, ":"),
    // Next.js getRedirectStatus (lib/redirect-status.ts).
    statusCode: redirect.statusCode || (redirect.permanent ? 308 : 307),
    destinationQuery: substituteRedirectDestinationQuery(destination, params),
  };
}

/**
 * Match Next.js's rewrite-specific prepareDestination behavior: source params
 * that are not consumed by the destination path/host are exposed to the target
 * page through query. Optional params that did not match are not params at
 * all in Next.js, so they are neither appended nor count as consumed.
 *
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/shared/lib/router/utils/prepare-destination.ts
 */
function substituteAndSanitizeRewriteDestination(
  destination: string,
  params: Record<string, string>,
  unmatchedParams: string[],
): string {
  const rewritten = substituteAndSanitizeDestination(destination, params, "rewrite");
  const matchedParams =
    unmatchedParams.length === 0
      ? params
      : Object.fromEntries(
          Object.entries(params).filter(([key]) => !unmatchedParams.includes(key)),
        );
  if (!shouldAppendRewriteParamsToQuery(destination, matchedParams)) return rewritten;

  const existingQueryKeys = getDestinationQueryKeys(destination);
  const paramsToAppend: [string, string][] = [];
  for (const [key, value] of Object.entries(matchedParams)) {
    if (key === "nextInternalLocale" || existingQueryKeys.has(key)) continue;
    paramsToAppend.push([key, value]);
  }

  if (paramsToAppend.length === 0) return rewritten;
  return appendQueryParams(rewritten, paramsToAppend);
}

function shouldAppendRewriteParamsToQuery(
  destination: string,
  params: Record<string, string>,
): boolean {
  const keys = Object.keys(params).filter((key) => key !== "nextInternalLocale");
  if (keys.length === 0) return false;
  return !destinationPathOrHostUsesParam(destination, keys);
}

function destinationPathOrHostUsesParam(destination: string, keys: string[]): boolean {
  const pathAndHost = getDestinationPathAndHost(destination);
  if (!pathAndHost) return false;
  for (const key of keys) {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`:${escapedKey}([+*])?(?![A-Za-z0-9_])`).test(pathAndHost)) return true;
  }
  return false;
}

function getDestinationPathAndHost(destination: string): string {
  const hashIndex = destination.indexOf("#");
  const beforeHash = hashIndex === -1 ? destination : destination.slice(0, hashIndex);
  const hash = hashIndex === -1 ? "" : destination.slice(hashIndex);
  const queryIndex = beforeHash.indexOf("?");
  const beforeQuery = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);

  const schemeMatch = /^[a-z][a-z0-9+.-]*:\/\//i.exec(beforeQuery);
  if (!schemeMatch) return `${beforeQuery}${hash}`;

  const withoutScheme = beforeQuery.slice(schemeMatch[0].length);
  const slashIndex = withoutScheme.indexOf("/");
  if (slashIndex === -1) return `${withoutScheme}${hash}`;
  return `${withoutScheme.slice(0, slashIndex)}${withoutScheme.slice(slashIndex)}${hash}`;
}

function getDestinationQueryKeys(destination: string): Set<string> {
  const hashIndex = destination.indexOf("#");
  const beforeHash = hashIndex === -1 ? destination : destination.slice(0, hashIndex);
  const queryIndex = beforeHash.indexOf("?");
  if (queryIndex === -1) return new Set();

  const query = beforeHash.slice(queryIndex + 1);
  return new Set(new URLSearchParams(query).keys());
}

function appendQueryParams(url: string, params: Iterable<[string, string]>): string {
  const hashIndex = url.indexOf("#");
  const beforeHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const hash = hashIndex === -1 ? "" : url.slice(hashIndex);

  const queryIndex = beforeHash.indexOf("?");
  const base = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : beforeHash.slice(queryIndex + 1);

  const merged = new URLSearchParams(query);
  for (const [key, value] of params) {
    merged.append(key, value);
  }

  const search = merged.toString();
  return `${base}${search ? `?${search}` : ""}${hash}`;
}

/**
 * Sanitize a redirect/rewrite destination to collapse protocol-relative URLs.
 *
 * After parameter substitution, a destination like `/:path*` can become
 * `//evil.com` if the catch-all captured a decoded `%2F` (`/evil.com`).
 * Browsers interpret `//evil.com` as a protocol-relative URL, redirecting
 * users off-site.
 *
 * This function collapses any leading double (or more) slashes to a single
 * slash for non-external (relative) destinations, including tab/newline and
 * leading C0 control characters that browsers ignore while parsing.
 */
export function sanitizeDestination(dest: string): string {
  // External URLs (http://, https://) are intentional — don't touch them
  if (dest.startsWith("http://") || dest.startsWith("https://")) {
    return dest;
  }
  // Collapse the leading run of slashes and backslashes to a single "/".
  // Browsers treat a backslash as "/" in URL contexts, and the WHATWG URL
  // parser removes ASCII tab/newline anywhere and trims leading C0
  // controls/space before parsing, so "\/evil.com" and "/<TAB>/evil.com" both
  // resolve as the protocol-relative "//evil.com". Only the leading prefix is
  // rewritten, so the rest of the path is left as substituted.
  // oxlint-disable-next-line no-control-regex -- matching C0 controls is the point (WHATWG URL leading trim)
  dest = dest.replace(/^[\u0000-\u0020]*(?:[\\/][\t\n\r]*)+/, "/");
  return dest;
}

/**
 * Check if a URL is external (absolute URL or protocol-relative).
 * Detects any URL scheme (http:, https:, data:, javascript:, blob:, etc.)
 * per RFC 3986, plus protocol-relative URLs (//).
 */
/**
 * Merge the original request's query params into a config-redirect
 * destination, preserving them on the resulting `Location`.
 *
 * Next.js carries the original request query across config redirects
 * (`prepareDestination({ query: parsedUrl.query })` →
 * `stringifyQuery(...)` in resolve-routes.ts). This matters for App Router
 * RSC client navigations: the cache-busting `_rsc` query must survive the
 * redirect so the browser's auto-followed request to the destination is
 * still treated as an RSC fetch. Dropping it breaks RSC fetch semantics
 * (issue #1529).
 *
 * Ported from Next.js's `{ ...requestQuery, ...destinationQuery }` merge and
 * `stringifyQuery`: request keys keep their order (integer-like keys first, as
 * in a JS object), a destination key overrides the request value in place,
 * and destination-only keys follow. Request keys and values are re-encoded;
 * destination query text is emitted verbatim, except that, like Next.js,
 * destination strings equal to a request key or value are re-encoded too.
 * Pass the match's
 * `destinationQuery` so substituted params keep their value boundaries;
 * without it the destination's own query is split. External destinations are returned untouched (a config redirect to another
 * origin should not leak the original request's query), except those on the
 * app's own i18n `domains`, such as the domain default-locale redirects.
 *
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/server-route-utils.ts
 */
export function preserveRedirectDestinationQuery(
  destination: string,
  requestSearch: string,
  destinationQuery?: RedirectDestinationQueryPart[],
  domainLocales?: readonly DomainLocale[],
): string {
  if (
    requestSearch === "" ||
    requestSearch === "?" ||
    (isExternalUrl(destination) && !isDomainLocaleUrl(destination, domainLocales))
  ) {
    return destination;
  }

  const requestParams = new URLSearchParams(requestSearch);
  if ([...requestParams.keys()].length === 0) return destination;

  const hashIndex = destination.indexOf("#");
  const hash = hashIndex === -1 ? "" : destination.slice(hashIndex);
  const beforeHash = hashIndex === -1 ? destination : destination.slice(0, hashIndex);

  const queryIndex = beforeHash.indexOf("?");
  const pathPart = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);

  // Next.js's stringifyQuery re-encodes any string that came from the request
  // query, including a destination string equal to one.
  const requestStrings = new Set<string>();
  const requestParts: Record<string, string[]> = Object.create(null);
  for (const [key, value] of requestParams) {
    requestStrings.add(key);
    requestStrings.add(value);
    (requestParts[key] ??= []).push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  }
  const encode = (text: string) => (requestStrings.has(text) ? encodeURIComponent(text) : text);

  const destinationParts: Record<string, string[]> = Object.create(null);
  for (const [key, keyText, valueText] of destinationQuery ??
    substituteRedirectDestinationQuery(destination, {})) {
    (destinationParts[key] ??= []).push(
      valueText === null ? encode(keyText) : `${encode(keyText)}=${encode(valueText)}`,
    );
  }

  const mergedQuery = Object.values({ ...requestParts, ...destinationParts })
    .flat()
    .join("&");
  return mergedQuery === "" ? `${pathPart}${hash}` : `${pathPart}?${mergedQuery}${hash}`;
}

// The URL parser trims leading and trailing C0 controls and spaces, and removes
// ASCII tab and newlines anywhere.
// oxlint-disable-next-line no-control-regex -- C0 controls are what it trims
const LOCATION_STRIPPED_RE = /^[\u0000- ]+|[\u0000- ]+$|[\t\n\r]/g;
// Characters a header value cannot carry as text: C0 controls other than tab,
// DEL, and every non-ASCII code point (the `u` flag keeps astral characters
// such as emoji whole).
// oxlint-disable-next-line no-control-regex -- C0 controls are the point
const LOCATION_UNSAFE_RE = /[\u0000-\u0008\u000A-\u001F\u007F]|[^\u0000-\u007F]/gu;
// encodeURIComponent throws on a lone UTF-16 surrogate; the URL parser
// serializes it as U+FFFD. A valid pair matches first and is kept, so any other
// surrogate match is a lone one. No lookbehind: this module reaches the client,
// and a bundler cannot lower one for a target without it (Safari below 16.4).
const SURROGATE_RE = /[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g;

/**
 * Percent-encode what a config-redirect `Location` header cannot carry.
 *
 * The destination template was already parsed like a URL by matchRedirect, so
 * its literal path, hash and host are encoded as Next.js sends them. Captures
 * and the destination query are inserted verbatim, like Next.js, so they can
 * still hold control or non-ASCII characters. Next.js writes those raw and its
 * Node server answers 500 for a character above U+00FF (the Headers
 * constructor throws the same way); vinext percent-encodes them instead.
 */
export function encodeRedirectLocation(location: string): string {
  return location
    .replace(SURROGATE_RE, (surrogate) => (surrogate.length === 2 ? surrogate : "\uFFFD"))
    .replace(LOCATION_UNSAFE_RE, encodeURIComponent);
}

function parseExternalRewriteUrl(externalUrl: string): URL | null {
  try {
    return new URL(externalUrl);
  } catch {
    return null;
  }
}

/**
 * Proxy an incoming request to an external URL and return the upstream response.
 *
 * Used for external rewrites (e.g. `/ph/:path*` → `https://us.i.posthog.com/:path*`).
 * Next.js handles these as server-side reverse proxies, forwarding the request
 * method, headers, and body to the external destination.
 *
 * Works in all runtimes (Node.js, Cloudflare Workers) via the standard fetch() API.
 */
export async function proxyExternalRequest(
  request: Request,
  externalUrl: string,
): Promise<Response> {
  // On Node a TRACE, TRACK or CONNECT request is carried under a stand-in
  // method, since fetch() can't send the real one. Answer it with the same
  // 405 a route handler gives rather than forward the stand-in upstream.
  if (isFetchForbiddenStandIn(request.method)) {
    return new Response(null, { status: 405 });
  }

  // Build the full external URL, preserving query parameters from the original request
  const originalUrl = new URL(request.url);
  // A param substituted into the destination host can make it invalid (see
  // substituteDestinationParams). Next.js answers an unparsable proxy target
  // with a 500; throwing here would surface as a Workers exception page.
  const targetUrl = parseExternalRewriteUrl(externalUrl);
  if (!targetUrl) {
    console.error("[vinext] Invalid external rewrite destination:", externalUrl);
    return new Response("Internal Server Error", { status: 500 });
  }
  const destinationKeys = new Set(targetUrl.searchParams.keys());

  // If the rewrite destination already has query params, merge them.
  // Destination params take precedence — original request params are only added
  // when the destination doesn't already specify that key.
  for (const [key, value] of originalUrl.searchParams) {
    if (!destinationKeys.has(key)) {
      targetUrl.searchParams.append(key, value);
    }
  }

  // Forward the request with appropriate headers
  const headers = new Headers(request.headers);
  // The inbound Host after any middleware request-header override. Like
  // Next.js, a Host that middleware dropped forwards as an empty value.
  const requestHost = headers.get("host") ?? "";
  // Set Host to the external target (required for correct routing)
  headers.set("host", targetUrl.host);
  // Remove headers that should not be forwarded to external services.
  // fetch() handles framing independently, so hop-by-hop transport headers
  // from the client must not be forwarded upstream. In particular,
  // transfer-encoding could cause request boundary disagreement between the
  // proxy and backend (defense-in-depth against request smuggling,
  // ref: CVE GHSA-ggv3-7p47-pfv8).
  stripHopByHopRequestHeaders(headers);
  // Like Next.js, replace the client's X-Forwarded-Host with the inbound Host
  // so the upstream never sees a forwarded host this proxy did not vouch for.
  headers.set("x-forwarded-host", requestHost);
  // Next.js forwards truthy x-middleware-request-* values that were not
  // consumed by an override list under their literal names. Other middleware
  // protocol controls must not escape to the external origin.
  const keysToDelete: string[] = [];
  for (const key of headers.keys()) {
    if (
      key.startsWith(MIDDLEWARE_HEADER_PREFIX) &&
      !key.startsWith(MIDDLEWARE_REQUEST_HEADER_PREFIX)
    ) {
      keysToDelete.push(key);
    }
  }
  for (const key of keysToDelete) {
    headers.delete(key);
  }
  // Internal prerender authentication header must never be forwarded to
  // external rewrite destinations. It authorizes hidden production endpoints
  // used only by vinext's own prerender pipeline.
  headers.delete(VINEXT_PRERENDER_SECRET_HEADER);
  headers.delete(VINEXT_PRERENDER_ROUTE_PARAMS_HEADER);
  // On-demand revalidation is an internal authenticated request. Config and
  // middleware rewrites may legitimately proxy ordinary requests externally,
  // but the credential, its companion control header, and the authenticated
  // Node logical-host side channel must remain local.
  headers.delete(PRERENDER_REVALIDATE_HEADER);
  headers.delete(PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER);
  headers.delete(VINEXT_REVALIDATE_HOST_HEADER);
  // Internal App Router dev middleware context must never leave the dev server.
  headers.delete(VINEXT_MW_CTX_HEADER);

  const method = request.method;
  const hasBody = method !== "GET" && method !== "HEAD";

  const init: RequestInit & { duplex?: string } = {
    method,
    headers,
    redirect: "manual", // Don't follow redirects — pass them through to the client
  };

  if (hasBody && request.body) {
    init.body = request.body;
    init.duplex = "half";
  }

  // Enforce a timeout so slow/unresponsive upstreams don't hold connections
  // open indefinitely (DoS amplification risk on Node.js dev/prod servers),
  // and stop the upstream request when the client disconnects.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(targetUrl.href, {
      ...init,
      signal: AbortSignal.any([request.signal, controller.signal]),
    });
  } catch (e) {
    if (request.signal.aborted && !controller.signal.aborted) {
      // The client is gone, so this response is never sent.
      return new Response(null, { status: 499 });
    }
    if (e instanceof Error && e.name === "AbortError") {
      console.error("[vinext] External rewrite proxy timeout:", targetUrl.href);
      return new Response("Gateway Timeout", { status: 504 });
    }
    console.error("[vinext] External rewrite proxy error:", e);
    return new Response("Bad Gateway", { status: 502 });
  } finally {
    clearTimeout(timeout);
  }

  // Build the response to return to the client.
  // Copy all upstream headers except hop-by-hop headers.
  // Node.js fetch() auto-decompresses responses (gzip, br, etc.), so the body
  // we receive is already plain text. Forwarding the original content-encoding
  // and content-length headers causes the browser to attempt a second
  // decompression on the already-decoded body, resulting in
  // ERR_CONTENT_DECODING_FAILED. Strip both headers on Node.js only.
  // On Workers, fetch() preserves wire encoding, so the headers stay accurate.
  const isNodeRuntime = typeof process !== "undefined" && !!process.versions?.node;
  const responseHeaders = new Headers();
  upstreamResponse.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) return;
    if (isNodeRuntime && (lower === "content-encoding" || lower === "content-length")) return;
    responseHeaders.append(key, value);
  });

  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders,
  });
}

/**
 * Apply custom header rules from next.config.js.
 * Returns an array of { key, value } pairs to set on the response.
 *
 * `ctx` provides the request context (cookies, headers, query, host) used
 * to evaluate has/missing conditions. Next.js always has request context
 * when evaluating headers, so this parameter is required.
 */
export function matchHeaders(
  pathname: string,
  headers: NextHeader[],
  ctx: RequestContext,
  basePathState: BasePathMatchState = _BASEPATH_DEFAULT,
  onRuleSourceMatch?: (rule: NextHeader) => void,
): Array<{ key: string; value: string }> {
  const result: Array<{ key: string; value: string }> = [];
  for (const rule of headers) {
    if (!shouldEvaluateRule(rule.basePath, basePathState)) continue;
    const compiledSource = compileConfigSource(rule.source);
    const sourceMatch = compiledSource?.re.exec(pathname);
    if (compiledSource && sourceMatch) {
      onRuleSourceMatch?.(rule);
      if (rule.has || rule.missing) {
        if (!checkHasConditions(rule.has, rule.missing, ctx)) {
          continue;
        }
      }
      // compileNonPath leaves keys and values without `:` untouched, so
      // only collect params when a template can reference one.
      if (!rule.headers.some((header) => header.key.includes(":") || header.value.includes(":"))) {
        result.push(...rule.headers);
        continue;
      }
      const params = collectHeaderSourceParams(sourceMatch, compiledSource.keys);
      if (rule.has) collectHeaderHasParams(rule.has, ctx, params);
      result.push(...substituteHeaderParams(rule.headers, params));
    }
  }
  return result;
}

/**
 * Collect source params like Next.js's `getPathMatch` with
 * `removeUnnamedParams`: path-to-regexp's `regexpToFunction` keeps captures
 * raw, splits `*`/`+` captures on the key's prefix and suffix, and omits
 * groups that did not participate.
 */
function collectHeaderSourceParams(match: RegExpExecArray, keys: PathKey[]): HeaderParams {
  const params: HeaderParams = _emptyParams();
  for (let index = 1; index < match.length; index++) {
    const capture = match[index];
    const key = keys[index - 1];
    if (capture === undefined || !key || typeof key.name === "number") continue;
    params[key.name] =
      key.modifier === "*" || key.modifier === "+"
        ? capture.split(key.prefix + key.suffix)
        : capture;
  }
  return params;
}

/**
 * Add `has` captures like Next.js's `matchHas`, after checkHasConditions has
 * accepted the rule: a condition without a value exposes the matched value
 * under its key (letters only), a value regex exposes its named groups, and a
 * host regex without named groups exposes the matched host as `host`.
 *
 * https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/shared/lib/router/utils/prepare-destination.ts
 */
function collectHeaderHasParams(
  has: HasCondition[],
  ctx: RequestContext,
  params: HeaderParams,
): void {
  for (const condition of has) {
    let value: string | string[] | undefined;
    switch (condition.type) {
      case "header":
        value = ctx.headers.get(condition.key) ?? undefined;
        break;
      case "cookie":
        value = Object.hasOwn(ctx.cookies, condition.key) ? ctx.cookies[condition.key] : undefined;
        break;
      case "query": {
        // Node parses a duplicate query key as an array.
        const values = ctx.query.getAll(condition.key);
        value = values.length > 1 ? values : values[0];
        break;
      }
      case "host":
        value = ctx.host;
        break;
    }
    if (!value) continue;
    if (!condition.value) {
      // Next.js requires a value for host conditions.
      if (condition.type !== "host") params[condition.key.replace(/[^A-Za-z]/g, "")] = value;
      continue;
    }
    // Capture from the duplicate query value matchSingleCondition tested (the
    // first; Next.js `matchHas` captures from the last).
    const match = _cachedConditionRegex(condition.value)?.exec(
      Array.isArray(value) ? value[0] : value,
    );
    if (!match) continue;
    if (match.groups) {
      Object.assign(params, match.groups);
    } else if (condition.type === "host" && match[0]) {
      params.host = match[0];
    }
  }
}

type NextHeaderEntry = NextHeader["headers"][number];

const _warnedHeaderParamTemplates = new WeakSet<NextHeaderEntry>();

/**
 * Substitute params into header keys and values like Next.js's
 * `compileNonPath`, with params inserted verbatim. Source captures are the raw
 * percent-encoded path text, as in Next.js, but `has` captures from decoded
 * cookies or query values can carry characters a header cannot.
 *
 * Next.js fails the whole request when compiling throws (a repeated param
 * used without `*`/`+`, or a has group that did not participate) or when the
 * result is not a valid header. Requests can trigger both, so vinext instead
 * omits only the affected header and logs once per header template.
 */
function substituteHeaderParams(
  headers: NextHeaderEntry[],
  params: HeaderParams,
): NextHeaderEntry[] {
  if (Object.keys(params).length === 0) return headers;
  const result: NextHeaderEntry[] = [];
  for (const header of headers) {
    let key: string;
    let value: string;
    try {
      key = compileHeaderParamTemplate(header.key, params);
      value = compileHeaderParamTemplate(header.value, params);
    } catch (error) {
      warnHeaderParamTemplate(header, error instanceof Error ? error.message : String(error));
      continue;
    }
    if (key === header.key && value === header.value) {
      result.push(header);
    } else if (isValidHeaderPair(key, value)) {
      result.push({ key, value });
    } else {
      warnHeaderParamTemplate(header, "the substituted header is not a valid HTTP header");
    }
  }
  return result;
}

function warnHeaderParamTemplate(header: NextHeaderEntry, reason: string): void {
  if (_warnedHeaderParamTemplates.has(header)) return;
  _warnedHeaderParamTemplates.add(header);
  console.warn(
    `[vinext] Omitting headers() header "${header.key}: ${header.value}" from a response: ${reason}.`,
  );
}

/**
 * Escape a string for inclusion in a regex character class / alternation.
 * Mirrors `escape-string-regexp` semantics used by Next.js's processRoutes.
 */
function _escapeRegexString(value: string): string {
  return value.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&");
}

/**
 * Apply Next.js i18n locale-prefix transformation to a set of redirect,
 * rewrite, or header rules. Mirrors the relevant slice of Next.js's `processRoutes`
 * (load-custom-routes.ts) with one deliberate divergence noted below.
 *
 * For each rule:
 *   - If `locale === false` or no i18n is configured, the rule is emitted
 *     untouched. This is the core of issue #1336 item 1: with `locale: false`
 *     the user-supplied source is matched against the raw locale-prefixed
 *     URL so a `:locale` segment in the source captures the prefix itself.
 *   - Otherwise an internal locale-capture variant is produced whose source
 *     starts with `/:nextInternalLocale(en|sv|nl)` so that locale-prefixed
 *     URLs match. For redirects only, literal default-locale variants come
 *     first, matching Next.js exactly: one per domain (`/${domain.defaultLocale}`
 *     → `http(s)://${domain}${basePath}${destination}`), then one for the
 *     global `/${defaultLocale}` with the unprefixed destination.
 *   - Headers get only that variant, exactly like Next.js. Every header
 *     matcher caller splices the (domain-aware) default locale into
 *     unprefixed request paths first (`normalizeDefaultLocalePathname`,
 *     mirroring `resolve-routes.ts`), so `/about` is matched as `/en/about`.
 *     `/_next/*` paths are left unprefixed and therefore only match
 *     `locale: false` rules, as in Next.js.
 *   - **Vinext divergence (redirects/rewrites only)**: we ALSO retain the
 *     original (unprefixed) source, appended LAST so the locale-aware
 *     variants win when both forms could match. Their callers normalise
 *     default-locale paths too, so this is a legacy fallback. Headers never
 *     get it: it would apply rules Next.js skips (`/((?!api).*)` would match
 *     `/fr/api/x` as `fr/api/x`), and default-locale requests would match
 *     both variants, appending additive headers such as `Set-Cookie` twice.
 *
 * Destinations that are local (start with `/`) are similarly rewritten with
 * `/:nextInternalLocale` for the locale-capture variant so the locale
 * survives the rewrite/redirect target.
 *
 * Mirrors the Next.js reference in
 * packages/next/src/lib/load-custom-routes.ts — see `processRoutes`.
 */
export function applyLocaleToRoutes<T extends NextRedirect | NextRewrite | NextHeader>(
  routes: T[],
  i18n: NextI18nConfig | null | undefined,
  type: "redirect" | "rewrite" | "header",
  options: { trailingSlash?: boolean; basePath?: string } = {},
): T[] {
  if (!i18n || routes.length === 0) return routes;

  const trailingSlash = options.trailingSlash ?? false;
  const localesAlternation = i18n.locales.map(_escapeRegexString).join("|");
  const internalLocale = `/:nextInternalLocale(${localesAlternation})`;

  // Mirrors Next.js: the root source `"/"` is collapsed to `""` only when
  // `trailingSlash` is unset. With `trailingSlash: true` the source is
  // preserved so the emitted variant is `/:nextInternalLocale(en|fr)/`
  // rather than `/:nextInternalLocale(en|fr)`.
  const suffixFor = (source: string): string => (source === "/" && !trailingSlash ? "" : source);

  // For redirects, Next.js emits a literal variant per default locale, so
  // `/${defaultLocale}/old` redirects to the destination without the locale.
  // Each domain's default redirects to that domain (absolute, with basePath),
  // and these come before the global default, so they win when a domain's
  // default equals it. The request host is not checked. For rewrites Next.js
  // emits only the `:nextInternalLocale` form. We mirror that distinction.
  const defaultLocales: Array<{ locale: string; base: string }> =
    type === "redirect"
      ? [
          ...(i18n.domains ?? []).map((domain) => ({
            locale: domain.defaultLocale,
            base: getDomainLocaleOrigin(domain),
          })),
          { locale: i18n.defaultLocale, base: "" },
        ]
      : [];

  const out: T[] = [];
  for (const r of routes) {
    if (r.locale === false) {
      out.push(r);
      continue;
    }

    // Destinations may be absolute URLs (external) — Next.js skips the
    // locale-prefix injection on external destinations.
    const destination = "destination" in r ? r.destination : undefined;
    const isExternal = !!destination && !destination.startsWith("/");

    // For each default locale, emit a literal `/${locale}/...` variant
    // whose destination does NOT carry a locale prefix (Next.js parity).
    if (!isExternal) {
      for (const { locale, base } of defaultLocales) {
        const localizedRoute = {
          ...r,
          source: `/${locale}${suffixFor(r.source)}`,
        };
        if (base && "destination" in localizedRoute && destination !== undefined) {
          // A domain's default locale redirects to that domain, with the
          // basePath already applied (load-custom-routes.ts).
          const destinationBasePath = r.basePath === false ? "" : (options.basePath ?? "");
          localizedRoute.destination = `${base}${destinationBasePath}${destination}`;
        } else if (type === "redirect") {
          // Next.js prefixes this variant's destination with the basePath
          // without collapsing a bare `/`, so it redirects to `/docs/`.
          (localizedRoute as NextRedirect).defaultLocaleVariant = true;
        }
        out.push(localizedRoute);
      }
    }

    // Emit the `:nextInternalLocale` variant that matches all locales.
    const internalSource = `${internalLocale}${suffixFor(r.source)}`;
    let internalDestination = destination;
    if (internalDestination && internalDestination.startsWith("/") && !isExternal) {
      internalDestination = `/:nextInternalLocale${
        internalDestination === "/" && !trailingSlash ? "" : internalDestination
      }`;
    }
    const internalRoute = {
      ...r,
      source: internalSource,
    };
    if ("destination" in internalRoute && internalDestination !== undefined) {
      internalRoute.destination = internalDestination;
    }
    out.push(internalRoute);

    // Retain the original unprefixed source as a redirect/rewrite fallback,
    // marked so the Pages Router client (which, like Next.js, matches the
    // locale-prefixed pathname) can skip it. See the docblock above for why
    // this differs from upstream Next.js and why headers never get it.
    if (type !== "header") out.push({ ...r, localeFallback: true });
  }
  return out;
}
