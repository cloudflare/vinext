import type { NextI18nConfig } from "../config/next-config.js";
import {
  NextRequest,
  RequestCookies,
  sealRequestCookies,
  sealRequestHeaders,
  type NextURL,
} from "vinext/shims/server";
import { throwIfInsideCacheScope } from "vinext/shims/internal/headers-state";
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
  /** Host signal for the client connection (UnifiedRequestContext.requestSignal). */
  signal?: AbortSignal;
  staticGenerationErrorMessage?: (expression?: string) => string;
};

type TrackedAppRouteRequest = {
  request: NextRequest;
  didAccessDynamicRequest(): boolean;
};

// The request reads tracked as dynamic in "auto" mode, and whether Next.js's
// proxyNextRequest() tracks them too (ip/geo are vinext-only, and Next.js does
// not track bytes). nextUrl and clone are wrapped separately.
type TrackedRequestRead<T> = T extends `request.${infer K}` ? Exclude<K, "cf"> : never;
const TRACKED_REQUEST_READS = new Map<TrackedRequestRead<RequestDynamicAccess>, boolean>([
  ["headers", true],
  ["cookies", true],
  ["url", true],
  ["body", true],
  ["blob", true],
  ["json", true],
  ["text", true],
  ["arrayBuffer", true],
  ["formData", true],
  ["ip", false],
  ["geo", false],
  ["bytes", false],
]);

const NODE_INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");

// `cf` stays where NextRequest puts it: Workers metadata is the request's own
// property, which the runtime replaces with an own accessor that applies the
// request's policy. The prototype's `cf` getter only serves requests without
// it, so that reading an absent `cf` follows the same policy.
const INTERCEPTED_REQUEST_KEYS: readonly PropertyKey[] = [
  "nextUrl",
  "clone",
  "cf",
  NODE_INSPECT_CUSTOM,
  ...TRACKED_REQUEST_READS.keys(),
];

/** Decides what an intercepted property reads as, given its original value. */
type RequestReadInterceptor = (key: PropertyKey, readOriginal: () => unknown) => unknown;

const requestReadInterceptors = new WeakMap<object, RequestReadInterceptor>();
// A tracked request's own property holding the request itself, so a read
// through a Proxy around the request, or through an object inheriting from it,
// finds the request. Ported from vercel/next.js#101334 (requestStateSymbol).
const TRACKED_REQUEST = Symbol("vinext.trackedAppRouteRequest");

/**
 * The tracked request a read reaches the intercepting prototype through: the
 * request itself, a Proxy around it, or an object inheriting from it. They
 * read the request through its policy, with the request as the receiver of
 * its getters, as through the Proxy the handler used to get.
 */
function getTrackedRequest(receiver: object): object | undefined {
  const request: unknown = Reflect.get(receiver, TRACKED_REQUEST);
  return typeof request === "object" && request !== null && requestReadInterceptors.has(request)
    ? request
    : undefined;
}

// What an assignment to an intercepted key does on a plain request: there is
// no such key, it is an accessor without a setter or a non-writable value
// (the assignment fails), or it can be assigned (a setter runs, or an own data
// property is added).
type InterceptedKeyShape = "absent" | "read-only" | "assignable";

function getInterceptedKeyShape(descriptor: PropertyDescriptor | undefined): InterceptedKeyShape {
  if (descriptor === undefined) return "absent";
  const isReadOnly =
    "value" in descriptor || "writable" in descriptor
      ? descriptor.writable !== true
      : descriptor.set === undefined;
  return isReadOnly ? "read-only" : "assignable";
}

type InterceptingPrototype = {
  prototype: object;
  // The shape of each intercepted key on `base` when the prototype was made.
  keyShapes: ReadonlyMap<PropertyKey, InterceptedKeyShape>;
};

const interceptingPrototypes = new WeakMap<object, InterceptingPrototype>();
const interceptingPrototypeBases = new WeakMap<object, object>();

/**
 * Returns a prototype between a request and its prototype whose intercepted
 * properties are getters that ask the request's interceptor, so the route
 * handler gets the request itself rather than a Proxy. A request without an
 * interceptor reads the properties of the base. Ported from the approach of
 * vercel/next.js#101334 (getInterceptedRequestClass).
 */
function getInterceptingRequestPrototype(requestPrototype: object): object {
  const base = interceptingPrototypeBases.get(requestPrototype) ?? requestPrototype;
  const cached = interceptingPrototypes.get(base);
  // A reader the runtime lacked (Node 22.0's Request has no bytes()) and a
  // polyfill has added since gets a getter from a new prototype, and a reader
  // removed since gets none. So does a property whose setter was added or
  // removed since, so that an assignment does what it does on a plain request.
  if (
    cached !== undefined &&
    [...cached.keyShapes].every(
      ([key, shape]) => getInterceptedKeyShape(getResolvedPropertyDescriptor(base, key)) === shape,
    )
  ) {
    return cached.prototype;
  }
  const created = createInterceptingRequestPrototype(base);
  interceptingPrototypes.set(base, created);
  return created.prototype;
}

function createInterceptingRequestPrototype(base: object): InterceptingPrototype {
  const prototype = Object.create(base) as object;
  const keyShapes = new Map<PropertyKey, InterceptedKeyShape>();
  for (const key of INTERCEPTED_REQUEST_KEYS) {
    const descriptor = getResolvedPropertyDescriptor(base, key);
    const shape = getInterceptedKeyShape(descriptor);
    keyShapes.set(key, shape);
    // A reader the runtime lacks stays absent, as on a plain request, so
    // `"bytes" in request` still detects it.
    if (shape === "absent" && key !== "cf") continue;
    Object.defineProperty(prototype, key, {
      configurable: true,
      enumerable: descriptor?.enumerable ?? false,
      get(this: object): unknown {
        // Native getters need the branded request, not a Proxy around it or
        // an object inheriting from it. Methods are bound to it already.
        const request = getTrackedRequest(this);
        const self = request ?? this;
        const readOriginal = (): unknown => {
          const current = getResolvedPropertyDescriptor(base, key);
          return current?.get ? current.get.call(self) : current?.value;
        };
        const intercept = request && requestReadInterceptors.get(request);
        return intercept ? intercept(key, readOriginal) : readOriginal();
      },
      // An assignment does what it does on a plain request: it fails for a
      // getter without a setter, runs a setter with the request as receiver,
      // and adds an own property for a method (or a cf the base doesn't
      // have). Ported from vercel/next.js#101334.
      set:
        shape === "read-only"
          ? undefined
          : function (this: object, value: unknown): void {
              if (!Reflect.set(base, key, value, this)) {
                throw new TypeError(`Cannot assign to read only property '${String(key)}'`);
              }
            },
    });
  }
  interceptingPrototypeBases.set(prototype, base);
  return { prototype, keyShapes };
}

function bindMethodIfNeeded<T>(value: T, target: object): T {
  return typeof value === "function" ? (value.bind(target) as T) : value;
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

/**
 * Whether a request can take the intercepting prototype: it is extensible,
 * none of the intercepted properties is its own (which would shadow the
 * prototype's getters), and its own cf, if any, is configurable, so the policy
 * getter can replace it.
 */
function canInterceptRequestReads(request: Request): boolean {
  return (
    Reflect.isExtensible(request) &&
    Reflect.getOwnPropertyDescriptor(request, "cf")?.configurable !== false &&
    !INTERCEPTED_REQUEST_KEYS.some((key) => key !== "cf" && Object.hasOwn(request, key))
  );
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
    // unstable_cache() and "use cache" like cookies()/headers() are. Next.js
    // hands `force-dynamic` handlers the unproxied request, so that mode
    // never rejects them. Ported from
    // packages/next/src/server/route-modules/app-route/module.ts.
    if (trackedByNext && requestMode !== "force-dynamic") throwIfInsideCacheScope(access);
    didAccessDynamicRequest = true;
    options.onDynamicAccess?.(access);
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

  /**
   * Hands the route handler's reads of `request` to `readIntercepted` through
   * an intercepting prototype (see getInterceptingRequestPrototype). A `cf`
   * the request doesn't have (any longer) is read by `readCf` from the
   * request's prototype chain, as on a plain request, and reads made while a
   * getter or method of the request itself runs get the original value.
   * The request must be able to take it (see canInterceptRequestReads).
   */
  const interceptRequestReads = (
    request: NextRequest,
    isOwnRead: () => boolean,
    runOwn: <T>(read: () => T) => T,
    readCf: (readOriginal: () => unknown) => unknown,
    readIntercepted: (
      key: PropertyKey,
      readOriginal: () => unknown,
      bindOwn: (value: unknown) => unknown,
    ) => unknown,
  ): void => {
    const bindOwn = (value: unknown): unknown => {
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => runOwn(() => Reflect.apply(value, request, args));
    };
    requestReadInterceptors.set(request, (key, readOriginal) => {
      // NextRequest's ip/geo reading cf counted as a cf read before, too.
      if (key === "cf") return readCf(readOriginal);
      if (isOwnRead()) return readOriginal();
      // Node's console.log() unwraps a Proxy, so logging the request did not
      // count as reading it. Keep it that way for the getters it calls.
      if (key === NODE_INSPECT_CUSTOM) return bindOwn(readOriginal());
      return readIntercepted(key, readOriginal, bindOwn);
    });
    Object.defineProperty(request, TRACKED_REQUEST, { value: request });
    Object.setPrototypeOf(
      request,
      getInterceptingRequestPrototype(Reflect.getPrototypeOf(request)!),
    );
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
    // A tracked request must take the intercepting prototype: be extensible,
    // have none of the intercepted properties as its own, and have an own cf
    // the policy getter can replace. A NextRequest input that can't is
    // rebuilt. NextRequest copies an own cf descriptor as it is, so a
    // non-configurable one is left behind through a plain Request copy.
    // force-dynamic tracks nothing, so its request keeps its cf as it is.
    const isTracked = requestMode !== "force-dynamic";
    const nextRequest =
      requestMode === "force-static"
        ? createForceStaticNextRequest(requestWithOverrides, nextConfig, signal)
        : requestWithOverrides instanceof NextRequest &&
            !signal &&
            (!isTracked || canInterceptRequestReads(requestWithOverrides))
          ? requestWithOverrides
          : new NextRequest(
              isTracked && sourceCfDescriptor?.configurable === false
                ? new Request(requestWithOverrides)
                : requestWithOverrides,
              { nextConfig: nextConfig ?? undefined, signal },
            );
    if (options.signal) retainWhileSignalLives(options.signal, nextRequest);
    // Next.js hands `force-dynamic` handlers the request unchanged, and the
    // route is never cached, so there is nothing to track, cf included.
    if (requestMode === "force-dynamic") return nextRequest;
    let rawCfMetadata = sourceCfAccessor
      ? undefined
      : sourceCfMetadata === undefined
        ? Reflect.get(nextRequest, "cf", nextRequest)
        : sourceCfMetadata;
    const hasCfMetadata = sourceCfAccessor !== undefined || rawCfMetadata !== undefined;
    const originalCfDescriptor =
      sourceCfDescriptor ?? Reflect.getOwnPropertyDescriptor(nextRequest, "cf");
    const sourceCfSetter =
      sourceCfDescriptor && !("value" in sourceCfDescriptor) ? sourceCfDescriptor.set : undefined;
    // An assignment to cf does what it does on a plain request: it runs the
    // source's setter with the receiver as `this`, replaces a writable value
    // (unless the request is frozen), adds an own property to an object
    // inheriting from the request, and fails for a read-only value or a
    // getter without a setter. Reads of the request's cf still go through the
    // policy.
    const writableCfHolder: { cf: unknown } = { cf: undefined };
    const controlledCfSetter = sourceCfSetter
      ? function (this: unknown, value: unknown): void {
          Reflect.apply(sourceCfSetter, this, [value]);
        }
      : originalCfDescriptor?.writable
        ? function (this: unknown, value: unknown): void {
            // Freezing a plain request makes its cf read-only, for the
            // request and for objects inheriting from it.
            if (Object.isFrozen(nextRequest)) {
              throw new TypeError("Cannot assign to read only property 'cf'");
            }
            // The request itself replaces the value.
            if (this === nextRequest) {
              rawCfMetadata = value;
              return;
            }
            // A receiver whose own cf is the request's is a Proxy around the
            // request. An ordinary assignment asks it for its own cf, then
            // defines the value on it, so its defineProperty trap decides
            // whether the value is replaced. The definition itself changes
            // nothing, so the value stays behind the policy.
            if (
              typeof this === "object" &&
              this !== null &&
              Reflect.getOwnPropertyDescriptor(this, "cf")?.get === controlledCfGetter
            ) {
              if (!Reflect.defineProperty(this, "cf", {})) {
                throw new TypeError("Cannot redefine property: cf");
              }
              rawCfMetadata = value;
              return;
            }
            // A data property on the prototype chain: the receiver gets an
            // own property, as an ordinary assignment gives it.
            if (!Reflect.set(writableCfHolder, "cf", value, this)) {
              throw new TypeError("Cannot assign to read only property 'cf'");
            }
          }
        : undefined;
    // An own cf without metadata (`cf: undefined`) would still shadow the
    // intercepting prototype's cf getter, so it gets the policy getter too.
    const controlsOwnCf =
      hasCfMetadata || Reflect.getOwnPropertyDescriptor(nextRequest, "cf") !== undefined;
    const accessCf = <T>(read: () => T, forceStaticValue: T): T => {
      if (requestMode === "force-static") return forceStaticValue;
      if (requestMode === "error") return throwStaticGenerationError("request.cf");
      markDynamicAccess("request.cf", false);
      return read();
    };
    // A source accessor runs with the receiver as `this`, as it does on the
    // NextRequest it is copied to.
    const controlledCfGetter = function (this: unknown): unknown {
      return accessCf(
        sourceCfAccessor ? () => Reflect.apply(sourceCfAccessor, this, []) : () => rawCfMetadata,
        undefined,
      );
    };
    // Keep request-specific Workers metadata behind one target-owned policy
    // boundary. Request methods stay bound to this branded target, so indirect
    // reads from branded Web APIs still reach the controlled accessor.
    if (controlsOwnCf) {
      Object.defineProperty(nextRequest, "cf", {
        configurable: true,
        enumerable: originalCfDescriptor?.enumerable ?? false,
        get: controlledCfGetter,
        set: controlledCfSetter,
      });
    }
    // While a getter or method of the request itself runs (NextRequest's `ip`
    // reads `this.headers`), its own reads of tracked properties are not
    // route handler reads, so they skip tracking, as they did when they ran on
    // the unproxied target.
    let ownReadDepth = 0;
    const runOwn = <T>(read: () => T): T => {
      ownReadDepth += 1;
      try {
        return read();
      } finally {
        ownReadDepth -= 1;
      }
    };
    const cloneTrackedRequest = (): NextRequest => {
      const cloned = runOwn(() => nextRequest.clone());
      // The clone gets the request's current cf: none once the handler
      // deleted it, the handler's own once it redefined it, and otherwise the
      // source's, with the current value of a data cf.
      const currentCfDescriptor = Reflect.getOwnPropertyDescriptor(nextRequest, "cf");
      // Its enumerability is the request's current one, which the handler may
      // have changed.
      if (currentCfDescriptor?.get === controlledCfGetter) {
        Object.defineProperty(
          cloned,
          "cf",
          sourceCfDescriptor && !("value" in sourceCfDescriptor)
            ? { ...sourceCfDescriptor, enumerable: currentCfDescriptor.enumerable }
            : {
                ...sourceCfDescriptor,
                value: rawCfMetadata,
                enumerable: currentCfDescriptor.enumerable,
                configurable: sourceCfDescriptor?.configurable ?? true,
              },
        );
      }
      const wrapped = wrapRequest(cloned);
      // A cf the handler defined itself is its own data, not request
      // metadata, so the clone keeps it untracked, as the request does.
      if (currentCfDescriptor !== undefined && currentCfDescriptor.get !== controlledCfGetter) {
        Object.defineProperty(wrapped, "cf", currentCfDescriptor);
      }
      return wrapped;
    };

    let proxiedNextUrl: NextURL | null = null;
    let forceStaticNextUrl: NextURL | null = null;
    let requireStaticNextUrl: NextURL | null = null;
    let forceStaticHeaders: Headers | null = null;
    let forceStaticCookies: RequestCookies | null = null;

    // The handler gets the request itself, with getters on an intercepting
    // prototype that track ("auto"), substitute ("force-static") or reject
    // ("error") its reads of request data. A Proxy has none of the internal
    // state of a Request, so `new Request(request, init)` and
    // `fetch(request)`, which fetch-router libraries do, throw for it on Node
    // and turn its URL into "[object Request]" on Workers. Those reads of
    // internal state are not intercepted, as in vercel/next.js#101334. The
    // force-static request is rebuilt without request data, so a copy of it
    // has none either.
    const readIntercepted = (
      key: PropertyKey,
      readOriginal: () => unknown,
      bindOwn: (value: unknown) => unknown,
    ): unknown => {
      if (key === "clone") return cloneTrackedRequest;
      if (requestMode === "force-static") {
        switch (key) {
          case "nextUrl":
            forceStaticNextUrl ??= wrapForceStaticNextUrl(runOwn(readOriginal) as NextURL);
            return forceStaticNextUrl;
          case "headers":
            forceStaticHeaders ??= sealRequestHeaders(new Headers());
            return forceStaticHeaders;
          case "cookies":
            forceStaticCookies ??= sealRequestCookies(new RequestCookies(new Headers()));
            return forceStaticCookies;
          case "url":
            return cleanStaticUrl(runOwn(() => nextRequest.nextUrl.href));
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
        }
      }
      if (requestMode === "error") {
        if (key === "nextUrl") {
          requireStaticNextUrl ??= wrapRequireStaticNextUrl(runOwn(readOriginal) as NextURL);
          return requireStaticNextUrl;
        }
        // Deliberate vinext divergence from Next.js: ip/geo are exposed on
        // NextRequest for Cloudflare compatibility, so require-static treats
        // them as dynamic request APIs too.
        return throwStaticGenerationError(`request.${String(key)}`);
      }
      if (key === "nextUrl") {
        proxiedNextUrl ??= wrapNextUrl(runOwn(readOriginal) as NextURL);
        return proxiedNextUrl;
      }
      const read = key as TrackedRequestRead<RequestDynamicAccess>;
      markDynamicAccess(`request.${read}`, TRACKED_REQUEST_READS.get(read) ?? false);
      return bindOwn(runOwn(readOriginal));
    };
    interceptRequestReads(
      nextRequest,
      () => ownReadDepth > 0,
      runOwn,
      // A request without its own cf, also one whose own cf was deleted,
      // reads cf as a plain request does, through the request's policy.
      (readOriginal) => accessCf(readOriginal, undefined),
      readIntercepted,
    );
    // A NextRequest input rebuilt because it couldn't take the intercepting
    // prototype keeps its integrity level, as the handler would have got the
    // input itself.
    if (
      requestMode !== "force-static" &&
      !signal &&
      nextRequest !== requestWithOverrides &&
      requestWithOverrides instanceof NextRequest &&
      !Reflect.isExtensible(requestWithOverrides)
    ) {
      if (Object.isFrozen(requestWithOverrides)) Object.freeze(nextRequest);
      else if (Object.isSealed(requestWithOverrides)) Object.seal(nextRequest);
      else Object.preventExtensions(nextRequest);
    }
    return nextRequest;
  };

  return {
    request: wrapRequest(request),
    didAccessDynamicRequest() {
      return didAccessDynamicRequest;
    },
  };
}
