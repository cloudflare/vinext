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

// The own properties NextRequest keeps its request data in, and the public
// getter each one backs.
const NEXT_REQUEST_INTERNAL_KEYS = new Map<string, "nextUrl" | "url" | "cookies">([
  ["_nextUrl", "nextUrl"],
  ["_url", "url"],
  ["_cookies", "cookies"],
]);

// `cf` is served from the prototype even for a request without Workers
// metadata. It is never the request's own property, so enumerating the request
// can't tell whether it has `cf`, and every read of it is tracked.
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
// The getter of a tracked request's own `_url` accessor, mapped to the request,
// so a read through a Proxy around the request finds its interceptor.
const internalAccessorRequests = new WeakMap<object, object>();

/**
 * The tracked request a read reaches the intercepting prototype through: the
 * request itself, a Proxy around it, or an object inheriting from it. They
 * read the request through its policy, with the request as the receiver of
 * its getters, as through the Proxy the handler used to get.
 */
function getTrackedRequest(receiver: object): object | undefined {
  let current: object | null = receiver;
  while (current !== null) {
    if (requestReadInterceptors.has(current)) return current;
    const internalGetter = Reflect.getOwnPropertyDescriptor(current, "_url")?.get;
    const request = internalGetter && internalAccessorRequests.get(internalGetter);
    if (request !== undefined) return request;
    current = Reflect.getPrototypeOf(current);
  }
  return undefined;
}

/**
 * How assigning cf behaves on the request as a plain NextRequest, whose own cf
 * the intercepting prototype's getter stands in for: through `base` when it
 * had none, rejected when it was read-only, through its setter, or as a
 * writable own property.
 */
type CfAssignment =
  | { kind: "absent" }
  | { kind: "reject" }
  | { kind: "setter"; set: (value: unknown) => void }
  | { kind: "writable"; enumerable: boolean };

function getCfAssignment(descriptor: PropertyDescriptor | undefined): CfAssignment {
  if (descriptor === undefined) return { kind: "absent" };
  const set = Reflect.get(descriptor, "set") as ((value: unknown) => void) | undefined;
  if (set !== undefined) return { kind: "setter", set };
  if (descriptor.get !== undefined || !descriptor.writable) return { kind: "reject" };
  return { kind: "writable", enumerable: descriptor.enumerable ?? false };
}

type InterceptingPrototype = {
  prototype: object;
  // Whether `base` had each intercepted key when the prototype was made.
  presentKeys: ReadonlyMap<PropertyKey, boolean>;
};
type InterceptingPrototypeCache = {
  byKind: Map<string, InterceptingPrototype>;
  bySetter: WeakMap<object, InterceptingPrototype>;
};

const interceptingPrototypeCaches = new WeakMap<object, InterceptingPrototypeCache>();
const interceptingPrototypeBases = new WeakMap<object, object>();

/**
 * Whether a receiver is a tracked request or a Proxy around one, rather than
 * an object inheriting from one. It asks only for an own property, as an
 * ordinary assignment asks the receiver for its own cf, not for its prototype.
 */
function isTrackedRequestReceiver(receiver: object): boolean {
  if (requestReadInterceptors.has(receiver)) return true;
  const internalGetter = Reflect.getOwnPropertyDescriptor(receiver, "_url")?.get;
  return internalGetter !== undefined && internalAccessorRequests.has(internalGetter);
}

/**
 * Assigns an intercepted property as it would be assigned on a plain request,
 * whatever the receiver: the request, a Proxy around it, or an object that
 * inherits from it.
 */
function setInterceptedProperty(
  base: object,
  cf: CfAssignment,
  key: PropertyKey,
  value: unknown,
  receiver: unknown,
): boolean {
  if (key !== "cf" || cf.kind === "absent") return Reflect.set(base, key, value, receiver);
  if (cf.kind === "reject") return false;
  if (cf.kind === "setter") {
    Reflect.apply(cf.set, receiver, [value]);
    return true;
  }
  if (typeof receiver !== "object" || receiver === null) return false;
  // The request, or a Proxy around it, updates the own cf it had. An object
  // inheriting from the request gets a new own property.
  return Reflect.defineProperty(receiver, "cf", {
    value,
    writable: true,
    enumerable: isTrackedRequestReceiver(receiver) ? cf.enumerable : true,
    configurable: true,
  });
}

/**
 * Returns a prototype between a request and its prototype whose intercepted
 * properties are getters that ask the request's interceptor, so the route
 * handler gets the request itself rather than a Proxy, with no own properties
 * added. A request without an interceptor reads the properties of the base.
 * Ported from the approach of vercel/next.js#101334 (getInterceptedRequestClass).
 */
function getInterceptingRequestPrototype(
  requestPrototype: object,
  cfDescriptor: PropertyDescriptor | undefined,
): object {
  const base = interceptingPrototypeBases.get(requestPrototype) ?? requestPrototype;
  const cf = getCfAssignment(cfDescriptor);
  let cache = interceptingPrototypeCaches.get(base);
  if (cache === undefined) {
    cache = { byKind: new Map(), bySetter: new WeakMap() };
    interceptingPrototypeCaches.set(base, cache);
  }
  const kindKey = cf.kind === "writable" ? `writable:${cf.enumerable}` : cf.kind;
  const cached = cf.kind === "setter" ? cache.bySetter.get(cf.set) : cache.byKind.get(kindKey);
  // A reader the runtime lacked (Node 22.0's Request has no bytes()) and a
  // polyfill has added since gets a getter from a new prototype, and a reader
  // removed since gets none.
  if (
    cached !== undefined &&
    [...cached.presentKeys].every(
      ([key, present]) => (getResolvedPropertyDescriptor(base, key) !== undefined) === present,
    )
  ) {
    return cached.prototype;
  }
  const created = createInterceptingRequestPrototype(base, cf);
  if (cf.kind === "setter") cache.bySetter.set(cf.set, created);
  else cache.byKind.set(kindKey, created);
  return created.prototype;
}

function createInterceptingRequestPrototype(base: object, cf: CfAssignment): InterceptingPrototype {
  const prototype = Object.create(base) as object;
  const presentKeys = new Map<PropertyKey, boolean>();
  for (const key of INTERCEPTED_REQUEST_KEYS) {
    const descriptor = getResolvedPropertyDescriptor(base, key);
    // A reader the runtime lacks stays absent, as on a plain request, so
    // `"bytes" in request` still detects it.
    if (key !== "cf") presentKeys.set(key, descriptor !== undefined);
    if (descriptor === undefined && key !== "cf") continue;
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
      // Every accessor has a setter, even where `base` has none today: the
      // prototype is frozen, and a Proxy whose target has a non-configurable
      // accessor without a setter must not report a set as successful, so
      // `base` redefining a getter-only property as writable later would
      // make the trap below throw. Assignments reach the trap, not this.
      set(this: object, value: unknown): void {
        if (!setInterceptedProperty(base, cf, key, value, this)) {
          throw new TypeError(`Cannot assign to read only property '${String(key)}'`);
        }
      },
    });
  }
  // Every tracked request with this base shares the prototype, so code that
  // redefined one of its getters would bypass the policy of every later
  // request.
  Object.freeze(prototype);
  // An accessor's setter can't report a rejected assignment, so assignments
  // go to `base` as they would on a plain request: a method assigned on the
  // request becomes its own data property, a getter-only property rejects it,
  // and a non-extensible request rejects a new property. Strict assignment
  // then throws, and `Reflect.set` returns false. Reads are not trapped.
  const settingPrototype = new Proxy(prototype, {
    set(_target, key, value, receiver) {
      return setInterceptedProperty(base, cf, key, value, receiver);
    },
  });
  interceptingPrototypeBases.set(settingPrototype, base);
  return { prototype: settingPrototype, presentKeys };
}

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
   * an intercepting prototype (see getInterceptingRequestPrototype). `cf` is
   * always served by `readCf`, and reads made while a getter or method of the
   * request itself runs get the original value. Returns false, changing
   * nothing, when the request can't take it: it is not extensible, an
   * intercepted property is its own and would shadow the prototype's getter,
   * or its own cf or one of NextRequest's internal properties is
   * non-configurable.
   */
  const interceptRequestReads = (
    request: NextRequest,
    isOwnRead: () => boolean,
    runOwn: <T>(read: () => T) => T,
    readCf: () => unknown,
    plainCfDescriptor: PropertyDescriptor | undefined,
    readIntercepted: (
      key: PropertyKey,
      readOriginal: () => unknown,
      bindOwn: (value: unknown) => unknown,
    ) => unknown,
  ): boolean => {
    const prototype = Reflect.getPrototypeOf(request);
    const ownCf = Reflect.getOwnPropertyDescriptor(request, "cf");
    if (
      prototype === null ||
      !Reflect.isExtensible(request) ||
      ownCf?.configurable === false ||
      INTERCEPTED_REQUEST_KEYS.some((key) => key !== "cf" && Object.hasOwn(request, key)) ||
      [...NEXT_REQUEST_INTERNAL_KEYS.keys()].some(
        (key) => Reflect.getOwnPropertyDescriptor(request, key)?.configurable === false,
      )
    ) {
      return false;
    }
    // The prototype's getter serves cf through readCf from now on.
    if (ownCf !== undefined) Reflect.deleteProperty(request, "cf");

    const bindOwn = (value: unknown): unknown => {
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => runOwn(() => Reflect.apply(value, request, args));
    };
    // NextRequest keeps its URL and cookies in own properties (Next.js keeps
    // them under its INTERNALS symbol). Reflecting on the request
    // (Object.keys, getOwnPropertyDescriptors, ...) must not read them past
    // its policy, as it couldn't through the Proxy's traps. They become
    // non-enumerable accessors that hold the value themselves, so a
    // descriptor carries no value, and a read of one is a read of its public
    // getter, also through a Proxy around the request. NextRequest's own
    // getters read them as they are.
    for (const [internalKey, publicKey] of NEXT_REQUEST_INTERNAL_KEYS) {
      const descriptor = Reflect.getOwnPropertyDescriptor(request, internalKey);
      if (descriptor === undefined || !("value" in descriptor)) continue;
      let value: unknown = descriptor.value;
      const readValue = (): unknown => value;
      const get = (): unknown =>
        isOwnRead() ? value : readIntercepted(publicKey, readValue, bindOwn);
      if (internalKey === "_url") internalAccessorRequests.set(get, request);
      Object.defineProperty(request, internalKey, {
        configurable: true,
        enumerable: false,
        get,
        set: (next: unknown) => {
          value = next;
        },
      });
    }
    requestReadInterceptors.set(request, (key, readOriginal) => {
      // NextRequest's ip/geo reading cf counted as a cf read before, too.
      if (key === "cf") return readCf();
      if (isOwnRead()) return readOriginal();
      // Node's console.log() unwraps a Proxy, so logging the request did not
      // count as reading it. Keep it that way for the getters it calls.
      if (key === NODE_INSPECT_CUSTOM) return bindOwn(readOriginal());
      return readIntercepted(key, readOriginal, bindOwn);
    });
    // Assigning cf follows the descriptor the request had as a plain
    // NextRequest, which the prototype's getter now stands in for.
    Object.setPrototypeOf(
      request,
      getInterceptingRequestPrototype(prototype, plainCfDescriptor ?? ownCf),
    );
    return true;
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
      } else if (Reflect.getOwnPropertyDescriptor(nextRequest, "cf")?.configurable !== false) {
        Object.defineProperty(nextRequest, "cf", {
          configurable: true,
          enumerable: originalCfDescriptor?.enumerable ?? false,
          get: controlledCfGetter,
        });
      }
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

    // Next.js hands `force-dynamic` handlers the request unchanged, and the
    // route is never cached, so there is nothing to track.
    if (requestMode === "force-dynamic") return nextRequest;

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
    if (
      interceptRequestReads(
        nextRequest,
        () => ownReadDepth > 0,
        runOwn,
        controlledCfGetter,
        hasCfMetadata ? originalCfDescriptor : undefined,
        readIntercepted,
      )
    ) {
      return nextRequest;
    }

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
