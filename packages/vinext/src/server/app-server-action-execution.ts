import {
  _drainPendingRevalidations,
  getAndClearActionRevalidationKind,
  type ActionRevalidationKind,
} from "vinext/shims/cache-request-state";
import {
  isDraftModeRequest,
  setHeadersContext,
  setRequestRoutePattern,
  type HeadersAccessPhase,
} from "vinext/shims/headers";
import {
  type FetchCacheMode,
  setCurrentFetchCacheMode,
  setCurrentFetchRevalidate,
  setCurrentFetchRoute,
  setCurrentFetchSoftTags,
  setCurrentForceDynamicFetchDefault,
} from "vinext/shims/fetch-cache";
import type { ReactFormState } from "react-dom/client";
import { runOutsideRequestScopes } from "vinext/shims/internal/als-registry";
import {
  createPageRenderScope,
  NOT_FOUND_PAGE_ROUTE,
  runInPageRenderScope,
  type PageRenderScope,
} from "vinext/shims/internal/request-api-phase";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import {
  createRootParamsUsageController,
  runWithRootParamsUsage,
  setRootParams,
} from "vinext/shims/root-params";
import { isExternalUrl } from "../utils/external-url.js";
import { patternToNextRoute } from "../routing/route-pattern.js";
import { addBasePathToPathname, hasBasePath } from "../utils/base-path.js";
import { applyCdnResponseHeaders, SERVER_ACTION_CACHE_CONTROL } from "./cache-control.js";
import {
  ACTION_FORWARDED_HEADER,
  ACTION_REDIRECT_HEADER,
  ACTION_REDIRECT_STATUS_HEADER,
  ACTION_REDIRECT_TYPE_HEADER,
  ACTION_REVALIDATED_HEADER,
  NEXT_ROUTER_STATE_TREE_HEADER,
  RSC_HEADER,
  VINEXT_MOUNTED_LAYOUTS_HEADER,
  VINEXT_MW_CTX_HEADER,
  VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
} from "./headers.js";
import {
  VINEXT_RSC_CONTENT_TYPE,
  VINEXT_RSC_VARY_HEADER,
  applyRscCompatibilityIdHeader,
  createRscRequestUrl,
  stripRscCacheBustingSearchParam,
} from "./app-rsc-cache-busting.js";
import { applyEdgeRuntimeHeader } from "./app-page-response.js";
import {
  resolveAppPageActionRerenderTarget,
  resolveAppPageInterceptionSourceRootParams,
} from "./app-page-request.js";
import { resolveAppPageNavigationParams } from "./app-page-navigation-params.js";
import {
  appPageInterceptRouteName,
  appPageInterceptRoutePattern,
  resolveAppPageInterceptSegmentConfig,
  type AppPageInterceptSegmentConfigOptions,
  type AppPageInterceptSegmentConfigRoute,
} from "./app-page-intercept-segment-config.js";
import { deferUntilStreamConsumed } from "./app-page-stream.js";
import { buildAppPageTags } from "./implicit-tags.js";
import { mergeMiddlewareResponseHeaders } from "./middleware-response-headers.js";
import { getSetCookieName } from "./cookie-utils.js";
import { APP_RSC_RENDER_MODE_NAVIGATION, type AppRscRenderMode } from "./app-rsc-render-mode.js";
import {
  getNextErrorDigest,
  parseNextHttpErrorDigest,
  parseNextRedirectDigest,
} from "./next-error-digest.js";
import {
  attachRequestCfMetadata,
  validateCsrfOrigin,
  validateServerActionPayload,
} from "./request-pipeline.js";
import { readStreamAsTextWithLimit } from "../utils/text-stream.js";
import { buildRequestHeadersFromMiddlewareResponse } from "../utils/middleware-request-headers.js";
import { parseEdgeRequestCookieHeader } from "../utils/parse-cookie.js";
import {
  isPluginRscServerActionId,
  isServerActionNotFoundError,
  mightBeServerActionId,
  respondServerActionNotFound,
  type UnrecognizedServerActionStatus,
} from "./server-action-not-found.js";
import { internalServerErrorResponse, payloadTooLargeResponse } from "./http-error-responses.js";
import { hasDigest } from "./app-rsc-errors.js";
import { shareIsolatePromise } from "./isolate-shared-promise.js";
import { createStaticGenerationHeadersContext } from "./app-static-generation.js";
import {
  markAppRscResponseConfigHeadersApplied,
  markStreamedActionRedirectResponse,
} from "./app-rsc-response-finalizer.js";
import type { AppRenderErrorContextOverrides } from "./app-rsc-error-handler.js";
import { logRequestError } from "./request-error-log.js";

type AppPageParams = Record<string, string | string[]>;

type AppServerActionErrorReporter = (
  error: unknown,
  request: { path: string; method: string; headers: Record<string, string> },
  route: {
    routerKind: "App Router";
    routePath: string;
    routeType: "action";
    renderSource: "react-server-components-payload";
    revalidateReason: undefined;
  },
) => void;

/** React's `decodeAction()`; bound references resolve through `serverManifest`. */
type AppServerActionDecoder = (body: FormData, serverManifest: object) => Promise<unknown>;
/** React's `decodeFormState()`, which decodes the bound references again. */
type AppServerActionFormStateDecoder = (
  actionResult: unknown,
  body: FormData,
  serverManifest: object,
) => Promise<ReactFormState | undefined>;

type ReadFormDataWithLimit = (request: Request, maxBytes: number) => Promise<FormData>;

type ReadBodyWithLimit = (request: Request, maxBytes: number) => Promise<string>;

type AppServerActionFunction = (...args: unknown[]) => unknown;

type AppServerActionReturnValue =
  | {
      data: unknown;
      ok: true;
    }
  | {
      data: unknown;
      ok: false;
    };

type AppServerActionRedirect = {
  status: number;
  type: string;
  url: string;
};

type AppServerActionRoute = {
  page?: unknown;
  pattern: string;
  rootParamNames?: readonly string[];
  routeHandler?: unknown;
  /**
   * Manifest lazy-module thunks (see app-route-module-loader.ts). Present when
   * the route is lazy; `page`/`routeHandler` stay unset until hydration, so
   * these are what identify the route's kind without importing its modules.
   */
  __loadPage?: unknown;
  __loadRouteHandler?: unknown;
  routeSegments?: readonly string[];
  params?: readonly string[] | null;
  slots?: Readonly<
    Record<
      string,
      {
        default?: { default?: unknown } | null;
        page?: { default?: unknown } | null;
        slotPatternParts?: readonly string[] | null;
        slotParamNames?: readonly string[] | null;
      }
    >
  > | null;
};

/**
 * Side-effect headers captured during a progressive (no-JS) server action's
 * non-redirect execution. The caller (app-rsc-handler) must apply these to the
 * page render response so that `cookies().set(...)` and revalidation kinds
 * propagate to the browser. Without this, no-JS form submissions silently
 * lose cookie/header mutations — see issue #1483.
 *
 * Next.js' equivalent path mutates `res.setHeader('set-cookie', ...)` during
 * action execution (action-handler.ts → app-render.tsx), then `sendResponse`
 * merges those headers with the rendered Response. vinext works with Response
 * objects directly so the cookies must ride out via the result instead.
 */
type ProgressiveServerActionSideEffects = {
  /** `Set-Cookie` headers from `cookies().set(...)` / `cookies().delete(...)`. */
  pendingCookies: string[];
  /** `Set-Cookie` header from `draftMode().enable()/disable()` (if any). */
  draftCookie: string | null | undefined;
  /** Resolved revalidation kind to emit via `x-action-revalidated`. */
  revalidationKind: ActionRevalidationKind;
};

type ProgressiveServerActionResult =
  | ({
      formState: ReactFormState | null;
      kind: "form-state";
    } & ProgressiveServerActionSideEffects)
  | ({
      actionError: unknown;
      actionFailed: true;
      formState: null;
      kind: "form-state";
    } & ProgressiveServerActionSideEffects);

type AppServerActionMatch<TRoute extends AppServerActionRoute> = {
  params: AppPageParams;
  route: TRoute;
};

type AppServerActionIntercept<TPage = unknown> = {
  matchedParams: AppPageParams;
  sourceMatchedParams?: AppPageParams;
  page: TPage;
  slotId?: string | null;
  slotKey: string;
  /** The intercepting page's directory segments, which name its work store route. */
  sourcePageSegments?: readonly string[] | null;
  sourceRouteIndex: number;
};

type BuildServerActionPageElementOptions<TRoute extends AppServerActionRoute, TInterceptOpts> = {
  cleanPathname: string;
  interceptOpts: TInterceptOpts | undefined;
  isRscRequest: boolean;
  mountedSlotsHeader: string | null;
  params: AppPageParams;
  request: Request;
  route: TRoute;
  searchParams: URLSearchParams;
  scriptNonce?: string;
  renderMode: AppRscRenderMode;
  isForceStatic?: boolean;
  observeMetadataSearchParamsAccess?: boolean;
  observePageSearchParamsAccess?: boolean;
};

type AppServerActionRscModel<TElement> = {
  /**
   * Omitted when the action did not invalidate page data. This mirrors Next.js'
   * empty Flight payload for non-revalidating fetch actions: the client resolves
   * the action value without committing a visible router update.
   */
  root?: TElement;
  returnValue: AppServerActionReturnValue;
};

type RenderServerActionRscStreamOptions<TTemporaryReferences> = {
  onError: (error: unknown) => unknown;
  temporaryReferences: TTemporaryReferences;
};

type DecodeServerActionReplyOptions<TTemporaryReferences> = {
  temporaryReferences: TTemporaryReferences;
};

/**
 * Run a server-reference load or decode outside every request scope.
 *
 * Server reference modules are imported on the first request that names them
 * — `loadServerAction()` imports the action's module, and the decoders import
 * any reference the body carries — and a dynamic `import()` carries
 * AsyncLocalStorage into the module's top-level evaluation. Module-scope
 * `cookies()`/`headers()` would then capture that first caller's request for
 * every later caller in the isolate. Next.js evaluates action modules outside
 * the request store, where those calls throw.
 *
 * The result is awaited inside the callback because `decodeReply()` returns a
 * lazy thenable that only resolves (and imports) its references once awaited.
 *
 * The imports are shared with every later request that names the same modules,
 * and the server-reference loader cannot see this request's execution context
 * once it has been left, so the request is kept alive here until they settle.
 * From here a request that starts a load cannot be told apart from one that
 * joins it, so each keeps its own decode alive; it awaits that decode anyway.
 */
function loadOutsideRequestScopes<T>(load: () => T | PromiseLike<T>): Promise<T> {
  const ctx = getRequestExecutionContext();
  return shareIsolatePromise(
    runOutsideRequestScopes(async () => await load()),
    ctx,
  );
}

export type HandleProgressiveServerActionRequestOptions = {
  actionId: string | null;
  allowedOrigins: string[];
  /** Configured next.config `basePath`. Prefixed onto progressive Location targets. */
  basePath?: string;
  cleanPathname: string;
  clearRequestContext: () => void;
  contentType: string;
  /** plugin-rsc's server manifest, which resolves any export of a server-reference module. */
  createServerManifest: () => object;
  decodeAction: AppServerActionDecoder;
  decodeFormState: AppServerActionFormStateDecoder;
  getAndClearPendingCookies: () => string[];
  getDraftModeCookieHeader: () => string | null | undefined;
  forwardAction?: (actionId: string) => Promise<Response | null>;
  /**
   * plugin-rsc's action loader, given when there is no action-owner manifest
   * (dev), so the action the form runs is checked before decoding.
   */
  loadServerAction?: (actionId: string) => Promise<unknown>;
  /** Whether these Server Actions belong to the current route. */
  validateActionReferences: (actionIds: readonly string[]) => boolean;
  /**
   * Whether the posted-to route resolves to an App Router *page* (as opposed to
   * a route handler or no match). Multipart form POSTs to a page are always
   * server-action attempts in Next.js, so a body that decodes to no action must
   * surface as 404 action-not-found rather than rendering the page. Route
   * handlers and Pages routes never reach this dispatch (#3886); unmatched
   * routes fall through. See issue #1340.
   */
  hasPageRoute: boolean;
  /** The App Router route the form posted to, whose implicit tags the action runs with. */
  currentRoute?: AppServerActionRoute | null;
  maxActionBodySize: number;
  middlewareHeaders: Headers | null;
  readFormDataWithLimit: ReadFormDataWithLimit;
  reportRequestError: AppServerActionErrorReporter;
  request: Request;
  routePattern: string;
  setHeadersAccessPhase: (phase: HeadersAccessPhase) => HeadersAccessPhase;
};

/**
 * Read the action a bound `$ACTION_REF_` submission names, which Next.js checks
 * before decoding (`areAllActionIdsValid()`). The bound arguments are left to
 * React, which resolves their references through the route-scoped manifest.
 *
 * Like Next.js' isInvalidStringActionDescriptor(), the descriptor must start
 * with the literal `{"id":"` React writes, and only that leading id is read:
 * the rest of the descriptor is left to React. The id is read as a JSON string
 * token rather than up to the next quote, because plugin-rsc's dev ids are Vite
 * module URLs, which React's JSON serialization may escape.
 */
function readBoundProgressiveActionId(body: FormData, referencePrefix: string): string | null {
  const descriptors = body.getAll(`$ACTION_${referencePrefix}:0`);
  if (descriptors.length !== 1 || typeof descriptors[0] !== "string") return null;
  const idToken = /^\{"id":("(?:[^"\\]|\\.)*")/.exec(descriptors[0])?.[1];
  if (idToken === undefined) return null;
  try {
    const actionId: unknown = JSON.parse(idToken);
    return typeof actionId === "string" ? actionId : null;
  } catch {
    return null;
  }
}

/**
 * Scope the manifest React resolves server references through to the current
 * route's Server Actions, as Next.js scopes its server module map to the
 * current page. React then fails to resolve any other id wherever a payload
 * carries it, so that module never loads. A denied lookup throws because React
 * retries a missing `module#a#b` as module `module#a` with export `b`, which
 * would reach a non-action export of an owned module.
 *
 * `onResolve` hears every id React resolves, which it does right before it
 * imports that id's module.
 */
function createRouteServerManifest(
  manifest: object,
  validateActionReferences: (actionIds: readonly string[]) => boolean,
  onResolve?: (id: string) => void,
): object {
  return new Proxy(manifest, {
    get(target, id, receiver) {
      if (typeof id === "string" && !validateActionReferences([id])) {
        throw new Error(`Server reference "${id}" is not a Server Action of this route.`);
      }
      const entry = Reflect.get(target, id, receiver);
      if (typeof id === "string" && entry) onResolve?.(id);
      return entry;
    },
  });
}

export type HandleServerActionRscRequestOptions<
  TElement,
  TRoute extends AppServerActionRoute,
  TInterceptOpts,
  TTemporaryReferences,
  TPage = unknown,
> = {
  actionId: string | null;
  allowedOrigins: string[];
  /** Configured next.config `basePath`. Prefixed onto ACTION_REDIRECT_HEADER targets. */
  basePath?: string;
  buildPageElement: (
    options: BuildServerActionPageElementOptions<TRoute, TInterceptOpts>,
  ) => TElement;
  cleanPathname: string;
  clearRequestContext: () => void;
  contentType: string;
  /** Route selected at the request boundary before action execution. */
  currentRouteMatch: AppServerActionMatch<TRoute> | null;
  /** Request-aware pathname identity used for current-route interception lookup. */
  currentRoutePathname: string;
  createNotFoundElement: (routeId: string) => TElement;
  createPayloadRouteId: (pathname: string, interceptionContext: string | null) => string;
  createRscOnErrorHandler: (
    request: Request,
    pathname: string,
    pattern: string,
    overrides?: AppRenderErrorContextOverrides,
  ) => (error: unknown) => unknown;
  createTemporaryReferenceSet: () => TTemporaryReferences;
  /** plugin-rsc's server manifest, which resolves any export of a server-reference module. */
  createServerManifest: () => object;
  /**
   * React's `decodeReply()`. Every server reference in the arguments resolves
   * through `serverManifest`, so the manifest bounds which functions can decode.
   */
  decodeReply: (
    body: string | FormData,
    serverManifest: object,
    options: DecodeServerActionReplyOptions<TTemporaryReferences>,
  ) => Promise<unknown[]> | unknown[];
  draftModeSecret: string;
  /**
   * Hydrate a route's lazy page/route-handler modules before reading
   * `route.page` / `route.routeHandler` on action redirect targets and
   * re-render targets obtained via `getSourceRoute`. Idempotent.
   * With the opts of a render of the whole intercepting route, only what it
   * shows.
   */
  ensureRouteLoaded?: (route: TRoute, interceptOpts?: unknown) => unknown;
  findIntercept: (pathname: string) => AppServerActionIntercept<TPage> | null;
  getAndClearPendingCookies: () => string[];
  getDraftModeCookieHeader: () => string | null | undefined;
  getRouteParamNames: (route: TRoute) => readonly string[];
  getSourceRoute: (sourceRouteIndex: number) => TRoute | undefined;
  isEdgeRuntime?: boolean;
  isRscRequest: boolean;
  loadServerAction: (actionId: string) => Promise<unknown>;
  /**
   * Whether these Server Actions belong to the current route. Next.js resolves
   * argument references through the current page's server module map, so an
   * action owned by another route must not decode into a callable function.
   */
  validateActionReferences: (actionIds: readonly string[]) => boolean;
  maxActionBodySize: number;
  /** Verbatim `serverActions.bodySizeLimit` config string (e.g. "2mb") for the body-exceeded error. */
  maxActionBodySizeLabel: string;
  middlewareHeaders: Headers | null;
  /** Raw middleware response headers used to reconstruct request-header overrides. */
  middlewareRequestHeaders: Headers | null;
  middlewareStatus: number | null | undefined;
  /**
   * Dispatch a synthetic redirect-target GET through the complete App Router
   * request pipeline. The callback enters a fresh request context and returns
   * the finalized response, including config rules, middleware, routing, and
   * response headers.
   */
  dispatchRedirectTargetRequest: (request: Request) => Promise<Response>;
  /** next.config headers matched on the action source path, before middleware. */
  sourceConfigHeaders?: Headers | null;
  mountedSlotsHeader: string | null;
  readBodyWithLimit: ReadBodyWithLimit;
  readFormDataWithLimit: ReadFormDataWithLimit;
  renderToReadableStream: (
    model: AppServerActionRscModel<TElement>,
    options: RenderServerActionRscStreamOptions<TTemporaryReferences>,
  ) => BodyInit | null | Promise<BodyInit | null>;
  reportRequestError: AppServerActionErrorReporter;
  resolveRouteFetchCacheMode?: (route: TRoute) => FetchCacheMode | null;
  resolveRouteRevalidateSeconds?: (route: TRoute) => number | null;
  resolveRouteDynamicConfig?: (route: TRoute) => string | null | undefined;
  request: Request;
  sanitizeErrorForClient: (error: unknown) => unknown;
  searchParams: URLSearchParams;
  setHeadersAccessPhase: (phase: HeadersAccessPhase) => HeadersAccessPhase;
  setNavigationContext: (context: {
    params: AppPageParams;
    pathname: string;
    searchParams: URLSearchParams;
  }) => void;
  toInterceptOpts: (intercept: AppServerActionIntercept<TPage>) => TInterceptOpts;
};

function prepareActionPageRerenderContext(options: {
  draftModeCookie: string | null | undefined;
  draftModeSecret: string;
  dynamicConfig: string | null | undefined;
  request: Request;
  routePattern: string;
  searchParams: URLSearchParams;
}): URLSearchParams {
  if (options.dynamicConfig === "force-static" || options.dynamicConfig === "error") {
    const rerenderRequest = createActionRerenderRequest({
      draftModeCookie: options.draftModeCookie,
      request: options.request,
    });
    setHeadersContext(
      createStaticGenerationHeadersContext({
        draftModeEnabled: isDraftModeRequest(rerenderRequest, options.draftModeSecret),
        draftModeSecret: options.draftModeSecret,
        dynamicConfig: options.dynamicConfig,
        routeKind: "page",
        routePattern: options.routePattern,
      }),
    );
  }
  return options.dynamicConfig === "force-static" ? new URLSearchParams() : options.searchParams;
}

function createActionRerenderRequest(options: {
  draftModeCookie: string | null | undefined;
  request: Request;
}): Request {
  if (!options.draftModeCookie) return options.request;

  const headers = new Headers(options.request.headers);
  const cookieHeader = applySetCookieMutationsToRequestCookieHeader(headers.get("cookie"), [
    options.draftModeCookie,
  ]);
  if (cookieHeader === null) {
    headers.delete("cookie");
  } else {
    headers.set("cookie", cookieHeader);
  }
  return new Request(options.request.url, { headers });
}

/**
 * Matches Next.js' server action argument cap to prevent stack overflow in
 * Function.prototype.apply when decoding hostile action payloads.
 */
const SERVER_ACTION_ARGS_LIMIT = 1000;
const ACTION_DID_NOT_REVALIDATE = 0 satisfies ActionRevalidationKind;
const ACTION_DID_REVALIDATE_STATIC_AND_DYNAMIC = 1 satisfies ActionRevalidationKind;
const ACTION_REDIRECT_RENDER_STRIPPED_HEADERS = [
  "content-length",
  "next-action",
  "rsc",
  "x-action-forwarded",
  "x-rsc-action",
  // Hybrid app+pages dev attaches the Pages handler's middleware result for the
  // *action* path. Left on the redirect target's request it would make
  // applyForwardedMiddlewareContext replay that result instead of executing
  // middleware for the target.
  VINEXT_MW_CTX_HEADER,
];

// Matches Next.js' actionsForbiddenHeaders. These describe the action
// response's framing/connection rather than the internal target GET and must
// not be forwarded as request headers.
const ACTION_REDIRECT_FORWARDED_FORBIDDEN_HEADERS = [
  "accept-encoding",
  "connection",
  "content-encoding",
  "content-length",
  "expect",
  "keep-alive",
  "keepalive",
  "set-cookie",
  "transfer-encoding",
];

// Headers that must not use ordinary response-over-request merging. Next.js
// explicitly removes its action header, vinext also has its own action/dev
// protocol headers, and Cookie is rebuilt separately from the original jar plus
// Set-Cookie mutations.
const ACTION_REDIRECT_FORWARDED_PROTOCOL_HEADERS = [
  "cookie",
  "next-action",
  "rsc",
  "x-action-forwarded",
  "x-rsc-action",
  VINEXT_MW_CTX_HEADER,
];

function setActionRevalidatedHeader(headers: Headers, kind: ActionRevalidationKind): void {
  if (kind === ACTION_DID_NOT_REVALIDATE) return;
  headers.set(ACTION_REVALIDATED_HEADER, JSON.stringify(kind));
}

function resolveActionRevalidationKind(hasModifiedCookies: boolean): ActionRevalidationKind {
  const revalidationKind = getAndClearActionRevalidationKind();
  // Cookie mutations are a hard override to STATIC_AND_DYNAMIC: any cookie
  // change can invalidate downstream cached payloads regardless of what
  // (if anything) the action explicitly revalidated, so we always emit the
  // strongest kind. STATIC_AND_DYNAMIC is also the lowest numeric value, so
  // this matches the max-precedence semantics in markActionRevalidation.
  if (hasModifiedCookies) return ACTION_DID_REVALIDATE_STATIC_AND_DYNAMIC;
  return revalidationKind;
}

function clearRejectedActionSideEffects(getAndClearPendingCookies: () => string[]): void {
  getAndClearPendingCookies();
  getAndClearActionRevalidationKind();
}

function cloneActionRedirectHeaders(
  requestHeaders: Headers,
  sourceConfigHeaders: Headers | null,
  actionMiddlewareHeaders: Headers | null,
): Headers {
  const headers = new Headers(requestHeaders);
  for (const header of ACTION_REDIRECT_FORWARDED_FORBIDDEN_HEADERS) {
    headers.delete(header);
  }
  for (const header of ACTION_REDIRECT_RENDER_STRIPPED_HEADERS) {
    headers.delete(header);
  }

  // Next.js' internal target GET merges ordinary action response headers over
  // the request headers before running the target pipeline. Merge after
  // stripping the action request's transport headers so a middleware-emitted
  // value such as Accept or Content-Type remains an intentional target header.
  for (const responseHeaders of [sourceConfigHeaders, actionMiddlewareHeaders]) {
    if (!responseHeaders) continue;
    for (const [name, value] of responseHeaders) {
      const normalizedName = name.toLowerCase();
      if (
        ACTION_REDIRECT_FORWARDED_FORBIDDEN_HEADERS.includes(normalizedName) ||
        ACTION_REDIRECT_FORWARDED_PROTOCOL_HEADERS.includes(normalizedName)
      ) {
        continue;
      }
      headers.set(name, value);
    }
  }
  return headers;
}

function readSetCookieNameValue(
  setCookie: string,
): { name: string; value: string | undefined } | null {
  const equalsIndex = setCookie.indexOf("=");
  if (equalsIndex <= 0) return null;

  const name = setCookie.slice(0, equalsIndex).trim();
  const valueEnd = setCookie.indexOf(";", equalsIndex + 1);
  const encodedValue = setCookie.slice(equalsIndex + 1, valueEnd === -1 ? undefined : valueEnd);

  let onceDecodedValue = encodedValue;
  try {
    onceDecodedValue = decodeURIComponent(encodedValue);
  } catch {
    // Manually emitted/config Set-Cookie values need not be URI-encoded. Keep
    // their raw value so the target cannot retain the stale inbound cookie.
  }

  let value: string;
  try {
    // ResponseCookies parses the pair once, then parseSetCookie decodes the
    // extracted value again before RequestCookies serializes it.
    value = decodeURIComponent(onceDecodedValue);
  } catch {
    // Next.js lets this second decode throw. Keep the valid first decode as a
    // robustness exception so the target cannot retain a stale cookie value.
    value = onceDecodedValue;
  }

  // @edge-runtime/cookies compacts an empty value out of the parsed response
  // cookie. getForwardedHeaders treats that undefined value as a deletion.
  return { name, value: value === "" ? undefined : value };
}

function applySetCookieMutationsToRequestCookieHeader(
  cookieHeader: string | null,
  setCookies: readonly string[],
): string | null {
  const cookies = parseEdgeRequestCookieHeader(cookieHeader ?? "");
  const responseCookies = new Map<string, string | undefined>();

  for (const setCookie of setCookies) {
    const entry = readSetCookieNameValue(setCookie);
    if (!entry) continue;
    // ResponseCookies stores response mutations in a name-keyed Map before
    // getForwardedHeaders applies them. Repeated names therefore collapse to
    // the last value without changing their first insertion order.
    responseCookies.set(entry.name, entry.value);
  }

  for (const [name, value] of responseCookies) {
    // Match Next.js' ResponseCookies -> RequestCookies projection exactly:
    // attributes such as Path and Max-Age are discarded, while a compacted
    // empty value deletes the request cookie.
    if (value === undefined) cookies.delete(name);
    else cookies.set(name, value);
  }

  return cookies.size === 0
    ? null
    : [...cookies].map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("; ");
}

async function createActionRedirectTargetRequest(options: {
  actionMiddlewareHeaders: Headers | null;
  actionMiddlewareRequestHeaders: Headers | null;
  pendingCookies: readonly string[];
  request: Request;
  sourceConfigHeaders: Headers | null;
  url: URL;
}): Promise<Request> {
  // App middleware request overrides are applied to headers()/cookies() through
  // ALS, while the Request object remains the pre-middleware request. Next.js
  // mutates req.headers before its internal target GET, so reconstruct that
  // effective request here before forwarding ordinary response headers.
  const effectiveRequestHeaders = options.actionMiddlewareRequestHeaders
    ? (buildRequestHeadersFromMiddlewareResponse(
        options.request.headers,
        options.actionMiddlewareRequestHeaders,
      ) ?? options.request.headers)
    : options.request.headers;
  const headers = cloneActionRedirectHeaders(
    effectiveRequestHeaders,
    options.sourceConfigHeaders,
    options.actionMiddlewareHeaders,
  );
  const cookieHeader = applySetCookieMutationsToRequestCookieHeader(
    headers.get("cookie"),
    options.pendingCookies,
  );
  // Next.js unconditionally assigns RequestCookies.toString() to the internal
  // target request, so an empty jar is represented as Cookie: rather than by
  // omitting the header.
  headers.set("cookie", cookieHeader ?? "");

  // Match Next.js' internal redirect fetch: it is a fresh full-tree RSC GET,
  // not another action request or a patch against the action route's tree.
  headers.set(RSC_HEADER, "1");
  headers.delete(NEXT_ROUTER_STATE_TREE_HEADER);
  headers.delete(VINEXT_MOUNTED_LAYOUTS_HEADER);
  stripRscCacheBustingSearchParam(options.url);
  const requestPath = await createRscRequestUrl(
    `${options.url.pathname}${options.url.search}`,
    headers,
  );
  const requestUrl = new URL(requestPath, options.url.origin);

  return attachRequestCfMetadata(
    new Request(requestUrl, { headers, method: "GET" }),
    options.request,
  );
}

const ACTION_REDIRECT_MAX_INTERNAL_REDIRECTS = 20;
const FOLLOWABLE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function createActionRedirectFollowRequest(request: Request, url: URL): Promise<Request> {
  stripRscCacheBustingSearchParam(url);
  const requestPath = await createRscRequestUrl(`${url.pathname}${url.search}`, request.headers);
  return attachRequestCfMetadata(
    new Request(new URL(requestPath, url.origin), {
      headers: request.headers,
      method: "GET",
    }),
    request,
  );
}

/**
 * Resolve a same-origin redirect target through the real App request pipeline.
 * This mirrors the redirect-following behavior of Next.js' internal fetch while
 * avoiding a network round trip back into the current Worker/dev server.
 */
async function dispatchActionRedirectTarget(options: {
  basePath: string;
  dispatch: (request: Request) => Promise<Response>;
  request: Request;
}): Promise<Response | null> {
  let request = options.request;

  for (
    let redirectCount = 0;
    redirectCount <= ACTION_REDIRECT_MAX_INTERNAL_REDIRECTS;
    redirectCount++
  ) {
    const response = await options.dispatch(request);
    const location = response.headers.get("location");
    if (!location || !FOLLOWABLE_REDIRECT_STATUSES.has(response.status)) {
      return response;
    }

    response.body?.cancel().catch(() => {});
    if (redirectCount === ACTION_REDIRECT_MAX_INTERNAL_REDIRECTS) return null;

    const nextUrl = new URL(location, request.url);
    const currentUrl = new URL(request.url);
    if (
      nextUrl.origin !== currentUrl.origin ||
      (options.basePath !== "" && !hasBasePath(nextUrl.pathname, options.basePath))
    ) {
      return null;
    }
    request = await createActionRedirectFollowRequest(request, nextUrl);
  }

  return null;
}

/** Headers the internally dispatched target must not replace on the action wrapper. */
const ACTION_REDIRECT_PROTECTED_HEADERS = [
  // Next.js does not copy these connection/framing headers from the internal
  // target GET onto the action wrapper. This also protects the wrapper's
  // source/action Set-Cookie values while preventing target cookies from being
  // copied, matching actionsForbiddenHeaders in Next.js.
  ...ACTION_REDIRECT_FORWARDED_FORBIDDEN_HEADERS,
  "content-type",
  "location",
  ACTION_REDIRECT_HEADER,
  ACTION_REDIRECT_TYPE_HEADER,
  ACTION_REDIRECT_STATUS_HEADER,
  ACTION_REVALIDATED_HEADER,
];

const ACTION_REDIRECT_SOURCE_PROTECTED_HEADERS = ACTION_REDIRECT_PROTECTED_HEADERS.filter(
  (name) => name !== "set-cookie",
);

function mergeActionRedirectSourceHeaders(target: Headers, responseHeaders: Headers | null): void {
  if (!responseHeaders) return;

  const protectedValues = ACTION_REDIRECT_SOURCE_PROTECTED_HEADERS.map(
    (name) => [name, target.get(name)] as const,
  );
  mergeMiddlewareResponseHeaders(target, responseHeaders);
  for (const [name, value] of protectedValues) {
    if (value === null) target.delete(name);
    else target.set(name, value);
  }
}

/**
 * Copy ordinary target response headers onto the action redirect wrapper.
 * Next.js uses setHeader here, so target values replace source values instead
 * of using middleware-specific merge behavior such as unioning Vary.
 */
function mergeActionRedirectTargetHeaders(target: Headers, responseHeaders: Headers | null): void {
  if (!responseHeaders) return;

  for (const [name, value] of responseHeaders) {
    if (ACTION_REDIRECT_PROTECTED_HEADERS.includes(name.toLowerCase())) continue;
    target.set(name, value);
  }
}

function withoutRscBodyHeaders(headers: Headers): Headers {
  const nextHeaders = new Headers(headers);
  nextHeaders.delete("Content-Type");
  nextHeaders.delete("Vary");
  return nextHeaders;
}

function isReadableStreamBody(body: BodyInit | null): body is ReadableStream<Uint8Array> {
  return typeof ReadableStream !== "undefined" && body instanceof ReadableStream;
}

function createServerActionRscResponse(
  body: BodyInit | null,
  init: ResponseInit,
  clearRequestContext: () => void,
): Response {
  if (!isReadableStreamBody(body)) {
    clearRequestContext();
    return new Response(body, init);
  }

  return new Response(deferUntilStreamConsumed(body, clearRequestContext), init);
}

function isRequestBodyTooLarge(error: unknown): boolean {
  return error instanceof Error && error.message === "Request body too large";
}

/**
 * Build the error thrown when a server-action request body exceeds the
 * configured size limit. Matches Next.js' `Body exceeded {limit} limit.`
 * message + docs link (action-handler.ts) verbatim — including the original
 * config string (e.g. "2mb") — so it reads identically in logs.
 */
function createBodyExceededError(limitLabel: string): Error {
  return new Error(
    `Body exceeded ${limitLabel} limit.\n` +
      "To configure the body size limit for Server Actions, see: " +
      "https://nextjs.org/docs/app/api-reference/next-config-js/serverActions#bodysizelimit",
  );
}

/**
 * Collapse repeated `cookies().set(name, ...)` / `cookies().delete(name)`
 * calls down to the last value per name, matching Next.js'
 * `MutableRequestCookiesAdapter` semantics. Next.js stores response cookies in
 * a `ResponseCookies` Map keyed by name — multiple sets for the same cookie
 * collapse to the final value, and emit a single Set-Cookie header.
 *
 * Insertion order is preserved by first occurrence (Map iteration order),
 * which mirrors how `ResponseCookies` iterates its underlying Map. See
 * packages/next/src/server/web/spec-extension/adapters/request-cookies.ts.
 * Issue: https://github.com/cloudflare/vinext/issues/1481
 */
function dedupePendingCookies(cookies: readonly string[]): string[] {
  if (cookies.length <= 1) {
    return cookies.slice();
  }
  const byName = new Map<string, string>();
  const unkeyed: string[] = [];
  for (const cookie of cookies) {
    const name = getSetCookieName(cookie);
    if (name === null) {
      unkeyed.push(cookie);
      continue;
    }
    // Map.set on an existing key replaces the value but preserves the
    // insertion position of the original key — exactly the behaviour we need
    // for `cookies().set("foo", "1"); cookies().set("bar", "2"); cookies().set("foo", "3")`
    // to come out as [foo=3, bar=2].
    byName.set(name, cookie);
  }
  return [...unkeyed, ...byName.values()];
}

function isAppServerActionFunction(action: unknown): action is AppServerActionFunction {
  return typeof action === "function";
}

function normalizeDevServerReferenceId(id: string): string {
  const exportSeparator = id.indexOf("#");
  if (exportSeparator === -1) return id;
  const moduleId = id.slice(0, exportSeparator);
  // plugin-rsc's dev createServerManifest() appends this HMR-busting tag to
  // serialized module ids. loadServerAction() removes it before importing, so
  // compare the registered and requested identities on that same basis.
  const cacheTag = moduleId.indexOf("$$cache=");
  return (cacheTag === -1 ? moduleId : moduleId.slice(0, cacheTag)) + id.slice(exportSeparator);
}

/**
 * Whether `actionId` loads to a registered Server Action, as the fetch path
 * checks before running one. False for an id plugin-rsc can't find.
 */
async function isServerActionAvailable(
  actionId: string,
  loadServerAction: (actionId: string) => Promise<unknown>,
): Promise<boolean> {
  let action: unknown;
  try {
    action = await loadOutsideRequestScopes(() => loadServerAction(actionId));
  } catch (error) {
    if (isServerActionNotFoundError(error, actionId)) return false;
    throw error;
  }
  return (
    isAppServerActionFunction(action) &&
    (!requiresRegisteredServerReferenceMatch(actionId) ||
      matchesRegisteredServerReference(action, actionId))
  );
}

function requiresRegisteredServerReferenceMatch(actionId: string): boolean {
  const exportSeparator = actionId.indexOf("#");
  if (exportSeparator === -1) return true;
  // Production requests are authorized by the generated action-owner manifest
  // before execution. Dev has no manifest, so its path-based references need
  // the runtime registration check to prevent arbitrary named-export loading.
  return !/^[0-9a-f]{12}$/.test(actionId.slice(0, exportSeparator));
}

function matchesRegisteredServerReference(
  action: AppServerActionFunction,
  actionId: string,
): boolean {
  const registeredId = Reflect.get(action, "$$id");
  if (typeof registeredId !== "string") return false;

  const normalizedRegisteredId = normalizeDevServerReferenceId(registeredId);
  const normalizedActionId = normalizeDevServerReferenceId(actionId);
  if (normalizedRegisteredId === normalizedActionId) return true;

  // React stores only the most recently registered ID on a function. When one
  // ordinary Server Action is exported under multiple names, plugin-rsc
  // registers every alias on the same function object, so `$$id` alone cannot
  // tell which aliases are valid. Loading any same-module alias still proves
  // that it resolves to that registered Server Action. Cache references are the
  // exception: their opaque export deliberately must not authorize a source
  // export name that happens to resolve to the same wrapper.
  const registeredSeparator = normalizedRegisteredId.indexOf("#");
  const actionSeparator = normalizedActionId.indexOf("#");
  if (registeredSeparator === -1 || actionSeparator === -1) return false;
  if (
    normalizedRegisteredId.slice(0, registeredSeparator) !==
    normalizedActionId.slice(0, actionSeparator)
  ) {
    return false;
  }
  const registeredExport = normalizedRegisteredId.slice(registeredSeparator + 1);
  return !/^\$\$vinext_cache_[0-9a-f]{64}$/.test(registeredExport);
}

function getServerActionFailureMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function validateServerActionArgs(args: readonly unknown[]): void {
  if (args.length > SERVER_ACTION_ARGS_LIMIT) {
    throw new Error(
      `Server Action arguments list is too long (${args.length}). Maximum allowed is ${SERVER_ACTION_ARGS_LIMIT}.`,
    );
  }
}

export async function readActionBodyWithLimit(request: Request, maxBytes: number): Promise<string> {
  if (!request.body) return "";
  return readStreamAsTextWithLimit(request.body, maxBytes, () => {
    throw new Error("Request body too large");
  });
}

export async function readActionFormDataWithLimit(
  request: Request,
  maxBytes: number,
): Promise<FormData> {
  if (!request.body) return new FormData();

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalSize = 0;

  for (;;) {
    const result = await reader.read();
    if (result.done) break;

    totalSize += result.value.byteLength;
    if (totalSize > maxBytes) {
      void reader.cancel();
      throw new Error("Request body too large");
    }
    chunks.push(result.value);
  }

  const combined = new Uint8Array(totalSize);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new Response(combined, {
    headers: { "Content-Type": request.headers.get("content-type") || "" },
  }).formData();
}

function getActionRedirect(error: unknown): AppServerActionRedirect | null {
  const digest = getNextErrorDigest(error);
  if (!digest) return null;

  const redirect = parseNextRedirectDigest(digest);
  if (!redirect) return null;

  return {
    status: redirect.status,
    type: redirect.type ?? "push",
    url: redirect.url,
  };
}

/**
 * Prepend the configured next.config `basePath` to a server-action redirect
 * target before it goes on the wire.
 *
 * `redirect("/foo")` called from a server action mounted at `/base/...` must
 * land the browser at `/base/foo`, mirroring how Next.js threads basePath
 * through `addPathPrefix(getURLFromRedirectError(err), basePath)` in
 * `app-render.tsx` for SSR redirects and in `action-handler.ts` for action
 * redirects.
 *
 * Idempotent and external-aware:
 *  - Empty basePath → returned unchanged.
 *  - External URLs (`http://`, `https://`, `data:`, protocol-relative `//`)
 *    are returned unchanged because the framework does not own those routes.
 *  - Targets that already start with the configured basePath are returned
 *    unchanged so this helper can be applied at any layer without risk of
 *    double-prefixing (`/base/base/foo`).
 *
 * Exported for tests. Used by both the progressive (no-JS form POST) and
 * RSC (`ACTION_REDIRECT_HEADER`) action redirect paths below.
 *
 * @see https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/action-handler.ts
 */
export function applyActionRedirectBasePath(url: string, basePath: string): string {
  if (!basePath) return url;
  if (isExternalUrl(url)) return url;
  // Pathnames that already include basePath are returned as-is.
  if (hasBasePath(url, basePath)) return url;
  // Relative or hash/query-only targets cannot be prefixed safely without an
  // origin; leave them to the caller's URL resolution.
  if (!url.startsWith("/")) return url;
  // Split off optional query+hash so addBasePathToPathname only operates on
  // the path. We must accept hash too because Next.js redirect targets may
  // contain "#anchor".
  const queryIndex = url.indexOf("?");
  const hashIndex = url.indexOf("#");
  const splitAt =
    queryIndex === -1 ? hashIndex : hashIndex === -1 ? queryIndex : Math.min(queryIndex, hashIndex);
  const pathname = splitAt === -1 ? url : url.slice(0, splitAt);
  const suffix = splitAt === -1 ? "" : url.slice(splitAt);
  return `${addBasePathToPathname(pathname, basePath)}${suffix}`;
}

function buildServerActionPageTags(route: AppServerActionRoute, pathname: string): string[] {
  return buildAppPageTags(pathname, [], route.routeSegments ?? []);
}

function resolveInternalActionRedirectTarget(
  redirectUrl: string,
  requestUrl: string,
  basePath: string,
): URL | null {
  try {
    const parsedRequestUrl = new URL(requestUrl);
    let resolvedBase = requestUrl;
    if (!redirectUrl.startsWith("/") && !/^[a-z]+:/i.test(redirectUrl)) {
      let pathname = parsedRequestUrl.pathname;
      if (!pathname.endsWith("/")) {
        pathname = pathname + "/";
      }
      resolvedBase = `${parsedRequestUrl.origin}${pathname}${parsedRequestUrl.search}`;
    }

    const resolved = new URL(redirectUrl, resolvedBase);
    if (resolved.origin !== parsedRequestUrl.origin) return null;
    if (basePath && !hasBasePath(resolved.pathname, basePath)) return null;
    return resolved;
  } catch {
    return null;
  }
}

/**
 * A failed fetch action's result, as Next.js sends it: a rejected promise.
 * React's Flight error channel reports the rejection through the render's
 * onError and gives the client error its digest, where an Error value would
 * reach the client without one.
 */
function createRejectedActionResult(error: unknown): Promise<never> {
  const result = Promise.reject(error);
  // The Flight render reads the rejection later; mark it handled now.
  result.catch(() => {});
  return result;
}

/**
 * In development the render's onError logs a rejected action result unless it
 * already has a digest; log those here, so each failure is logged once. As in
 * Next.js, a thrown string is not logged in development.
 */
function logRejectedActionResult(error: unknown): void {
  if (process.env.NODE_ENV === "production" || hasDigest(error)) {
    // The render reports the result unless it's a thrown string, which isn't
    // reported, so VINEXT_QUIET doesn't silence it.
    if (typeof error === "string") console.error("[vinext] Server action error:", error);
    else logRequestError("[vinext] Server action error:", error);
  }
}

function getActionHttpFallbackStatus(error: unknown): number | null {
  const digest = getNextErrorDigest(error);
  if (!digest) return null;

  const httpError = parseNextHttpErrorDigest(digest);
  if (!httpError || !Number.isInteger(httpError.status)) return null;

  return httpError.status;
}

function createServerActionErrorResponse(
  error: unknown,
  options: {
    cleanPathname: string;
    clearRequestContext: () => void;
    getAndClearPendingCookies: () => string[];
    reportRequestError: AppServerActionErrorReporter;
    request: Request;
    routePattern: string;
  },
): Response {
  options.getAndClearPendingCookies();
  logRequestError("[vinext] Server action error:", error);
  options.reportRequestError(
    error,
    {
      path: options.cleanPathname,
      method: options.request.method,
      headers: Object.fromEntries(options.request.headers.entries()),
    },
    {
      routerKind: "App Router",
      routePath: options.routePattern,
      routeType: "action",
      renderSource: "react-server-components-payload",
      revalidateReason: undefined,
    },
  );
  options.clearRequestContext();
  return internalServerErrorResponse(
    process.env.NODE_ENV === "production"
      ? undefined
      : "Server action failed: " + getServerActionFailureMessage(error),
  );
}

function createActionNotFoundResponse(
  actionId: string | null,
  options: {
    clearRequestContext: () => void;
    getAndClearPendingCookies: () => string[];
  },
  status?: UnrecognizedServerActionStatus,
): Response {
  options.getAndClearPendingCookies();
  return respondServerActionNotFound(actionId, options.clearRequestContext, status);
}

export function isProgressiveServerActionRequest(
  request: Pick<Request, "method">,
  contentType: string,
  actionId: string | null,
): boolean {
  return (
    request.method.toUpperCase() === "POST" &&
    contentType.startsWith("multipart/form-data") &&
    !actionId
  );
}

export async function handleProgressiveServerActionRequest(
  options: HandleProgressiveServerActionRequestOptions,
): Promise<Response | ProgressiveServerActionResult | null> {
  if (!isProgressiveServerActionRequest(options.request, options.contentType, options.actionId)) {
    return null;
  }

  // Progressive form submissions (multipart form data without an actionId)
  // don't carry a forwarded-action header. They route to the visible page
  // directly and can't be redirected cross-runtime, so no forwarded guard is
  // needed here.
  const csrfResponse = validateCsrfOrigin(options.request, options.allowedOrigins);
  if (csrfResponse) {
    return csrfResponse;
  }

  const contentLength = parseInt(options.request.headers.get("content-length") || "0", 10);
  if (contentLength > options.maxActionBodySize) {
    options.clearRequestContext();
    return payloadTooLargeResponse();
  }

  // The action id the form references, once read, so a decode failure below
  // can classify it.
  let directActionId: string | null = null;
  try {
    let body: FormData;
    try {
      // Progressive submissions can still fall through to a regular page render when
      // the multipart body is not an action payload. Read a clone so that fallback
      // code can still consume the original request body.
      body = await options.readFormDataWithLimit(
        options.request.clone(),
        options.maxActionBodySize,
      );
    } catch (error) {
      if (isRequestBodyTooLarge(error)) {
        options.clearRequestContext();
        return payloadTooLargeResponse();
      }
      throw error;
    }

    const payloadResponse = await validateServerActionPayload(body);
    if (payloadResponse) {
      clearRejectedActionSideEffects(options.getAndClearPendingCookies);
      options.clearRequestContext();
      return payloadResponse;
    }

    // Like Next.js' areAllActionIdsValid(), check every action field before
    // decoding: React's decodeAction() loads each one and runs the last.
    const actionIds: string[] = [];
    let seenActionRefs = 0;
    // The first field whose id is malformed, or plausible but not plugin-rsc's,
    // decides the answer. Route ownership is checked after the loop.
    let rejectedActionField: {
      actionId: string | null;
      status: UnrecognizedServerActionStatus;
    } | null = null;
    // Whether the field React runs is a bound `$ACTION_REF_`, whose descriptor
    // React decodes before it loads the action.
    let directActionIsBound = false;
    for (const key of body.keys()) {
      let fieldActionId: string | null = null;
      if (key.startsWith("$ACTION_ID_")) {
        fieldActionId = key.slice("$ACTION_ID_".length);
      } else if (key.startsWith("$ACTION_REF_")) {
        // At most one from the <form> and one from its submitter.
        if (++seenActionRefs > 2) {
          rejectedActionField = { actionId: null, status: 400 };
          break;
        }
        fieldActionId = readBoundProgressiveActionId(body, key.slice("$ACTION_REF_".length));
        if (fieldActionId === null) {
          rejectedActionField = { actionId: null, status: 400 };
          break;
        }
      } else {
        continue;
      }
      if (!isPluginRscServerActionId(fieldActionId)) {
        // A malformed id is an invalid request (400). A plausible id
        // plugin-rsc never produces (Next.js' own format) can't be in this
        // deployment, so it is unavailable (409) without loading it.
        rejectedActionField = mightBeServerActionId(fieldActionId)
          ? { actionId: fieldActionId, status: 409 }
          : { actionId: null, status: 400 };
        break;
      }
      actionIds.push(fieldActionId);
      directActionId = fieldActionId;
      directActionIsBound = key.startsWith("$ACTION_REF_");
    }
    if (rejectedActionField) {
      // A bound action descriptor that can't be read, too many of them, or a
      // malformed action id is an invalid request (400), and an unavailable
      // action id a 409, both before decoding.
      return createActionNotFoundResponse(
        rejectedActionField.actionId,
        {
          clearRequestContext: options.clearRequestContext,
          getAndClearPendingCookies: options.getAndClearPendingCookies,
        },
        rejectedActionField.status,
      );
    }
    if (directActionId !== null && options.forwardAction) {
      const forwardResponse = await options.forwardAction(directActionId);
      if (forwardResponse) return forwardResponse;
    }
    if (actionIds.length > 0 && !options.validateActionReferences(actionIds)) {
      return createActionNotFoundResponse(directActionId, {
        clearRequestContext: options.clearRequestContext,
        getAndClearPendingCookies: options.getAndClearPendingCookies,
      });
    }
    if (directActionId !== null && !directActionIsBound && options.loadServerAction) {
      // Without an action-owner manifest (dev), the action React's
      // decodeAction() will run (the last field) is checked the way the fetch
      // path checks its id: by loading it. Earlier fields are left unloaded,
      // as React leaves them. A bound action is checked after decoding below,
      // as React loads it only once its descriptor decodes.
      const available = await isServerActionAvailable(directActionId, options.loadServerAction);
      if (!available) {
        return createActionNotFoundResponse(directActionId, {
          clearRequestContext: options.clearRequestContext,
          getAndClearPendingCookies: options.getAndClearPendingCookies,
        });
      }
    }

    // Whether React resolved the bound action's id, which it does only once
    // the descriptor has decoded, right before it imports the module.
    let boundActionResolved = false;
    const serverManifest = createRouteServerManifest(
      options.createServerManifest(),
      options.validateActionReferences,
      directActionIsBound
        ? (id) => {
            if (id === directActionId) boundActionResolved = true;
          }
        : undefined,
    );
    let action: unknown;
    try {
      action = await loadOutsideRequestScopes(() => options.decodeAction(body, serverManifest));
    } catch (error) {
      // Dev checks a bound action only after React has decoded its
      // descriptor and loaded it, so a malformed descriptor never imports a
      // module. React fails to bind an export the module doesn't have, which
      // Next.js' areAllActionIdsValid() answers as unavailable.
      if (
        boundActionResolved &&
        directActionId !== null &&
        options.loadServerAction &&
        !(await isServerActionAvailable(directActionId, options.loadServerAction))
      ) {
        return createActionNotFoundResponse(directActionId, {
          clearRequestContext: options.clearRequestContext,
          getAndClearPendingCookies: options.getAndClearPendingCookies,
        });
      }
      throw error;
    }
    if (!isAppServerActionFunction(action)) {
      // A multipart POST to a *page* is always a server-action attempt; a body
      // that decodes to no action carries no action reference. Next.js'
      // areAllActionIdsValid() rejects it as an invalid request (400 +
      // action-not-found) rather than rendering the page. Unmatched routes
      // fall through. See issue #1340.
      if (options.hasPageRoute) {
        return createActionNotFoundResponse(
          null,
          {
            clearRequestContext: options.clearRequestContext,
            getAndClearPendingCookies: options.getAndClearPendingCookies,
          },
          400,
        );
      }
      return null;
    }

    if (
      directActionId &&
      requiresRegisteredServerReferenceMatch(directActionId) &&
      !matchesRegisteredServerReference(action, directActionId)
    ) {
      return createActionNotFoundResponse(directActionId, {
        clearRequestContext: options.clearRequestContext,
        getAndClearPendingCookies: options.getAndClearPendingCookies,
      });
    }

    const decodedActionId = Reflect.get(action, "$$id");
    if (
      typeof decodedActionId === "string" &&
      decodedActionId !== directActionId &&
      options.forwardAction
    ) {
      const forwardResponse = await options.forwardAction(decodedActionId);
      if (forwardResponse) return forwardResponse;
    }

    let actionRedirect: AppServerActionRedirect | null = null;
    let actionError: unknown = undefined;
    let actionFailed = false;
    let actionFailedWithError = false;
    let actionThrew = false;
    let actionResult: unknown;
    const rootParamsUsage = createRootParamsUsageController();
    if (options.currentRoute) {
      setCurrentFetchSoftTags(
        buildServerActionPageTags(options.currentRoute, options.cleanPathname),
      );
      setCurrentFetchRoute(patternToNextRoute(options.currentRoute.pattern));
    } else {
      // A route miss runs the action in Next.js's /_not-found/page entry,
      // whose work store route is /_not-found.
      setCurrentFetchRoute("/_not-found");
    }
    const previousHeadersPhase = options.setHeadersAccessPhase("action");
    try {
      actionResult = await runWithRootParamsUsage(
        { kind: "server-action" },
        action,
        rootParamsUsage,
      );
    } catch (error) {
      actionThrew = true;
      actionRedirect = getActionRedirect(error);
      if (!actionRedirect) {
        actionError = error;
        actionFailed = true;
        actionFailedWithError =
          getActionHttpFallbackStatus(error) === null && !isServerActionNotFoundError(error, null);
        if (actionFailedWithError) {
          logRequestError("[vinext] Server action error:", error);
          options.reportRequestError(
            error,
            {
              path: options.cleanPathname,
              method: options.request.method,
              headers: Object.fromEntries(options.request.headers.entries()),
            },
            {
              routerKind: "App Router",
              routePath: options.routePattern,
              routeType: "action",
              renderSource: "react-server-components-payload",
              revalidateReason: undefined,
            },
          );
        }
      }
    } finally {
      options.setHeadersAccessPhase(previousHeadersPhase);
      if (actionThrew) rootParamsUsage.transitionToRender();
    }

    // Next.js applies cache invalidations before the action's follow-up render
    // so updateTag() provides read-your-own-writes semantics even though its
    // public return type is void.
    await _drainPendingRevalidations();

    if (!actionRedirect) {
      if (!actionThrew) rootParamsUsage.transitionToRender();
      // Capture cookies/headers set during action execution so the caller can
      // apply them to the rendered page response. Mirrors Next.js'
      // `res.setHeader('set-cookie', ...)` path in app-render.tsx, which
      // flushes `requestStore.mutableCookies` onto the response before SSR
      // streaming begins. Without this, no-JS server-action form POSTs lose
      // cookies/headers — see issue #1483.
      //
      // Dedupe by name (last value wins) before returning, matching the
      // redirect branch below and the RSC paths. Next.js' mutable cookies are
      // a name-keyed `ResponseCookies` map, so two `cookies().set("x", ...)`
      // calls collapse to a single Set-Cookie; without this, the no-JS
      // non-redirect path would emit one Set-Cookie per call — see issue #1976.
      const actionPendingCookies = dedupePendingCookies(options.getAndClearPendingCookies());
      const actionDraftCookie = options.getDraftModeCookieHeader();
      const revalidationKind = resolveActionRevalidationKind(
        actionPendingCookies.length > 0 || Boolean(actionDraftCookie),
      );

      if (actionFailedWithError) {
        // Next.js rethrows the error of an action submitted without
        // JavaScript, so the server answers a plain 500 instead of rendering
        // an error boundary. Middleware headers and the action's cookies still
        // reach the response.
        options.clearRequestContext();
        const headers = new Headers();
        mergeMiddlewareResponseHeaders(headers, options.middlewareHeaders);
        headers.set("Cache-Control", SERVER_ACTION_CACHE_CONTROL);
        for (const cookie of actionPendingCookies) headers.append("Set-Cookie", cookie);
        if (actionDraftCookie) headers.append("Set-Cookie", actionDraftCookie);
        return internalServerErrorResponse(
          process.env.NODE_ENV === "production"
            ? undefined
            : "Server action failed: " + getServerActionFailureMessage(actionError),
          { headers },
        );
      }

      if (actionFailed) {
        return {
          kind: "form-state",
          formState: null,
          actionError,
          actionFailed,
          pendingCookies: actionPendingCookies,
          draftCookie: actionDraftCookie,
          revalidationKind,
        };
      }

      const formState = await loadOutsideRequestScopes(() =>
        options.decodeFormState(actionResult, body, serverManifest),
      );
      return {
        kind: "form-state",
        formState: formState ?? null,
        pendingCookies: actionPendingCookies,
        draftCookie: actionDraftCookie,
        revalidationKind,
      };
    }

    const actionPendingCookies = dedupePendingCookies(options.getAndClearPendingCookies());
    const actionDraftCookie = options.getDraftModeCookieHeader();
    const actionRevalidationKind = resolveActionRevalidationKind(
      actionPendingCookies.length > 0 || Boolean(actionDraftCookie),
    );
    options.clearRequestContext();

    const headers = new Headers();
    // Prefix the configured basePath onto the redirect target before it
    // becomes an absolute Location URL. Mirrors Next.js, which threads
    // basePath through `addPathPrefix(...)` for server-action redirects.
    const prefixedRedirectUrl = applyActionRedirectBasePath(
      actionRedirect.url,
      options.basePath ?? "",
    );
    headers.set("Location", new URL(prefixedRedirectUrl, options.request.url).toString());
    mergeMiddlewareResponseHeaders(headers, options.middlewareHeaders);
    for (const cookie of actionPendingCookies) {
      headers.append("Set-Cookie", cookie);
    }
    if (actionDraftCookie) {
      headers.append("Set-Cookie", actionDraftCookie);
    }
    setActionRevalidatedHeader(headers, actionRevalidationKind);

    return new Response(null, {
      status: 303,
      headers,
    });
  } catch (error) {
    if (isServerActionNotFoundError(error, null)) {
      return createActionNotFoundResponse(directActionId, {
        clearRequestContext: options.clearRequestContext,
        getAndClearPendingCookies: options.getAndClearPendingCookies,
      });
    }

    getAndClearActionRevalidationKind();
    options.getAndClearPendingCookies();
    logRequestError("[vinext] Server action payload parsing error:", error);
    options.reportRequestError(
      error,
      {
        path: options.cleanPathname,
        method: options.request.method,
        headers: Object.fromEntries(options.request.headers.entries()),
      },
      {
        routerKind: "App Router",
        routePath: options.routePattern,
        routeType: "action",
        renderSource: "react-server-components-payload",
        revalidateReason: undefined,
      },
    );
    options.clearRequestContext();
    return internalServerErrorResponse(
      process.env.NODE_ENV === "production"
        ? undefined
        : "Server action parsing failed: " + getServerActionFailureMessage(error),
    );
  }
}

/**
 * Render the response for a fetch (client-invoked) server action whose request
 * body exceeds the configured `serverActions.bodySizeLimit`.
 *
 * Next.js does not return a bare 413 here: it throws the body-exceeded error
 * before the action runs, then — for fetch actions — emits a Flight response
 * with status 500 carrying the rejected action result, so the nearest client
 * error boundary catches it (see action-handler.ts, the `isFetchAction` branch
 * of the generic error path). vinext mirrors that by rendering a Flight stream
 * with a rejected `returnValue: { ok: false }` and no page root (the action never ran, so
 * nothing was revalidated and the page render is skipped). A bare 413 plain
 * response would bypass the boundary and surface the wrong status/content-type.
 */
async function renderFetchActionBodyExceededResponse<
  TElement,
  TRoute extends AppServerActionRoute,
  TInterceptOpts,
  TTemporaryReferences,
  TPage,
>(
  options: HandleServerActionRscRequestOptions<
    TElement,
    TRoute,
    TInterceptOpts,
    TTemporaryReferences,
    TPage
  >,
): Promise<Response> {
  const error = createBodyExceededError(options.maxActionBodySizeLabel);
  logRejectedActionResult(error);
  // Discard any side effects accumulated before the limit was hit.
  getAndClearActionRevalidationKind();
  options.getAndClearPendingCookies();

  const returnValue: AppServerActionReturnValue = {
    ok: false,
    data: createRejectedActionResult(options.sanitizeErrorForClient(error)),
  };
  const temporaryReferences = options.createTemporaryReferenceSet();
  const onRenderError = options.createRscOnErrorHandler(
    options.request,
    options.cleanPathname,
    options.currentRouteMatch?.route.pattern ?? options.cleanPathname,
    { renderSource: "react-server-components-payload", routeType: "action" },
  );
  const rscStream = await options.renderToReadableStream(
    { returnValue },
    { temporaryReferences, onError: onRenderError },
  );

  const headers = new Headers({
    "Content-Type": VINEXT_RSC_CONTENT_TYPE,
    Vary: VINEXT_RSC_VARY_HEADER,
  });
  applyEdgeRuntimeHeader(headers, options.isEdgeRuntime);
  mergeMiddlewareResponseHeaders(headers, options.middlewareHeaders);
  applyRscCompatibilityIdHeader(headers);

  return createServerActionRscResponse(
    rscStream,
    { status: 500, headers },
    options.clearRequestContext,
  );
}

/**
 * The page an action's re-render renders, with the interception's segment
 * config when it renders one: an intercepted re-render takes its config from
 * the interception's own loader tree, as on an intercepted navigation.
 */
async function resolveActionRerender<
  TElement,
  TRoute extends AppServerActionRoute,
  TInterceptOpts,
  TTemporaryReferences,
  TPage,
>(
  options: HandleServerActionRscRequestOptions<
    TElement,
    TRoute,
    TInterceptOpts,
    TTemporaryReferences,
    TPage
  >,
  match: AppServerActionMatch<TRoute>,
) {
  const target = await resolveAppPageActionRerenderTarget({
    cleanPathname: options.currentRoutePathname,
    currentParams: match.params,
    currentRoute: match.route,
    findIntercept: options.findIntercept,
    getRouteParamNames: options.getRouteParamNames,
    getSourceRoute: options.getSourceRoute,
    isRscRequest: true,
    toInterceptOpts: options.toInterceptOpts,
  });
  // Hydrate the re-render target before reading its page module.
  await options.ensureRouteLoaded?.(target.route, target.interceptOpts);
  const interceptConfig = target.interceptOpts
    ? resolveAppPageInterceptSegmentConfig(
        target.route as AppPageInterceptSegmentConfigRoute,
        target.interceptOpts as unknown as AppPageInterceptSegmentConfigOptions,
      )
    : null;
  return { interceptConfig, target };
}

export async function handleServerActionRscRequest<
  TElement,
  TRoute extends AppServerActionRoute,
  TInterceptOpts,
  TTemporaryReferences,
  TPage = unknown,
>(
  options: HandleServerActionRscRequestOptions<
    TElement,
    TRoute,
    TInterceptOpts,
    TTemporaryReferences,
    TPage
  >,
): Promise<Response | null> {
  if (options.request.method.toUpperCase() !== "POST" || !options.actionId) {
    return null;
  }
  // Narrowed copy for the loader closures below.
  const actionId = options.actionId;

  const csrfResponse = validateCsrfOrigin(options.request, options.allowedOrigins);
  if (csrfResponse) return csrfResponse;

  // Like Next.js' getActionModIdOrError(), reject an id this deployment can't
  // have produced before loading anything for it: 400 when it is malformed,
  // 409 when it is plausible but not plugin-rsc's (Next.js' own format).
  if (!isPluginRscServerActionId(actionId)) {
    return createActionNotFoundResponse(actionId, {
      clearRequestContext: options.clearRequestContext,
      getAndClearPendingCookies: options.getAndClearPendingCookies,
    });
  }

  const contentLength = parseInt(options.request.headers.get("content-length") || "0", 10);
  if (contentLength > options.maxActionBodySize) {
    if (options.request.body) {
      void options.request.body.cancel().catch(() => {});
    }
    return renderFetchActionBodyExceededResponse(options);
  }

  try {
    let action: AppServerActionFunction | undefined;
    if (options.contentType.startsWith("multipart/form-data")) {
      let loadedAction: unknown;
      try {
        loadedAction = await loadOutsideRequestScopes(() => options.loadServerAction(actionId));
      } catch (error) {
        if (isServerActionNotFoundError(error, options.actionId)) {
          return createActionNotFoundResponse(options.actionId, {
            clearRequestContext: options.clearRequestContext,
            getAndClearPendingCookies: options.getAndClearPendingCookies,
          });
        }

        throw error;
      }

      if (
        !isAppServerActionFunction(loadedAction) ||
        (requiresRegisteredServerReferenceMatch(options.actionId) &&
          !matchesRegisteredServerReference(loadedAction, options.actionId))
      ) {
        return createActionNotFoundResponse(options.actionId, {
          clearRequestContext: options.clearRequestContext,
          getAndClearPendingCookies: options.getAndClearPendingCookies,
        });
      }
      action = loadedAction;
    }

    let body: string | FormData;
    try {
      body = options.contentType.startsWith("multipart/form-data")
        ? await options.readFormDataWithLimit(options.request, options.maxActionBodySize)
        : await options.readBodyWithLimit(options.request, options.maxActionBodySize);
    } catch (error) {
      if (isRequestBodyTooLarge(error)) {
        return renderFetchActionBodyExceededResponse(options);
      }
      throw error;
    }

    const payloadResponse = await validateServerActionPayload(body);
    if (payloadResponse) {
      clearRejectedActionSideEffects(options.getAndClearPendingCookies);
      options.clearRequestContext();
      return payloadResponse;
    }

    if (action === undefined) {
      let loadedAction: unknown;
      try {
        loadedAction = await loadOutsideRequestScopes(() => options.loadServerAction(actionId));
      } catch (error) {
        if (isServerActionNotFoundError(error, options.actionId)) {
          return createActionNotFoundResponse(options.actionId, {
            clearRequestContext: options.clearRequestContext,
            getAndClearPendingCookies: options.getAndClearPendingCookies,
          });
        }

        throw error;
      }

      if (
        !isAppServerActionFunction(loadedAction) ||
        (requiresRegisteredServerReferenceMatch(options.actionId) &&
          !matchesRegisteredServerReference(loadedAction, options.actionId))
      ) {
        return createActionNotFoundResponse(options.actionId, {
          clearRequestContext: options.clearRequestContext,
          getAndClearPendingCookies: options.getAndClearPendingCookies,
        });
      }
      action = loadedAction;
    }

    const serverManifest = createRouteServerManifest(
      options.createServerManifest(),
      options.validateActionReferences,
    );
    const temporaryReferences = options.createTemporaryReferenceSet();
    const args = await loadOutsideRequestScopes(() =>
      options.decodeReply(body, serverManifest, { temporaryReferences }),
    );
    let returnValue: AppServerActionReturnValue;
    let actionRedirect: AppServerActionRedirect | null = null;
    let actionStatus = 200;
    let actionThrew = false;
    const actionWasForwarded = Boolean(options.request.headers.get(ACTION_FORWARDED_HEADER));
    const rootParamsUsage = createRootParamsUsageController();
    // Like Next.js, the action runs with its page's implicit tags, so cache
    // reads inside it observe path invalidations, including its own
    // revalidatePath().
    if (options.currentRouteMatch) {
      setCurrentFetchSoftTags(
        buildServerActionPageTags(options.currentRouteMatch.route, options.cleanPathname),
      );
      // Next.js runs an intercepted action, as it renders after it, in the
      // interception page's work store. The route comes from the intercept's
      // metadata alone: its modules load only if the re-render needs them.
      const intercept = options.findIntercept(options.currentRoutePathname);
      const interceptRoute =
        intercept && options.getSourceRoute(intercept.sourceRouteIndex)
          ? appPageInterceptRouteName(intercept.sourcePageSegments)
          : null;
      setCurrentFetchRoute(
        interceptRoute ?? patternToNextRoute(options.currentRouteMatch.route.pattern),
      );
    } else {
      // A route miss runs the action, and renders its not-found page after it,
      // in Next.js's /_not-found/page entry, whose work store route is
      // /_not-found.
      setCurrentFetchRoute("/_not-found");
    }
    const previousHeadersPhase = options.setHeadersAccessPhase("action");
    try {
      try {
        validateServerActionArgs(args);
        const data = await runWithRootParamsUsage(
          { kind: "server-action" },
          () => action.apply(null, args),
          rootParamsUsage,
        );
        returnValue = { ok: true, data };
      } catch (error) {
        actionThrew = true;
        actionRedirect = getActionRedirect(error);
        if (actionRedirect) {
          returnValue = { ok: true, data: undefined };
        } else {
          const httpFallbackStatus = getActionHttpFallbackStatus(error);
          if (httpFallbackStatus !== null) {
            actionStatus = httpFallbackStatus;
            returnValue = { ok: false, data: error };
          } else {
            actionStatus = 500;
            logRejectedActionResult(error);
            returnValue = {
              ok: false,
              data: createRejectedActionResult(options.sanitizeErrorForClient(error)),
            };
          }
        }
      }
    } finally {
      options.setHeadersAccessPhase(previousHeadersPhase);
      if (actionThrew && !actionWasForwarded) rootParamsUsage.transitionToRender();
    }

    // Keep the synchronous next/cache API surface while ensuring the Flight
    // rerender cannot observe data that its action just invalidated.
    await _drainPendingRevalidations();

    if (actionRedirect) {
      const actionPendingCookies = dedupePendingCookies(options.getAndClearPendingCookies());
      const actionDraftCookie = options.getDraftModeCookieHeader();
      const actionRevalidationKind = resolveActionRevalidationKind(
        actionPendingCookies.length > 0 || Boolean(actionDraftCookie),
      );
      const redirectHeaders = new Headers({
        "Content-Type": VINEXT_RSC_CONTENT_TYPE,
        Vary: VINEXT_RSC_VARY_HEADER,
      });
      applyEdgeRuntimeHeader(redirectHeaders, options.isEdgeRuntime);
      mergeActionRedirectSourceHeaders(redirectHeaders, options.sourceConfigHeaders ?? null);
      mergeActionRedirectSourceHeaders(redirectHeaders, options.middlewareHeaders);
      // As in Next.js, the action's policy replaces the source path's, and
      // only a streamed target's own policy replaces it in turn.
      applyCdnResponseHeaders(redirectHeaders, { cacheControl: SERVER_ACTION_CACHE_CONTROL });
      applyRscCompatibilityIdHeader(redirectHeaders);
      // Prefix basePath onto the redirect target. The client-side handler in
      // app-browser-entry reads ACTION_REDIRECT_HEADER and calls
      // window.location.assign/replace verbatim, so the value must already
      // be a basePath-prefixed URL.
      const actionRedirectUrl = applyActionRedirectBasePath(
        actionRedirect.url,
        options.basePath ?? "",
      );
      redirectHeaders.set(ACTION_REDIRECT_HEADER, actionRedirectUrl);
      redirectHeaders.set(ACTION_REDIRECT_TYPE_HEADER, actionRedirect.type);
      redirectHeaders.set(ACTION_REDIRECT_STATUS_HEADER, String(actionRedirect.status));
      for (const cookie of actionPendingCookies) {
        redirectHeaders.append("Set-Cookie", cookie);
      }
      if (actionDraftCookie) redirectHeaders.append("Set-Cookie", actionDraftCookie);
      setActionRevalidatedHeader(redirectHeaders, actionRevalidationKind);

      const redirectTarget = resolveInternalActionRedirectTarget(
        actionRedirectUrl,
        options.request.url,
        options.basePath ?? "",
      );
      // As in Next.js, a fetch action's redirect is not an HTTP redirect: the
      // client reads x-action-redirect, so the response stays 200 whether or
      // not it streams the target's render. Only the progressive form POST
      // answers 303 with a Location header. redirectHeaders already holds the
      // source path's config headers, so every branch is marked as applied.
      if (!redirectTarget) {
        options.clearRequestContext();
        return markAppRscResponseConfigHeadersApplied(
          new Response(null, {
            status: 200,
            headers: withoutRscBodyHeaders(redirectHeaders),
          }),
        );
      }

      let targetResponse: Response | null = null;
      try {
        const targetRequest = await createActionRedirectTargetRequest({
          actionMiddlewareHeaders: options.middlewareHeaders,
          actionMiddlewareRequestHeaders: options.middlewareRequestHeaders,
          // Project the action middleware's Set-Cookie mutations (session
          // rotation or deletion) into the internal target request first; the
          // action's own cookies().set() calls land after middleware and win for
          // the same name, matching Next.js' forwarded-cookie ordering.
          pendingCookies: [
            ...(options.sourceConfigHeaders?.getSetCookie() ?? []),
            ...(options.middlewareHeaders?.getSetCookie() ?? []),
            ...actionPendingCookies,
            ...(actionDraftCookie ? [actionDraftCookie] : []),
          ],
          request: options.request,
          sourceConfigHeaders: options.sourceConfigHeaders ?? null,
          url: redirectTarget,
        });
        targetResponse = await dispatchActionRedirectTarget({
          basePath: options.basePath ?? "",
          dispatch: options.dispatchRedirectTargetRequest,
          request: targetRequest,
        });
      } catch (error) {
        console.error("[vinext] Failed to dispatch server action redirect target:", error);
      }
      if (
        !targetResponse ||
        !targetResponse.headers.get("content-type")?.startsWith(VINEXT_RSC_CONTENT_TYPE) ||
        !targetResponse.body
      ) {
        targetResponse?.body?.cancel().catch(() => {});
        options.clearRequestContext();
        return markAppRscResponseConfigHeadersApplied(
          new Response(null, {
            status: 200,
            headers: withoutRscBodyHeaders(redirectHeaders),
          }),
        );
      }

      mergeActionRedirectTargetHeaders(redirectHeaders, targetResponse.headers);
      return markStreamedActionRedirectResponse(
        markAppRscResponseConfigHeadersApplied(
          createServerActionRscResponse(
            targetResponse.body,
            { status: 200, headers: redirectHeaders },
            options.clearRequestContext,
          ),
        ),
      );
    }

    const actionPendingCookies = dedupePendingCookies(options.getAndClearPendingCookies());
    const actionDraftCookie = options.getDraftModeCookieHeader();
    const actionRevalidationKind = resolveActionRevalidationKind(
      actionPendingCookies.length > 0 || Boolean(actionDraftCookie),
    );

    // HTTP access fallbacks always rerender so the page's fallback boundary and
    // metadata are included. Generic errors only rerender after revalidation.
    // Forwarded generic actions never render because this worker does not own
    // the page, but HTTP fallbacks always rerender in Next.js.
    const isHttpFallback = actionStatus === 401 || actionStatus === 403 || actionStatus === 404;
    const shouldSkipPageRendering =
      !isHttpFallback &&
      (actionWasForwarded || actionRevalidationKind === ACTION_DID_NOT_REVALIDATE);
    if (shouldSkipPageRendering) {
      const onRenderError = options.createRscOnErrorHandler(
        options.request,
        options.cleanPathname,
        options.currentRouteMatch?.route.pattern ?? options.cleanPathname,
        { renderSource: "react-server-components-payload", routeType: "action" },
      );
      const rscStream = await options.renderToReadableStream(
        { returnValue },
        { temporaryReferences, onError: onRenderError },
      );

      const actionHeaders = new Headers({
        "Content-Type": VINEXT_RSC_CONTENT_TYPE,
        Vary: VINEXT_RSC_VARY_HEADER,
      });
      applyEdgeRuntimeHeader(actionHeaders, options.isEdgeRuntime);
      mergeMiddlewareResponseHeaders(actionHeaders, options.middlewareHeaders);
      applyRscCompatibilityIdHeader(actionHeaders);
      for (const cookie of actionPendingCookies) {
        actionHeaders.append("Set-Cookie", cookie);
      }
      if (actionDraftCookie) actionHeaders.append("Set-Cookie", actionDraftCookie);
      setActionRevalidatedHeader(actionHeaders, actionRevalidationKind);

      return createServerActionRscResponse(
        rscStream,
        {
          status: options.middlewareStatus ?? actionStatus,
          headers: actionHeaders,
        },
        options.clearRequestContext,
      );
    }

    if (!actionThrew) rootParamsUsage.transitionToRender();

    const match = options.currentRouteMatch;
    let element: TElement;
    let errorPattern = match ? match.route.pattern : options.cleanPathname;
    let renderedPathAndSearch: string | null = null;
    let actionRerenderIsEdgeRuntime = options.isEdgeRuntime;
    const actionRerenderIsRscRequest = true;
    // The re-render is a page render: its after() work can't call request
    // APIs, unlike the action's.
    let rerenderScope: PageRenderScope | null = null;
    const runInRerenderScope = <T>(fn: () => T): T =>
      rerenderScope ? runInPageRenderScope(rerenderScope, fn) : fn();
    if (match) {
      // Resolved only here, so actions that redirect or skip the re-render
      // never load its page modules.
      const { target: actionRerenderTarget, interceptConfig: actionInterceptConfig } =
        await resolveActionRerender(options, match);
      // An intercepted re-render names the intercepting route in cache-scope
      // errors, as Next.js' work store for that page does.
      if (actionInterceptConfig) {
        setRequestRoutePattern(appPageInterceptRoutePattern(actionInterceptConfig));
      }

      // Use the full navigationParams (not narrowed params) as the merge base so
      // interception-specific extras from a source-route intercept survive the
      // slot param merge — mirroring the dispatch ISR path in app-page-dispatch.ts.
      // The `as` cast is safe because TInterceptOpts is always produced by toInterceptOpts
      // in app-rsc-entry.ts with the same structural shape. Tightening the generic constraint
      // on TInterceptOpts would remove this cast but requires updating all callers.
      const resolvedActionNavigationParams = resolveAppPageNavigationParams(
        actionRerenderTarget.route,
        actionRerenderTarget.navigationParams,
        options.cleanPathname,
        actionRerenderTarget.interceptOpts as Parameters<typeof resolveAppPageNavigationParams>[3],
      );
      if (actionInterceptConfig) actionRerenderIsEdgeRuntime = actionInterceptConfig.isEdgeRuntime;
      // An intercepted re-render renders the interception, not its source route.
      const actionRerenderRoute =
        appPageInterceptRouteName(
          (
            actionRerenderTarget.interceptOpts as
              | Pick<AppPageInterceptSegmentConfigOptions, "interceptSourcePageSegments">
              | null
              | undefined
          )?.interceptSourcePageSegments,
        ) ?? patternToNextRoute(actionRerenderTarget.route.pattern);
      rerenderScope = createPageRenderScope(actionRerenderRoute);
      const actionRerenderDynamicConfig = actionInterceptConfig
        ? actionInterceptConfig.dynamicConfig
        : options.resolveRouteDynamicConfig?.(actionRerenderTarget.route);
      const actionRerenderSearchParams = prepareActionPageRerenderContext({
        draftModeCookie: actionDraftCookie,
        draftModeSecret: options.draftModeSecret,
        dynamicConfig: actionRerenderDynamicConfig,
        request: options.request,
        routePattern: actionRerenderTarget.route.pattern,
        searchParams: options.searchParams,
      });
      options.setNavigationContext({
        pathname: options.cleanPathname,
        searchParams: actionRerenderSearchParams,
        params: resolvedActionNavigationParams,
      });
      const sourceRootParams = resolveAppPageInterceptionSourceRootParams(
        actionRerenderTarget.route,
        actionRerenderTarget.params,
        actionRerenderTarget.interceptOpts,
      );
      if (sourceRootParams) setRootParams(sourceRootParams);
      const renderedSearch = options.searchParams.toString();
      renderedPathAndSearch = renderedSearch
        ? `${options.cleanPathname}?${renderedSearch}`
        : options.cleanPathname;
      setCurrentFetchCacheMode(
        actionInterceptConfig
          ? actionInterceptConfig.fetchCacheMode
          : (options.resolveRouteFetchCacheMode?.(actionRerenderTarget.route) ?? null),
      );
      setCurrentFetchRevalidate(
        actionInterceptConfig
          ? actionInterceptConfig.revalidateSeconds
          : (options.resolveRouteRevalidateSeconds?.(actionRerenderTarget.route) ?? null),
      );
      setCurrentForceDynamicFetchDefault(actionRerenderDynamicConfig === "force-dynamic");
      setCurrentFetchSoftTags(
        buildServerActionPageTags(actionRerenderTarget.route, options.cleanPathname),
      );
      // An intercepted re-render is the interception's own page in Next.js.
      setCurrentFetchRoute(actionRerenderRoute);
      const buildActionRerenderElement = () =>
        options.buildPageElement({
          cleanPathname: options.cleanPathname,
          interceptOpts: actionRerenderTarget.interceptOpts,
          isRscRequest: actionRerenderIsRscRequest,
          mountedSlotsHeader: options.mountedSlotsHeader,
          params: actionRerenderTarget.params,
          request: options.request,
          route: actionRerenderTarget.route,
          searchParams: actionRerenderSearchParams,
          renderMode: APP_RSC_RENDER_MODE_NAVIGATION,
          isForceStatic: actionRerenderDynamicConfig === "force-static",
          observeMetadataSearchParamsAccess: actionRerenderDynamicConfig !== "force-static",
          observePageSearchParamsAccess: actionRerenderDynamicConfig !== "force-static",
        });
      element =
        actionWasForwarded && isHttpFallback
          ? await runWithRootParamsUsage({ kind: "route" }, async () =>
              runInRerenderScope(buildActionRerenderElement),
            )
          : runInRerenderScope(buildActionRerenderElement);
      errorPattern = actionRerenderTarget.route.pattern;
    } else {
      const actionRouteId = options.createPayloadRouteId(options.cleanPathname, null);
      // Without a route, the re-render is Next.js's /_not-found page, and
      // its cache-scope errors name that route.
      setRequestRoutePattern(NOT_FOUND_PAGE_ROUTE);
      rerenderScope = createPageRenderScope(NOT_FOUND_PAGE_ROUTE);
      element = runInRerenderScope(() => options.createNotFoundElement(actionRouteId));
    }

    const onRenderError = options.createRscOnErrorHandler(
      options.request,
      options.cleanPathname,
      errorPattern,
      { renderSource: "react-server-components-payload", routeType: "action" },
    );
    const renderActionRerender = () =>
      runInRerenderScope(() =>
        options.renderToReadableStream(
          { root: element, returnValue },
          { temporaryReferences, onError: onRenderError },
        ),
      );
    const rscStream = await (actionWasForwarded && isHttpFallback
      ? runWithRootParamsUsage({ kind: "route" }, renderActionRerender)
      : renderActionRerender());

    const actionHeaders = new Headers({
      "Content-Type": VINEXT_RSC_CONTENT_TYPE,
      Vary: VINEXT_RSC_VARY_HEADER,
    });
    applyEdgeRuntimeHeader(actionHeaders, actionRerenderIsEdgeRuntime);
    mergeMiddlewareResponseHeaders(actionHeaders, options.middlewareHeaders);
    applyRscCompatibilityIdHeader(actionHeaders);
    setActionRevalidatedHeader(actionHeaders, actionRevalidationKind);
    // A rewrite can give the re-render another query than the page had, and
    // its client pages read this one, as after a navigation.
    if (renderedPathAndSearch !== null) {
      actionHeaders.set(
        VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
        encodeURIComponent(renderedPathAndSearch),
      );
    }
    const actionResponse = createServerActionRscResponse(
      rscStream,
      {
        status: options.middlewareStatus ?? actionStatus,
        headers: actionHeaders,
      },
      options.clearRequestContext,
    );
    if (actionPendingCookies.length > 0 || actionDraftCookie) {
      for (const cookie of actionPendingCookies) {
        actionResponse.headers.append("Set-Cookie", cookie);
      }
      if (actionDraftCookie) actionResponse.headers.append("Set-Cookie", actionDraftCookie);
    }
    return actionResponse;
  } catch (error) {
    getAndClearActionRevalidationKind();
    return createServerActionErrorResponse(error, {
      cleanPathname: options.cleanPathname,
      clearRequestContext: options.clearRequestContext,
      getAndClearPendingCookies: options.getAndClearPendingCookies,
      reportRequestError: options.reportRequestError,
      request: options.request,
      routePattern: options.currentRouteMatch?.route.pattern ?? options.cleanPathname,
    });
  }
}
