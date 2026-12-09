import type { NextI18nConfig } from "../config/next-config.js";
import {
  NextRequest,
  RequestCookies,
  sealRequestCookies,
  sealRequestHeaders,
  type NextURL,
} from "vinext/shims/server";
import { throwIfInsideCacheScope } from "vinext/shims/internal/headers-state";
import { workUnitAsyncStorage } from "vinext/shims/internal/work-unit-async-storage";
import { DynamicServerError } from "vinext/shims/navigation-errors";
import { cloneRequestWithHeaders, cloneRequestWithUrl } from "./request-pipeline.js";
import { buildRequestHeadersFromMiddlewareResponse } from "../utils/middleware-request-headers.js";
import { addBasePathToPathname } from "../utils/base-path.js";
import { BUILT_IN_REQUEST_PROPERTIES } from "./app-route-request-built-ins.js";

const BUILT_IN_REQUEST_PROPERTY_MAP = new Map(
  BUILT_IN_REQUEST_PROPERTIES.map((property) => [property.key, property] as const),
);

const ROUTE_HANDLER_HTTP_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "OPTIONS",
] as const;

export type RouteHandlerHttpMethod = (typeof ROUTE_HANDLER_HTTP_METHODS)[number];

export type RouteHandlerModule = Partial<Record<RouteHandlerHttpMethod | "default", unknown>>;

/**
 * Checks whether a string is a recognized HTTP method for App Router route
 * handlers. Invalid methods must be rejected with 400 before any auto-OPTIONS
 * or 405 logic runs.
 *
 * @see https://github.com/vercel/next.js/blob/canary/packages/next/src/server/web/http.ts
 */
export function isValidHTTPMethod(maybeMethod: string): maybeMethod is RouteHandlerHttpMethod {
  return (ROUTE_HANDLER_HTTP_METHODS as readonly string[]).includes(maybeMethod);
}

export function collectRouteHandlerMethods(handler: RouteHandlerModule): RouteHandlerHttpMethod[] {
  const methods = ROUTE_HANDLER_HTTP_METHODS.filter(
    (method) => typeof handler[method] === "function",
  );

  if (methods.includes("GET") && !methods.includes("HEAD")) {
    methods.push("HEAD");
  }

  return methods;
}

export function buildRouteHandlerAllowHeader(exportedMethods: readonly string[]): string {
  const allow = new Set(exportedMethods);
  allow.add("OPTIONS");
  return Array.from(allow).sort().join(", ");
}

const _KNOWN_DYNAMIC_APP_ROUTE_HANDLERS_KEY = Symbol.for(
  "vinext.appRouteHandlerRuntime.knownDynamicHandlers",
);
const _g = globalThis as unknown as Record<PropertyKey, unknown>;

// NOTE: This set starts empty on cold start. The first request may serve a
// stale ISR cache entry before the handler runs and signals dynamic usage.
// Next.js avoids this by determining dynamism statically at build time; vinext
// learns it at runtime and remembers the result for the process lifetime.
const knownDynamicAppRouteHandlers = (_g[_KNOWN_DYNAMIC_APP_ROUTE_HANDLERS_KEY] ??=
  new Set<string>()) as Set<string>;

export function isKnownDynamicAppRoute(pattern: string): boolean {
  return knownDynamicAppRouteHandlers.has(pattern);
}

export function markKnownDynamicAppRoute(pattern: string): void {
  knownDynamicAppRouteHandlers.add(pattern);
}

type RequestDynamicAccess =
  | "request.headers"
  | "request.cookies"
  | "request.cf"
  | "request.ip"
  | "request.geo"
  | "request.url"
  | "request.body"
  | "request.blob"
  | "request.bytes"
  | "request.json"
  | "request.text"
  | "request.arrayBuffer"
  | "request.formData";

type NextUrlDynamicAccess =
  | "nextUrl.search"
  | "nextUrl.searchParams"
  | "nextUrl.url"
  | "nextUrl.href"
  | "nextUrl.toJSON"
  | "nextUrl.toString"
  | "nextUrl.origin"
  | HostDerivedNextUrlDynamicAccess;

// Deliberate vinext divergence from Next.js, which only tracks the fields
// above. Next.js builds a route handler's first stored entry from a
// localhost:3000 prerender, so the build never stores a visitor's URL scheme or
// authority. vinext learns dynamism from the live request instead, and the ISR
// key carries only the pathname, so reading any of these parts must mark the
// route dynamic. Otherwise one Worker serving several hostnames would store one
// host's response and replay it on the others.
type HostDerivedNextUrlDynamicAccess =
  | "nextUrl.protocol"
  | "nextUrl.username"
  | "nextUrl.password"
  | "nextUrl.host"
  | "nextUrl.hostname"
  | "nextUrl.port"
  | DomainLocaleNextUrlDynamicAccess;

// With i18n domains configured, NextURL picks the default locale by hostname.
type DomainLocaleNextUrlDynamicAccess =
  | "nextUrl.locale"
  | "nextUrl.defaultLocale"
  | "nextUrl.domainLocale";

type AppRouteDynamicRequestAccess = RequestDynamicAccess | NextUrlDynamicAccess;
type AppRouteRequestMode = "auto" | "force-dynamic" | "force-static" | "error";

type TrackedAppRouteRequestOptions = {
  basePath?: string;
  i18n?: NextI18nConfig | null;
  trailingSlash?: boolean;
  skipTrailingSlashRedirect?: boolean;
  middlewareHeaders?: Headers | null;
  onDynamicAccess?: (access: AppRouteDynamicRequestAccess) => void;
  requestMode?: AppRouteRequestMode;
  /** The route, as Next.js names it in a dynamic server usage error. */
  routePattern?: string;
  /** Host signal for the client connection (UnifiedRequestContext.requestSignal). */
  signal?: AbortSignal;
  staticGenerationErrorMessage?: (expression?: string) => string;
};

type TrackedAppRouteRequest = {
  request: NextRequest;
  didAccessDynamicRequest(): boolean;
};

function bindMethodIfNeeded<T>(value: T, target: object): T {
  return typeof value === "function" ? (value.bind(target) as T) : value;
}

function hasSamePropertyImplementation(
  current: PropertyDescriptor,
  original: PropertyDescriptor,
): boolean {
  return (
    Object.is(current.value, original.value) &&
    current.get === original.get &&
    current.set === original.set
  );
}

function getResolvedPropertyDescriptor(
  target: object,
  prop: PropertyKey,
): PropertyDescriptor | undefined {
  let current: object | null = target;
  while (current !== null) {
    const descriptor = Reflect.getOwnPropertyDescriptor(current, prop);
    if (descriptor !== undefined) return descriptor;
    current = Reflect.getPrototypeOf(current);
  }
  return undefined;
}

function getRequestProperty(
  target: NextRequest,
  prop: PropertyKey,
  receiver: object,
  builtInProperties: ReadonlyMap<PropertyKey, PropertyDescriptor>,
): unknown {
  const originalProperty = builtInProperties.get(prop);
  const currentProperty =
    originalProperty === undefined ? undefined : getResolvedPropertyDescriptor(target, prop);
  const isBuiltIn =
    currentProperty !== undefined &&
    originalProperty !== undefined &&
    hasSamePropertyImplementation(currentProperty, originalProperty);
  const bindingTarget = isBuiltIn ? target : receiver;
  return bindMethodIfNeeded(Reflect.get(target, prop, bindingTarget), bindingTarget);
}

function buildNextConfig(options: TrackedAppRouteRequestOptions): {
  basePath?: string;
  i18n?: NextI18nConfig;
  trailingSlash?: boolean;
  skipTrailingSlashRedirect?: boolean;
} | null {
  if (
    !options.basePath &&
    !options.i18n &&
    !options.trailingSlash &&
    !options.skipTrailingSlashRedirect
  ) {
    return null;
  }

  return {
    basePath: options.basePath,
    i18n: options.i18n ?? undefined,
    trailingSlash: options.trailingSlash,
    skipTrailingSlashRedirect: options.skipTrailingSlashRedirect,
  };
}

/**
 * Undici's Request follows its input's signal through a WeakRef, and so does
 * every clone between the host signal and the handler's request. A handler
 * that only listens on `request.signal` (e.g. to stop a stream) would miss the
 * abort once GC collects any of them, so the request stays reachable for as
 * long as the host signal is.
 *
 * The request must not follow the host signal itself, though. Undici registers
 * every Request in a FinalizationRegistry whose held value strongly references
 * the followed signal, so the registry would keep the host signal (the WeakMap
 * key) and therefore the request alive forever. It follows a relay instead,
 * which the host signal aborts through a strong listener.
 */
const requestsByHostSignal = new WeakMap<AbortSignal, Request[]>();

function retainWhileSignalLives(signal: AbortSignal, request: Request): void {
  const requests = requestsByHostSignal.get(signal);
  if (requests) requests.push(request);
  else requestsByHostSignal.set(signal, [request]);
}

function followHostSignal(signal: AbortSignal): AbortSignal {
  const relay = new AbortController();
  if (signal.aborted) relay.abort(signal.reason);
  else signal.addEventListener("abort", () => relay.abort(signal.reason), { once: true });
  return relay.signal;
}

function createForceStaticNextRequest(
  input: Request,
  nextConfig: ReturnType<typeof buildNextConfig>,
  signal: AbortSignal | undefined,
): NextRequest {
  // Rebuild from standard fields instead of a Request object so Workers does
  // not copy the inbound request's internal cf slot onto the branded target.
  // The clean URL and empty headers make the target itself policy-safe for
  // user wrappers that must run with a branded receiver. Body APIs are stubbed,
  // so the body is intentionally omitted.
  const read = <T>(key: PropertyKey): T => {
    const descriptor = BUILT_IN_REQUEST_PROPERTY_MAP.get(key)?.descriptor;
    if (descriptor?.get) return descriptor.get.call(input) as T;
    return Reflect.get(input, key, input) as T;
  };
  return new NextRequest(cleanStaticUrl(read<string>("url")), {
    method: read<string>("method"),
    headers: new Headers(),
    cache: read<RequestCache>("cache"),
    credentials: read<RequestCredentials>("credentials"),
    integrity: read<string>("integrity"),
    keepalive: read<boolean>("keepalive"),
    mode: read<RequestMode>("mode"),
    redirect: read<RequestRedirect>("redirect"),
    referrer: read<string>("referrer"),
    referrerPolicy: read<ReferrerPolicy>("referrerPolicy"),
    signal: signal ?? read<AbortSignal>("signal"),
    nextConfig: nextConfig ?? undefined,
  });
}

function cleanStaticUrl(url: string): string {
  const cleanUrl = new URL(url);
  cleanUrl.protocol = "http:";
  cleanUrl.host = "localhost:3000";
  cleanUrl.username = "";
  cleanUrl.password = "";
  cleanUrl.search = "";
  cleanUrl.hash = "";
  return cleanUrl.href;
}

function readEmptyBodyAsArrayBuffer(): Promise<ArrayBuffer> {
  return new Response(null).arrayBuffer();
}

function readEmptyBodyAsBlob(): Promise<Blob> {
  return new Response(null).blob();
}

function readEmptyBodyAsBytes(): Promise<Uint8Array> {
  return new Response(null).bytes();
}

// Empty JSON/form-data parses reject naturally; that keeps force-static body
// stubs aligned with a bodyless request instead of inventing synthetic data.
function readEmptyBodyAsFormData(): Promise<FormData> {
  return new Response(null).formData();
}

function readEmptyBodyAsJson(): Promise<unknown> {
  return new Response(null).json();
}

function readEmptyBodyAsText(): Promise<string> {
  return new Response(null).text();
}

export function createTrackedAppRouteRequest(
  request: Request,
  options: TrackedAppRouteRequestOptions = {},
): TrackedAppRouteRequest {
  let didAccessDynamicRequest = false;
  const requestMode = options.requestMode ?? "auto";
  const nextConfig = buildNextConfig(options);

  const markDynamicAccess = (
    access: AppRouteDynamicRequestAccess,
    trackedByNext: boolean,
  ): void => {
    // A cached function's key does not cover the request it closes over, so
    // the reads Next.js's trackDynamic() tracks are rejected inside
    // unstable_cache() and "use cache" like cookies()/headers() are, and
    // also inside "use cache: private", which may read cookies()/headers().
    // Next.js hands `force-dynamic` handlers the unproxied request, so that
    // mode never rejects them. Ported from
    // packages/next/src/server/route-modules/app-route/module.ts.
    if (trackedByNext && requestMode !== "force-dynamic") {
      throwIfInsideCacheScope(access, { rejectInPrivateUseCache: true });
    }
    didAccessDynamicRequest = true;
    options.onDynamicAccess?.(access);
    // Static generation without Cache Components (the build's prerender, or
    // an ISR regeneration) stops at the first read Next.js tracks, with a
    // DynamicServerError the handler may catch. The route is dynamic either
    // way. Ported from Next.js 16.4.6:
    // packages/next/src/server/route-modules/app-route/module.ts
    // (trackDynamic, `prerender-legacy`).
    if (
      trackedByNext &&
      requestMode === "auto" &&
      workUnitAsyncStorage.getStore()?.type === "prerender-legacy"
    ) {
      throw new DynamicServerError(
        `Route ${options.routePattern ?? "unknown route"} couldn't be rendered statically because it used \`${access}\`. See more info here: https://nextjs.org/docs/messages/dynamic-server-error`,
      );
    }
  };

  // The reads Next.js tracks in proxyNextRequest() and rejects for
  // `dynamic = "error"` in packages/next/src/server/route-modules/app-route/module.ts.
  const isNextDynamicNextUrlProperty = (prop: PropertyKey): boolean => {
    switch (prop) {
      case "search":
      case "searchParams":
      case "url":
      case "href":
      case "toJSON":
      case "toString":
      case "origin":
        return true;
      default:
        return false;
    }
  };

  const hasI18nDomains = (options.i18n?.domains?.length ?? 0) > 0;
  const isHostDerivedNextUrlProperty = (prop: PropertyKey): boolean => {
    switch (prop) {
      case "protocol":
      case "username":
      case "password":
      case "host":
      case "hostname":
      case "port":
        return true;
      case "locale":
      case "defaultLocale":
      case "domainLocale":
        return hasI18nDomains;
      default:
        return false;
    }
  };

  // Mirror the dynamic request reads that Next.js tracks inside
  // packages/next/src/server/route-modules/app-route/module.ts
  // via proxyNextRequest(), plus the host-derived parts described above, but
  // keep the logic in a normal typed module.
  const wrapNextUrl = (nextUrl: NextURL): NextURL => {
    const nextUrlHandler: ProxyHandler<NextURL> = {
      get(target, prop): unknown {
        if (isNextDynamicNextUrlProperty(prop) || isHostDerivedNextUrlProperty(prop)) {
          markDynamicAccess(
            `nextUrl.${String(prop)}` as NextUrlDynamicAccess,
            isNextDynamicNextUrlProperty(prop),
          );
          return bindMethodIfNeeded(Reflect.get(target, prop, target), target);
        }
        if (prop === "clone") return () => wrapNextUrl(target.clone());
        return bindMethodIfNeeded(Reflect.get(target, prop, target), target);
      },
    };

    return new Proxy(nextUrl, nextUrlHandler);
  };

  const wrapForceStaticNextUrl = (nextUrl: NextURL): NextURL => {
    const emptySearchParams = new URLSearchParams();
    const staticHref = cleanStaticUrl(nextUrl.href);
    const nextUrlHandler: ProxyHandler<NextURL> = {
      get(target, prop): unknown {
        switch (prop) {
          case "search":
            return "";
          case "searchParams":
            return emptySearchParams;
          case "href":
            return staticHref;
          case "url":
            return undefined;
          case "toJSON":
          case "toString":
            return () => staticHref;
          case "clone":
            return () => wrapForceStaticNextUrl(target.clone());
          default:
            return bindMethodIfNeeded(Reflect.get(target, prop, target), target);
        }
      },
    };

    return new Proxy(nextUrl, nextUrlHandler);
  };

  const throwStaticGenerationError = (expression: string): never => {
    throw new Error(
      options.staticGenerationErrorMessage?.(expression) ??
        `Route handler with \`dynamic = "error"\` used ${expression}.`,
    );
  };

  const wrapRequireStaticNextUrl = (nextUrl: NextURL): NextURL => {
    let staticNextUrl: NextURL | null = null;
    const nextUrlHandler: ProxyHandler<NextURL> = {
      get(target, prop): unknown {
        if (isNextDynamicNextUrlProperty(prop)) {
          return throwStaticGenerationError(`nextUrl.${String(prop)}`);
        }
        if (isHostDerivedNextUrlProperty(prop)) {
          // Next.js allows these reads and stores its localhost:3000 build
          // values, so answer from the same static URL instead of the
          // visitor's host.
          if (staticNextUrl === null) {
            staticNextUrl = target.clone();
            staticNextUrl.href = cleanStaticUrl(target.href);
          }
          return Reflect.get(staticNextUrl, prop, staticNextUrl);
        }
        if (prop === "clone") return () => wrapRequireStaticNextUrl(target.clone());
        return bindMethodIfNeeded(Reflect.get(target, prop, target), target);
      },
    };

    return new Proxy(nextUrl, nextUrlHandler);
  };

  const wrapRequest = (rawInput: Request): NextRequest => {
    // App Router route handlers only run for in-basePath requests — the
    // routing layer strips the basePath prefix before invoking them. Re-add
    // the configured prefix so the NextRequest mirrors the original URL
    // Next.js hands to route handlers: request.url keeps the prefix while
    // NextURL strips it back during construction, so nextUrl.pathname stays
    // basePath-free and nextUrl.basePath reports the configured value.
    let input = rawInput;
    if (options.basePath) {
      const inputUrl = new URL(rawInput.url);
      const prefixedPathname = addBasePathToPathname(inputUrl.pathname, options.basePath);
      if (prefixedPathname !== inputUrl.pathname) {
        inputUrl.pathname = prefixedPathname;
        // Transfer the body instead of cloning: `rawInput` is replaced here and
        // its body is never read again, so a tee would just leave an unread
        // branch buffering the whole request in memory.
        input = cloneRequestWithUrl(rawInput, inputUrl.toString());
      }
    }
    const requestHeaders = options.middlewareHeaders
      ? buildRequestHeadersFromMiddlewareResponse(input.headers, options.middlewareHeaders)
      : null;
    const requestWithOverrides = requestHeaders
      ? cloneRequestWithHeaders(input, requestHeaders)
      : input;
    const sourceCfDescriptor = Reflect.getOwnPropertyDescriptor(requestWithOverrides, "cf");
    const sourceCfAccessor = sourceCfDescriptor?.get;
    const sourceCfMetadata = sourceCfAccessor
      ? undefined
      : Reflect.get(requestWithOverrides, "cf", requestWithOverrides);
    const signal = options.signal ? followHostSignal(options.signal) : undefined;
    const nextRequest =
      requestMode === "force-static"
        ? createForceStaticNextRequest(requestWithOverrides, nextConfig, signal)
        : requestWithOverrides instanceof NextRequest &&
            sourceCfDescriptor?.configurable !== false &&
            !signal
          ? requestWithOverrides
          : new NextRequest(requestWithOverrides, {
              nextConfig: nextConfig ?? undefined,
              signal,
            });
    if (options.signal) retainWhileSignalLives(options.signal, nextRequest);
    const rawCfMetadata = sourceCfAccessor
      ? undefined
      : sourceCfMetadata === undefined
        ? Reflect.get(nextRequest, "cf", nextRequest)
        : sourceCfMetadata;
    const hasCfMetadata = sourceCfAccessor !== undefined || rawCfMetadata !== undefined;
    if (requestMode === "force-dynamic") {
      // Next.js hands a `force-dynamic` handler the NextRequest itself, not
      // proxyNextRequest(): nothing is tracked, since the route never caches.
      // Ported from packages/next/src/server/route-modules/app-route/module.ts.
      if (
        hasCfMetadata &&
        Reflect.get(nextRequest, "cf", nextRequest) === undefined &&
        Reflect.getOwnPropertyDescriptor(nextRequest, "cf")?.configurable !== false
      ) {
        // Keep the Workers metadata a rebuilt NextRequest would drop.
        Object.defineProperty(nextRequest, "cf", {
          configurable: true,
          enumerable: sourceCfDescriptor?.enumerable ?? false,
          ...(sourceCfAccessor
            ? { get: () => Reflect.apply(sourceCfAccessor, requestWithOverrides, []) }
            : { value: rawCfMetadata, writable: false }),
        });
      }
      return nextRequest;
    }
    const originalCfDescriptor =
      sourceCfDescriptor ?? Reflect.getOwnPropertyDescriptor(nextRequest, "cf");
    const accessCf = <T>(read: () => T, forceStaticValue: T): T => {
      if (requestMode === "force-static") return forceStaticValue;
      if (requestMode === "error") return throwStaticGenerationError("request.cf");
      markDynamicAccess("request.cf", false);
      return read();
    };
    const controlledCfGetter = (): unknown =>
      accessCf(
        sourceCfAccessor
          ? () => Reflect.apply(sourceCfAccessor, requestWithOverrides, [])
          : () => rawCfMetadata,
        undefined,
      );
    // Keep request-specific Workers metadata behind one target-owned policy
    // boundary. Request methods stay bound to this branded target, so indirect
    // reads from branded Web APIs still reach the controlled accessor.
    if (hasCfMetadata) {
      if (requestMode === "force-static") {
        // Keep target-bound branded wrappers from reaching the underlying
        // Workers value. Reflection traps hide this configurable accessor.
        Object.defineProperty(nextRequest, "cf", {
          configurable: true,
          enumerable: originalCfDescriptor?.enumerable ?? false,
          get: controlledCfGetter,
        });
      } else if (originalCfDescriptor?.configurable !== false) {
        Object.defineProperty(nextRequest, "cf", {
          configurable: true,
          enumerable: originalCfDescriptor?.enumerable ?? false,
          get: controlledCfGetter,
        });
      }
    }
    const cloneTrackedRequest = (): NextRequest => {
      const cloned = nextRequest.clone();
      if (hasCfMetadata) {
        Object.defineProperty(
          cloned,
          "cf",
          sourceCfDescriptor ?? {
            value: rawCfMetadata,
            enumerable: originalCfDescriptor?.enumerable ?? false,
            configurable: true,
          },
        );
      }
      return wrapRequest(cloned);
    };
    let proxiedNextUrl: NextURL | null = null;
    let forceStaticNextUrl: NextURL | null = null;
    let requireStaticNextUrl: NextURL | null = null;
    let forceStaticHeaders: Headers | null = null;
    let forceStaticCookies: RequestCookies | null = null;
    let proxiedRequest: NextRequest;
    const builtInProperties = new Map<PropertyKey, PropertyDescriptor>();
    const shadowedBuiltInProperties = new Set<PropertyKey>();
    for (const property of BUILT_IN_REQUEST_PROPERTIES) {
      const descriptor = getResolvedPropertyDescriptor(nextRequest, property.key);
      const isBuiltIn = property.instanceOnly
        ? Reflect.getOwnPropertyDescriptor(nextRequest, property.key) !== undefined
        : descriptor !== undefined &&
          hasSamePropertyImplementation(descriptor, property.descriptor);
      if (descriptor !== undefined && isBuiltIn) {
        builtInProperties.set(property.key, descriptor);
      } else if (descriptor !== undefined) {
        shadowedBuiltInProperties.add(property.key);
      }
    }

    const getTrackedRequestProperty = (
      target: NextRequest,
      prop: PropertyKey,
      receiver: object,
    ): unknown => {
      const originalProperty = builtInProperties.get(prop);
      const currentProperty = getResolvedPropertyDescriptor(target, prop);
      const isShadowedBuiltIn =
        shadowedBuiltInProperties.has(prop) ||
        (originalProperty !== undefined &&
          currentProperty !== undefined &&
          !hasSamePropertyImplementation(currentProperty, originalProperty));
      if (!isShadowedBuiltIn) {
        return getRequestProperty(target, prop, receiver, builtInProperties);
      }

      // User wrappers around branded Request APIs still need the real target,
      // but accessing a wrapper is conservatively request-specific because its
      // implementation can inspect cf without crossing the outer proxy again.
      accessCf(() => undefined, undefined);
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return Object.is(value, target) ? receiver : value;
      return (...args: unknown[]) => {
        const result = Reflect.apply(value, target, args);
        return Object.is(result, target) ? receiver : result;
      };
    };

    const requestHandler: ProxyHandler<NextRequest> = {
      get(target, prop, receiver): unknown {
        if (prop === "cf") {
          const descriptor = Reflect.getOwnPropertyDescriptor(target, prop);
          return descriptor?.get === controlledCfGetter
            ? Reflect.get(target, prop, target)
            : accessCf(() => Reflect.get(target, prop, receiver), undefined);
        }
        if (requestMode === "force-static") {
          switch (prop) {
            case "nextUrl":
              forceStaticNextUrl ??= wrapForceStaticNextUrl(target.nextUrl);
              return forceStaticNextUrl;
            case "headers":
              forceStaticHeaders ??= sealRequestHeaders(new Headers());
              return forceStaticHeaders;
            case "cookies":
              forceStaticCookies ??= sealRequestCookies(new RequestCookies(new Headers()));
              return forceStaticCookies;
            case "url":
              return cleanStaticUrl(target.nextUrl.href);
            case "ip":
            case "geo":
              return undefined;
            case "body":
              return null;
            case "arrayBuffer":
              return readEmptyBodyAsArrayBuffer;
            case "blob":
              return readEmptyBodyAsBlob;
            case "bytes":
              return readEmptyBodyAsBytes;
            case "formData":
              return readEmptyBodyAsFormData;
            case "json":
              return readEmptyBodyAsJson;
            case "text":
              return readEmptyBodyAsText;
            case "clone":
              return cloneTrackedRequest;
            default:
              return getTrackedRequestProperty(target, prop, receiver);
          }
        }

        if (requestMode === "error") {
          switch (prop) {
            case "nextUrl":
              requireStaticNextUrl ??= wrapRequireStaticNextUrl(target.nextUrl);
              return requireStaticNextUrl;
            case "headers":
            case "cookies":
            case "url":
            // Deliberate vinext divergence from Next.js: ip/geo are exposed
            // on NextRequest for Cloudflare compatibility, so require-static
            // treats them as dynamic request APIs instead of falling through.
            case "ip":
            case "geo":
            case "body":
            case "blob":
            case "bytes":
            case "json":
            case "text":
            case "arrayBuffer":
            case "formData":
              return throwStaticGenerationError(`request.${String(prop)}`);
            case "clone":
              return cloneTrackedRequest;
            default:
              return getTrackedRequestProperty(target, prop, receiver);
          }
        }

        switch (prop) {
          case "nextUrl":
            proxiedNextUrl ??= wrapNextUrl(target.nextUrl);
            return proxiedNextUrl;
          case "headers":
          case "cookies":
          case "url":
          case "body":
          case "blob":
          case "json":
          case "text":
          case "arrayBuffer":
          case "formData":
            markDynamicAccess(`request.${String(prop)}` as RequestDynamicAccess, true);
            return bindMethodIfNeeded(Reflect.get(target, prop, target), target);
          // Next.js's proxyNextRequest() does not track these (ip/geo are
          // vinext-only), so reading them inside a cached function stays allowed.
          case "ip":
          case "geo":
          case "bytes":
            markDynamicAccess(`request.${String(prop)}` as RequestDynamicAccess, false);
            return bindMethodIfNeeded(Reflect.get(target, prop, target), target);
          case "clone":
            return cloneTrackedRequest;
          default:
            return getTrackedRequestProperty(target, prop, receiver);
        }
      },
      defineProperty(target, prop, descriptor) {
        if (prop === "cf" && requestMode === "force-static") return false;
        const currentDescriptor = Reflect.getOwnPropertyDescriptor(target, prop);
        if (prop === "cf" && currentDescriptor?.get === controlledCfGetter) {
          accessCf(() => undefined, undefined);
          Object.defineProperty(target, "cf", {
            configurable: true,
            enumerable: currentDescriptor.enumerable,
            value: rawCfMetadata,
            writable: false,
          });
        }
        return Reflect.defineProperty(target, prop, descriptor);
      },
      getOwnPropertyDescriptor(target, prop) {
        if (prop !== "cf") return Reflect.getOwnPropertyDescriptor(target, prop);
        const descriptor = Reflect.getOwnPropertyDescriptor(target, prop);
        if (requestMode === "force-static" && descriptor?.configurable === false) {
          return descriptor;
        }
        return accessCf(
          () =>
            descriptor?.get === controlledCfGetter && descriptor.configurable
              ? {
                  configurable: true,
                  enumerable: descriptor.enumerable,
                  value: rawCfMetadata,
                  writable: false,
                }
              : descriptor,
          undefined,
        );
      },
      has(target, prop) {
        if (prop !== "cf") return Reflect.has(target, prop);
        const hasCf = Reflect.has(target, prop);
        const ownDescriptor = Reflect.getOwnPropertyDescriptor(target, prop);
        if (
          requestMode === "force-static" &&
          ownDescriptor !== undefined &&
          (ownDescriptor.configurable === false || !Reflect.isExtensible(target))
        ) {
          return true;
        }
        return accessCf(() => hasCf, false);
      },
      ownKeys(target) {
        const keys = Reflect.ownKeys(target);
        if (
          requestMode === "force-static" &&
          (!Reflect.isExtensible(target) ||
            Reflect.getOwnPropertyDescriptor(target, "cf")?.configurable === false)
        ) {
          return keys;
        }
        return accessCf(
          () => keys,
          keys.filter((key) => key !== "cf"),
        );
      },
      preventExtensions(target) {
        const descriptor = Reflect.getOwnPropertyDescriptor(target, "cf");
        if (descriptor?.get === controlledCfGetter) {
          if (requestMode === "force-static") {
            if (!Reflect.deleteProperty(target, "cf")) return false;
          } else {
            accessCf(() => undefined, undefined);
            Object.defineProperty(target, "cf", {
              configurable: true,
              enumerable: descriptor.enumerable,
              value: rawCfMetadata,
              writable: false,
            });
          }
        }
        return Reflect.preventExtensions(target);
      },
    };

    proxiedRequest = new Proxy(nextRequest, requestHandler);
    return proxiedRequest;
  };

  return {
    request: wrapRequest(request),
    didAccessDynamicRequest() {
      return didAccessDynamicRequest;
    },
  };
}
