/**
 * next/router shim
 *
 * Provides useRouter() hook and Router singleton for Pages Router.
 * Backed by the browser History API. Supports client-side navigation
 * by fetching new page data and re-rendering the React root.
 */
import {
  useState,
  useEffect,
  useMemo,
  useContext,
  useLayoutEffect,
  Fragment,
  Component,
  StrictMode,
  createElement,
  type ReactElement,
  type ReactNode,
  type ComponentType,
} from "react";
import type { UrlObject as NodeUrlObject } from "node:url";
import type { ParsedUrlQuery } from "node:querystring";
import type {
  BaseContext,
  NextComponentType,
  NextPageContext,
} from "@vinext/types/next/upstream/dist/shared/lib/utils";
import { AppRouterContext, type AppRouterInstance } from "./internal/app-router-context.js";
import { RouterContext } from "./internal/router-context.js";
import {
  applyVinextLocaleGlobals,
  extractVinextNextDataJson,
  parseVinextNextDataJson,
  type VinextNextData,
} from "../client/vinext-next-data.js";
import { isValidModulePath } from "../client/validate-module-path.js";
import {
  getPagesMiddlewareDataHref,
  matchesPagesMiddlewarePath,
  prefetchPagesData,
  resolvePagesDataNavigationTarget,
  type PagesDataTarget,
} from "./internal/pages-data-target.js";
import {
  getAppRouterMarkerKey,
  getPagesRouterComponentsMap,
  hasAppRouterMarker,
  hasAppRouterMarkers,
  markAppRouteDetectedOnPrefetch,
} from "./internal/app-route-detection.js";
import {
  recordRenderedPagesRoute,
  type PagesRouterComponentsMap,
} from "./internal/pages-router-components.js";
import {
  dedupedPagesDataFetch,
  evictPagesDataCache,
  fetchCachedPagesData,
  fetchStaticPagesData,
  getPagesStaticDataCache,
} from "./internal/pages-data-fetch-dedup.js";
import { resolveDirectHybridClientRouteOwner } from "./internal/hybrid-client-route-owner-direct.js";
import { installWindowNext, type PagesRouterPublicInstance } from "../client/window-next.js";
import { initScriptLoader, type ScriptProps } from "./script-loader.js";
import { isUnknownRecord } from "../utils/record.js";
import { isExternalUrl } from "../utils/external-url.js";
import { decodePercentEncodedUnreserved, sortRoutes, splitPathSegments } from "../routing/utils.js";
import {
  canonicalizeHrefPathname,
  isAbsoluteUrl,
  isAbsoluteOrProtocolRelativeUrl,
  isHashOnlyBrowserUrlChange,
  finishInterpolatedDoubleSlashPath,
  normalizePathTrailingSlash,
  toBrowserNavigationHref,
  toSameOriginAppPath,
  toSameOriginPath,
  getWindowOrigin,
  withBasePath,
} from "./url-utils.js";
import { hasBasePath, stripBasePath, removeTrailingSlash } from "../utils/base-path.js";
import { parseCookieHeader } from "../utils/parse-cookie.js";
import {
  addLocalePrefix,
  getDomainLocaleUrl,
  getLocalePathPrefix,
  type DomainLocale,
} from "../utils/domain-locale.js";
import {
  addQueryParam,
  mergeRewriteQuery,
  mergeRouteParamsIntoQuery,
  parseQueryString,
  type UrlQuery,
} from "../utils/query.js";
import { matchRoutePattern, routePattern, routePatternParts } from "../routing/route-pattern.js";
import { disableSmoothScrollDuringRouteTransition } from "./disable-smooth-scroll.js";
import { scrollToHashTarget } from "./hash-scroll.js";
import {
  installPagesRouterRuntime,
  setPagesRouterPopStateHandler,
  setStampInitialHistoryState,
} from "./pages-router-runtime.js";
import { assertSafeNavigationUrl } from "./url-safety.js";
import { matchPagesPattern } from "./internal/pages-data-url.js";
import {
  interpolateDynamicRouteHref,
  matchDynamicRouteParams,
  matchesDynamicRoute,
  resolveDynamicRouteHref,
} from "./internal/interpolate-as.js";
import { formatUrlObject, formatUrlObjectWithValidation } from "./internal/format-url-object.js";
import { normalizeRouterHref, resolvePagesRouterHref } from "./internal/normalize-router-href.js";
import { getCurrentRoutePathnameForWarning } from "./internal/route-pattern-for-warning.js";
import { addClientConfigDefaultLocale, getCurrentBrowserLocale } from "./client-locale.js";
import { getDeploymentId, NEXT_DEPLOYMENT_ID_HEADER } from "../utils/deployment-id.js";
import type { RequestContext } from "../config/config-matchers.js";
import { substituteDestinationParams } from "../config/destination-params.js";
import type { ClientRewrite } from "../client/client-rewrites.js";
import { execConfigSource } from "../config/config-source.js";
import { clientRewriteAppendsParams } from "../client/client-rewrite-params.js";

/** basePath from next.config.js, injected by the plugin at build time */
const __basePath: string = process.env.__NEXT_ROUTER_BASEPATH ?? "";
/** trailingSlash from next.config.js, injected by the plugin at build time */
const __trailingSlash: boolean = process.env.__VINEXT_TRAILING_SLASH === "true";
const __skipProxyUrlNormalize: boolean = process.env.__VINEXT_SKIP_PROXY_URL_NORMALIZE === "true";
/** experimental.scrollRestoration from next.config.js, injected by the plugin at build time */
const __scrollRestoration: boolean = process.env.__NEXT_SCROLL_RESTORATION === "true";

type ScrollPosition = { x: number; y: number };
const noopCommit = (): void => {};
const SCROLL_RESTORE_MAX_FRAMES = 60;
const SCROLL_RESTORE_TOLERANCE_PX = 1;

/**
 * A version of useLayoutEffect that doesn't warn during SSR.
 * `wrapWithRouterContext` is shared with the server-side Pages Router render
 * path, where a raw useLayoutEffect would log React's "useLayoutEffect does
 * nothing on the server" warning on every render. Same pattern as
 * `shims/image.tsx`; Next.js only runs the commit callback on the client.
 */
const useNonWarningLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

class PagesRouterCommitBoundary extends Component<{
  children?: ReactNode;
  onCommit: () => void;
  onError: (error: Error) => void;
}> {
  componentDidCatch(error: Error) {
    this.props.onError(error);
  }

  render() {
    return createElement(
      PagesRouterCommitBoundaryHelper,
      { onCommit: this.props.onCommit },
      this.props.children,
    );
  }
}

function PagesRouterCommitBoundaryHelper({
  children,
  onCommit,
}: {
  children?: ReactNode;
  onCommit: () => void;
}): ReactElement {
  useNonWarningLayoutEffect(() => {
    onCommit();
  }, [onCommit]);

  return createElement(Fragment, null, children);
}

function renderPagesRouterElement(
  element: ReactElement,
  scroll?: ScrollPosition | null,
): Promise<void> {
  const root = window.__VINEXT_ROOT__;
  if (!root) {
    return Promise.resolve();
  }

  cancelPreviousRenderCommit();
  commitRouterSnapshot();

  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      if (routerRuntimeState.cancelPendingRenderCommit === cancel) {
        routerRuntimeState.cancelPendingRenderCommit = null;
      }
      reject(new NavigationCancelledError("superseded"));
    };
    routerRuntimeState.cancelPendingRenderCommit = cancel;

    // Only clear the active render canceller if it still belongs to this
    // render; a superseded tree can commit late and must not null out the
    // canceller installed by a newer navigation.
    const clearIfCurrent = () => {
      if (routerRuntimeState.cancelPendingRenderCommit === cancel) {
        routerRuntimeState.cancelPendingRenderCommit = null;
      }
    };

    const isCurrent = () => routerRuntimeState.cancelPendingRenderCommit === cancel;
    const scrollHandler = async () => {
      if (scroll) {
        await restorePagesRouterScrollPosition(scroll, isCurrent);
      }
    };

    root.render(
      wrapWithRouterContext(
        element,
        () => {
          void (async () => {
            if (!isCurrent()) return;

            try {
              await scrollHandler();
              if (!isCurrent()) return;
              clearIfCurrent();
              resolve();
            } catch (err) {
              clearIfCurrent();
              reject(err);
            }
          })();
        },
        (error) => {
          clearIfCurrent();
          reject(error);
        },
      ),
    );
    if (!hasBrowserDocument()) {
      clearIfCurrent();
      resolve();
    }
  });
}

function hasBrowserDocument(): boolean {
  return typeof document !== "undefined" && document.documentElement !== undefined;
}

async function restorePagesRouterScrollPosition(
  scroll: ScrollPosition,
  shouldContinue: () => boolean,
): Promise<void> {
  if (!shouldContinue()) return;

  scrollToPagesRouterPosition(scroll);
  if (isAtScrollPosition(scroll)) return;

  let previousScrollPosition = getWindowScrollPosition();
  for (let frame = 0; frame < SCROLL_RESTORE_MAX_FRAMES; frame += 1) {
    await waitForNextAnimationFrame();
    if (!shouldContinue()) return;

    scrollToPagesRouterPosition(scroll);
    if (isAtScrollPosition(scroll)) return;

    const currentScrollPosition = getWindowScrollPosition();
    if (
      currentScrollPosition.x === previousScrollPosition.x &&
      currentScrollPosition.y === previousScrollPosition.y
    ) {
      // Scroll target is unreachable (e.g. the restored page is shorter than
      // the saved position). Stop retrying so routeChangeComplete is not
      // delayed by the full frame budget.
      break;
    }
    previousScrollPosition = currentScrollPosition;
  }
}

function scrollToPagesRouterPosition({ x, y }: ScrollPosition): void {
  if (!hasBrowserDocument()) {
    window.scrollTo(x, y);
    return;
  }

  disableSmoothScrollDuringRouteTransition(() => {
    window.scrollTo(x, y);
  });
}

function isAtScrollPosition({ x, y }: ScrollPosition): boolean {
  return (
    Math.abs(window.scrollX - x) <= SCROLL_RESTORE_TOLERANCE_PX &&
    Math.abs(window.scrollY - y) <= SCROLL_RESTORE_TOLERANCE_PX
  );
}

function waitForNextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => resolve());
      return;
    }

    setTimeout(resolve, 16);
  });
}

function canUseSessionStorageForScrollRestoration(): boolean {
  if (typeof window === "undefined") return false;

  try {
    const key = "__next";
    window.sessionStorage.setItem(key, key);
    window.sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

// The `experimental.scrollRestoration` manual opt-in is Pages-Router-only.
// Next.js sets `history.scrollRestoration = "manual"` inside the Router
// class constructor (.nextjs-ref/packages/next/src/shared/lib/router/
// router.ts around L892), which only runs when client/index.tsx hydrates a
// Pages Router document — a bare value import of next/router never flips
// it, and App Router owns its own scroll behavior. The vinext shim installs
// at module eval instead, so an App Router app that value-imports
// next/router for compat would otherwise disable the browser's native
// restoration. The App Router bootstrap stamps `window.next.appDir = true`
// at entry eval, before any client-component module (and therefore this
// shim) can evaluate, so it is a reliable router-mode gate even though this
// constant is computed at module eval. Folding the check into the constant
// (rather than only into installManualScrollRestoration) keeps every
// consumer Pages-Router-only — including the popstate handler's
// sessionStorage save/read branches, which would otherwise rely solely on
// the `__N: true` state filter to stay inert on App Router documents.
const manualScrollRestoration =
  __scrollRestoration &&
  typeof window !== "undefined" &&
  window.next?.appDir !== true &&
  "scrollRestoration" in window.history &&
  canUseSessionStorageForScrollRestoration();

function installManualScrollRestoration(): void {
  if (manualScrollRestoration) {
    window.history.scrollRestoration = "manual";
  }
}

type BeforePopStateCallback = (state: {
  url: string;
  as: string;
  options: TransitionOptions;
}) => boolean;

type UrlObject = NodeUrlObject;
type Url = string | UrlObject;

export type NextRouter = {
  /** Current pathname */
  pathname: string;
  /** Current route pattern (e.g., "/posts/[id]") */
  route: string;
  /** Query parameters */
  query: ParsedUrlQuery;
  /** Full URL including query string */
  asPath: string;
  /** Base path */
  basePath: string;
  /** Current locale */
  locale?: string;
  /** Available locales */
  locales?: readonly string[];
  /** Default locale */
  defaultLocale?: string;
  /** Configured domain locales */
  domainLocales?: VinextNextData["domainLocales"];
  /** Whether the active hostname matches a configured locale domain */
  isLocaleDomain: boolean;
  /** Whether the router is ready */
  isReady: boolean;
  /** Whether this is a preview */
  isPreview: boolean;
  /** Whether this is a fallback page */
  isFallback: boolean;

  /** Navigate to a new URL */
  push(url: Url, as?: Url, options?: TransitionOptions): Promise<boolean>;
  /** Replace current URL */
  replace(url: Url, as?: Url, options?: TransitionOptions): Promise<boolean>;
  /** Go back */
  back(): void;
  /** Go forward */
  forward(): void;
  /** Reload the page */
  reload(): void;
  /** Prefetch a page (injects <link rel="prefetch">) */
  prefetch(url: string, as?: string, options?: PrefetchOptions): Promise<void>;
  /** Register a callback to run before popstate navigation */
  beforePopState(cb: BeforePopStateCallback): void;
  /** Listen for route changes */
  events: RouterEvents;
};

/** Subset of Next.js's `PrefetchOptions` that vinext reads. */
type PrefetchOptions = {
  locale?: string | false;
};

type TransitionOptions = {
  _h?: 1;
  shallow?: boolean;
  scroll?: boolean;
  locale?: string | false;
  _vinextInterpolateDynamicRoute?: boolean;
  /** Document href a hydration query update (`_h: 1`) started on, kept across its redirects. */
  _vinextHydrationHref?: string;
};

type RouterEvents = {
  on(event: string, handler: (...args: unknown[]) => void): void;
  off(event: string, handler: (...args: unknown[]) => void): void;
  emit(event: string, ...args: unknown[]): void;
};

type PagesNavigationEventContext = {
  cancellationEmitted: boolean;
  url: string;
};

function createRouterEvents(): RouterEvents {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  return {
    on(event: string, handler: (...args: unknown[]) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      (listeners.get(event) as Set<(...args: unknown[]) => void>).add(handler);
    },
    off(event: string, handler: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(handler);
    },
    emit(event: string, ...args: unknown[]) {
      listeners.get(event)?.forEach((handler) => handler(...args));
    },
  };
}

type PagesRouterRuntimeState = {
  events: RouterEvents;
  components?: PagesRouterRuntimeComponents;
  currentHistoryKey?: string;
  historyKeyCounter: number;
  navigationId: number;
  activeAbortController: AbortController | null;
  activeNavigationEvent: PagesNavigationEventContext | null;
  cancelPendingRenderCommit: (() => void) | null;
  beforePopStateCb?: BeforePopStateCallback;
  lastPathnameAndSearch: string;
  lastHash: string;
  /** The in-flight post-hydration query update (`_h: 1`), if any, and the href it started on. */
  hydrationQueryUpdate: { navigationId: number; href: string } | null;
  isFirstPopStateEvent: boolean;
  routerDidNavigate: boolean;
  deprecatedEventBridgeInstalled: boolean;
  pagesRouterReady: boolean;
  /**
   * The router snapshot of the last committed router state change (see
   * `commitRouterSnapshot`). `token` grows by one per commit, so the provider
   * can tell a newer commit from the state it already holds.
   */
  committedRouterSnapshot: CommittedRouterSnapshot | null;
  publicRouter?: Record<string, unknown>;
  /** Registered by the Pages client entry; see `_registerPagesRouteAnnouncer`. */
  routeAnnouncer?: ComponentType<{ asPath: string }>;
};

type PagesRouterRuntimeComponents = {
  CommitBoundary: ComponentType<{
    children?: ReactNode;
    onCommit: () => void;
    onError: (error: Error) => void;
  }>;
  Provider: ComponentType<{ children: ReactNode }>;
};

const PAGES_ROUTER_RUNTIME_STATE_KEY = Symbol.for("vinext.pagesRouter.runtimeState");

function createPagesRouterRuntimeState(): PagesRouterRuntimeState {
  return {
    events: createRouterEvents(),
    historyKeyCounter: 0,
    navigationId: 0,
    activeAbortController: null,
    activeNavigationEvent: null,
    cancelPendingRenderCommit: null,
    lastPathnameAndSearch:
      typeof window !== "undefined" ? window.location.pathname + window.location.search : "",
    lastHash: typeof window !== "undefined" ? window.location.hash : "",
    hydrationQueryUpdate: null,
    isFirstPopStateEvent: true,
    routerDidNavigate: false,
    deprecatedEventBridgeInstalled: false,
    pagesRouterReady: typeof window === "undefined" || !shouldDeferInitialPagesRouterReady(),
    committedRouterSnapshot: null,
  };
}

function getPagesRouterRuntimeState(): PagesRouterRuntimeState {
  // Server-side module instances should stay isolated by normal module scope:
  // there is no browser history to coordinate, and a process-global state object
  // would only make test/module resets leak between independent SSR renders.
  if (typeof window === "undefined") return createPagesRouterRuntimeState();

  // In a real browser `window === globalThis`, so this still deduplicates
  // independently bundled next/router module instances. In tests, though,
  // each mocked document gets its own `window`; storing on the process global
  // would leak router state across independent browser documents.
  const globalObject = window as Window & {
    [PAGES_ROUTER_RUNTIME_STATE_KEY]?: PagesRouterRuntimeState;
  };
  const existing = globalObject[PAGES_ROUTER_RUNTIME_STATE_KEY];
  if (existing) return existing;

  const state = createPagesRouterRuntimeState();
  globalObject[PAGES_ROUTER_RUNTIME_STATE_KEY] = state;
  return state;
}

const routerRuntimeState = getPagesRouterRuntimeState();
const routerEvents = routerRuntimeState.events;

function getPagesRouterRuntimeComponents(): PagesRouterRuntimeComponents {
  const existing = routerRuntimeState.components;
  if (existing) return existing;

  // Vite can evaluate next/router in both the client entry and page chunks.
  // React element types must stay identical across those module instances, or
  // same-route navigations remount the page and lose Next.js' state continuity.
  const components: PagesRouterRuntimeComponents = {
    CommitBoundary: PagesRouterCommitBoundary,
    Provider: PagesRouterProvider,
  };
  routerRuntimeState.components = components;
  return components;
}

function resolvePagesUrlPath(formatted: string): string {
  if (typeof window === "undefined") return formatted;

  const routePathname =
    window.__NEXT_DATA__?.page ?? stripBasePath(window.location.pathname, __basePath);
  const visibleAsPath =
    stripBasePath(window.location.pathname, __basePath) + window.location.search;
  return resolvePagesRouterHref(
    formatted,
    { pathname: routePathname, asPath: formatted.startsWith("#") ? visibleAsPath : routePathname },
    __basePath,
  );
}

function hasUrlObjectAuthority(url: UrlObject): boolean {
  return Boolean(url.host || url.hostname || url.slashes);
}

// Checks the brand tag rather than `instanceof`, so a URL from another realm
// (an iframe) matches too.
function isWhatwgUrl(url: UrlObject | URL): url is URL {
  return Object.prototype.toString.call(url) === "[object URL]";
}

function canonicalizeNavigationUrl(url: Url): Url {
  if (typeof url === "string") return canonicalizeHrefPathname(url);
  if (!url.pathname) return url;
  if (
    (url.protocol || hasUrlObjectAuthority(url)) &&
    toSameOriginPath(formatUrlObject(url)) === null
  ) {
    return url;
  }
  const pathname = decodePercentEncodedUnreserved(url.pathname);
  if (pathname === url.pathname) return url;
  // A WHATWG URL keeps its fields on prototype accessors, which a spread drops.
  if (isWhatwgUrl(url)) {
    const canonical = new URL(url.href);
    canonical.pathname = pathname;
    return canonical;
  }
  return { ...url, pathname };
}

function resolveUrl(url: string | UrlObject, resolveQueryFromRoute = false): string {
  if (typeof url === "string") return url;
  const formatted = formatUrlObject(url);
  if (url.protocol || hasUrlObjectAuthority(url) || url.pathname) {
    return resolvePagesUrlPath(formatted);
  }
  const visiblePathname =
    typeof window === "undefined" ? "/" : stripBasePath(window.location.pathname, __basePath);
  const routePathname = typeof window === "undefined" ? undefined : window.__NEXT_DATA__?.page;
  const matchingDynamicRoute =
    resolveQueryFromRoute &&
    formatted.startsWith("?") &&
    routePathname &&
    extractRouteParamNames(routePathname).length > 0 &&
    extractRouteParamsFromPath(routePathname, removeNavigationLocalePrefix(visiblePathname)) !==
      null
      ? routePathname
      : undefined;
  const base =
    typeof window === "undefined"
      ? "/"
      : (matchingDynamicRoute ??
        (formatted ? visiblePathname : (routePathname ?? visiblePathname)));
  const currentSearch =
    formatted.startsWith("#") && typeof window !== "undefined" ? window.location.search : "";
  return resolvePagesUrlPath(base + currentSearch + formatted);
}

function toPreparedSameOriginPath(url: string): string | null {
  const appPath = toSameOriginAppPath(url, __basePath);
  if (appPath !== null) return appPath;
  if (!isAbsoluteUrl(url)) return null;
  const localPath = toSameOriginPath(url);
  if (localPath === null) return null;
  // Next.js leaves credentialed URLs outside basePath absolute in prepareUrlAs,
  // then hard-navigates them. Its literal origin prefix cannot strip credentials.
  const parsed = new URL(url);
  return parsed.username || parsed.password ? null : localPath;
}

/** Next.js only strips a same-origin URL when the origin is a literal prefix. */
function credentialedSameOriginHref(url: Url | undefined): string | undefined {
  if (!url) return undefined;
  const href = resolveUrl(url);
  try {
    const parsed = new URL(href, window.location.href);
    if (!parsed.username && !parsed.password) return undefined;
  } catch {
    return undefined;
  }
  return toSameOriginPath(href) !== null ? href : undefined;
}

function hasUrlObjectQuery(url: UrlObject): boolean {
  return typeof url.query === "string"
    ? url.query.length > 0
    : url.query !== null && typeof url.query === "object" && Object.keys(url.query).length > 0;
}

function inheritsVisiblePath(url: UrlObject): boolean {
  return (
    !url.pathname &&
    (hasUrlObjectQuery(url) ||
      (typeof url.search === "string" && url.search.length > 0) ||
      (typeof url.hash === "string" && url.hash.length > 0))
  );
}

function prepareUrl(url: Url): Url {
  const routePathname = getCurrentRoutePathnameForWarning();
  if (typeof url === "string") {
    const normalized = normalizeRouterHref(url, routePathname);
    return normalized === url ? url : resolvePagesUrlPath(normalized);
  }
  const formatted = formatUrlObjectWithValidation(url);
  const normalized = normalizeRouterHref(formatted, routePathname);
  if (normalized === formatted) return url;

  if (!hasUrlObjectAuthority(url) && (url.protocol || url.pathname)) {
    return resolvePagesUrlPath(normalized);
  }

  // Keep pathless objects identifiable so resolveUrl can inherit the current
  // visible pathname and query after normalizing a hash-only input.
  if (!url.pathname && normalized.startsWith("#")) return { ...url, hash: normalized };

  return normalized;
}

/**
 * Next.js's internal `_h` replacement receives browser-visible URLs, which may
 * already contain basePath and a locale prefix. Convert those back to app
 * paths before the normal history/data URL builders run; otherwise basePath is
 * added twice and locale-domain routing can turn a same-document hydration
 * update into an external navigation.
 */
function normalizeHydrationNavigationUrl(url: string): string {
  try {
    const parsed = new URL(url, window.location.href);
    const origin = getWindowOrigin();
    if (!origin || parsed.origin !== origin) return url;
    return stripBasePath(parsed.pathname, __basePath) + parsed.search + parsed.hash;
  } catch {
    return url;
  }
}

/**
 * A fallback render's hydration update passes the render route without its
 * locale prefix (`__vinext.routeUrl`), with the visible URL as `as`. Next.js
 * fetches that route's data in the router's locale (`getDataHref` adds it), so
 * carry the visible URL's locale prefix onto the route.
 */
function localizeHydrationRouteUrl(routeUrl: string, displayUrl: string): string {
  if (!routeUrl.startsWith("/")) return routeUrl;
  const locales = window.__VINEXT_LOCALES__;
  const displayLocale = getLocalePathPrefix(
    new URL(displayUrl, "http://vinext.local").pathname,
    locales,
  );
  if (!displayLocale) return routeUrl;
  const route = new URL(routeUrl, "http://vinext.local");
  if (getLocalePathPrefix(route.pathname, locales)) return routeUrl;
  const pathname = route.pathname === "/" ? "" : route.pathname;
  return `/${displayLocale}${pathname}${route.search}${route.hash}`;
}

class HrefInterpolationError extends Error {}

function getHrefInterpolationError(
  href: string,
  routePattern: string,
  query: UrlQuery,
): HrefInterpolationError | null {
  const missingParams = routePatternParts(routePattern)
    .filter((part) => part.startsWith(":") && !part.endsWith("*"))
    .map((part) => part.slice(1, part.endsWith("+") ? -1 : undefined))
    .filter((paramName) => {
      const value = query[paramName];
      return value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
    });
  return missingParams.length > 0
    ? new HrefInterpolationError(
        `The provided \`href\` (${href}) value is missing query values (${missingParams.join(
          ", ",
        )}) to be interpolated properly. Read more: https://nextjs.org/docs/messages/href-interpolation-failed`,
      )
    : null;
}

/**
 * Prefix an interpolated `//...` app path with the navigation locale as a
 * dot-segment path (`/.//...`), so URL helpers keep it a path rather than a
 * protocol-relative URL. The interpolated path carries no locale of its own,
 * so nothing is stripped from it (its first segment can look like one).
 * Returns null when neither a basePath nor a locale prefix would precede it:
 * Next.js history.pushState rejects that URL.
 */
function prefixInterpolatedDoubleSlashPath(
  path: string,
  locale: string | undefined,
): { href: string; dotSegment: string } | null {
  const prefixed = applyNavigationLocale(`/.${path}`, locale);
  if (isAbsoluteOrProtocolRelativeUrl(prefixed)) {
    // A domain locale hard-navigates to the configured host, as Next.js does.
    return /^[a-z][a-z\d+.-]*:/i.test(prefixed)
      ? { href: finishInterpolatedDoubleSlashPath(prefixed, __trailingSlash), dotSegment: "" }
      : null;
  }
  if (__basePath === "" && prefixed.startsWith("/./")) return null;
  return {
    href: prefixed,
    dotSegment: __basePath + prefixed.slice(0, prefixed.indexOf("/.//") + 2),
  };
}

function interpolatedDoubleSlashError(path: string, routePathname: string): Error {
  return new Error(
    `The interpolated route path (${stripHash(path).split("?", 1)[0]}) for the \`href\` value (${routePathname}) starts with "//" and would leave the current origin.`,
  );
}

/**
 * Drop the `/.` that {@link prefixInterpolatedDoubleSlashPath} added, once the
 * basePath and locale prefix `dotSegment` precedes it: `/docs/.//x` is
 * `/docs//x`. Any other URL, such as the caller's own `as`, is left alone.
 */
function removeInterpolatedDotSegment(url: string, dotSegment: string): string {
  // Trailing-slash normalization can shorten an all-empty catch-all (`/.//`).
  return dotSegment !== "" &&
    url.startsWith(dotSegment) &&
    /^(?:[/?#]|$)/.test(url.slice(dotSegment.length))
    ? url.slice(0, dotSegment.length - 2) + url.slice(dotSegment.length)
    : url;
}

/**
 * Next.js `Router.change()` re-matches an interpolated `as` against its route
 * and rejects it when a required param is empty. Without this check an empty
 * leading param (`/[zone]/item` with `zone: ""`) yields `//item`, which the
 * browser would treat as a protocol-relative URL on another host.
 */
function getIncompatibleDynamicAsError(
  routeHref: string,
  asHref: string,
): HrefInterpolationError | null {
  const routePathname = stripHash(routeHref).split("?", 1)[0];
  const asPathname = stripHash(asHref).split("?", 1)[0];
  if (matchesDynamicRoute(routePathname, asPathname)) return null;
  if (
    !getHrefInterpolationError(routeHref, routePathname, parseQueryString(stripHash(routeHref)))
  ) {
    return null;
  }
  return new HrefInterpolationError(
    `The provided \`as\` value (${asPathname}) is incompatible with the \`href\` value (${routePathname}). Read more: https://nextjs.org/docs/messages/incompatible-href-as`,
  );
}

type CurrentDynamicRoute = { href: string; as: string | null };

function resolveCurrentDynamicRoute(
  resolved: string,
  displayHref?: string,
): CurrentDynamicRoute | null {
  if (typeof window === "undefined") return null;

  const routePattern = window.__NEXT_DATA__?.page;
  if (!routePattern || extractRouteParamNames(routePattern).length === 0) return null;

  try {
    const target = new URL(resolved, "http://vinext.local");
    const currentOrigin = getWindowOrigin();
    if (
      currentOrigin &&
      target.origin !== "http://vinext.local" &&
      target.origin !== currentOrigin
    ) {
      return null;
    }
    const visiblePath = stripBasePath(window.location.pathname, __basePath);
    const visibleLocale = getLocalePathPrefix(visiblePath, window.__VINEXT_LOCALES__);
    const routePath = visibleLocale
      ? visiblePath.slice(visibleLocale.length + 1) || "/"
      : visiblePath;
    if (extractRouteParamsFromPath(routePattern, routePath) === null) return null;

    const href = routePattern + target.search + target.hash;
    if (displayHref !== undefined) {
      const projection = interpolateDynamicRouteHref(href, displayHref);
      return { href, as: projection?.href || null };
    }
    const dynamicRoute = resolveDynamicRouteHref(href);
    if (!dynamicRoute) {
      const error = getHrefInterpolationError(href, routePattern, parseQueryString(target.search));
      if (error) throw error;
      return null;
    }
    const incompatibleAsError = getIncompatibleDynamicAsError(href, dynamicRoute.as);
    if (incompatibleAsError) throw incompatibleAsError;

    const targetLocale = getLocalePathPrefix(target.pathname, window.__VINEXT_LOCALES__);
    return {
      href,
      as: targetLocale ? `/${targetLocale}${dynamicRoute.as}` : dynamicRoute.as,
    };
  } catch (error) {
    if (error instanceof HrefInterpolationError) {
      throw error;
    }
    return null;
  }
}

function getCurrentUrlLocale(): string | undefined {
  return getCurrentBrowserLocale({
    basePath: __basePath,
    domainLocales: getDomainLocales(),
    hostname: getCurrentHostname(),
  });
}

function getRelativeUrlPathname(url: string): string | null {
  try {
    return new URL(url, "http://n").pathname;
  } catch {
    return null;
  }
}

function getLocalPathname(url: string): string | null {
  if (typeof window === "undefined") return null;
  if (isAbsoluteOrProtocolRelativeUrl(url)) {
    const localPath = toSameOriginAppPath(url, __basePath);
    if (localPath == null) return null;
    return stripBasePath(new URL(localPath, window.location.href).pathname, __basePath);
  }
  try {
    return stripBasePath(new URL(url, window.location.href).pathname, __basePath);
  } catch {
    return null;
  }
}

function resolvePagesErrorHtmlFetchUrl(
  url: string | UrlObject,
  locale: string | undefined,
): string | null {
  const href = resolveUrl(url);
  const errorRoutePathname = getLocalPathname(href);
  if (errorRoutePathname !== "/404" && errorRoutePathname !== "/_error") return null;

  const fetchHref = errorRoutePathname === "/_error" ? replaceUrlPathname(href, "/404") : href;
  const resolvedUrl = applyNavigationLocale(fetchHref, locale);

  let parsed: URL;
  try {
    parsed = new URL(resolvedUrl, window.location.href);
  } catch {
    return null;
  }
  const appPathname = stripBasePath(parsed.pathname, __basePath);
  const fetchTarget = `${appPathname}${parsed.search}${parsed.hash}`;
  return normalizePathTrailingSlash(
    toBrowserNavigationHref(fetchTarget, window.location.href, __basePath),
    __trailingSlash,
  );
}

function replaceUrlPathname(url: string, pathname: string): string {
  try {
    const parsed = new URL(url, window.location.href);
    return `${pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return pathname;
  }
}

function resolveTransitionLocale(locale: TransitionOptions["locale"]): string | undefined {
  if (typeof window === "undefined") return undefined;
  if (locale === false) return window.__VINEXT_DEFAULT_LOCALE__;
  return locale ?? getCurrentUrlLocale();
}

function getDomainLocales(): readonly DomainLocale[] | undefined {
  return (window.__NEXT_DATA__ as VinextNextData | undefined)?.domainLocales;
}

function getCurrentHostname(): string | undefined {
  return window.location?.hostname;
}

function getDomainLocalePath(url: string, locale: string): string | undefined {
  return getDomainLocaleUrl(url, locale, {
    basePath: __basePath,
    currentHostname: getCurrentHostname(),
    domainItems: getDomainLocales(),
  });
}

/**
 * Apply locale prefix to a URL for client-side navigation.
 * Same logic as Link's applyLocaleToHref but reads from window globals.
 */
export function applyNavigationLocale(
  url: string,
  locale?: string,
  replaceExistingLocale = false,
): string {
  if (!locale || typeof window === "undefined") return url;
  // Next.js strips the current origin before locale handling. Keep truly
  // external URLs untouched, but treat same-origin absolute URLs as app paths.
  if (isAbsoluteOrProtocolRelativeUrl(url)) {
    const localPath = window.location ? toSameOriginAppPath(url, __basePath) : null;
    if (localPath == null) return url;
    url = localPath;
  }
  if (!replaceExistingLocale && getLocalePathPrefix(url, window.__VINEXT_LOCALES__)) {
    return url;
  }
  const normalizedUrl = replaceExistingLocale ? removeNavigationLocalePrefix(url) : url;

  const domainLocalePath = getDomainLocalePath(normalizedUrl, locale);
  if (domainLocalePath) return domainLocalePath;

  return addLocalePrefix(normalizedUrl, locale, window.__VINEXT_DEFAULT_LOCALE__ ?? "");
}

function removeNavigationLocalePrefix(url: string): string {
  const locales = window.__VINEXT_LOCALES__;
  if (!locales?.length) return url;

  try {
    const parsed = new URL(url, "http://vinext.local");
    const locale = getLocalePathPrefix(parsed.pathname, locales);
    if (!locale) return url;
    const pathname = parsed.pathname.slice(locale.length + 1) || "/";
    return `${pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return url;
  }
}

function isDefaultLocaleRootNavigation(url: string, locale: string | undefined): boolean {
  if (typeof window === "undefined") return false;
  if (!locale || locale !== window.__VINEXT_DEFAULT_LOCALE__) return false;

  let parsed: URL;
  try {
    parsed = new URL(url, window.location.href);
  } catch {
    return false;
  }

  return stripBasePath(parsed.pathname, __basePath) === "/";
}

function getPagesHtmlFetchUrl(browserUrl: string, locale: string | undefined): string {
  if (!isDefaultLocaleRootNavigation(browserUrl, locale)) return browserUrl;

  // Browser URL stays unprefixed for the default locale, but the internal
  // HTML fetch must bypass root Accept-Language detection.
  const parsed = new URL(browserUrl, window.location.href);
  const localeRoot = normalizePathTrailingSlash(`/${locale}`, __trailingSlash);
  // Base path joining can change slash shape, then the final URL must still
  // conform to the app's trailingSlash setting.
  return normalizePathTrailingSlash(
    toBrowserNavigationHref(
      `${localeRoot}${parsed.search}${parsed.hash}`,
      window.location.href,
      __basePath,
    ),
    __trailingSlash,
  );
}

export { isExternalUrl };

/** Resolve a hash URL to the browser-visible URL used by Next.js router events. */
function resolveHashUrl(url: string): string {
  if (typeof window === "undefined") return url;
  if (url.startsWith("#")) return window.location.pathname + window.location.search + url;
  try {
    const parsed = new URL(url, window.location.href);
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return url;
  }
}

/** Check if a href is only a hash change relative to the current URL */
export function isHashOnlyChange(href: string): boolean {
  if (href.startsWith("#")) return true;
  if (typeof window === "undefined") return false;
  return isHashOnlyBrowserUrlChange(href, window.location.href, __basePath);
}

function toHistoryAppPath(url: string): string {
  const localUrl = isAbsoluteUrl(url) ? (toSameOriginPath(url) ?? url) : url;
  if (!localUrl.startsWith("/") || localUrl.startsWith("//")) return url;
  if (!__basePath) return localUrl;

  const suffixIndex = localUrl.search(/[?#]/);
  const pathname = suffixIndex === -1 ? localUrl : localUrl.slice(0, suffixIndex);
  if (!hasBasePath(pathname, __basePath)) return localUrl;
  return (
    stripBasePath(pathname, __basePath) + (suffixIndex === -1 ? "" : localUrl.slice(suffixIndex))
  );
}

/**
 * Build router-shaped state for the initial document entry. Captures the
 * active locale (from `window.__VINEXT_LOCALE__`) so a back-navigation
 * popstate to this entry can recover its locale instead of falling back to
 * the live window global — the locale may have changed by the time the user
 * navigates back.
 */
function buildInitialRouterState(): VinextHistoryState {
  const browserPath = window.location.pathname + window.location.search;
  const nextData = window.__NEXT_DATA__ as VinextNextData | undefined;
  const middlewareMatches =
    nextData?.__vinext?.hasMiddleware &&
    matchesPagesMiddlewarePath(stripBasePath(window.location.pathname, __basePath));
  const routeUrl = normalizePathTrailingSlash(
    nextData?.page && !middlewareMatches
      ? withBasePath(
          formatUrlObject({
            pathname: nextData.page,
            query: mergeRouteParamsIntoQuery(parseQueryString(browserPath), nextData.query ?? {}),
          }),
          __basePath,
        )
      : browserPath,
    __trailingSlash,
  );
  const options: { locale?: string; shallow?: boolean } = {};
  if (window.__VINEXT_LOCALE__ !== undefined) options.locale = window.__VINEXT_LOCALE__;
  return {
    url: routeUrl,
    as: browserPath,
    options,
    __N: true,
    key: createHistoryKey(),
  };
}

/**
 * Stamp the initial document entry with router-shaped state (only if no
 * state is present). An early next/router import may precede the generated
 * entry's __NEXT_DATA__ and matcher setup, so the ready transition retries it.
 */
function stampInitialHistoryState(): void {
  installManualScrollRestoration();

  if (!window.history) return;

  const existingState = window.history.state;
  if (existingState !== null && existingState !== undefined) {
    routerRuntimeState.currentHistoryKey =
      getRouterStateKey(existingState) ?? routerRuntimeState.currentHistoryKey;
    return;
  }

  const nextData = window.__NEXT_DATA__ as VinextNextData | undefined;
  if (
    !nextData ||
    (nextData.__vinext?.hasMiddleware && !Object.hasOwn(window, "__VINEXT_MIDDLEWARE_MATCHER__"))
  ) {
    return;
  }

  const initialState = buildInitialRouterState();
  routerRuntimeState.currentHistoryKey = initialState.key;
  window.history.replaceState(initialState, "");
}

setStampInitialHistoryState(stampInitialHistoryState);

/** Save current scroll position into history state for back/forward restoration.
 *
 * Merging into the existing state preserves any router-owned fields (`__N`,
 * `url`, `as`, `options`, `key`). If the install-time stamp didn't run
 * (Router.push called before installPagesRouterRuntime), fall back to
 * minting the same shape here so the entry isn't treated as foreign.
 */
function saveScrollPosition(): void {
  const position = getWindowScrollPosition();
  const existing = isUnknownRecord(window.history.state) ? window.history.state : null;
  const scroll = {
    __vinext_scrollX: position.x,
    __vinext_scrollY: position.y,
  };
  const base: Record<string, unknown> = existing ?? buildInitialRouterState();
  const key = getRouterStateKey(base);
  if (key !== undefined) {
    routerRuntimeState.currentHistoryKey = key;
    saveScrollPositionToSessionStorage(key, position);
  }
  window.history.replaceState({ ...base, ...scroll }, "");
}

function getWindowScrollPosition(): ScrollPosition {
  return { x: window.scrollX, y: window.scrollY };
}

function getScrollStorageKey(historyKey: string): string {
  return `__next_scroll_${historyKey}`;
}

function readScrollPosition(value: unknown): ScrollPosition | null {
  if (!isUnknownRecord(value)) return null;

  const nextX = value.x;
  const nextY = value.y;
  if (typeof nextX === "number" && typeof nextY === "number") {
    return { x: nextX, y: nextY };
  }

  const vinextX = value.__vinext_scrollX;
  const vinextY = value.__vinext_scrollY;
  if (typeof vinextX === "number" && typeof vinextY === "number") {
    return { x: vinextX, y: vinextY };
  }

  return null;
}

function saveScrollPositionToSessionStorage(key: string, position: ScrollPosition): void {
  if (!manualScrollRestoration) return;

  try {
    window.sessionStorage.setItem(getScrollStorageKey(key), JSON.stringify(position));
  } catch {}
}

function readScrollPositionFromSessionStorage(key: string): ScrollPosition | null {
  if (!manualScrollRestoration) return null;

  try {
    const value = window.sessionStorage.getItem(getScrollStorageKey(key));
    if (value === null) return null;
    const parsed: unknown = JSON.parse(value);
    return readScrollPosition(parsed);
  } catch {
    return null;
  }
}

/**
 * SSR context - set by the dev server before rendering each page.
 */
type SSRContext = {
  pathname: string;
  query: Record<string, string | string[]>;
  asPath: string;
  navigationIsReady?: boolean;
  nextData?: VinextNextData;
  locale?: string;
  locales?: string[];
  defaultLocale?: string;
  domainLocales?: VinextNextData["domainLocales"];
  isPreview?: boolean;
  /**
   * True when rendering a `getStaticPaths` fallback shell for a path that
   * hasn't been pre-rendered yet (`fallback: true` + unlisted path). Mirrors
   * `renderContext.isFallback` in Next.js's `render.tsx`: `getStaticProps`
   * is skipped, the page renders with empty props, and `useRouter().isFallback`
   * returns `true` so user code can show a loading state.
   */
  isFallback?: boolean;
};

// ---------------------------------------------------------------------------
// Server-side SSR state uses a registration pattern so this module can be
// bundled for the browser. The ALS-backed implementation lives in
// router-state.ts (server-only) and registers itself on import.
// ---------------------------------------------------------------------------

let _ssrContext: SSRContext | null = null;

let _getSSRContext = (): SSRContext | null => _ssrContext;
let _setSSRContextImpl = (ctx: SSRContext | null): void => {
  _ssrContext = ctx;
};

/**
 * Register ALS-backed state accessors. Called by router-state.ts on import.
 * @internal
 */
export function _registerRouterStateAccessors(accessors: {
  getSSRContext: () => SSRContext | null;
  setSSRContext: (ctx: SSRContext | null) => void;
}): void {
  _getSSRContext = accessors.getSSRContext;
  _setSSRContextImpl = accessors.setSSRContext;
}

export function setSSRContext(ctx: SSRContext | null): void {
  _setSSRContextImpl(ctx);
}

type PagesNavigationContextShape = {
  pathname: string | null;
  searchParams: URLSearchParams;
  params: Record<string, string | string[]> | null;
};

const PAGES_NAVIGATION_NOTIFY_KEY = Symbol.for("vinext.navigation.pagesNavigationNotify");
type PagesNavigationNotifyGlobal = typeof globalThis & {
  [PAGES_NAVIGATION_NOTIFY_KEY]?: () => void;
};

// Client-only cache for snapshot stability. useSyncExternalStore compares
// snapshots with Object.is, so returning a fresh object on every render would
// trigger re-render loops. We use a module-level cache keyed by URL inputs;
// this is safe in the browser because there is exactly one request at a time
// but it must NOT be used on the server (concurrent ALS-scoped requests).
let _cachedClientPagesNavCtx: PagesNavigationContextShape | null = null;
let _cachedClientPagesNavCtxKey: string | null = null;

function _buildClientPagesNavigationContext(
  routePattern: string,
  resolvedPath: string,
  searchString: string,
  isReady: boolean,
  nextData: VinextNextData | undefined,
): PagesNavigationContextShape {
  const cacheKey = `${isReady ? "1" : "0"}|${routePattern}|${resolvedPath}|${searchString}`;
  if (_cachedClientPagesNavCtxKey === cacheKey && _cachedClientPagesNavCtx) {
    return _cachedClientPagesNavCtx;
  }
  const searchParams = isReady ? new URLSearchParams(searchString) : new URLSearchParams();
  // The browser URL is the authoritative source after a Pages client
  // navigation. `__NEXT_DATA__.query` is serialized for the rendered document
  // and can briefly lag behind the committed history URL while navigation
  // listeners publish snapshots, so using it first would leak stale params from
  // the page we just left.
  const params = isReady
    ? (extractRouteParamsFromPath(routePattern, resolvedPath) ??
      getRouteParamsFromQuery(routePattern, nextData?.query ?? {}) ??
      {})
    : null;
  const isAutoExportDynamic =
    nextData?.autoExport === true && extractRouteParamNames(routePattern).length > 0;
  const pathname = resolvePagesNavigationPathname(
    resolvedPath,
    nextData?.isFallback === true,
    isAutoExportDynamic,
    isReady,
  );
  const ctx: PagesNavigationContextShape = { pathname, searchParams, params };
  _cachedClientPagesNavCtx = ctx;
  _cachedClientPagesNavCtxKey = cacheKey;
  return ctx;
}

// Server-side cache for snapshot stability. React's `useSyncExternalStore`
// expects `getServerSnapshot` to return a stable reference within a single
// render so it can use Object.is to decide whether to bail out. The SSR ctx is
// per-request (ALS-isolated), so a WeakMap keyed on the ctx is concurrent-safe
// and lets us reuse the same shape across every hook call in a single render.
//
// Without this, React logs:
//   "The result of getServerSnapshot should be cached to avoid an infinite loop"
// and may re-render until the snapshots stabilize, which is wasteful at best
// and a hydration-mismatch hazard at worst.
const _ssrPagesNavCtxCache = new WeakMap<SSRContext, PagesNavigationContextShape>();

/**
 * Cross-router compat shim source for `next/navigation` hooks.
 *
 * Returns the current Pages Router state shaped as a navigation context so
 * the App Router hooks (useParams/useSearchParams/usePathname) can act as
 * compat shims when invoked inside a Pages Router render. Mirrors Next.js's
 * `adaptForPathParams` and `adaptForSearchParams` in
 * .nextjs-ref/packages/next/src/shared/lib/router/adapters.tsx, which Next.js
 * uses to populate SearchParamsContext / PathParamsContext for the Pages
 * Router (see packages/next/src/server/render.tsx and
 * packages/next/src/client/index.tsx).
 *
 * Returns `null` when there is no Pages Router state available — e.g. App
 * Router pages, RSC-only renders, or pre-router renders. Callers should
 * treat null as "App Router context, use normal app-router state".
 */
export function getPagesNavigationContext(): PagesNavigationContextShape | null {
  if (typeof window === "undefined") {
    const ssrCtx = _getSSRContext();
    if (!ssrCtx) return null;
    // Reuse the cached shape for this request so React's useSyncExternalStore
    // sees Object.is-equal snapshots across hook calls in the same render.
    // The WeakMap is keyed on the request-scoped ALS ctx, so this remains
    // safe under concurrent SSR (each request has its own ctx).
    const cached = _ssrPagesNavCtxCache.get(ssrCtx);
    if (cached) return cached;
    // ssrCtx.pathname is the route pattern (e.g. "/blog/[slug]").
    // ssrCtx.asPath is the resolved URL with query string. Match the initial
    // Pages Router readiness phase so server HTML and the client hydration
    // snapshot agree before the queued ready notification publishes live values.
    let searchString = "";
    let resolvedPath: string;
    try {
      const url = new URL(ssrCtx.asPath, "http://_");
      searchString = url.search;
      resolvedPath = url.pathname;
    } catch {
      resolvedPath = ssrCtx.pathname;
    }
    const isReady = ssrCtx.navigationIsReady ?? true;
    const searchParams = isReady ? new URLSearchParams(searchString) : new URLSearchParams();
    const params = isReady
      ? (extractRouteParamsFromPath(ssrCtx.pathname, resolvedPath) ??
        getRouteParamsFromQuery(ssrCtx.pathname, ssrCtx.query) ??
        {})
      : null;
    const isAutoExportDynamic =
      ssrCtx.nextData?.autoExport === true && extractRouteParamNames(ssrCtx.pathname).length > 0;
    const pathname = resolvePagesNavigationPathname(
      resolvedPath,
      ssrCtx.isFallback === true,
      isAutoExportDynamic,
      isReady,
    );
    const ctx: PagesNavigationContextShape = { pathname, searchParams, params };
    _ssrPagesNavCtxCache.set(ssrCtx, ctx);
    return ctx;
  }

  // Client: derive from window.location + __NEXT_DATA__ only while the
  // active document is owned by the Pages Router. App Router documents also
  // carry __NEXT_DATA__, so treating that alone as a Pages signal would let
  // compat fallback state shadow App Router navigation snapshots.
  if (!isPagesRouterDocumentActive()) return null;
  const resolvedPath = removeNavigationLocalePrefix(
    stripBasePath(window.location.pathname, __basePath),
  );
  const nextData = window.__NEXT_DATA__ as VinextNextData | undefined;
  const pattern = resolvePagesRoutePatternForPath(nextData?.page, resolvedPath);
  if (!pattern) return null;
  return _buildClientPagesNavigationContext(
    pattern,
    resolvedPath,
    window.location.search,
    isPagesRouterReady(),
    nextData,
  );
}

/**
 * Extract param names from a Next.js route pattern.
 * E.g., "/posts/[id]" → ["id"], "/docs/[...slug]" → ["slug"],
 * "/shop/[[...path]]" → ["path"], "/blog/[year]/[month]" → ["year", "month"]
 * Also handles internal format: "/posts/:id" → ["id"], "/docs/:slug+" → ["slug"]
 */
function extractRouteParamNames(pattern: string): string[] {
  const names: string[] = [];
  // Match Next.js bracket format: [id], [...slug], [[...slug]]
  // Accepts any non-] characters inside brackets (Next.js PARAMETER_PATTERN parity).
  const bracketMatches = pattern.matchAll(/\[{1,2}(?:\.\.\.)?([^\]]+)\]{1,2}/g);
  for (const m of bracketMatches) {
    names.push(m[1]);
  }
  if (names.length > 0) return names;
  // Fallback: match internal :param format (any chars except /, +, *)
  const colonMatches = pattern.matchAll(/:([^/+*]+)[+*]?/g);
  for (const m of colonMatches) {
    names.push(m[1]);
  }
  return names;
}

/**
 * Resolve the `pathname` snapshot for the Pages Router navigation context.
 * Shared by the client and SSR branches of `getPagesNavigationContext` so both
 * runtimes derive identical null-ness — diverging here would reintroduce a
 * hydration mismatch. Returns `null` for a `getStaticPaths` fallback shell or a
 * pre-ready auto-export dynamic route (the live path is published once the
 * client router becomes ready).
 */
function resolvePagesNavigationPathname(
  resolvedPath: string,
  isFallback: boolean,
  isAutoExportDynamic: boolean,
  isReady: boolean,
): string | null {
  return isFallback || (isAutoExportDynamic && !isReady) ? null : resolvedPath;
}

// Single-slot memo for the client pattern scan. The pattern list changes only
// when an HTML fallback teaches the router a new route, which invalidates this
// cache. Caching avoids an O(routes) scan on every useSyncExternalStore
// snapshot read (getPathname/getSearchParams/getParams), which run repeatedly
// per render. Browser-only (one request at a time).
let _cachedPagesRoutePatternKey: string | null = null;
let _cachedPagesRoutePattern: string | undefined;

function resolvePagesRoutePatternForPath(
  nextDataPage: string | undefined,
  resolvedPath: string,
): string | undefined {
  if (nextDataPage && extractRouteParamNames(nextDataPage).length > 0) {
    return nextDataPage;
  }

  const cacheKey = `${nextDataPage ?? ""}|${resolvedPath}`;
  if (_cachedPagesRoutePatternKey === cacheKey) {
    return _cachedPagesRoutePattern;
  }

  let resolved: string | undefined = nextDataPage;
  for (const pattern of window.__VINEXT_PAGE_PATTERNS__ ?? []) {
    if (matchRoutePattern(splitPathSegments(resolvedPath), routePatternParts(pattern))) {
      resolved = pattern;
      break;
    }
  }

  _cachedPagesRoutePatternKey = cacheKey;
  _cachedPagesRoutePattern = resolved;
  return resolved;
}

type RouteQueryNextData = {
  page?: string;
  query?: Record<string, string | string[] | undefined>;
};

function getSerializedRouteQuery(
  nextData: RouteQueryNextData | undefined,
): Record<string, string | string[]> {
  const query: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(nextData?.query ?? {})) {
    if (typeof value === "string") query[key] = value;
    else if (Array.isArray(value)) query[key] = [...value];
  }
  return query;
}

function extractRouteParamsFromPath(
  pattern: string,
  pathname: string,
): Record<string, string | string[]> | null {
  // An empty segment only survives client navigation behind a basePath or
  // locale prefix (`/docs//a`); Next.js' route regex keeps it in catch-alls.
  if (pathname.includes("//")) return matchDynamicRouteParams(pattern, pathname);
  return matchRoutePattern(splitPathSegments(pathname), routePatternParts(pattern));
}

function getRouteParamsFromQuery(
  pattern: string,
  query: Record<string, string | string[]>,
): Record<string, string | string[]> | null {
  const names = extractRouteParamNames(pattern);
  if (names.length === 0) return null;

  const params: Record<string, string | string[]> = {};
  let hasParam = false;
  for (const name of names) {
    const value = query[name];
    if (typeof value === "string") {
      params[name] = value;
      hasParam = true;
    } else if (Array.isArray(value)) {
      params[name] = [...value];
      hasParam = true;
    }
  }
  return hasParam ? params : null;
}

function getRouteQueryFromNextData(
  nextData: RouteQueryNextData | undefined,
  resolvedPath: string,
): Record<string, string | string[]> {
  const routeQuery: Record<string, string | string[]> = {};
  if (!nextData?.query || !nextData.page) return routeQuery;

  if (extractRouteParamsFromPath(nextData.page, resolvedPath) === null) {
    for (const [key, value] of Object.entries(nextData.query)) {
      if (typeof value === "string") {
        routeQuery[key] = value;
      } else if (Array.isArray(value)) {
        routeQuery[key] = [...value];
      }
    }
    return routeQuery;
  }

  const routeParamNames = extractRouteParamNames(nextData.page);
  if (routeParamNames.length === 0) return routeQuery;

  const currentRouteParams = extractRouteParamsFromPath(nextData.page, resolvedPath);
  if (currentRouteParams) return currentRouteParams;

  for (const key of routeParamNames) {
    const value = nextData.query[key];
    if (typeof value === "string") {
      routeQuery[key] = value;
    } else if (Array.isArray(value)) {
      routeQuery[key] = [...value];
    }
  }
  return routeQuery;
}

function getPathnameAndQuery(): {
  pathname: string;
  query: Record<string, string | string[]>;
  asPath: string;
} {
  if (typeof window === "undefined") {
    const _ssrCtx = _getSSRContext();
    if (_ssrCtx) {
      const query: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(_ssrCtx.query)) {
        query[key] = Array.isArray(value) ? [...value] : value;
      }
      return { pathname: _ssrCtx.pathname, query, asPath: _ssrCtx.asPath };
    }
    return { pathname: "/", query: {}, asPath: "/" };
  }
  const resolvedPath = stripBasePath(window.location.pathname, __basePath);
  const canonicalResolvedPath = removeNavigationLocalePrefix(resolvedPath);
  // In Next.js, router.pathname is the route pattern (e.g., "/posts/[id]"),
  // not the resolved path ("/posts/42"). __NEXT_DATA__.page holds the route
  // pattern and is updated by navigateClient() on every client-side navigation.
  const pathname = window.__NEXT_DATA__?.page ?? canonicalResolvedPath;
  const nextData = window.__NEXT_DATA__ as VinextNextData | undefined;
  // Before the hydration query update, Next.js keeps router.query at the
  // params-only value serialized in __NEXT_DATA__ (and at {} for fallback:true
  // shells). router.asPath is different: it is constructed from the live
  // browser URL, including search/hash, even while router.query is still in
  // that pre-ready state.
  if (!isPagesRouterReady() && !routerRuntimeState.routerDidNavigate && nextData) {
    return {
      pathname,
      query: getSerializedRouteQuery(nextData),
      asPath:
        getCurrentHistoryAsPath() ??
        canonicalResolvedPath + window.location.search + window.location.hash,
    };
  }
  const routeQuery = getRouteQueryFromNextData(nextData, canonicalResolvedPath);
  // URL search params always reflect the current URL
  const searchQuery: Record<string, string | string[]> = {};
  const params = new URLSearchParams(window.location.search);
  for (const [key, value] of params) {
    addQueryParam(searchQuery, key, value);
  }
  // Rewrites leave the browser on their source pathname. Preserve target
  // params from __NEXT_DATA__, but let a later shallow navigation's visible
  // search string replace stale same-key rewrite query state. A normal route
  // match keeps route params authoritative over same-key search values.
  const routePattern = nextData?.page ?? pathname;
  const isRewrite = extractRouteParamsFromPath(routePattern, canonicalResolvedPath) === null;
  const rewriteRouteParams = isRewrite ? getRouteParamsFromQuery(routePattern, routeQuery) : null;
  const query = isRewrite
    ? { ...routeQuery, ...searchQuery, ...rewriteRouteParams }
    : { ...searchQuery, ...routeQuery };
  // asPath uses the resolved browser path, not the route pattern
  const asPath =
    getCurrentHistoryAsPath() ??
    canonicalResolvedPath + window.location.search + window.location.hash;
  return { pathname, query, asPath };
}

function getCurrentHistoryAsPath(): string | null {
  const state = window.history?.state;
  if (!isNextRouterState(state) || typeof state.as !== "string") return null;

  try {
    const browserUrl = new URL(window.location.href);
    const stateLocale = state.options.locale === false ? undefined : state.options.locale;
    const stateAs = toHistoryAppPath(state.as);
    const localizedStateAs = applyNavigationLocale(stateAs, stateLocale);
    const stateUrl = new URL(
      toBrowserNavigationHref(localizedStateAs, window.location.href, __basePath),
      window.location.href,
    );
    if (stateUrl.pathname !== browserUrl.pathname || stateUrl.search !== browserUrl.search) {
      return null;
    }
    const appAs = removeNavigationLocalePrefix(stripHash(stateAs));
    const visibleAs = `${removeNavigationLocalePrefix(
      stripBasePath(window.location.pathname, __basePath),
    )}${window.location.search}`;
    return `${appAs || visibleAs}${window.location.hash}`;
  } catch {
    return null;
  }
}

export function getPagesNavigationIsReadyFromSerializedState(
  routePattern: string | undefined,
  searchString: string,
  nextData?: VinextNextData,
): boolean {
  if (!routePattern) return true;

  // Mirrors the Pages Router constructor's initial `isReady` predicate:
  // data-driven pages are ready immediately, while auto-exported dynamic
  // routes, query-string URLs, and rewrite-capable builds wait for the client
  // router to publish the live URL state. Dynamic route shape alone is not a
  // delayed case; Next gates that branch on `__NEXT_DATA__.autoExport`.
  if (
    nextData?.gssp === true ||
    nextData?.gip === true ||
    nextData?.isExperimentalCompile === true ||
    (nextData?.appGip === true && nextData.gsp !== true)
  ) {
    return true;
  }

  const autoExportDynamic =
    nextData?.autoExport === true && extractRouteParamNames(routePattern).length > 0;
  const hasSearch = searchString.length > 0;
  const hasRewrites = nextData?.__vinext?.hasRewrites === true;
  return !autoExportDynamic && !hasSearch && !hasRewrites;
}

function shouldDeferInitialPagesRouterReady(): boolean {
  if (typeof window === "undefined") return false;
  const nextData = window.__NEXT_DATA__ as VinextNextData | undefined;
  if (!nextData) return false;

  return !getPagesNavigationIsReadyFromSerializedState(
    nextData.page,
    window.location.search,
    nextData,
  );
}

function isPagesRouterReady(): boolean {
  // The ready bit lives in the shared browser runtime state so duplicated
  // `next/router` module instances (entry + page chunks) observe the same
  // value. It initialises to `true` on the server, so this reads correctly
  // in both environments.
  return routerRuntimeState.pagesRouterReady;
}

function isPagesRouterDocumentActive(): boolean {
  if (typeof window === "undefined") return true;
  if (window.__VINEXT_PAGE_LOADERS__) return true;
  if (window.next?.appDir === true) return false;
  if (window.next?.router) return true;
  return Boolean(window.__VINEXT_APP__ || window.__VINEXT_APP_LOADER__);
}

function markPagesRouterReady(): boolean {
  if (typeof window === "undefined" || routerRuntimeState.pagesRouterReady) return false;
  routerRuntimeState.pagesRouterReady = true;
  return true;
}

/**
 * The Pages Router instance `next/client` exports as `router`
 * (shims/next-client.ts re-exports this binding, so its export is live, like
 * Next.js's `export let router`). Next.js's `hydrate()` assigns it with
 * `createRouter()` before the first render
 * (packages/next/src/client/index.tsx:953). vinext's client entries
 * (entries/pages-client-entry.ts, server/pages-dev-hydration.ts) hydrate
 * after initializePagesRouterReadyFromNextData, so it is assigned there. A
 * Router delegates to the one browser router runtime (see `class Router`).
 */
let pagesClientRouter!: Router;

function initializePagesRouterReadyFromNextData(
  nextData: VinextNextData,
  forceReady = false,
): void {
  if (typeof window === "undefined") return;
  pagesClientRouter = new Router();
  stampInitialHistoryState();
  routerRuntimeState.pagesRouterReady =
    forceReady ||
    getPagesNavigationIsReadyFromSerializedState(nextData.page, window.location.search, nextData);
  // Before hydrating, as Next.js's Pages bootstrap does: load the custom
  // Document's next/script items and mark the server-rendered
  // beforeInteractive scripts as loaded.
  initScriptLoader(
    Array.isArray(nextData.scriptLoader)
      ? nextData.scriptLoader.filter((item): item is ScriptProps => isUnknownRecord(item))
      : [],
  );
}

function markPagesRouterHydrated(): void {
  if (typeof window === "undefined" || window.__NEXT_HYDRATED === true) return;

  const hydratedAt = performance.now();
  window.__VINEXT_HYDRATED_AT = hydratedAt;
  window.__NEXT_HYDRATED = true;
  window.__NEXT_HYDRATED_AT = hydratedAt;
  window.__NEXT_HYDRATED_CB?.();
}

function PagesRouterHydrationMarker(): null {
  useEffect(() => {
    markPagesRouterHydrated();
  }, []);

  return null;
}

function getRouterSnapshot(): ReturnType<typeof getPathnameAndQuery> & { isReady: boolean } {
  // On the server, derive `router.isReady` from the ServerRouter readiness
  // context. The browser independently applies the Pages Router constructor's
  // predicate to __NEXT_DATA__ and the live URL; notably, queryless GSP pages
  // are ready immediately on the client even though ServerRouter is not.
  const isReady =
    typeof window === "undefined"
      ? (_getSSRContext()?.navigationIsReady ?? true)
      : isPagesRouterReady();
  return { ...getPathnameAndQuery(), isReady };
}

function notifyNextNavigationPagesContext(): void {
  const notify = (globalThis as PagesNavigationNotifyGlobal)[PAGES_NAVIGATION_NOTIFY_KEY];
  notify?.();
}

/**
 * Error thrown when a navigation is superseded by a newer one.
 * Matches Next.js's convention of an Error with `.cancelled = true`.
 */
class NavigationCancelledError extends Error {
  cancelled = true;
  constructor(_route: string) {
    super("Route Cancelled");
  }
}

class InternalNavigationRedirect extends Error {
  constructor(readonly destination: string) {
    super("Internal navigation redirect");
  }
}

function cancelActiveNavigationEvent(routeProps: { shallow: boolean }): void {
  const active = routerRuntimeState.activeNavigationEvent;
  if (active === null || active.cancellationEmitted) return;

  // Event cancellation and runtime cancellation are one operation. Hash-only
  // and shallow winners never enter navigateClient(), so relying on its normal
  // supersession path would let the abandoned fetch or render commit later.
  routerRuntimeState.navigationId += 1;
  routerRuntimeState.activeAbortController?.abort();
  routerRuntimeState.activeAbortController = null;
  cancelPreviousRenderCommit();

  active.cancellationEmitted = true;
  routerEvents.emit(
    "routeChangeError",
    new NavigationCancelledError(active.url),
    active.url,
    routeProps,
  );
  if (routerRuntimeState.activeNavigationEvent === active) {
    routerRuntimeState.activeNavigationEvent = null;
  }
}

function clearActiveNavigationEvent(context: PagesNavigationEventContext): void {
  if (routerRuntimeState.activeNavigationEvent === context) {
    routerRuntimeState.activeNavigationEvent = null;
  }
}

/**
 * Error thrown after queueing a hard navigation fallback for a known failure
 * mode. Callers can use this to avoid scheduling the same hard navigation twice.
 */
class HardNavigationScheduledError extends Error {
  hardNavigationScheduled = true;
  constructor(message: string) {
    super(message);
    this.name = "HardNavigationScheduledError";
  }
}

/**
 * Next.js's "attempted to hard navigate to the same URL" invariant. It
 * propagates without a fallback hard navigation, as in Next.js's change(),
 * because any other reload target can redirect back to the same document.
 */
class SameUrlHardNavigationError extends Error {
  constructor(url: string) {
    super(`Invariant: attempted to hard navigate to the same URL ${url} ${window.location.href}`);
    this.name = "SameUrlHardNavigationError";
  }
}

function cancelPreviousRenderCommit(): void {
  routerRuntimeState.cancelPendingRenderCommit?.();
  routerRuntimeState.cancelPendingRenderCommit = null;
}

/**
 * Whether a hard navigation to `url` would reload the document the
 * post-hydration query update (`_h: 1`) started on.
 *
 * Next.js's handleHardNavigation() refuses to hard-navigate to the router's
 * committed asPath, because the reloaded document would repeat the same
 * failure forever. Vinext derives asPath from the live browser URL, which can
 * move before a render commits, so the guard compares against the href the
 * hydration query update started on and is limited to that navigation and the
 * redirects it follows.
 */
function isHydrationQueryUpdateReload(url: string, hydrationHref: string | undefined): boolean {
  if (typeof window === "undefined" || hydrationHref === undefined) return false;
  try {
    // Compare whole hrefs, as Next.js does: a hash-only change is a
    // same-document navigation, not a reload.
    return new URL(url, window.location.href).href === hydrationHref;
  } catch {
    return false;
  }
}

function scheduleHardNavigationAndThrow(url: string, message: string): never {
  assertSafeNavigationUrl(url, HardNavigationScheduledError);
  if (typeof window === "undefined") {
    throw new HardNavigationScheduledError(message);
  }
  const hydrationQueryUpdate = routerRuntimeState.hydrationQueryUpdate;
  if (
    hydrationQueryUpdate?.navigationId === routerRuntimeState.navigationId &&
    isHydrationQueryUpdateReload(url, hydrationQueryUpdate.href)
  ) {
    throw new SameUrlHardNavigationError(url);
  }
  window.location.href = url;
  throw new HardNavigationScheduledError(message);
}

type NavigateClientOptions = {
  allowNotFoundResponse?: boolean;
  locale?: string;
  isHydrationQueryUpdate?: boolean;
  /** Document href the hydration query update started on (set only for `_h: 1`). */
  hydrationHref?: string;
  /**
   * Route state to preserve while rendering an error-route component. A
   * getServerSideProps/getStaticProps notFound transition renders /404, but
   * Next.js keeps pathname/route/query/asPath pointed at the requested route.
   */
  nextDataRouteState?: Pick<VinextNextData, "page" | "query">;
  /**
   * The history mode of the originating navigation. Used when a gSSP/gSP data
   * response carries a `__N_REDIRECT` marker so the re-entrant navigation to
   * the redirect destination preserves push-vs-replace semantics, matching
   * Next.js's `this.change(method, ...)` re-dispatch.
   */
  mode?: "push" | "replace";
  scroll?: ScrollPosition | null;
  beforeHistoryChange?: () => void;
  /** Route pattern used for loader lookup when a catch-all can also match the concrete URL. */
  routePattern?: string;
  /** Whether the route URL and browser URL are an explicit href/as mask. */
  routeMasked?: boolean;
  /** Validated same-origin browser URL for a redirect with a leading-`//` app path. */
  redirectBrowserHref?: string;
};

/** Wire format of `/_next/data/<id>/<page>.json` response bodies. */
type PagesDataResponse = {
  pageProps?: unknown;
  // Mirrors Next.js's full Pages props envelope. `_app.getInitialProps`
  // can add app-level props beside `pageProps`, and clients must thread
  // that outer envelope through App during hydration/navigation.
  [key: string]: unknown;
};

type PagesComponent = ComponentType<Record<string, unknown>> & {
  getInitialProps?: (ctx: unknown) => unknown;
};

type PagesAppComponent = NonNullable<Window["__VINEXT_APP__"]> & {
  getInitialProps?: (ctx: unknown) => unknown;
};

function isPageComponent(value: unknown): value is ComponentType<Record<string, unknown>> {
  if (typeof value === "function") return true;
  if (!isUnknownRecord(value)) return false;
  return (
    value.$$typeof === Symbol.for("react.forward_ref") ||
    value.$$typeof === Symbol.for("react.memo")
  );
}

function isAppComponent(value: unknown): value is NonNullable<Window["__VINEXT_APP__"]> {
  return isPageComponent(value);
}

function resolveSameOriginRedirectedUrl(responseUrl: string): string | null {
  const appPath = toSameOriginAppPath(responseUrl, __basePath);
  if (appPath === null) return null;
  // Followed HTML redirects re-enter performNavigation(), so return its
  // app-relative input rather than a browser URL that already has basePath.
  return normalizePathTrailingSlash(appPath, __trailingSlash);
}

function stripLocalePrefixForApiRedirect(appPath: string): string {
  const locales = window.__VINEXT_LOCALES__;
  if (!locales || locales.length === 0) return appPath;

  try {
    const parsed = new URL(appPath, "http://vinext.local");
    const pathname = stripBasePath(parsed.pathname, __basePath);
    const firstSegment = pathname.split("/")[1];
    if (!firstSegment || !locales.includes(firstSegment)) return appPath;

    const withoutLocale = pathname.slice(firstSegment.length + 1) || "/"; // +1 for leading `/`
    if (withoutLocale !== "/api" && !withoutLocale.startsWith("/api/")) {
      return appPath;
    }

    return `${withoutLocale}${parsed.search}${parsed.hash}`;
  } catch {
    return appPath;
  }
}

function resolveLocalRedirectUrl(location: string): string | null {
  let appPath: string | null;
  if (location.startsWith("/") && !location.startsWith("//")) {
    try {
      // Data redirect headers can already be browser paths with basePath.
      // Convert back to app paths before toBrowserNavigationHref re-applies it.
      const parsed = new URL(location, "http://vinext.local");
      const pathname = stripBasePath(parsed.pathname, __basePath);
      // A leading `//` (from stripping basePath, or dot segments such as
      // `/docs/..//x` escaping it) would point at another host as a local
      // path. Resolve it as a browser URL so toSameOriginAppPath() collapses
      // it and checks basePath on the normalized path.
      appPath = pathname.startsWith("//")
        ? toSameOriginAppPath(new URL(location, window.location.href).href, __basePath)
        : pathname + parsed.search + parsed.hash;
    } catch {
      appPath = location;
    }
  } else {
    appPath = toSameOriginAppPath(location, __basePath);
  }

  if (appPath === null) return null;
  // Internal redirects are re-dispatched through performNavigation(), whose
  // input contract is app-relative. Keep basePath stripped here so the fresh
  // navigation applies it exactly once when deriving its browser URL.
  return normalizePathTrailingSlash(stripLocalePrefixForApiRedirect(appPath), __trailingSlash);
}

function hasClientRewriteRules(): boolean {
  const rewrites = window.__VINEXT_CLIENT_REWRITES__;
  return Boolean(
    rewrites &&
    (rewrites.beforeFiles.length > 0 ||
      rewrites.afterFiles.length > 0 ||
      rewrites.fallback.length > 0),
  );
}

function hasClientAppRouteManifest(): boolean {
  const routes = window.__VINEXT_LINK_PREFETCH_ROUTES__;
  const routeHandlers = window.__VINEXT_APP_ROUTE_HANDLERS__;
  return (
    (Array.isArray(routes) && routes.length > 0) ||
    (Array.isArray(routeHandlers) && routeHandlers.length > 0)
  );
}

type ClientConfigRouteContext = {
  basePathState: { basePath: string; hadBasePath: boolean };
  context: RequestContext;
  pathname: string;
  search: string;
};

/**
 * `isNavigationHref` marks the URL being navigated to, as opposed to an
 * intermediate rewrite-chain destination. Like the server, only that URL
 * keeps the locale root's trailing slash.
 */
function getClientConfigRouteContext(
  href: string,
  isNavigationHref = false,
  // Only the navigation URL gets the default locale; like Next.js, later rules
  // in a rewrite chain match the previous destination as-is.
  prefixDefaultLocale = true,
): ClientConfigRouteContext | null {
  let parsed: URL;
  try {
    parsed = new URL(href, window.location.href);
  } catch {
    return null;
  }
  if (parsed.origin !== getWindowOrigin()) return null;

  const hadBasePath = __basePath ? hasBasePath(parsed.pathname, __basePath) : true;
  const pathname = hadBasePath ? stripBasePath(parsed.pathname, __basePath) : parsed.pathname;
  const headers = new Headers({ "user-agent": globalThis.navigator?.userAgent ?? "" });
  return {
    basePathState: { basePath: __basePath, hadBasePath },
    context: {
      cookies: parseCookieHeader(globalThis.document?.cookie ?? ""),
      headers,
      host: parsed.hostname,
      query: parsed.searchParams,
    },
    // Match config rules against the locale-prefixed pathname, as the server
    // does (`normalizeDefaultLocalePathname`) and as Next.js's client router
    // does before resolving rewrites (`addLocale(asPath, locale)`). Without
    // this, a default-locale URL such as `/about` misses `locale: false` rules
    // written against `/:locale/about` and the localized rule variants.
    pathname: prefixDefaultLocale
      ? addClientConfigDefaultLocale(
          pathname,
          parsed.hostname,
          isNavigationHref && shouldRestoreClientLocaleRootTrailingSlash(parsed.pathname),
        )
      : pathname,
    search: parsed.search,
  };
}

/**
 * The server's `shouldRestoreLocaleRootTrailingSlash` for the browser
 * pathname (basePath included): the root keeps its slash only when the URL
 * itself ends with `/`, `trailingSlash` is on and `skipProxyUrlNormalize` is
 * off.
 */
function shouldRestoreClientLocaleRootTrailingSlash(rawPathname: string): boolean {
  return __trailingSlash && !__skipProxyUrlNormalize && rawPathname.endsWith("/");
}

/**
 * With i18n, rules match the locale-prefixed pathname, which reaches source
 * shapes the simple matcher does not handle exactly as matchConfigPattern
 * does. Leave those navigations to the full matcher. This is an accepted
 * cost: without a sync rewrite result, `reusesMountedConfigRewritePage` never
 * applies in i18n apps, so query-only `beforeFiles` rewrite navigations emit
 * `beforeHistoryChange` when the navigation commits rather than in the click
 * turn.
 */
function usesFullClientConfigMatcher(): boolean {
  return Boolean(window.__VINEXT_LOCALES__?.length);
}

/**
 * matchRedirect has already applied basePath to a config destination, so a
 * local one that resolves outside it (`/../outside`, or a `basePath: false`
 * rule) is another app's URL. resolveLocalRedirectUrl would treat it as an app
 * path and re-add basePath, so it is followed as a document navigation instead,
 * landing where the server's redirect does.
 */
function configRedirectLeavesBasePath(location: string): boolean {
  if (!__basePath || !location.startsWith("/") || location.startsWith("//")) return false;
  return !hasBasePath(new URL(location, "http://vinext.local").pathname, __basePath);
}

async function resolveClientConfigRedirect(
  routeContext: ClientConfigRouteContext,
): Promise<string | null> {
  const redirects = window.__VINEXT_CLIENT_REDIRECTS__;
  if (!redirects || redirects.length === 0) return null;

  const [{ matchClientRedirect }, { encodeRedirectLocation, preserveRedirectDestinationQuery }] =
    await Promise.all([
      import("../client/client-redirect-matcher.js"),
      import("../config/config-matchers.js"),
    ]);
  const redirect = matchClientRedirect(
    routeContext.pathname,
    redirects,
    routeContext.context,
    routeContext.basePathState,
  );
  if (!redirect) return null;

  // matchClientRedirect has already prefixed a local destination with basePath.
  // Encoded like the server's Location, so the URL parser cannot strip captured
  // control characters and land somewhere else.
  return encodeRedirectLocation(
    preserveRedirectDestinationQuery(
      redirect.destination,
      routeContext.search,
      redirect.destinationQuery,
      getDomainLocales(),
    ),
  );
}

function applyClientConfigRewrite(
  href: string,
  rewrite: ClientRewrite,
  matchClientRewrite: typeof import("../client/client-rewrite-matcher.js").matchClientRewrite,
  isNavigationHref: boolean,
): { href: string; kind: "rewrite" } | { kind: "document" } | null {
  // A destination later in the chain is matched as-is, as the server does
  // through `configSourcePathname()` once a config rewrite has fired.
  const routeContext = getClientConfigRouteContext(href, isNavigationHref, isNavigationHref);
  if (!routeContext) return null;

  const result = matchClientRewrite(
    routeContext.pathname,
    rewrite,
    routeContext.context,
    routeContext.basePathState,
  );
  if (result === null) return null;
  if (result.kind === "server") return { kind: "document" };
  return { href: mergeRewriteQuery(href, result.destination), kind: "rewrite" };
}

type ClientConfigRewriteResolution =
  | { href: string; kind: "rewrite" }
  | { kind: "document" }
  | null
  | undefined;

function shouldEvaluateClientConfigRule(
  ruleBasePath: false | undefined,
  state: { basePath: string; hadBasePath: boolean },
): boolean {
  if (!state.basePath) return true;
  return ruleBasePath === false ? !state.hadBasePath : state.hadBasePath;
}

function isSerializedRewriteDestination(destination: string): boolean {
  if (!destination.startsWith("/") || destination.startsWith("//")) return true;
  try {
    const parsed = new URL(destination, "http://n");
    return parsed.pathname + parsed.search + parsed.hash === destination;
  } catch {
    return false;
  }
}

function isExternalClientConfigUrl(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//");
}

/**
 * The route context of `href` when some config redirect source matches it, so
 * resolveClientConfigRedirect can reuse it instead of parsing the URL and
 * cookies again. Null when no redirect can match.
 */
function getClientConfigRedirectRouteContext(href: string): ClientConfigRouteContext | null {
  const redirects = window.__VINEXT_CLIENT_REDIRECTS__;
  if (!redirects || redirects.length === 0) return null;

  const routeContext = getClientConfigRouteContext(href, true);
  if (!routeContext) return null;
  // The locale-prefixed pathname reaches source shapes this prefilter does
  // not match as matchConfigPattern does; let the full matcher decide.
  if (usesFullClientConfigMatcher()) return routeContext;

  for (const redirect of redirects) {
    if (!shouldEvaluateClientConfigRule(redirect.basePath, routeContext.basePathState)) {
      continue;
    }
    if (execConfigSource(routeContext.pathname, redirect.source) !== null) return routeContext;
  }

  return null;
}

function resolveClientConfigRewriteSync(href: string): ClientConfigRewriteResolution {
  const rewrites = window.__VINEXT_CLIENT_REWRITES__;
  if (!rewrites) return null;
  if (usesFullClientConfigMatcher()) return undefined;

  let currentHref = href;
  let matched = false;
  for (const rewrite of rewrites.beforeFiles) {
    const routeContext = getClientConfigRouteContext(currentHref);
    if (!routeContext) return null;
    if (!shouldEvaluateClientConfigRule(rewrite.basePath, routeContext.basePathState)) {
      continue;
    }
    const match = execConfigSource(routeContext.pathname, rewrite.source);
    if (match === null) continue;
    if (rewrite.has || rewrite.requiresServerEvaluation) return undefined;
    // The exact matcher never appends optional params that did not match to
    // the destination query; leave those rewrites to it.
    if (match.unmatched.length > 0) return undefined;
    const { params } = match;
    // The exact matcher URL-parses a local destination template before it
    // substitutes params, which may drop dot segments and the params in them.
    if (!isSerializedRewriteDestination(rewrite.destination)) return undefined;
    if (clientRewriteAppendsParams(rewrite.destination, params)) return undefined;

    const rewritten = substituteDestinationParams(rewrite.destination, params, "rewrite");
    // The exact matcher collapses a leading run of slashes (sanitizeDestination);
    // leave anything but a plain local or http(s) destination to it.
    if (!/^(?:https?:\/\/|\/(?![\\/\t\n\r]))/.test(rewritten)) return undefined;
    if (isExternalClientConfigUrl(rewritten)) return { kind: "document" };
    currentHref = mergeRewriteQuery(currentHref, rewritten);
    matched = true;
  }

  return matched ? { href: currentHref, kind: "rewrite" } : null;
}

/**
 * Query-only navigations to the already-mounted destination of a beforeFiles
 * rewrite can reuse the current route info. Next.js keeps that route info in
 * `Router.components`, so its `beforeHistoryChange`/history commit happens in
 * the click turn instead of waiting for another page-module load. Vinext does
 * not keep the same route-info cache, but the generated loader manifest lets
 * us prove the rewritten target is the page that is already mounted.
 */
function reusesMountedConfigRewritePage(href: string): boolean {
  let current: URL;
  let target: URL;
  try {
    current = new URL(window.location.href);
    target = new URL(href, current);
  } catch {
    return false;
  }

  if (target.origin !== current.origin || target.pathname !== current.pathname) return false;
  if (target.search === current.search) return false;
  if (getClientConfigRedirectRouteContext(href)) return false;

  const rewrite = resolveClientConfigRewriteSync(href);
  if (rewrite?.kind !== "rewrite") return false;
  const dataTarget = resolvePagesDataNavigationTarget(rewrite.href, __basePath);
  const nextData = window.__NEXT_DATA__ as VinextNextData | undefined;
  if (
    dataTarget?.dataKind !== "none" ||
    dataTarget.pattern !== nextData?.page ||
    nextData.gip === true ||
    nextData.appGip === true
  ) {
    return false;
  }

  // A middleware/proxy probe or page-data request can still redirect or fail,
  // so those navigations must retain the normal post-resolution history
  // commit. The eager path is only for a mounted, component-only page.
  return getMiddlewarePagesDataFetchUrl(href, dataTarget) === null;
}

async function resolveClientConfigRewrite(
  href: string,
): Promise<{ href: string; kind: "rewrite" } | { kind: "document" } | null> {
  const rewrites = window.__VINEXT_CLIENT_REWRITES__;
  if (!rewrites || rewrites.beforeFiles.length === 0) return null;

  const { matchClientRewrite } = await import("../client/client-rewrite-matcher.js");
  let currentHref = href;
  let matched = false;
  for (const rewrite of rewrites.beforeFiles) {
    const result = applyClientConfigRewrite(currentHref, rewrite, matchClientRewrite, !matched);
    if (result?.kind === "document") return result;
    if (result?.kind !== "rewrite") continue;
    currentHref = result.href;
    matched = true;
  }

  return matched ? { href: currentHref, kind: "rewrite" } : null;
}

function getMiddlewarePagesDataFetchUrl(
  browserUrl: string,
  dataTarget?: PagesDataTarget | null,
  routeUrl = browserUrl,
): string | null {
  const middlewareDataHref = getPagesMiddlewareDataHref(
    browserUrl,
    __basePath,
    dataTarget?.prefetchLocale ? { locale: dataTarget.prefetchLocale } : undefined,
    routeUrl,
  );
  if (!middlewareDataHref) return null;
  if (
    dataTarget?.dataKind === "static" &&
    dataTarget.middlewareDataHref === middlewareDataHref &&
    dataTarget.prefetchDataHref
  ) {
    return dataTarget.prefetchDataHref;
  }
  return middlewareDataHref;
}

function getPagesDataCacheHref(dataHref: string): string {
  try {
    return new URL(dataHref, window.location.href).href;
  } catch {
    return dataHref;
  }
}

type MiddlewareDataEffect = {
  dataHref: string;
  redirectLocation: string | null;
  rewriteTarget: string | null;
  response: Response;
};

function shouldEvictMiddlewareDataCache(
  middlewareEffect: MiddlewareDataEffect | null,
  dataTarget: PagesDataTarget | null,
): boolean {
  return middlewareEffect?.redirectLocation != null || dataTarget?.dataKind !== "static";
}

async function resolveMiddlewareDataEffect(
  browserUrl: string,
  signal: AbortSignal,
  dataTarget?: PagesDataTarget | null,
  routeUrl = browserUrl,
): Promise<MiddlewareDataEffect | null> {
  const dataUrl = getMiddlewarePagesDataFetchUrl(browserUrl, dataTarget, routeUrl);
  if (!dataUrl) return null;

  // Middleware probes use the Pages data cache so a Link prefetch can be reused
  // by the following navigation. SSR entries are evicted after navigation below,
  // matching Next.js's `__N_SSP` sdc busting.
  if (signal.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  try {
    const res = await fetchCachedPagesData(dataUrl, {
      headers: {
        Accept: "application/json",
        "x-nextjs-data": "1",
      },
      signal,
    });
    return {
      dataHref: getPagesDataCacheHref(dataUrl),
      redirectLocation: res.headers.get("x-nextjs-redirect"),
      rewriteTarget: res.headers.get("x-nextjs-rewrite"),
      response: res,
    };
  } catch {
    return null;
  }
}

/**
 * React to a gSSP/gSP `__N_REDIRECT` marker returned on a client data
 * navigation.
 *
 * Internal destinations (absolute paths, unless the redirect opted out of
 * basePath via `__N_REDIRECT_BASE_PATH === false`) are followed with a fresh
 * client-side navigation that preserves the originating push/replace mode. The
 * caller unwinds the source navigation and re-dispatches the destination,
 * so only the destination commits history state. External (or non-absolute)
 * destinations fall back to a hard navigation.
 *
 * Ported from Next.js: packages/next/src/shared/lib/router/router.ts
 * (`pageProps.__N_REDIRECT` handling — internal `this.change` vs
 * `handleHardNavigation`).
 */
function handleDataRedirect(destination: string, redirectBasePath: unknown): never {
  const isInternal = destination.startsWith("/") && redirectBasePath !== false;
  if (!isInternal) {
    // External or basePath-less redirect — hard navigate to the redirect
    // destination, mirroring Next.js's `handleHardNavigation({ url: destination })`.
    scheduleHardNavigationAndThrow(destination, "Navigation redirected externally");
  }

  throw new InternalNavigationRedirect(destination);
}

async function loadTargetPageModule(
  target: PagesDataTarget,
  url: string,
  failurePrefix: string,
): Promise<{ default?: unknown; [key: string]: unknown }> {
  try {
    return await target.loader();
  } catch (err) {
    console.error("[vinext] Page loader threw during navigation:", err);
    scheduleHardNavigationAndThrow(url, `${failurePrefix}: page loader threw`);
  }
}

async function loadPagesAppComponent(): Promise<PagesAppComponent | undefined> {
  let AppComponent = window.__VINEXT_APP__ as PagesAppComponent | undefined;
  if (!AppComponent && typeof window.__VINEXT_APP_LOADER__ === "function") {
    try {
      const appModule = await window.__VINEXT_APP_LOADER__();
      AppComponent = isAppComponent(appModule.default)
        ? (appModule.default as PagesAppComponent)
        : undefined;
      if (AppComponent) window.__VINEXT_APP__ = AppComponent;
    } catch {
      // _app load failed — fall through and render without it. This matches
      // the HTML path which also tolerates a missing _app gracefully.
    }
  }
  return AppComponent;
}

function buildPagesNavigationNextData(
  target: PagesDataTarget,
  props: Record<string, unknown>,
): NonNullable<Window["__NEXT_DATA__"]> & VinextNextData {
  const mergedQuery = mergeRouteParamsIntoQuery(parseQueryString(target.search), target.params);
  const prev = window.__NEXT_DATA__ as NonNullable<Window["__NEXT_DATA__"]> | undefined;
  const hasI18n = (window.__VINEXT_LOCALES__?.length ?? 0) > 0;
  const nextLocale = hasI18n
    ? (target.locale ?? window.__VINEXT_DEFAULT_LOCALE__)
    : (prev as VinextNextData | undefined)?.locale;

  return {
    ...prev,
    props,
    page: target.pattern,
    query: mergedQuery,
    buildId: target.buildId,
    isFallback: false,
    isPreview: props.__N_PREVIEW === true,
    ...(nextLocale !== undefined ? { locale: nextLocale } : {}),
  } as unknown as NonNullable<Window["__NEXT_DATA__"]> & VinextNextData;
}

function propsObject(value: unknown): Record<string, unknown> {
  return isUnknownRecord(value) ? value : {};
}

async function loadComponentOnlyProps(
  PageComponent: PagesComponent,
  AppComponent: PagesAppComponent | undefined,
  target: PagesDataTarget,
  asPath: string,
): Promise<Record<string, unknown>> {
  const query = mergeRouteParamsIntoQuery(parseQueryString(target.search), target.params);
  // Next.js's client router sets `ctx.AppTree` before calling getInitialProps
  // (shared/lib/router/router.ts `getInitialProps`), for App and page alike.
  // Without a custom App the tree is the default App, which renders the page.
  const AppTree = (appProps: Record<string, unknown>) =>
    AppComponent
      ? createElement(AppComponent as ComponentType<Record<string, unknown>>, {
          ...appProps,
          Component: PageComponent,
          router: singletonRouter,
        })
      : createElement(
          PageComponent as ComponentType<Record<string, unknown>>,
          (appProps.pageProps as Record<string, unknown> | undefined) ?? {},
        );
  const ctx = {
    pathname: target.pattern,
    query,
    asPath,
    AppTree,
    locale: target.locale ?? window.__VINEXT_LOCALE__,
    locales: window.__VINEXT_LOCALES__,
    defaultLocale: window.__VINEXT_DEFAULT_LOCALE__,
  };

  if (typeof AppComponent?.getInitialProps === "function") {
    return propsObject(
      await AppComponent.getInitialProps({
        Component: PageComponent,
        AppTree,
        ctx,
        router: singletonRouter,
      }),
    );
  }

  if (typeof PageComponent.getInitialProps === "function") {
    return { pageProps: propsObject(await PageComponent.getInitialProps(ctx)) };
  }

  return { pageProps: {} };
}

async function renderPagesNavigationTarget(
  url: string,
  target: PagesDataTarget,
  props: Record<string, unknown>,
  options: NavigateClientOptions,
  assertStillCurrent: () => void,
  preloaded?: {
    appComponent?: PagesAppComponent;
    pageModule?: { default?: unknown; [key: string]: unknown };
  },
): Promise<void> {
  const pageModule =
    preloaded?.pageModule ?? (await loadTargetPageModule(target, url, "Navigation failed"));
  assertStillCurrent();

  const PageComponent = pageModule.default;
  if (!isPageComponent(PageComponent)) {
    scheduleHardNavigationAndThrow(
      url,
      "Navigation failed: page module default export is not a component",
    );
  }

  const AppComponent = preloaded?.appComponent ?? (await loadPagesAppComponent());
  assertStillCurrent();

  const React = (await import("react")).default;
  assertStillCurrent();
  // Next.js normalizes every successful client transition through
  // `Object.assign({}, props.pageProps)`. Besides ensuring an own pageProps
  // key, this preserves Object.assign semantics for null and primitive values.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/shared/lib/router/router.ts
  const pageProps = Object.assign({}, props.pageProps) as Record<string, unknown>;
  props.pageProps = pageProps;

  let element: ReactElement;
  if (AppComponent) {
    element = React.createElement(AppComponent, {
      ...props,
      Component: PageComponent,
      router: singletonRouter,
    });
  } else {
    element = React.createElement(PageComponent, pageProps);
  }

  const nextData = buildPagesNavigationNextData(target, props);
  options.beforeHistoryChange?.();
  // Both the route being left and the one being rendered count as loaded
  // for App Router markers, as their route info does in Next.js.
  recordRenderedPagesRoute(window.__NEXT_DATA__?.page);
  recordRenderedPagesRoute(nextData.page);
  window.__NEXT_DATA__ = nextData;
  applyVinextLocaleGlobals(window, nextData);
  await renderPagesRouterElement(element, options.scroll);
  assertStillCurrent();
}

async function navigateClientNoData(
  url: string,
  target: PagesDataTarget,
  controller: AbortController,
  assertStillCurrent: () => void,
  options: NavigateClientOptions = {},
): Promise<void> {
  const root = window.__VINEXT_ROOT__;
  if (!root) {
    window.location.href = url;
    return;
  }

  if (controller.signal.aborted) {
    throw new NavigationCancelledError(url);
  }

  const pageModule = await loadTargetPageModule(target, url, "Navigation failed");
  assertStillCurrent();

  const PageComponent = pageModule.default;
  if (!isPageComponent(PageComponent)) {
    scheduleHardNavigationAndThrow(
      url,
      "Navigation failed: page module default export is not a component",
    );
  }

  const AppComponent = await loadPagesAppComponent();
  assertStillCurrent();

  const props = await loadComponentOnlyProps(
    PageComponent as PagesComponent,
    AppComponent,
    target,
    url,
  );
  assertStillCurrent();

  await renderPagesNavigationTarget(url, target, props, options, assertStillCurrent, {
    appComponent: AppComponent,
    pageModule,
  });
}

/**
 * Perform client-side navigation via the `/_next/data/<id>/<page>.json`
 * endpoint. Used when `__VINEXT_PAGE_LOADERS__` has a matching code-split
 * loader for the target pattern (the prod hot path). Falls back to the
 * HTML extraction path (`navigateClientHtml`) when this returns `null`.
 *
 * Failure modes (404, 5xx, network, parse, missing loader, soft redirect)
 * all queue a hard navigation and throw `HardNavigationScheduledError`,
 * mirroring the existing HTML-path failure protocol. The hard reload is
 * the deploy-skew safety net: when the server's buildId has rotated, the
 * data endpoint returns 404 and the client lands on the new build via a
 * full document load.
 */
async function navigateClientData(
  url: string,
  initialTarget: PagesDataTarget,
  controller: AbortController,
  navId: number,
  assertStillCurrent: () => void,
  options: NavigateClientOptions = {},
  prefetchedResponse?: Response,
): Promise<void> {
  const root = window.__VINEXT_ROOT__;
  if (!root) {
    // No React root yet — fall back to hard navigation
    window.location.href = url;
    return;
  }

  // Fetch the page-data JSON.
  //
  // We dedupe by URL: concurrent `Router.push` calls (or back-to-back link
  // clicks) for the same destination share a single underlying request.
  // The shared fetch uses `controller.signal` to release this caller's waiter.
  // The network request stays alive while another identical navigation is
  // waiting, and aborts once the final waiter cancels. This matches Next.js's
  // combination of in-flight reuse and per-navigation cancellation.
  //
  // Pre-await abort still throws so callers see the documented cancellation
  // surface when supersession happened before the fetch was even attempted.
  if (controller.signal.aborted) {
    throw new NavigationCancelledError(url);
  }
  let res = prefetchedResponse;
  if (!res) {
    try {
      const headers: Record<string, string> = {
        Accept: "application/json",
        "x-nextjs-data": "1",
      };
      const deploymentId = getDeploymentId();
      if (deploymentId) headers[NEXT_DEPLOYMENT_ID_HEADER] = deploymentId;
      const dataFetch =
        initialTarget.dataKind === "static" && singletonRouter.isPreview !== true
          ? fetchStaticPagesData
          : dedupedPagesDataFetch;
      res = await dataFetch(initialTarget.dataHref, {
        headers,
        signal: controller.signal,
      });
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === "AbortError") {
        throw new NavigationCancelledError(url);
      }
      throw err;
    }
  }
  assertStillCurrent();

  const responseDeploymentId = res.headers.get("x-nextjs-deployment-id");
  const currentDeploymentId = getDeploymentId() ?? null;
  if (responseDeploymentId !== null && responseDeploymentId !== currentDeploymentId) {
    scheduleHardNavigationAndThrow(url, "Loaded static props were from an outdated deployment");
  }

  // Soft-redirect protocol: the data endpoint emits 200 + x-nextjs-redirect
  // when middleware (or gSSP/gSP) chose a redirect for this URL.
  const softRedirect = res.headers.get("x-nextjs-redirect");
  if (softRedirect) {
    const redirectedUrl = resolveLocalRedirectUrl(softRedirect);
    if (!redirectedUrl) {
      scheduleHardNavigationAndThrow(softRedirect, "Navigation redirected externally");
    }

    throw new InternalNavigationRedirect(redirectedUrl);
  }

  if (res.status === 404) {
    let isNotFound = false;
    try {
      const notFoundBody = (await res.clone().json()) as unknown;
      isNotFound = isUnknownRecord(notFoundBody) && notFoundBody.notFound === true;
    } catch {
      // A stale build/data URL can return a non-JSON 404. Keep the existing
      // deploy-skew hard-navigation fallback for that response shape.
    }

    if (isNotFound) {
      const customNotFoundLoader = window.__VINEXT_PAGE_LOADERS__?.["/404"];
      if (!customNotFoundLoader) {
        // Fetching /404 is not safe when the app has no custom 404 page: a
        // dynamic Pages route (for example /[id]) can claim that URL. Load the
        // registered /_error component instead, then retain the requested
        // route state when committing it. The generated loader map points to
        // either the app's custom _error or vinext's built-in error page.
        const errorLoader = window.__VINEXT_PAGE_LOADERS__?.["/_error"];
        const errorTarget: PagesDataTarget = {
          ...initialTarget,
          pattern: "/_error",
          pagePath: "/_error",
          dataKind: "none",
          loader: errorLoader ?? (() => import("next/error")),
        };
        const pageModule = await loadTargetPageModule(errorTarget, url, "Data navigation failed");
        assertStillCurrent();
        const PageComponent = pageModule.default;
        if (!isPageComponent(PageComponent)) {
          scheduleHardNavigationAndThrow(
            url,
            "Data navigation failed: error page default export is not a component",
          );
        }
        const appComponent = await loadPagesAppComponent();
        assertStillCurrent();
        const props = await loadComponentOnlyProps(PageComponent, appComponent, errorTarget, url);
        assertStillCurrent();
        await renderPagesNavigationTarget(url, initialTarget, props, options, assertStillCurrent, {
          appComponent,
          pageModule,
        });
        return;
      }
      const notFoundFetchUrl = resolvePagesErrorHtmlFetchUrl("/404", initialTarget.locale);
      if (!notFoundFetchUrl) {
        scheduleHardNavigationAndThrow(url, "Data navigation failed: no 404 route available");
      }
      const requestedQuery = mergeRouteParamsIntoQuery(
        parseQueryString(initialTarget.search),
        initialTarget.params,
      );
      await navigateClientHtml(url, notFoundFetchUrl, controller, navId, assertStillCurrent, {
        ...options,
        allowNotFoundResponse: true,
        nextDataRouteState: {
          page: initialTarget.pattern,
          query: requestedQuery,
        },
      });
      return;
    }
  }

  if (!res.ok) {
    if (options.isHydrationQueryUpdate) {
      return;
    }
    // 404 here is the deploy-skew signal (server buildId rotated) — hard
    // reload to land on the new build's HTML. Any other non-OK status is
    // treated the same way per the user-configured "always hard reload"
    // fallback policy.
    scheduleHardNavigationAndThrow(url, "Failed to load static props");
  }

  const rewriteTarget = res.headers.get("x-nextjs-rewrite");
  const target = rewriteTarget
    ? resolvePagesDataNavigationTarget(rewriteTarget, __basePath, {
        locale: initialTarget.prefetchLocale,
      })
    : initialTarget;
  if (!target) {
    scheduleHardNavigationAndThrow(
      url,
      "Data navigation failed: rewrite target has no page loader",
    );
  }

  let body: PagesDataResponse;
  try {
    body = (await res.json()) as PagesDataResponse;
  } catch {
    if (options.isHydrationQueryUpdate) {
      return;
    }
    scheduleHardNavigationAndThrow(url, "Data navigation failed: invalid JSON response");
  }
  assertStillCurrent();

  const props: Record<string, unknown> = isUnknownRecord(body) ? body : {};
  const rawPageProps = props.pageProps;
  const pageProps: Record<string, unknown> = isUnknownRecord(rawPageProps) ? rawPageProps : {};
  if (initialTarget.dataKind === "server") {
    evictPagesDataCache(initialTarget.dataHref);
  }
  if (props.__N_PREVIEW === true || singletonRouter.isPreview === true) {
    evictPagesDataCache(initialTarget.dataHref);
  }

  // gSSP/gSP redirect marker. When getServerSideProps/getStaticProps returns
  // `{ redirect }`, the data endpoint replies 200 with `__N_REDIRECT` /
  // `__N_REDIRECT_STATUS` inside pageProps (rather than an HTTP redirect, which
  // fetch would transparently follow to non-JSON HTML). Throw an internal
  // redirect signal so the caller unwinds this source navigation and
  // re-dispatches the destination; only the destination commits history.
  // Mirrors Next.js's `pageProps.__N_REDIRECT` handling in
  // packages/next/src/shared/lib/router/router.ts (`this.change(method, ...)`).
  const redirectDestination = pageProps.__N_REDIRECT;
  if (typeof redirectDestination === "string") {
    handleDataRedirect(redirectDestination, pageProps.__N_REDIRECT_BASE_PATH);
  }

  await renderPagesNavigationTarget(url, target, props, options, assertStillCurrent);
}

/**
 * Perform client-side navigation by fetching the page's full HTML and
 * extracting `__NEXT_DATA__` plus the page module URL. Used in dev (where
 * the per-page inline hydration script does not populate the loader map) and
 * as a generic fallback when the data path is not available.
 *
 * Throws NavigationCancelledError if a newer navigation supersedes this one.
 * Throws on hard-navigation failures (non-OK response, missing data) so the
 * caller can distinguish success from failure for event emission.
 */
async function navigateClientHtml(
  url: string,
  fetchUrl: string,
  controller: AbortController,
  navId: number,
  assertStillCurrent: () => void,
  options: NavigateClientOptions = {},
): Promise<void> {
  const browserUrl = options.redirectBrowserHref ?? url;
  const root = window.__VINEXT_ROOT__;
  if (!root) {
    // No React root yet — fall back to hard navigation
    window.location.href = browserUrl;
    return;
  }

  // Fetch the target page's SSR HTML
  let res: Response;
  try {
    res = await fetch(fetchUrl, {
      headers: { Accept: "text/html" },
      signal: controller.signal,
    });
  } catch (err: unknown) {
    // AbortError means a newer navigation cancelled this fetch
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new NavigationCancelledError(url);
    }
    throw err;
  }
  assertStillCurrent();

  if (res.redirected && res.url) {
    const redirectedUrl = resolveSameOriginRedirectedUrl(res.url);
    if (redirectedUrl) {
      throw new InternalNavigationRedirect(redirectedUrl);
    }
  }

  // A development notFound render needs its __NEXT_DATA__.notFoundSrcPage
  // marker before we can distinguish it from an ordinary route-miss 404.
  // Keep rejecting every other non-OK response before reading its body.
  if (
    !res.ok &&
    res.status !== 404 &&
    !(options.allowNotFoundResponse === true && res.status === 404)
  ) {
    // Set window.location.href first so the browser navigates to the correct
    // page even if the caller suppresses the error.  The assignment schedules
    // the navigation asynchronously (as a task), so synchronous routeChangeError
    // listeners still run — and observe the error — before the page unloads.
    // Contract: routeChangeError listeners MUST be synchronous; async listeners
    // will not fire before the navigation completes.  Callers (runNavigateClient)
    // must NOT schedule a second hard navigation — this assignment already queues
    // the browser fallback, and the helper-level HardNavigationScheduledError
    // makes that contract explicit to callers.
    scheduleHardNavigationAndThrow(
      browserUrl,
      `Navigation failed: ${res.status} ${res.statusText}`,
    );
  }

  const html = await res.text();
  assertStillCurrent();

  // Extract __NEXT_DATA__ from the HTML
  const nextDataJson = extractVinextNextDataJson(html);
  if (!nextDataJson) {
    if (!res.ok && options.allowNotFoundResponse !== true) {
      scheduleHardNavigationAndThrow(
        browserUrl,
        `Navigation failed: ${res.status} ${res.statusText}`,
      );
    }
    scheduleHardNavigationAndThrow(url, "Navigation failed: missing __NEXT_DATA__ in response");
  }

  const nextData = parseVinextNextDataJson(nextDataJson);
  // A stale history entry may name a dynamic page that is absent from this
  // build's client loader map. If the concrete HTML URL selects a different
  // (usually static) page, don't commit that page under the stale route state.
  if (options.routePattern && nextData.page !== options.routePattern) {
    scheduleHardNavigationAndThrow(browserUrl, "Navigation fallback resolved a different page");
  }
  let nextDataRouteState = options.nextDataRouteState;
  let isDevelopmentNotFound = false;
  if (
    res.status === 404 &&
    options.allowNotFoundResponse !== true &&
    (nextData.page === "/404" || nextData.page === "/_error") &&
    typeof nextData.notFoundSrcPage === "string"
  ) {
    const requestedPathname = getLocalPathname(browserUrl);
    let requestedUrl: URL | null = null;
    try {
      requestedUrl = new URL(browserUrl, window.location.href);
    } catch {
      // Invalid local URLs retain the normal hard-navigation fallback below.
    }
    const sourcePathname = requestedPathname
      ? removeNavigationLocalePrefix(requestedPathname)
      : null;
    const routeParams = sourcePathname
      ? extractRouteParamsFromPath(nextData.notFoundSrcPage, sourcePathname)
      : null;
    if (requestedUrl && routeParams !== null) {
      isDevelopmentNotFound = true;
      nextDataRouteState = {
        page: nextData.notFoundSrcPage,
        query: mergeRouteParamsIntoQuery(parseQueryString(requestedUrl.search), routeParams),
      };
    }
  }

  if (
    !res.ok &&
    !(options.allowNotFoundResponse === true && res.status === 404) &&
    !isDevelopmentNotFound
  ) {
    scheduleHardNavigationAndThrow(
      browserUrl,
      `Navigation failed: ${res.status} ${res.statusText}`,
    );
  }

  const props = nextData.props && typeof nextData.props === "object" ? nextData.props : {};
  // Keep the HTML fallback transport aligned with the manifest/data paths.
  // Next.js installs this cloned object into routeInfo.props before rendering.
  const pageProps = Object.assign({}, props.pageProps) as Record<string, unknown>;
  props.pageProps = pageProps;
  // Defer writing window.__NEXT_DATA__ until just before root.render() —
  // writing it here would let a stale navigation briefly pollute the global
  // between this assertStillCurrent() and the next one after await import().

  // Get the page module URL from __NEXT_DATA__.__vinext (preferred),
  // or fall back to parsing the hydration script
  let pageModuleUrl: string | undefined = nextData.__vinext?.pageModuleUrl;

  if (!pageModuleUrl) {
    // Legacy fallback: try to find the module URL in the inline script
    const moduleMatch = html.match(/import\("([^"]+)"\);\s*\n\s*const PageComponent/);
    const altMatch = html.match(/await import\("([^"]+pages\/[^"]+)"\)/);
    pageModuleUrl = moduleMatch?.[1] ?? altMatch?.[1] ?? undefined;
  }

  let pageModule: { default?: unknown; [key: string]: unknown };
  const loader = window.__VINEXT_PAGE_LOADERS__?.[nextData.page];
  if (loader) {
    // Prefer the generated route loader when it exists, even on the HTML
    // fallback path. Initial hydration uses the same loader map, so this keeps
    // React component identity stable for same-route param changes. Importing
    // the extracted chunk URL directly can evaluate a duplicate module when
    // the router runtime is split across entry and page chunks.
    pageModule = await loader();
  } else if (!pageModuleUrl && isDevelopmentNotFound) {
    // A project without a custom 404 has no filesystem module URL to expose.
    // Keep the default error shim lazy so ordinary Pages navigations do not
    // pull it into the common client path.
    pageModule = await import("next/error");
  } else if (!pageModuleUrl) {
    scheduleHardNavigationAndThrow(browserUrl, "Navigation failed: no page module URL found");
  } else {
    // Validate the module URL before importing — defense-in-depth against
    // unexpected __NEXT_DATA__ or malformed HTML responses
    if (!isValidModulePath(pageModuleUrl)) {
      console.error("[vinext] Blocked import of invalid page module path:", pageModuleUrl);
      scheduleHardNavigationAndThrow(browserUrl, "Navigation failed: invalid page module path");
    }

    // Dynamically import the new page module
    pageModule = await import(/* @vite-ignore */ pageModuleUrl);
  }
  assertStillCurrent();

  const PageComponent = pageModule.default;
  if (!isPageComponent(PageComponent)) {
    scheduleHardNavigationAndThrow(
      browserUrl,
      "Navigation failed: page module default export is not a component",
    );
  }

  // Dev hydration initially registers only the server-rendered page. Reuse a
  // module learned through the HTML fallback so later same-route navigations
  // retain its route-pattern identity and can use the data path.
  const pageLoaders = (window.__VINEXT_PAGE_LOADERS__ ??= {});
  pageLoaders[nextData.page] ??= () => Promise.resolve(pageModule);
  const pagePatterns = (window.__VINEXT_PAGE_PATTERNS__ ??= []);
  if (!pagePatterns.includes(nextData.page)) {
    pagePatterns.push(nextData.page);
    const sortedPatterns = sortRoutes(
      pagePatterns.map((pagePattern) => ({ pagePattern, pattern: routePattern(pagePattern) })),
    );
    pagePatterns.splice(
      0,
      pagePatterns.length,
      ...sortedPatterns.map(({ pagePattern }) => pagePattern),
    );
    _cachedPagesRoutePatternKey = null;
    _cachedPagesRoutePattern = undefined;
  }

  // Import React for createElement
  const React = (await import("react")).default;
  assertStillCurrent();
  // Re-render with the new page, loading _app if needed
  let AppComponent = window.__VINEXT_APP__;
  const appModuleUrl: string | undefined = nextData.__vinext?.appModuleUrl;

  if (!AppComponent && appModuleUrl) {
    if (!isValidModulePath(appModuleUrl)) {
      console.error("[vinext] Blocked import of invalid app module path:", appModuleUrl);
    } else {
      try {
        const appModule = await import(/* @vite-ignore */ appModuleUrl);
        AppComponent = isAppComponent(appModule.default) ? appModule.default : undefined;
        window.__VINEXT_APP__ = AppComponent;
      } catch {
        // _app not available — continue without it
      }
    }
  }
  assertStillCurrent();

  let element;
  if (AppComponent) {
    element = React.createElement(AppComponent, {
      ...props,
      Component: PageComponent,
      router: singletonRouter,
    });
  } else {
    element = React.createElement(PageComponent, pageProps);
  }

  // Commit __NEXT_DATA__ only after all assertStillCurrent() checks have passed,
  // so a stale navigation can never pollute the global.
  // INVARIANT: __NEXT_DATA__ is mutated only after all pre-render async work
  // has passed assertStillCurrent(). The post-render await below waits for the
  // stable Pages Router commit boundary before routeChangeComplete, matching
  // Next.js's client Root callback without remounting the page tree.
  options.beforeHistoryChange?.();
  const committedNextData = nextDataRouteState ? { ...nextData, ...nextDataRouteState } : nextData;
  // Both the route being left and the one being rendered count as loaded
  // for App Router markers, as their route info does in Next.js.
  recordRenderedPagesRoute(window.__NEXT_DATA__?.page);
  recordRenderedPagesRoute(committedNextData.page);
  window.__NEXT_DATA__ = committedNextData;
  applyVinextLocaleGlobals(window, committedNextData);
  await renderPagesRouterElement(element, options.scroll);
  assertStillCurrent();
}

/**
 * Perform client-side navigation. Prefers the JSON data endpoint when the
 * client has a registered code-split loader for the target route (the prod
 * hot path); otherwise falls back to fetching the page's full HTML (dev and
 * any unmapped route).
 *
 * Throws NavigationCancelledError if a newer navigation supersedes this one.
 * Throws on hard-navigation failures (non-OK response, missing data) so the
 * caller can distinguish success from failure for event emission.
 *
 * `fetchUrl` is the HTML-path fetch URL (already includes locale-root
 * fixups). The JSON path derives its own URL from the browser-facing `url`
 * because the data endpoint speaks the unprefixed path.
 */
async function navigateClient(
  url: string,
  fetchUrl = url,
  options: NavigateClientOptions = {},
  /**
   * Route-pattern URL when it differs from the display URL (`<Link href as>`).
   * Used to derive the `_next/data` target so the page module that actually
   * renders is fetched, not the masked address-bar value. Defaults to `url`
   * so callers without a mask are unaffected. Mirrors Next.js Router.change()
   * which threads `parsedUrl.pathname` (route) separately from `parsedAs`
   * (display) into the data fetch step.
   */
  routeUrl: string = url,
): Promise<void> {
  if (typeof window === "undefined") return;

  // Supersede the prior navigation immediately via navigationId below, but
  // defer its AbortSignal by one microtask. A synchronous identical push can
  // then join the shared _next/data fetch before the prior waiter releases;
  // different destinations still abort the abandoned request in this turn.
  const previousAbortController = routerRuntimeState.activeAbortController;
  if (previousAbortController) queueMicrotask(() => previousAbortController.abort());
  cancelPreviousRenderCommit();
  const controller = new AbortController();
  routerRuntimeState.activeAbortController = controller;

  const navId = ++routerRuntimeState.navigationId;
  if (options.hydrationHref !== undefined) {
    routerRuntimeState.hydrationQueryUpdate = { navigationId: navId, href: options.hydrationHref };
  }
  let middlewareDataCacheEvictHref: string | null = null;

  /** Check if this navigation is still the active one. If not, throw. */
  function assertStillCurrent(): void {
    if (navId !== routerRuntimeState.navigationId) {
      throw new NavigationCancelledError(url);
    }
  }

  try {
    // Error-route navigation (`router.push('/404'|'/_error', as)`): the masked
    // browser URL and the component route differ, and the error page has no
    // data endpoint. Skip data navigation and middleware-redirect probing
    // (both would target the fictional masked URL) and fetch the resolved
    // error HTML directly, allowing a 404 response to hydrate.
    if (options.allowNotFoundResponse === true) {
      await navigateClientHtml(url, fetchUrl, controller, navId, assertStillCurrent, options);
    } else {
      let browserUrl = url;
      let htmlFetchUrl = fetchUrl;
      const routeMasked = options.routeMasked ?? routeUrl !== url;
      const redirectRouteContext = getClientConfigRedirectRouteContext(browserUrl);
      const configRedirect = redirectRouteContext
        ? await resolveClientConfigRedirect(redirectRouteContext)
        : null;
      if (configRedirect) {
        const redirectedUrl = configRedirectLeavesBasePath(configRedirect)
          ? null
          : resolveLocalRedirectUrl(configRedirect);
        if (!redirectedUrl) {
          scheduleHardNavigationAndThrow(configRedirect, "Navigation redirected externally");
        }
        throw new InternalNavigationRedirect(redirectedUrl);
      }
      let routeLookupUrl = routeUrl;
      let routePattern = options.routePattern;
      if (!routeMasked && hasClientRewriteRules()) {
        const syncConfigRewrite = hasClientAppRouteManifest()
          ? undefined
          : resolveClientConfigRewriteSync(browserUrl);
        const configRewrite =
          syncConfigRewrite === undefined
            ? await resolveClientConfigRewrite(browserUrl)
            : syncConfigRewrite;
        if (configRewrite?.kind === "document") {
          scheduleHardNavigationAndThrow(browserUrl, "Navigation rewritten to a document route");
        } else if (configRewrite?.kind === "rewrite") {
          routeLookupUrl = configRewrite.href;
          htmlFetchUrl = configRewrite.href;
          routePattern = undefined;
        }
      }
      // Resolve the `_next/data` target from the ROUTE URL, not the display
      // URL — so `<Link href="/something-else" as="/hello">` fetches
      // `_next/data/<id>/something-else.json` (the page that actually renders)
      // rather than `_next/data/<id>/hello.json` (the masked address). When
      // routeUrl === url (no mask), behaviour is unchanged.
      const pagesDataTargetOptions = {
        locale: options.locale,
        routePattern,
      };
      const middlewareTargetOptions = { locale: options.locale };
      let dataTarget = resolvePagesDataNavigationTarget(
        routeLookupUrl,
        __basePath,
        pagesDataTargetOptions,
      );
      let middlewareDataResponse: Response | undefined;
      let middlewareEffect: MiddlewareDataEffect | null = null;
      let middlewareRewrittenTarget: PagesDataTarget | null | undefined;
      const middlewareUrl = routeMasked ? browserUrl : routeUrl;
      const middlewareProbeDataHref = getMiddlewarePagesDataFetchUrl(
        middlewareUrl,
        dataTarget,
        routeUrl,
      );
      if (middlewareProbeDataHref !== null) {
        // If this navigation is superseded before middleware responds, we do
        // not yet know whether middleware would redirect/rewrite away from a
        // route that initially looked static. Mark the probe for cleanup now,
        // then clear it below only after a completed response proves the final
        // target is cacheable static data.
        middlewareDataCacheEvictHref = getPagesDataCacheHref(middlewareProbeDataHref);
        try {
          middlewareEffect = await resolveMiddlewareDataEffect(
            middlewareUrl,
            controller.signal,
            dataTarget,
            routeUrl,
          );
        } catch (err: unknown) {
          if (err instanceof DOMException && err.name === "AbortError") {
            throw new NavigationCancelledError(browserUrl);
          }
          throw err;
        }
        if (middlewareEffect?.rewriteTarget) {
          middlewareRewrittenTarget = resolvePagesDataNavigationTarget(
            middlewareEffect.rewriteTarget,
            __basePath,
            middlewareTargetOptions,
          );
        }
        if (middlewareEffect) {
          const middlewareResolvedTarget =
            middlewareRewrittenTarget !== undefined ? middlewareRewrittenTarget : dataTarget;
          if (shouldEvictMiddlewareDataCache(middlewareEffect, middlewareResolvedTarget)) {
            middlewareDataCacheEvictHref = middlewareEffect.dataHref;
          } else {
            middlewareDataCacheEvictHref = null;
          }
        }
        assertStillCurrent();
      }
      const redirectLocation = middlewareEffect?.redirectLocation ?? null;
      if (redirectLocation) {
        const redirectedUrl = resolveLocalRedirectUrl(redirectLocation);
        if (!redirectedUrl) {
          scheduleHardNavigationAndThrow(redirectLocation, "Navigation redirected externally");
        }
        throw new InternalNavigationRedirect(redirectedUrl);
      } else if (middlewareEffect) {
        // A masked navigation probes middleware using the browser-visible URL but must fetch page
        // data using the route URL. Reuse the response only when a rewrite or an explicit probe URL
        // proves that it targeted the route data request.
        if (middlewareEffect.rewriteTarget || !routeMasked) {
          middlewareDataResponse = middlewareEffect.response;
        }
        if (middlewareEffect.rewriteTarget) {
          const rewrittenOwner = resolveDirectHybridClientRouteOwner(
            middlewareEffect.rewriteTarget,
            __basePath,
          );
          if (rewrittenOwner === "app" || rewrittenOwner === "document") {
            options.beforeHistoryChange?.();
            scheduleHardNavigationAndThrow(browserUrl, "Navigation rewritten to a non-Pages route");
          }
          const rewrittenTarget =
            middlewareRewrittenTarget ??
            resolvePagesDataNavigationTarget(
              middlewareEffect.rewriteTarget,
              __basePath,
              middlewareTargetOptions,
            );
          if (!rewrittenTarget) {
            options.beforeHistoryChange?.();
            scheduleHardNavigationAndThrow(browserUrl, "Navigation rewritten to a non-Pages route");
          }
          dataTarget = rewrittenTarget;
        }
      }
      if (middlewareEffect && shouldEvictMiddlewareDataCache(middlewareEffect, dataTarget)) {
        middlewareDataCacheEvictHref = middlewareEffect.dataHref;
      } else if (middlewareEffect) {
        middlewareDataCacheEvictHref = null;
      }

      if (middlewareEffect?.rewriteTarget) routePattern = undefined;
      if (dataTarget?.dataKind === "static" || dataTarget?.dataKind === "server") {
        await navigateClientData(
          browserUrl,
          dataTarget,
          controller,
          navId,
          assertStillCurrent,
          options,
          middlewareDataResponse,
        );
      } else if (dataTarget) {
        await navigateClientNoData(browserUrl, dataTarget, controller, assertStillCurrent, options);
      } else {
        await navigateClientHtml(browserUrl, htmlFetchUrl, controller, navId, assertStillCurrent, {
          ...options,
          routePattern,
        });
      }
    }
  } finally {
    // Clean up the abort controller if this navigation is still the active one
    if (navId === routerRuntimeState.navigationId) {
      routerRuntimeState.activeAbortController = null;
    }
    if (routerRuntimeState.hydrationQueryUpdate?.navigationId === navId) {
      routerRuntimeState.hydrationQueryUpdate = null;
    }
    if (middlewareDataCacheEvictHref !== null) {
      evictPagesDataCache(middlewareDataCacheEvictHref);
    }
  }
}

/**
 * Run navigateClient and handle errors: emit routeChangeError on failure,
 * and fall back to a hard navigation for non-cancel errors so the browser
 * recovers to a consistent state.
 *
 * Returns:
 * - "completed" — navigation finished, caller should emit routeChangeComplete
 * - "cancelled" — superseded by a newer navigation, caller should return true
 *   without emitting routeChangeComplete (matches Next.js behaviour)
 * - "failed" — genuine error, caller should return false (hard nav is already
 *   scheduled as recovery)
 */
async function runNavigateClient(
  fullUrl: string,
  resolvedUrl: string,
  fetchUrl = fullUrl,
  options: NavigateClientOptions = {},
  /**
   * Route-pattern URL when masked (`<Link href as>` with differing values).
   * Forwarded to navigateClient so `_next/data` resolution targets the page
   * module that actually renders, not the masked address bar value.
   * Defaults to `fullUrl`, making this a no-op for callers without a mask.
   */
  routeUrl: string = fullUrl,
  eventContext?: PagesNavigationEventContext,
): Promise<"completed" | "cancelled" | "failed" | { redirectDestination: string }> {
  try {
    await navigateClient(fullUrl, fetchUrl, options, routeUrl);
    return "completed";
  } catch (err: unknown) {
    if (eventContext?.cancellationEmitted) {
      return "cancelled";
    }
    if (err instanceof InternalNavigationRedirect) {
      return { redirectDestination: err.destination };
    }
    routerEvents.emit("routeChangeError", err, resolvedUrl, { shallow: false });
    if (eventContext) clearActiveNavigationEvent(eventContext);
    if (err instanceof NavigationCancelledError) {
      return "cancelled";
    }
    // Genuine error (network, parse, import failure): fall back to a hard
    // navigation so the browser lands on the correct page. Known failure modes
    // throw HardNavigationScheduledError, and this guard skips those; only
    // unexpected failures (parse, import, render) need recovery here.
    const fallbackUrl = options.redirectBrowserHref ?? fullUrl;
    if (
      typeof window !== "undefined" &&
      !(err instanceof HardNavigationScheduledError) &&
      !(err instanceof SameUrlHardNavigationError) &&
      !isHydrationQueryUpdateReload(fallbackUrl, options.hydrationHref)
    ) {
      window.location.href = fallbackUrl;
    }
    return "failed";
  }
}

/**
 * Build the full router value object from the current pathname, query, asPath,
 * and a set of navigation methods. Shared by the Pages Router context provider
 * and tests so the public router shape stays in sync.
 */
function buildRouterValue(
  pathname: string,
  query: Record<string, string | string[]>,
  asPath: string,
  isReady: boolean,
  methods: {
    push: NextRouter["push"];
    replace: NextRouter["replace"];
    back: NextRouter["back"];
    forward: NextRouter["forward"];
    reload: NextRouter["reload"];
    prefetch: NextRouter["prefetch"];
    beforePopState: NextRouter["beforePopState"];
  },
): NextRouter {
  const _ssrState = _getSSRContext();
  const nextData =
    typeof window !== "undefined"
      ? (window.__NEXT_DATA__ as VinextNextData | undefined)
      : undefined;
  const locale = typeof window === "undefined" ? _ssrState?.locale : window.__VINEXT_LOCALE__;
  const locales = typeof window === "undefined" ? _ssrState?.locales : window.__VINEXT_LOCALES__;
  const defaultLocale =
    typeof window === "undefined" ? _ssrState?.defaultLocale : window.__VINEXT_DEFAULT_LOCALE__;
  const domainLocales =
    typeof window === "undefined" ? _ssrState?.domainLocales : nextData?.domainLocales;

  const route = typeof window !== "undefined" ? (nextData?.page ?? pathname) : pathname;

  return {
    pathname,
    route,
    query,
    asPath,
    basePath: __basePath,
    locale,
    locales,
    defaultLocale,
    domainLocales,
    isLocaleDomain:
      typeof window !== "undefined" &&
      domainLocales?.some((domain) => domain.domain === window.location.hostname) === true,
    isReady,
    isPreview:
      typeof window !== "undefined" ? nextData?.isPreview === true : _ssrState?.isPreview === true,
    isFallback:
      typeof window !== "undefined"
        ? nextData?.isFallback === true
        : _ssrState?.isFallback === true,
    ...methods,
    events: routerEvents,
  };
}

/** Extract the hash fragment from a URL, including the leading `#`. */
function extractHash(url: string): string {
  const i = url.indexOf("#");
  return i === -1 ? "" : url.slice(i);
}

/** Return the URL with any trailing `#fragment` removed. */
function stripHash(url: string): string {
  const i = url.indexOf("#");
  return i === -1 ? url : url.slice(0, i);
}

/**
 * `detail` of the `vinext:navigate` events the router dispatches. Every such
 * navigation has already committed its router snapshot (`commitRouterSnapshot`).
 * A string, not an object: the client entry and page chunks can each evaluate
 * their own `next/router` instance, and the provider must recognise an event
 * dispatched by any of them.
 */
const ROUTER_NAVIGATE_EVENT_DETAIL = "vinext.routerStateCommitted";

/** Notify in-page listeners (e.g. useRouter hooks) that navigation occurred. */
function dispatchNavigateEvent(): void {
  notifyNextNavigationPagesContext();
  window.dispatchEvent(
    new CustomEvent("vinext:navigate", { detail: ROUTER_NAVIGATE_EVENT_DETAIL }),
  );
}

/**
 * Update history with the new URL and refresh the hash-only-detection tracker.
 * Centralises the `pushState`/`replaceState` branch so callers don't repeat it.
 *
 * Writes a Next.js-compatible state shape so popstate can detect non-router
 * entries, ignore stale Safari-style replays, and recover the active locale
 * across browser back/forward. Mirrors `Router.changeState` in
 * .nextjs-ref/packages/next/src/shared/lib/router/router.ts (around L1916).
 *
 * @param mode push or replace
 * @param fullUrl absolute URL committed to the browser (with basePath)
 * @param navState router-level metadata (`url`, `as`, `options`) the popstate
 *        handler needs to honour stickiness — most importantly the active
 *        locale and the Next-compatible basePath-prefixed `as` path.
 */
function updateHistory(
  mode: "push" | "replace",
  fullUrl: string,
  navState: { url: string; as: string; options: { locale?: string; shallow?: boolean } },
): void {
  const previousKey = getRouterStateKey(window.history.state);
  const key =
    mode === "push"
      ? createHistoryKey()
      : (previousKey ?? routerRuntimeState.currentHistoryKey ?? createHistoryKey());
  const state: VinextHistoryState = {
    url: navState.url,
    as: navState.as,
    options: navState.options,
    __N: true,
    key,
  };
  if (mode === "push") window.history.pushState(state, "", fullUrl);
  else window.history.replaceState(state, "", fullUrl);
  routerRuntimeState.currentHistoryKey = key;
  routerRuntimeState.lastPathnameAndSearch = window.location.pathname + window.location.search;
  routerRuntimeState.lastHash = window.location.hash;
  routerRuntimeState.routerDidNavigate = true;
}

/**
 * Minimal Next.js-compatible history state shape. We deliberately keep this
 * narrow: only the fields popstate and the i18n stickiness machinery read.
 */
type VinextHistoryState = {
  url: string;
  as: string;
  options: { locale?: string; shallow?: boolean };
  __N: true;
  key: string;
};

function createHistoryKey(): string {
  routerRuntimeState.historyKeyCounter += 1;
  // Same intent as Next.js's createKey() — opaque, monotonic-ish, fine for
  // identifying history entries client-side.
  return `vinext_${routerRuntimeState.historyKeyCounter.toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 9)}`;
}

/**
 * Throw the canonical "no router instance" error used when a Pages Router
 * navigation method (push/replace/back/reload/prefetch/beforePopState) is
 * invoked during SSR or prerendering.
 *
 * Mirrors Next.js's `ServerRouter.push`/`replace`/etc. which all call
 * `noRouter()` in `packages/next/src/server/render.tsx`. The error message
 * matches Next.js verbatim so userland error handling and docs links work
 * unchanged.
 *
 * Ported from Next.js: packages/next/src/server/render.tsx
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/render.tsx
 */
function throwNoRouterInstance(): never {
  throw new Error(
    'No router instance found. you should only use "next/router" inside the client side of your app. https://nextjs.org/docs/messages/no-router-instance',
  );
}

/**
 * Shared client-side navigation flow used by both `useRouter()` and the
 * `Router` singleton. The only differences between push/replace are the
 * history method (`pushState` vs `replaceState`) and the fact that push saves
 * scroll position for back/forward restoration while replace does not.
 *
 * `onStateUpdate` lets the hook trigger a `setState` re-render at the same
 * point that hashChangeComplete/routeChangeComplete fires; the singleton
 * passes no callback.
 */
async function performNavigation(
  url: Url,
  as: Url | undefined,
  options: TransitionOptions | undefined,
  mode: "push" | "replace",
  onStateUpdate?: () => void,
  // A validated same-origin absolute redirect whose app pathname starts with
  // `//` must stay absolute for browser-facing fetch/history operations. Its
  // app-relative form remains the route/event state so the leading slashes
  // cannot be reinterpreted as a protocol-relative host.
  redirectBrowserHref?: string,
): Promise<boolean> {
  // SSR / prerender guard. Calling Router.push or Router.replace from a
  // Pages Router component during server rendering would otherwise crash
  // with `ReferenceError: window is not defined` (window.location is
  // accessed unconditionally below). Match Next.js's `ServerRouter.push`
  // behaviour and throw the documented "no router instance" error so the
  // failure surfaces as a normal render error instead of a ReferenceError
  // that takes down the request pipeline.
  if (typeof window === "undefined") {
    throwNoRouterInstance();
  }

  // The hydration query update starts on the committed document. A redirect
  // it follows keeps that href, since history moves before the target commits.
  const hydrationHref =
    options?._h === 1 ? (options._vinextHydrationHref ?? window.location.href) : undefined;
  // Route and display the canonical pathname, as the server does.
  url = canonicalizeNavigationUrl(url);
  if (as) as = canonicalizeNavigationUrl(as);
  const inputHref = resolveUrl(url);
  const sameOriginPath = isAbsoluteUrl(inputHref) ? toSameOriginPath(inputHref) : null;
  const origin = getWindowOrigin();
  // Next.js strips a literal same-origin prefix for history without resolving
  // dot segments. Keep route matching separate from this prepared href value.
  const absoluteHistoryUrl =
    sameOriginPath === null
      ? undefined
      : origin && inputHref.startsWith(origin)
        ? inputHref.slice(origin.length)
        : sameOriginPath;
  const currentRoute =
    window.__NEXT_DATA__?.page ?? stripBasePath(window.location.pathname, __basePath);
  const currentAs = stripBasePath(window.location.pathname, __basePath) + window.location.search;
  // Next.js prepareUrlAs() resolves relative hrefs against the current route
  // before locale handling. Doing the same keeps locale prefixes and
  // cross-domain locale URLs from being joined to a path without a leading `/`.
  const resolveRelativeRoutePath = (href: string): string =>
    href === "" || /^[/?#]/.test(href) || isAbsoluteUrl(href)
      ? href
      : resolvePagesRouterHref(href, { pathname: currentRoute, asPath: currentAs }, __basePath);
  const preparedHistoryHref =
    (isAbsoluteUrl(inputHref) ? toSameOriginAppPath(inputHref, __basePath) : null) ??
    absoluteHistoryUrl ??
    resolvePagesRouterHref(inputHref, { pathname: currentRoute, asPath: currentAs }, __basePath);
  const isQueryOnlyString = typeof url === "string" && url.startsWith("?");
  const urlInheritsCurrentPath =
    (typeof url === "string" &&
      (isQueryOnlyString || options?._vinextInterpolateDynamicRoute === true)) ||
    (typeof url !== "string" &&
      !url.pathname &&
      (hasUrlObjectQuery(url) || (typeof url.search === "string" && url.search.length > 0)));
  const replaceInheritedLocale =
    options?.locale !== undefined &&
    (!as
      ? urlInheritsCurrentPath || (typeof url !== "string" && inheritsVisiblePath(url))
      : typeof as !== "string" && inheritsVisiblePath(as));

  const credentialedHistoryHref = credentialedSameOriginHref(url);
  const credentialedHistoryAs = credentialedSameOriginHref(as);
  const credentialedDisplayHref =
    credentialedHistoryAs ?? (!as ? credentialedHistoryHref : undefined);

  // Next.js treats a falsy `as` as omitted in prepareUrlAs().
  as = as ? resolveRelativeRoutePath(resolveUrl(as, true)) : undefined;

  // Defence-in-depth dangerous-scheme guard. The synchronous guard inside
  // `Router.push` / `Router.replace` (see RouterMethods below) is the primary
  // line of defence and is what surfaces the matching console.error to React's
  // event-handler runtime. This inner guard catches any future call sites
  // that bypass the public Router methods and call `performNavigation`
  // directly. Mirrors Next.js's Pages Router check at
  // packages/next/src/shared/lib/router/router.ts:1025-1033,1057-1065.
  assertSafeNavigationUrl(resolveUrl(url));
  if (as !== undefined) {
    assertSafeNavigationUrl(as);
  }

  const isHydrationQueryUpdate = options?._h === 1;
  const navigationLocale = resolveTransitionLocale(options?.locale);
  const visibleAppPathname = stripBasePath(window.location.pathname, __basePath);
  // On a `<basePath>//...` page (a root catch-all with an empty first segment),
  // the visible app path is not a protocol-relative URL. Resolve a query-only
  // href the way Next.js resolveHref() does instead of joining it to that path.
  const urlForResolution =
    isQueryOnlyString && typeof url === "string"
      ? visibleAppPathname.startsWith("//")
        ? resolvePagesUrlPath(url)
        : `${visibleAppPathname}${url}`
      : url;
  const unlocalizedRouteHref = resolveRelativeRoutePath(resolveUrl(urlForResolution));
  const localRouteHref = isExternalUrl(unlocalizedRouteHref)
    ? toSameOriginAppPath(unlocalizedRouteHref, __basePath)
    : unlocalizedRouteHref;
  const implicitDynamicRoute =
    !isHydrationQueryUpdate && as === undefined && localRouteHref !== null
      ? resolveDynamicRouteHref(localRouteHref)
      : null;
  if (implicitDynamicRoute) {
    const incompatibleAsError = getIncompatibleDynamicAsError(
      implicitDynamicRoute.href,
      implicitDynamicRoute.as,
    );
    if (incompatibleAsError) throw incompatibleAsError;
  }
  const routeForNavigation = implicitDynamicRoute?.as ?? unlocalizedRouteHref;
  let resolved = isHydrationQueryUpdate
    ? normalizeHydrationNavigationUrl(as ?? resolveUrl(url))
    : applyNavigationLocale(
        as ?? resolveUrl(routeForNavigation),
        navigationLocale,
        replaceInheritedLocale,
      );
  // Keep the browser/display URL (`resolved`), concrete route fetch URL
  // (`resolvedRoute` after interpolation), and bracket-pattern route/history
  // identity (`routeIdentityHref`) distinct, as Next.js Router.change() does.
  let resolvedRoute = isHydrationQueryUpdate
    ? as === undefined
      ? normalizeHydrationNavigationUrl(resolveUrl(url))
      : localizeHydrationRouteUrl(normalizeHydrationNavigationUrl(resolveUrl(url)), resolved)
    : applyNavigationLocale(routeForNavigation, navigationLocale, replaceInheritedLocale);
  let routeIdentityHref = implicitDynamicRoute
    ? removeNavigationLocalePrefix(implicitDynamicRoute.href)
    : undefined;
  if (urlInheritsCurrentPath) {
    // Interpolate before locale application. A locale transition may produce
    // a cross-origin domain URL, which cannot be matched against the current
    // route pattern but still needs its dynamic params projected first.
    const internalDynamicRoute = resolveCurrentDynamicRoute(unlocalizedRouteHref, as);
    if (internalDynamicRoute) {
      if (internalDynamicRoute.as) {
        const localizedRoute = applyNavigationLocale(
          internalDynamicRoute.as,
          navigationLocale,
          replaceInheritedLocale,
        );
        if (as === undefined) resolved = localizedRoute;
        resolvedRoute = localizedRoute;
      } else {
        // Keep the bracket pattern intact so the normal interpolation block
        // below can report an incompatible explicit `as` value.
        resolvedRoute = internalDynamicRoute.href;
      }
      routeIdentityHref = internalDynamicRoute.href;
    }
  }

  // Next.js Router.change() interpolates an explicit `as` again when it
  // resolves to the route pattern itself (a query-only `as` on a matching
  // dynamic page, or the literal pattern), and that `as` has no basePath or
  // locale prefix. For a `//...` route, history.pushState then rejects it.
  const asResolvesToRoutePattern = (routePathname: string): boolean => {
    if (as === undefined || as.startsWith("#")) return false;
    if (!as.startsWith("?")) {
      return (
        removeTrailingSlash(removeNavigationLocalePrefix(stripHash(as).split("?", 1)[0])) ===
        routePathname
      );
    }
    if (currentRoute !== routePathname) return false;
    const currentPathname = currentAs.split("?", 1)[0];
    return matchesDynamicRoute(
      currentRoute,
      currentPathname.startsWith("//")
        ? currentPathname
        : removeNavigationLocalePrefix(currentPathname),
    );
  };

  // Next.js validates the route href before the display `as` URL. An external
  // href must therefore hard-navigate even when a local mask was supplied.
  // An interpolated route is an app path, but a catch-all whose first segment
  // is empty still matches and yields `//host/...`. Next.js prefixes it with
  // the basePath and locale as a plain string and navigates on the app origin
  // (`/docs//host/...`); with no prefix, history.pushState rejects it.
  let interpolatedDotSegment = "";
  if (routeIdentityHref !== undefined && resolvedRoute.startsWith("//")) {
    const routePathname = stripHash(routeIdentityHref).split("?", 1)[0];
    const asIsRoutePattern = asResolvesToRoutePattern(routePathname);
    const prefixedRoute = asIsRoutePattern
      ? null
      : prefixInterpolatedDoubleSlashPath(resolvedRoute, navigationLocale);
    if (prefixedRoute !== null) {
      if (resolved === resolvedRoute) resolved = prefixedRoute.href;
      resolvedRoute = prefixedRoute.href;
      interpolatedDotSegment = prefixedRoute.dotSegment;
    } else if (asIsRoutePattern || toPreparedSameOriginPath(resolvedRoute) === null) {
      // Unprefixed, it is a protocol-relative URL; only this origin's own host
      // stays a local path below.
      throw interpolatedDoubleSlashError(resolvedRoute, routePathname);
    }
  }

  if (isExternalUrl(resolvedRoute)) {
    const localPath = toPreparedSameOriginPath(resolvedRoute);
    if (localPath == null) {
      window.location.href = resolvedRoute;
      return false;
    }
    resolvedRoute = localPath;
  }

  // External display URLs delegate to the browser unless they point back to
  // this app's base path.
  if (isExternalUrl(resolved)) {
    const localPath = toPreparedSameOriginPath(resolved);
    if (localPath == null) {
      if (process.env.NODE_ENV !== "production") {
        throw new Error(
          `Invalid href: "${toBrowserNavigationHref(resolvedRoute, window.location.href, __basePath)}" and as: "${resolved}", received relative href and external as` +
            "\nSee more info: https://nextjs.org/docs/messages/invalid-relative-url-external-as",
        );
      }
      window.location.href = resolved;
      return false;
    }
    resolved = localPath;
  }

  resolved = normalizePathTrailingSlash(resolved, __trailingSlash);
  resolvedRoute = normalizePathTrailingSlash(resolvedRoute, __trailingSlash);
  // Bracket-pattern interpolation: callers that bypass <Link> (e.g.
  // `Router.push("/posts/[id]", "/posts/1")` or
  // `Router.push({pathname:"/posts/[id]", query:{id:1}})`) can hand us a route
  // URL whose pathname still contains `[id]` placeholders. The data endpoint
  // (`_next/data/<id>/posts/[id].json`) and HTML endpoint (`/posts/[id]`)
  // both 404 on those literal characters, so project the brackets back into
  // concrete values before deriving the fetch target. Mirrors Next.js
  // `Router.change()` which runs `interpolateAs(route, asPathname, query)`
  //
  // Match-source priority: `as` first (extracts param values from the
  // resolved display URL), query second (object-form callers passing
  // `{pathname, query}`). An explicit dynamic href with unresolved required
  // params throws Next.js's canonical interpolation error. UrlObjects that
  // merely inherit the current pathname keep their existing display fallback.
  let interpolatedRoute = resolvedRoute;
  if (resolvedRoute.includes("[")) {
    const hasExplicitHrefPathname = typeof url === "string" || !urlInheritsCurrentPath;
    const isMiddlewareMatch = () =>
      options?.shallow !== true &&
      getPagesMiddlewareDataHref(resolved, __basePath, { locale: navigationLocale }) !== null;
    // Next.js Router.change() matches an explicit `as` against the route
    // before it interpolates, so the href query can't rebuild a mismatched
    // `as` (an empty `id` would otherwise turn `/[id]/details` into
    // `//details`).
    if (as !== undefined && hasExplicitHrefPathname) {
      const incompatibleAsError = getIncompatibleDynamicAsError(
        removeNavigationLocalePrefix(resolvedRoute),
        removeNavigationLocalePrefix(resolved),
      );
      if (incompatibleAsError && !isMiddlewareMatch()) throw incompatibleAsError;
    }
    const projection = interpolateDynamicRouteHref(
      resolvedRoute,
      resolved,
      typeof url === "string" || url.search || !url.query || typeof url.query === "string"
        ? undefined
        : (url.query as UrlQuery),
    );
    if (projection?.href) {
      routeIdentityHref ??= removeNavigationLocalePrefix(resolvedRoute);
      interpolatedRoute = projection.href;
      // A masked route can interpolate to `//host/...` as well. Fetch it behind
      // the prefix like the unmasked route above; an `as` that is the route
      // pattern itself is interpolated again by Next.js, without a prefix.
      if (interpolatedRoute.startsWith("//")) {
        const prefixedRoute = asResolvesToRoutePattern(projection.routePathname)
          ? null
          : prefixInterpolatedDoubleSlashPath(interpolatedRoute, navigationLocale);
        if (prefixedRoute === null || prefixedRoute.dotSegment === "") {
          throw interpolatedDoubleSlashError(interpolatedRoute, projection.routePathname);
        }
        interpolatedRoute = prefixedRoute.href;
        interpolatedDotSegment = prefixedRoute.dotSegment;
      }

      // No-mask case: caller didn't pass `as`, so the address bar would
      // otherwise show the literal bracket pathname. Reproject `resolved` /
      // `full` against the interpolated pathname, dropping query keys that
      // were consumed by path params — matches upstream Next.js Router.change
      // which rebuilds `as` from `interpolatedAs.result` + `omit(query, params)`.
      if (as === undefined && stripHash(resolved).split("?", 1)[0] === projection.routePathname) {
        const remaining = new URLSearchParams();
        const consumed = new Set(projection.params);
        for (const [k, v] of Object.entries(projection.query)) {
          if (consumed.has(k)) continue;
          if (v === undefined) continue;
          if (Array.isArray(v)) v.forEach((entry) => remaining.append(k, entry));
          else remaining.append(k, v);
        }
        const searchStr = remaining.toString();
        const hashStr = extractHash(resolved);
        resolved = normalizePathTrailingSlash(
          `${interpolatedRoute.split(/[?#]/, 1)[0]}${searchStr ? `?${searchStr}` : ""}${hashStr}`,
          __trailingSlash,
        );
      }
    } else {
      const hrefInterpolationError = projection
        ? getHrefInterpolationError(resolvedRoute, projection.routePathname, projection.query)
        : null;
      if (hrefInterpolationError && hasExplicitHrefPathname && !isMiddlewareMatch()) {
        const asPathname = stripHash(resolved).split("?", 1)[0];
        const routePathname =
          projection?.routePathname ?? stripHash(resolvedRoute).split("?", 1)[0];
        const shouldInterpolate = asPathname === routePathname;
        if (shouldInterpolate) throw hrefInterpolationError;
        throw new HrefInterpolationError(
          `The provided \`as\` value (${asPathname}) is incompatible with the \`href\` value (${routePathname}). Read more: https://nextjs.org/docs/messages/incompatible-href-as`,
        );
      }

      // If the bracket syntax was not a recognized dynamic route pattern,
      // keep the display URL as the safest navigation fallback.
      interpolatedRoute = resolved;
    }
  }
  // Recompute `full` after potential `resolved` rewrite above. Cheap when
  // unchanged; correctness-critical when bracket interpolation rewrote it.
  const full = removeInterpolatedDotSegment(
    normalizePathTrailingSlash(
      toBrowserNavigationHref(resolved, window.location.href, __basePath),
      __trailingSlash,
    ),
    interpolatedDotSegment,
  );
  let browserEventUrl = full;
  if (redirectBrowserHref !== undefined) {
    try {
      const parsed = new URL(redirectBrowserHref);
      if (parsed.origin === getWindowOrigin()) {
        browserEventUrl = parsed.pathname + parsed.search + parsed.hash;
      }
    } catch {
      // redirectBrowserHref was validated before recursion; keep the local
      // fallback if the browser rejects it unexpectedly.
    }
  }
  // When the (now concrete) route differs from the display URL, fetch HTML/
  // data by the route URL — not the masked address — so the page module that
  // actually renders is the one fetched. When they match (no mask) this is a
  // no-op and `fullRouteUrl === full`.
  const fullRouteUrl =
    interpolatedRoute !== resolved
      ? removeInterpolatedDotSegment(
          normalizePathTrailingSlash(
            toBrowserNavigationHref(interpolatedRoute, window.location.href, __basePath),
            __trailingSlash,
          ),
          interpolatedDotSegment,
        )
      : full;
  // The dynamic route identity is a loader/history key, not the caller's
  // relative spelling of the href. Resolve it against the current route.
  if (
    routeIdentityHref &&
    !routeIdentityHref.startsWith("/") &&
    !isAbsoluteUrl(routeIdentityHref)
  ) {
    routeIdentityHref = resolvePagesRouterHref(
      routeIdentityHref,
      { pathname: currentRoute, asPath: currentAs },
      __basePath,
    );
  }
  const routeFetchUrl = routeIdentityHref
    ? replaceUrlPathname(routeIdentityHref, new URL(fullRouteUrl, window.location.href).pathname)
    : undefined;
  const errorRouteHtmlFetchUrl = resolvePagesErrorHtmlFetchUrl(url, navigationLocale);
  const htmlFetchUrl =
    errorRouteHtmlFetchUrl ?? getPagesHtmlFetchUrl(routeFetchUrl ?? fullRouteUrl, navigationLocale);
  const shallow = options?.shallow ?? false;
  const doScroll = options?.scroll !== false;
  const hash = extractHash(resolved);
  // Only pass {x, y} restoration through renderPagesRouterElement's commit
  // callback. Hash scrolling is deferred until after routeChangeComplete so
  // the event ordering matches Next.js: x/y reset before completion, hash
  // scroll after completion.
  const scrollTarget = doScroll ? { x: 0, y: 0 } : null;
  const navigateOptions: NavigateClientOptions = {
    allowNotFoundResponse: errorRouteHtmlFetchUrl !== null,
    locale: navigationLocale,
    mode,
    scroll: scrollTarget,
    isHydrationQueryUpdate: options?._h === 1,
  };
  if (hydrationHref !== undefined) navigateOptions.hydrationHref = hydrationHref;
  if (redirectBrowserHref !== undefined) {
    navigateOptions.redirectBrowserHref = redirectBrowserHref;
  }
  const routeMasked =
    as !== undefined &&
    stripHash(interpolatedRoute).split("?", 1)[0] !== stripHash(resolved).split("?", 1)[0];
  navigateOptions.routeMasked = routeMasked;
  if (routeIdentityHref) {
    navigateOptions.routePattern = removeTrailingSlash(
      stripHash(routeIdentityHref).split("?", 1)[0],
    );
  }
  const isHashOnlyNavigation = options?._h !== 1 && isHashOnlyChange(full);

  // History state metadata — surfaces the active locale to popstate and the
  // Safari-replay filter. Next.js stores basePath-prefixed `url` and `as`
  // values and exposes them unchanged to beforePopState; the popstate handler
  // strips basePath again before using either value for internal routing.
  // Hash-only strings are expanded against the current visible path just as
  // Next.js resolveHref() expands them before changeState().
  //
  // The push→replace comparison below remains hashless via `stripHash(full)`.
  // `url` is the route-pattern path the popstate handler uses to load the
  // correct page module when `as` differs.
  // Mirrors Next.js Router.changeState(): navState = { url, as, ... } where
  // url and as are kept distinct.
  const navStateOptions: { locale?: string; shallow: boolean } = { shallow };
  if (navigationLocale !== undefined) navStateOptions.locale = navigationLocale;
  const currentAppUrl =
    stripBasePath(window.location.pathname, __basePath) + window.location.search;
  const historyRouteUrl =
    routeIdentityHref ??
    (redirectBrowserHref === undefined ? preparedHistoryHref : interpolatedRoute);
  const absoluteInputHistoryUrl =
    redirectBrowserHref === undefined &&
    absoluteHistoryUrl !== undefined &&
    (__basePath === "" ||
      !hasBasePath(new URL(absoluteHistoryUrl, window.location.href).pathname, __basePath))
      ? absoluteHistoryUrl
      : undefined;
  const historyUrl = historyRouteUrl.startsWith("#")
    ? currentAppUrl + historyRouteUrl
    : historyRouteUrl;
  // Next.js only normalizes the caller's `as`; an interpolated `as` keeps the
  // empty segment of a root catch-all (`/fr//x`).
  const isInterpolatedDisplay =
    as === undefined &&
    routeIdentityHref !== undefined &&
    stripHash(resolved).split("?", 1)[0].includes("//");
  const preparedHistoryAs = resolved.startsWith("#")
    ? currentAppUrl + resolved
    : redirectBrowserHref !== undefined || resolved.startsWith("//") || isInterpolatedDisplay
      ? resolved
      : resolvePagesRouterHref(resolved, { pathname: currentRoute, asPath: currentAs }, __basePath);
  const navState = {
    url:
      credentialedHistoryHref ??
      normalizePathTrailingSlash(
        absoluteInputHistoryUrl === undefined ? withBasePath(historyUrl, __basePath) : historyUrl,
        __trailingSlash,
      ),
    as:
      credentialedDisplayHref ??
      removeInterpolatedDotSegment(
        normalizePathTrailingSlash(withBasePath(preparedHistoryAs, __basePath), __trailingSlash),
        interpolatedDotSegment,
      ),
    options: navStateOptions,
  };

  if (options?._h !== 1) cancelActiveNavigationEvent({ shallow });

  // Hash-only change — no page fetch needed. Next.js bases this solely on the
  // prepared display `as`, even when the stored route href differs.
  if (isHashOnlyNavigation) {
    // Snapshot the outgoing entry's scroll before updateHistory mints a new
    // key, so a later back-popstate restores the position the user had
    // reached here rather than {x: 0, y: 0}. Upstream snapshots inside
    // Router.push() itself — before change()'s onlyAHashChange short-circuit
    // — so hash-only pushes still write `__next_scroll_<key>` for the
    // departed entry.
    // Mirrors Next.js: packages/next/src/shared/lib/router/router.ts:1034-1046.
    if (mode === "push") saveScrollPosition();
    const eventUrl = resolveHashUrl(browserEventUrl);
    routerEvents.emit("hashChangeStart", eventUrl, { shallow });
    updateHistory(
      mode,
      resolved.startsWith("#")
        ? resolved
        : (redirectBrowserHref ?? credentialedDisplayHref ?? full),
      navState,
    );
    commitRouterSnapshot();
    if (doScroll) scrollToHashTarget(extractHash(resolved));
    onStateUpdate?.();
    routerEvents.emit("hashChangeComplete", eventUrl, { shallow });
    dispatchNavigateEvent();
    return true;
  }

  // Next.js push→replace coercion (narrowed): when the display URL (asPath)
  // doesn't change AND the route URL DOES change AND the locale doesn't
  // change, coerce a programmatic push to a replace so we update the
  // existing entry's `state.url` (the page module to render) without
  // stacking a duplicate-URL entry. The motivating case is
  // `<Link href="/something-else" as="/hello">` clicked while on `/hello`:
  // address bar stays on `/hello`, but `state.url` flips from "/hello" to
  // "/something-else", so popstate forward renders the right module.
  //
  // We deliberately scope this to `resolvedRoute !== resolved` rather than
  // matching upstream's blanket coercion, so two identical consecutive
  // pushes (same href, no `as` mask) still both emit pushState — preserving
  // existing dedupe-and-cancel semantics across the test suite.
  //
  // Mirrors packages/next/src/shared/lib/router/router.ts (around L1425):
  //   if (!this.urlIsNew(cleanedAs) && !localeChange) method = 'replaceState'
  const currentLocale = getCurrentUrlLocale();
  if (
    mode === "push" &&
    interpolatedRoute !== resolved &&
    stripHash(full) === routerRuntimeState.lastPathnameAndSearch &&
    navigationLocale === currentLocale
  ) {
    mode = "replace";
  }

  // If this destination was detected as an App Router route during prefetch,
  // skip the Pages Router SPA fetch and do an immediate hard navigation.
  // The Pages Router client-side stack cannot render App Router pages; a hard
  // navigation lets the browser bootstrap the App Router runtime from scratch.
  //
  // Mirrors Next.js 16.4 `change()`: the marker is keyed by the `as` path and
  // the navigation's locale (`getAppRouterMarkerKey(this, cleanedAs,
  // nextState.locale)`), the key `prefetch()` wrote it under.
  //   if (this.components[appRouterMarkerKey]?.__appRouter) {
  //     handleHardNavigation({ url: as, router: this })
  //     return new Promise(() => {})
  //   }
  // `resolved` is already basePath-free, so only an absolute URL has its
  // basePath stripped here.
  const markerPathname = isAbsoluteOrProtocolRelativeUrl(resolved)
    ? getLocalPathname(resolved)
    : getRelativeUrlPathname(resolved);
  //
  // A marker can also sit under the `href` route, when that Pages route
  // matches the client router filter (`pages/modal.js` next to
  // `app/modal/[id]/page.js`), and under the Pages route a config rewrite
  // resolves `as` to. Next.js checks both before reading its route cache. It
  // resolves config rewrites only when `href` and `as` share a pathname
  // (`shouldResolveHref`), so a masked navigation checks its `href` route only.
  const rewrites = window.__VINEXT_CLIENT_REWRITES__;
  const hasClientRewrites =
    rewrites &&
    (rewrites.beforeFiles.length > 0 ||
      rewrites.afterFiles.length > 0 ||
      rewrites.fallback.length > 0);
  let hasAppRouteMarker = false;
  if (hasAppRouterMarkers()) {
    const hrefRoutePathname = getRelativeUrlPathname(removeNavigationLocalePrefix(resolvedRoute));
    hasAppRouteMarker =
      (markerPathname !== null &&
        hasAppRouterMarker(getAppRouterMarkerKey(markerPathname, navigationLocale))) ||
      (hrefRoutePathname !== null && hasAppRouterMarker(removeTrailingSlash(hrefRoutePathname)));
    // `shouldResolveHref` compares the `href` pathname before interpolation,
    // so `push("/blog/[slug]", "/blog/a")` is masked.
    const shouldResolveRewrites =
      isHydrationQueryUpdate ||
      as === undefined ||
      stripHash(resolvedRoute).split("?", 1)[0] === stripHash(resolved).split("?", 1)[0];
    if (!hasAppRouteMarker && hasClientRewrites && shouldResolveRewrites) {
      const rewrittenHref = (
        await import("./internal/hybrid-client-route-owner.js")
      ).resolveHybridClientRewriteHref(full, __basePath);
      const rewrittenPathname = rewrittenHref === null ? null : getLocalPathname(rewrittenHref);
      const rewrittenRoute =
        rewrittenPathname === null
          ? null
          : matchPagesPattern(
              removeNavigationLocalePrefix(rewrittenPathname),
              window.__VINEXT_PAGE_PATTERNS__ ?? [],
            );
      hasAppRouteMarker =
        rewrittenRoute !== null && hasAppRouterMarker(removeTrailingSlash(rewrittenRoute.pattern));
    }
  }
  if (hasAppRouteMarker) {
    if (mode === "push") window.location.assign(redirectBrowserHref ?? full);
    else window.location.replace(redirectBrowserHref ?? full);
    return new Promise<boolean>(() => {});
  }
  const hybridOwner =
    hasClientRewrites && hasClientAppRouteManifest()
      ? (await import("./internal/hybrid-client-route-owner.js")).resolveHybridClientRouteOwner(
          resolved,
          __basePath,
        )
      : resolveDirectHybridClientRouteOwner(resolved, __basePath);
  if (["app", "document"].includes(hybridOwner ?? "")) {
    if (mode === "push") window.location.assign(redirectBrowserHref ?? full);
    else window.location.replace(redirectBrowserHref ?? full);
    return new Promise<boolean>(() => {});
  }

  if (mode === "push") saveScrollPosition();
  const isQueryUpdating = options?._h === 1;
  const eventContext: PagesNavigationEventContext | undefined = isQueryUpdating
    ? undefined
    : {
        cancellationEmitted: false,
        url: browserEventUrl,
      };
  if (eventContext) routerRuntimeState.activeNavigationEvent = eventContext;
  if (!isQueryUpdating) {
    routerEvents.emit("routeChangeStart", browserEventUrl, { shallow });
  }
  let beforeHistoryChangeEmitted = false;
  const emitBeforeHistoryChange = () => {
    if (beforeHistoryChangeEmitted) return;
    beforeHistoryChangeEmitted = true;
    routerEvents.emit("beforeHistoryChange", browserEventUrl, { shallow });
    updateHistory(mode, redirectBrowserHref ?? credentialedDisplayHref ?? full, navState);
  };
  if (!shallow) {
    // A query-only navigation through a beforeFiles rewrite can reuse the
    // mounted page. Commit its visible URL before entering the asynchronous
    // loader/render path, matching Next.js's cached-route behavior and keeping
    // router.push/replace and <Link> observably synchronous for the address
    // bar in this case.
    if (reusesMountedConfigRewritePage(full)) emitBeforeHistoryChange();
    navigateOptions.beforeHistoryChange = emitBeforeHistoryChange;
    const result = await runNavigateClient(
      full,
      browserEventUrl,
      redirectBrowserHref ?? htmlFetchUrl,
      navigateOptions,
      routeFetchUrl ?? fullRouteUrl,
      eventContext,
    );
    if (typeof result === "object") {
      if (eventContext) clearActiveNavigationEvent(eventContext);
      return performNavigation(
        result.redirectDestination,
        undefined,
        { ...options, locale: false, _vinextHydrationHref: hydrationHref },
        mode,
        onStateUpdate,
        isAbsoluteOrProtocolRelativeUrl(result.redirectDestination)
          ? result.redirectDestination
          : undefined,
      );
    }
    if (result === "cancelled") return true;
    if (result === "failed") return false;
  } else {
    emitBeforeHistoryChange();
    commitRouterSnapshot();
    // Shallow navigations skip the render-commit path, so apply the scroll
    // reset synchronously here — before routeChangeComplete. This matches the
    // non-shallow path, where the x/y reset runs inside the render-commit
    // callback (also ahead of routeChangeComplete), mirroring Next.js's
    // ordering of scroll-during-commit, then completion event.
    if (doScroll) {
      if (hash) scrollToHashTarget(hash);
      else scrollToPagesRouterPosition({ x: 0, y: 0 });
    }
  }
  onStateUpdate?.();
  if (!isQueryUpdating) {
    routerEvents.emit("routeChangeComplete", browserEventUrl, { shallow });
    if (eventContext) clearActiveNavigationEvent(eventContext);
  }
  // Hash scrolling after routeChangeComplete, matching Next.js ordering:
  // x/y restoration happens during the render commit, then hash scrolling
  // happens after the completion event.
  if (doScroll && hash && !shallow) {
    scrollToHashTarget(hash);
  }
  dispatchNavigateEvent();
  return true;
}

/** `url` as a basePath-free local URL, or `null` when it is external. */
function toLocalPrefetchUrl(url: string): string | null {
  return isAbsoluteOrProtocolRelativeUrl(url) ? toSameOriginAppPath(url, __basePath) : url;
}

/**
 * Prefetch the resources needed for a future Pages Router navigation.
 *
 * When the client has a registered code-split loader for the target route
 * (the prod hot path), we warm the page's JS chunk by invoking the loader
 * thunk now. Vite's dynamic `import()` machinery is responsible for fetching
 * and caching it; the returned Promise is intentionally discarded. SSG routes
 * also prefetch their `/_next/data/<buildId>/<page>.json` payload, matching
 * Next.js's Pages Router `_isSsg(route)` gate.
 *
 * When no loader is registered (dev server, or an unmapped route), we fall
 * back to the legacy `<link rel="prefetch" as="document">` hint, which lets
 * the browser preload the HTML document. This matches the pre-`_next/data`
 * behaviour so dev doesn't regress.
 *
 * Ported from Next.js: `packages/next/src/client/page-loader.ts` `prefetch`
 * (the data + chunk parallel prefetch shape).
 */
async function prefetchUrl(url: string, as?: string, options?: PrefetchOptions): Promise<void> {
  if (typeof document === "undefined") return;
  // Prefetch the route a navigation to the canonical pathname loads.
  url = canonicalizeHrefPathname(url);
  if (as !== undefined) as = canonicalizeHrefPathname(as);

  let displayUrl = as ?? url;
  let locale = options?.locale;
  // Like Next.js `prefetch()`, `locale: false` strips the locale from `url`
  // and `as`, and prefetches for the locale `as` carried (or the default one).
  // Its `parseRelativeUrl` reads a same-origin absolute URL as relative; an
  // external URL is left as it is.
  const locales = window.__VINEXT_LOCALES__;
  const localUrl = locale === false && locales?.length ? toLocalPrefetchUrl(url) : null;
  const localDisplayUrl = localUrl === null ? null : toLocalPrefetchUrl(displayUrl);
  if (locales && localUrl !== null && localDisplayUrl !== null) {
    const asPathname = getRelativeUrlPathname(localDisplayUrl);
    const detectedLocale =
      asPathname === null ? undefined : getLocalePathPrefix(asPathname, locales);
    url = removeNavigationLocalePrefix(localUrl);
    displayUrl = removeNavigationLocalePrefix(localDisplayUrl);
    locale = detectedLocale ?? window.__VINEXT_DEFAULT_LOCALE__;
  }
  // Mark the `as` URL on `components` when the App Router prefetch manifest
  // recognises it, even when `url` is a Pages route ("route as modal").
  // Mirrors Next.js's `_bfl` marker write in `prefetch()`; the Next.js deploy
  // tests read `window.next.router.components[<as path>]`. See issue #1526.
  // `as` comes without the basePath, as in Next.js.
  const markAppRoute = () =>
    markAppRouteDetectedOnPrefetch(withBasePath(displayUrl, __basePath), __basePath, locale);
  const localeOptions = { locale };
  const dataTarget = resolvePagesDataNavigationTarget(url, __basePath, localeOptions);
  if (dataTarget) {
    const middlewareDataHref =
      displayUrl === url
        ? dataTarget.middlewareDataHref
        : (getPagesMiddlewareDataHref(displayUrl, __basePath, localeOptions, url) ?? undefined);
    prefetchPagesData({ ...dataTarget, middlewareDataHref });
    await markAppRoute();
    return;
  }

  await markAppRoute();

  // Legacy fallback for routes without a registered loader (e.g. dev).
  // Hints the browser to preload the HTML document so the next click feels
  // faster, even though we can't resolve the chunk ahead of time.
  const link = document.createElement("link");
  link.rel = "prefetch";
  link.href = displayUrl;
  link.as = "document";
  document.head.appendChild(link);
}

/**
 * useRouter hook - Pages Router compatible.
 *
 * Ported from Next.js: packages/next/src/client/router.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/client/router.ts
 */
export function useRouter(): NextRouter {
  const router = useContext(RouterContext);
  if (router) {
    return router;
  }

  // Fallback for the split-chunk compat case: when `useRouter()` is called
  // outside `PagesRouterProvider` (e.g. from a page chunk that evaluates a
  // separate `next/router` module before the provider has mounted), return
  // the module-local Router singleton. This is intentionally non-reactive:
  // it derives pathname/query from `window.__NEXT_DATA__` and does not
  // subscribe to `vinext:navigate`, so it won't re-render on navigation.
  // `wrapWithRouterContext` always provides the reactive context value in
  // normal usage, so this path only activates in edge cases where the
  // router module is evaluated outside the provider tree.
  if (typeof window !== "undefined" && window.__VINEXT_PAGE_LOADERS__ !== undefined) {
    return singletonRouter;
  }

  throw new Error(
    "NextRouter was not mounted. https://nextjs.org/docs/messages/next-router-not-mounted",
  );
}

type RouterSnapshot = ReturnType<typeof getRouterSnapshot>;

type CommittedRouterSnapshot = {
  token: number;
  snapshot: RouterSnapshot;
};

type RouterSnapshotState = {
  snapshot: RouterSnapshot;
  // The `committedRouterSnapshot` token this state already accounts for.
  commitToken: number;
};

function getCommittedRouterSnapshotToken(): number {
  return routerRuntimeState.committedRouterSnapshot?.token ?? 0;
}

/**
 * Record the router state at the moment a change commits, like Next.js's
 * `Router#set()` assigning `this.state` (packages/next/src/shared/lib/router/router.ts).
 * A render-backed navigation calls this once its history entry and
 * `__NEXT_DATA__` are committed, right before `root.render()`; shallow and
 * hash-only changes call it after their history update, and the ready
 * transition when it flips the ready bit. The provider only ever shows a
 * committed snapshot, never the live location: on popstate the browser moves
 * `location` before the route is resolved, a traversal rejected by
 * `beforePopState` never commits, and the location may move again before a
 * completed navigation dispatches `vinext:navigate`.
 */
function commitRouterSnapshot(): void {
  routerRuntimeState.committedRouterSnapshot = {
    token: getCommittedRouterSnapshotToken() + 1,
    snapshot: getRouterSnapshot(),
  };
}

function takeRouterSnapshot(): RouterSnapshotState {
  return { snapshot: getRouterSnapshot(), commitToken: getCommittedRouterSnapshotToken() };
}

/** Adopt a router state commit newer than the provider's state, if there is one. */
function adoptCommittedRouterSnapshot(prev: RouterSnapshotState): RouterSnapshotState {
  const committed = routerRuntimeState.committedRouterSnapshot;
  if (committed === null || committed.token === prev.commitToken) return prev;
  return { snapshot: committed.snapshot, commitToken: committed.token };
}

/**
 * Mount the route announcer in every Pages Router render. Called by the Pages
 * client entry before hydration, like Next.js's client/index.tsx mounting
 * `<RouteAnnouncer />`, so server bundles never import it.
 * @internal
 */
export function _registerPagesRouteAnnouncer(component: ComponentType<{ asPath: string }>): void {
  routerRuntimeState.routeAnnouncer = component;
}

function PagesRouterProvider({ children }: { children: ReactNode }): ReactElement {
  const [routerState, setState] = useState(takeRouterSnapshot);
  // A client navigation records its route snapshot and then calls
  // root.render(), which re-renders this provider with its old state. Adopt the
  // committed snapshot during render, before any child reads the context, so
  // the new page's first render already sees its route, as in Next.js.
  const currentRouterState = adoptCommittedRouterSnapshot(routerState);
  if (currentRouterState !== routerState) setState(currentRouterState);
  const { pathname, query, asPath, isReady } = currentRouterState.snapshot;

  // Popstate is handled by the Pages Router client entry via
  // installPagesRouterRuntime() so beforePopState() is consistently enforced
  // regardless of hook consumers. Keep URL snapshot subscriptions at the
  // provider boundary so many useRouter() calls share one router state and one
  // vinext:navigate listener.
  useEffect(() => {
    // The router's own navigations committed their snapshot already (a
    // render-backed one was adopted during render, so this only picks up
    // shallow and hash-only changes). Never re-read the live location for
    // them: it may have moved since. An event dispatched outside the router
    // has no commit, so it records the live state, as before.
    const onNavigate = ((e: CustomEvent) => {
      if (e.detail !== ROUTER_NAVIGATE_EVENT_DETAIL) commitRouterSnapshot();
      setState(adoptCommittedRouterSnapshot);
    }) as EventListener;
    window.addEventListener("vinext:navigate", onNavigate);
    let cancelled = false;
    const readyTimer = window.setTimeout(() => {
      if (cancelled) return;

      const becameReady = markPagesRouterReady();
      if (becameReady) {
        commitRouterSnapshot();
        setState(adoptCommittedRouterSnapshot);
        notifyNextNavigationPagesContext();
      }
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(readyTimer);
      window.removeEventListener("vinext:navigate", onNavigate);
    };
  }, []);

  const router = useMemo(
    (): NextRouter =>
      buildRouterValue(pathname, query, asPath, isReady, {
        push: singletonRouter.push,
        replace: singletonRouter.replace,
        back: singletonRouter.back,
        forward: singletonRouter.forward,
        reload: singletonRouter.reload,
        prefetch: singletonRouter.prefetch,
        beforePopState: singletonRouter.beforePopState,
      }),
    [pathname, query, asPath, isReady],
  );

  const appRouter = useMemo(
    (): AppRouterInstance => ({
      bfcacheId: "0",
      back() {
        singletonRouter.back();
      },
      forward() {
        if (typeof window === "undefined") throwNoRouterInstance();
        window.history.forward();
      },
      refresh() {
        singletonRouter.reload();
      },
      push(href, options) {
        void singletonRouter.push(href, undefined, { scroll: options?.scroll });
      },
      replace(href, options) {
        void singletonRouter.replace(href, undefined, { scroll: options?.scroll });
      },
      prefetch(href) {
        void singletonRouter.prefetch(href);
      },
    }),
    [],
  );

  const content = createElement(
    RouterContext.Provider,
    { value: router },
    createElement(
      Fragment,
      null,
      children,
      // Next.js mounts its announcer after the app, inside the router context
      // (packages/next/src/client/index.tsx). Only the client entry registers
      // it, so the server renders null in its place: the same child count, so
      // useId values match on hydration, and the announcer renders nothing
      // until it has mounted.
      routerRuntimeState.routeAnnouncer
        ? createElement(routerRuntimeState.routeAnnouncer, { asPath })
        : null,
      createElement(PagesRouterHydrationMarker),
    ),
  );
  return AppRouterContext
    ? createElement(AppRouterContext.Provider, { value: appRouter }, content)
    : content;
}

// `routerRuntimeState.lastPathnameAndSearch` tracks pathname+search for
// detecting hash-only back/forward in the popstate handler. It is updated after
// every pushState/replaceState so popstate can compare the previous value with
// the already-changed window.location.
//
// `routerRuntimeState.isFirstPopStateEvent` mirrors Next.js's first-popstate
// Safari replay filter (packages/next/src/shared/lib/router/router.ts around
// L935). `routerRuntimeState.routerDidNavigate` disables that filter once the
// document has performed a user navigation; after that, a back/forward popstate
// is real even if the carried state compares equal to the tracked URL fields
// (for example, a hash-only push followed by goBack).

function isNextRouterState(state: unknown): state is {
  url: string;
  as: string;
  options: TransitionOptions;
  __N: true;
  key?: string;
} {
  return (
    typeof state === "object" &&
    state !== null &&
    "__N" in state &&
    (state as { __N?: unknown }).__N === true &&
    "url" in state &&
    typeof (state as { url?: unknown }).url === "string" &&
    "as" in state &&
    typeof (state as { as?: unknown }).as === "string" &&
    "options" in state &&
    typeof (state as { options?: unknown }).options === "object" &&
    (state as { options?: unknown }).options !== null
  );
}

function getRouterStateKey(state: unknown): string | undefined {
  if (!isNextRouterState(state)) return undefined;
  return typeof state.key === "string" ? state.key : undefined;
}

function getTrackedPagesRouterAsPath(): string {
  const trackedUrl = new URL(routerRuntimeState.lastPathnameAndSearch, window.location.href);
  const appPath = stripBasePath(trackedUrl.pathname, __basePath) + trackedUrl.search;
  return removeNavigationLocalePrefix(appPath);
}

function handlePagesRouterPopState(e: PopStateEvent): void {
  const browserUrl = window.location.pathname + window.location.search;
  const appUrl = stripBasePath(window.location.pathname, __basePath) + window.location.search;

  const state = e.state as unknown;
  const wasFirst = routerRuntimeState.isFirstPopStateEvent;
  routerRuntimeState.isFirstPopStateEvent = false;

  // History entries that do not match the complete router state shape are not
  // owned by this runtime, even if they carry `__N: true`. Mirror Next.js's
  // foreign-state early exit so third-party or stale partial entries do not
  // trigger a spurious page fetch.
  //
  // The `null` state case (e.g. the initial document load, scroll-restoration
  // popstate, or tests that fire popstate without state) keeps the legacy
  // behaviour where we treat it as a back/forward navigation so existing
  // popstate tests stay green. Only an *object* state without `__N` is
  // treated as foreign.
  if (state !== null && state !== undefined && !isNextRouterState(state)) {
    return;
  }

  // Safari-replay filter: the browser sometimes fires a synthetic popstate
  // for the current entry on tab restore / BFCache. Ignore it when the
  // entry's locale matches the active locale AND the entry's `as` matches
  // the URL the router last actively navigated to. We compare against the
  // router-internal tracker (`lastPathnameAndSearch`, browser-shaped, with
  // basePath) rather than the live `window.location` — after a real
  // back/forward the browser URL has already changed but the router tracker
  // still points at the entry we were on, so a genuine navigation is *not*
  // misidentified as a replay.
  //
  // `state.as` carries basePath while Next.js's `router.asPath` does not.
  // Normalize both state and the tracked browser URL to the app-relative,
  // locale-free shape before comparing.
  //
  // Mirrors Next.js's:
  //   if (isFirstPopStateEvent && this.locale === state.options.locale
  //       && state.as === this.asPath) return
  // .nextjs-ref/packages/next/src/shared/lib/router/router.ts (around L935).
  // Only run the filter before any router-initiated push/replace. Once the
  // user has navigated, a popstate is by definition a real back/forward and
  // must not be silently dropped (e.g. a hash-only push then goBack carries
  // state.as without the hash, which would otherwise match
  // `lastPathnameAndSearch` and be incorrectly filtered).
  if (wasFirst && !routerRuntimeState.routerDidNavigate && isNextRouterState(state)) {
    const currentLocale = window.__VINEXT_LOCALE__;
    const stateAs =
      typeof state.as === "string"
        ? removeNavigationLocalePrefix(stripHash(toHistoryAppPath(state.as)))
        : undefined;
    if (state.options?.locale === currentLocale && stateAs === getTrackedPagesRouterAsPath()) {
      return;
    }
  }

  // Detect hash-only back/forward: pathname+search unchanged, only hash differs.
  const currentHash = window.location.hash;
  const isHashOnly =
    browserUrl === routerRuntimeState.lastPathnameAndSearch &&
    (currentHash !== routerRuntimeState.lastHash || currentHash !== "");
  const targetKey = getRouterStateKey(state);
  let forcedScroll: ScrollPosition | undefined;

  if (manualScrollRestoration) {
    const currentKey = routerRuntimeState.currentHistoryKey;
    if (currentKey !== undefined && currentKey !== targetKey) {
      // Reading window scroll here is only correct because manualScrollRestoration
      // implies history.scrollRestoration = "manual", so the browser hasn't yet
      // moved the viewport to the target entry's position when popstate fires.
      // Snapshotting eagerly (before the beforePopState gate below) is
      // intentional: if the traversal is cancelled the app stays on
      // `currentKey`, so the saved value is still that entry's live scroll.
      saveScrollPositionToSessionStorage(currentKey, getWindowScrollPosition());
    }

    if (targetKey !== undefined && currentKey !== targetKey) {
      // `?? {x: 0, y: 0}` is the missing-snapshot fallback, not just a type
      // guard: with no saved position for the target entry, top is the only
      // safe default under manual restoration.
      forcedScroll = readScrollPositionFromSessionStorage(targetKey) ?? { x: 0, y: 0 };
    }
  }

  // Check beforePopState callback
  if (routerRuntimeState.beforePopStateCb !== undefined) {
    const beforePopStateState = isNextRouterState(state)
      ? {
          url: state.url,
          as: state.as,
          options: state.options,
        }
      : {
          url: appUrl,
          as: appUrl,
          options: { shallow: false },
        };
    const shouldContinue = routerRuntimeState.beforePopStateCb({
      ...beforePopStateState,
    });
    if (!shouldContinue) return;
  }

  // A history traversal is a new navigation just like push/replace. Cancel
  // the prior fetch/render before announcing this destination so the prior
  // routeChangeError is always observed before this routeChangeStart.
  cancelActiveNavigationEvent({ shallow: false });

  // Update trackers only after beforePopState confirms navigation proceeds.
  // If beforePopState cancels, the app stays on the previous history entry,
  // so both must retain their previous values: `lastPathnameAndSearch` so the
  // next popstate compares against the correct baseline, and `currentHistoryKey`
  // so subsequent scroll bookkeeping keys off the entry the app is actually on.
  if (targetKey !== undefined) {
    routerRuntimeState.currentHistoryKey = targetKey;
  }
  routerRuntimeState.lastPathnameAndSearch = browserUrl;
  routerRuntimeState.lastHash = currentHash;

  if (isHashOnly) {
    // Hash-only back/forward — no page fetch needed.
    //
    // `forcedScroll` is intentionally discarded here: only the hash anchor is
    // honoured, never the target entry's `__next_scroll_<key>` snapshot. This
    // matches Next.js, where `change()`'s onlyAHashChange branch calls
    // `this.set(nextState, this.components[nextState.route], null)` and only
    // `scrollToHash` runs — `forcedScroll` is consumed solely by the later
    // `upcomingScrollState = forcedScroll ?? resetScroll` full-navigation
    // path (.nextjs-ref/packages/next/src/shared/lib/router/router.ts around
    // L1381-1403 and L1780). The snapshot stays in sessionStorage, so a later
    // non-hash popstate to this entry still restores the saved position.
    const hashUrl = browserUrl + window.location.hash;
    commitRouterSnapshot();
    routerEvents.emit("hashChangeStart", hashUrl, { shallow: false });
    scrollToHashTarget(window.location.hash);
    routerEvents.emit("hashChangeComplete", hashUrl, { shallow: false });
    dispatchNavigateEvent();
    return;
  }

  // If the restored history entry carries an explicit locale, honour it
  // when computing the fetch URL so default-locale roots still go through
  // their locale-qualified HTML endpoint (parity with the push path).
  const stateLocale = isNextRouterState(state) ? state.options?.locale : undefined;
  const effectiveLocale = typeof stateLocale === "string" ? stateLocale : window.__VINEXT_LOCALE__;

  const fullEventUrl = browserUrl + window.location.hash;
  const eventContext: PagesNavigationEventContext = {
    cancellationEmitted: false,
    url: fullEventUrl,
  };
  routerRuntimeState.activeNavigationEvent = eventContext;
  routerEvents.emit("routeChangeStart", fullEventUrl, { shallow: false });
  let beforeHistoryChangeEmitted = false;
  const emitBeforeHistoryChange = () => {
    if (beforeHistoryChangeEmitted) return;
    beforeHistoryChangeEmitted = true;
    routerEvents.emit("beforeHistoryChange", fullEventUrl, { shallow: false });
  };
  void (async () => {
    // When manual scroll restoration is enabled we drive the position from the
    // sessionStorage snapshot keyed by history key. When it is disabled we
    // still restore the per-entry scroll saved in history state on push, since
    // a soft popstate re-renders content the browser's native restoration
    // can't position correctly. The fallbacks differ on purpose: with manual
    // restoration the browser is hands-off, so we default to { x: 0, y: 0 };
    // with it disabled, an entry we never stamped resolves to null (no scroll
    // from us) and native "auto" restoration — still enabled — handles it,
    // matching the old restoreScrollPosition no-op on main.
    // The manual chain is not three independent fallbacks: keyed entries always
    // resolve via forcedScroll (already `?? { x: 0, y: 0 }`), so the middle term
    // only handles entries without a router key, via the history-state shape.
    const scrollTarget = manualScrollRestoration
      ? (forcedScroll ?? readScrollPosition(state) ?? { x: 0, y: 0 })
      : readScrollPosition(state);
    // When the restored history entry carries a `state.url` that differs
    // from `state.as`, the entry was written by a `<Link href="/route" as="/mask">`
    // navigation. Fetch the page module / data by `state.url` (the route),
    // not `state.as` (the address bar) — otherwise forward navigation to
    // such an entry would re-render the masked page instead of the routed
    // one. Mirrors Next.js's popstate handler around router.ts:971-995,
    // which keys page resolution off `state.url` (`href`) rather than the
    // browser URL.
    let stateFetchUrl = browserUrl;
    let routePattern: string | undefined;
    let routeMasked = false;
    if (
      isNextRouterState(state) &&
      typeof state.url === "string" &&
      typeof state.as === "string" &&
      stripHash(state.url) !== stripHash(state.as)
    ) {
      const stateUrl = toHistoryAppPath(state.url);
      const stateAs = toHistoryAppPath(state.as);
      // Query-only dynamic history stores the route pattern in `url` and
      // its parameter values in that URL's query. Interpolate only those
      // values for the network request; keep the pattern for page lookup so
      // a masked dynamic route cannot be mistaken for a colliding static page.
      // A root catch-all entry with an empty first segment interpolates to a
      // `//...` app path. It carries no locale and is not a URL: keep it
      // behind the basePath/locale prefix the push stored it under instead of
      // parsing or fetching it as a protocol-relative URL.
      const removeHistoryLocalePrefix = (url: string) =>
        url.startsWith("//") ? url : removeNavigationLocalePrefix(url);
      const dynamicRoute = interpolateDynamicRouteHref(
        stateUrl,
        removeHistoryLocalePrefix(stateAs),
      );
      const concreteRouteUrl = dynamicRoute?.href || stateUrl;
      if (concreteRouteUrl.startsWith("//")) {
        const prefixedRoute = prefixInterpolatedDoubleSlashPath(concreteRouteUrl, effectiveLocale);
        stateFetchUrl =
          prefixedRoute === null || prefixedRoute.dotSegment === ""
            ? browserUrl
            : removeInterpolatedDotSegment(
                normalizePathTrailingSlash(
                  withBasePath(prefixedRoute.href, __basePath),
                  __trailingSlash,
                ),
                prefixedRoute.dotSegment,
              );
      } else {
        stateFetchUrl = normalizePathTrailingSlash(
          withBasePath(applyNavigationLocale(concreteRouteUrl, effectiveLocale), __basePath),
          __trailingSlash,
        );
      }
      if (dynamicRoute?.href) {
        routePattern = removeTrailingSlash(
          stripHash(removeNavigationLocalePrefix(stateUrl)).split("?", 1)[0],
        );
      }
      const getHistoryPathname = (url: string) =>
        url.startsWith("//") ? stripHash(url).split("?", 1)[0] : getLocalPathname(url);
      const routePathname = getHistoryPathname(concreteRouteUrl);
      const displayPathname = getHistoryPathname(stateAs);
      routeMasked =
        routePathname === null ||
        displayPathname === null ||
        removeHistoryLocalePrefix(routePathname) !== removeHistoryLocalePrefix(displayPathname);
    }
    const result = await runNavigateClient(
      browserUrl,
      fullEventUrl,
      getPagesHtmlFetchUrl(stateFetchUrl, effectiveLocale),
      {
        locale: effectiveLocale,
        routePattern,
        routeMasked,
        scroll: scrollTarget,
        beforeHistoryChange: emitBeforeHistoryChange,
      },
      stateFetchUrl,
      eventContext,
    );
    if (typeof result === "object") {
      // Popstate enters the same redirect pipeline as push/replace, but the
      // browser has already traversed to the source entry. Unwind that source
      // event and replace it with the redirect destination so the source never
      // commits or leaves a second history entry. This mirrors Next.js passing
      // the popstate change() method (replaceState) through recursive redirects.
      clearActiveNavigationEvent(eventContext);
      await performNavigation(
        result.redirectDestination,
        undefined,
        { locale: false },
        "replace",
        undefined,
        isAbsoluteOrProtocolRelativeUrl(result.redirectDestination)
          ? result.redirectDestination
          : undefined,
      );
      return;
    }
    if (result === "completed") {
      routerEvents.emit("routeChangeComplete", fullEventUrl, { shallow: false });
      clearActiveNavigationEvent(eventContext);
      dispatchNavigateEvent();
    }
    // "cancelled": superseded by a newer navigation, so this popstate no longer wins.
    // "failed": runNavigateClient already scheduled the hard-navigation fallback.
  })();
}

setPagesRouterPopStateHandler(handlePagesRouterPopState);

/**
 * Wrap a React element in a RouterContext.Provider so that
 * next/compat/router's useRouter() returns the real Pages Router value.
 *
 * The provider owns the reactive Pages Router snapshot so next/router and
 * next/compat/router consumers share one context value instead of each hook
 * installing its own global URL-change listener.
 *
 * The PagesRouterCommitBoundary exists for client navigations: its layout
 * callback runs scroll restoration at commit time and resolves the navigation
 * at the same root-commit boundary Next.js awaits before routeChangeComplete.
 * Its onError rejection drives the hard-navigation fallback in runNavigateClient.
 * The same boundary intentionally also wraps SSR and initial hydration, where
 * callbacks default to noopCommit: a hydration-time render error is caught
 * here (React still console.error's it) instead of propagating, matching the
 * navigation-path containment.
 */
export function wrapWithRouterContext(
  element: ReactElement,
  onCommit: () => void = noopCommit,
  onError: (error: Error) => void = noopCommit,
): ReactElement {
  const { CommitBoundary, Provider } = getPagesRouterRuntimeComponents();
  // React Strict Mode (Pages Router). When `reactStrictMode: true`, wrap the
  // router-context subtree in <React.StrictMode> so React runs its dev-only
  // strict checks. We read a client-only `window` flag rather than wrapping
  // unconditionally so the server-rendered tree is never wrapped (matching
  // Next.js, which only wraps client-side in `client/index.tsx`). Because this
  // wrap lives in `wrapWithRouterContext` — called by the initial hydration
  // entry AND every navigation `root.render()` — StrictMode survives soft
  // navigations, mirroring Next.js's `doRender` closure used for both. The
  // CommitBoundary stays outside StrictMode so its commit `useLayoutEffect`
  // is not double-invoked (Next.js keeps `<Root>` outside <StrictMode> too).
  let inner: ReactElement = createElement(Provider, null, element);
  // Re-read the static page-load flag on each render so hydration and
  // navigation share this single wrapping path.
  if (typeof window !== "undefined" && window.__VINEXT_REACT_STRICT_MODE__ === true) {
    inner = createElement(StrictMode, null, inner);
  }
  return createElement(CommitBoundary, { onCommit, onError }, inner);
}

/**
 * Props injected by `withRouter` into the wrapped component.
 *
 * Ported from Next.js: packages/next/src/client/with-router.tsx
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/client/with-router.tsx
 */
export type WithRouterProps = {
  router: NextRouter;
};

/**
 * Pick<P, Exclude<keyof P, keyof WithRouterProps>> — the props of the
 * composed component minus the `router` prop that `withRouter` injects.
 *
 * Ported from Next.js: packages/next/src/client/with-router.tsx
 */
export type ExcludeRouterProps<P> = Pick<P, Exclude<keyof P, keyof WithRouterProps>>;

/**
 * Higher-order component that injects the Pages Router `router` instance as
 * a `router` prop into a wrapped component. Primarily used by class
 * components (which cannot call hooks) to access the router. The wrapped
 * component receives the same props as the original, minus `router`, which
 * is filled in by the HOC.
 *
 * Ported from Next.js: packages/next/src/client/with-router.tsx
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/client/with-router.tsx
 *
 * Differences from Next.js:
 * - We type the composed component as `ComponentType<P>` instead of
 *   `NextComponentType<C, any, P>` because vinext does not expose
 *   `NextComponentType` from this shim. The runtime shape (and the props
 *   the wrapper forwards) is identical.
 * - We forward `getInitialProps` and `origGetInitialProps` from the
 *   composed component so `_app` parity holds for class components that
 *   define `getInitialProps`.
 */
export function withRouter<P extends WithRouterProps, C extends BaseContext = NextPageContext>(
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  ComposedComponent: NextComponentType<C, any, P>,
): ComponentType<ExcludeRouterProps<P>> {
  function WithRouterWrapper(props: ExcludeRouterProps<P>): ReactElement {
    const router = useRouter();
    // Match Next.js spread order:
    // `<ComposedComponent router={useRouter()} {...props} />`
    // The injected `router` is placed first, and `{...props}` is spread
    // after, so a user-passed `router` prop overrides the HOC-injected
    // one (last-spread wins). Mirrors
    // packages/next/src/client/with-router.tsx. At the type level
    // `props: ExcludeRouterProps<P>` has no `router` key, but TS still
    // sees `P` as `WithRouterProps`-extending when checking the literal,
    // so we widen to a `Record` for the final prop bag.
    const merged: Record<string, unknown> = { router, ...(props as Record<string, unknown>) };
    return createElement(ComposedComponent, merged as unknown as P);
  }

  // Forward getInitialProps so class-component pages that define it keep
  // working when wrapped. Mirrors Next.js's with-router.tsx.
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  const composed = ComposedComponent as NextComponentType<C, any, P> & {
    getInitialProps?: unknown;
    origGetInitialProps?: unknown;
  };
  (WithRouterWrapper as unknown as { getInitialProps?: unknown }).getInitialProps =
    composed.getInitialProps;
  (WithRouterWrapper as unknown as { origGetInitialProps?: unknown }).origGetInitialProps =
    composed.origGetInitialProps;

  if (process.env.NODE_ENV !== "production") {
    const name = composed.displayName || composed.name || "Unknown";
    WithRouterWrapper.displayName = `withRouter(${name})`;
  }

  return WithRouterWrapper;
}

// Note: `withRouter` is exposed only as a named export from `next/router`.
// The default export of that module is the Router singleton declared below.

// Also export a default Router singleton for `import Router from 'next/router'`.
//
// State fields (`pathname`, `route`, `query`, `asPath`, etc.) are exposed as
// live getters so `window.next.router.pathname` reflects the current URL
// without callers needing to know about React render cycles. Mirrors
// Next.js's `singletonRouter` shape from
// .nextjs-ref/packages/next/src/client/router.ts (lines 32–47), which uses
// `Object.defineProperty` to forward `urlPropertyFields` to the active
// router instance. The Next.js deploy test suite drives navigations through
// `browser.eval('next.router.push(...)')` and then reads
// `browser.eval('next.router.pathname')` to assert success, so the fields
// must be readable, not just the methods.
//
// Every navigation method is also guarded against SSR/prerender execution.
// Matches Next.js's `ServerRouter` (packages/next/src/server/render.tsx) which
// throws `noRouter()` from push/replace/back/reload/prefetch/beforePopState so
// that invoking them during server rendering surfaces as a documented render
// error rather than a `ReferenceError: window is not defined`. The throws are
// synchronous (not via the returned Promise) so render-time callers see the
// error inline — matching Next.js behaviour and avoiding unhandled rejections.
/**
 * Pages Router `components` map exposed on the singleton.
 *
 * In Next.js, `Router.components` doubles as (a) the cached `PrivateRouteInfo`
 * keyed by route pattern after a real page render, and (b) a marker store
 * (`{ __appRouter: true }`) for App Router routes detected via prefetch (see
 * `packages/next/src/shared/lib/router/router.ts:2525`). The Next.js deploy
 * test suite asserts the latter through `window.next.router.components`.
 *
 * vinext only writes the marker variant — the cached-page-info side is handled
 * by Vite's module graph + our own loader manifest — but the property must be
 * present and mutable so the deploy assertion can find it. The map lives
 * behind a `Symbol.for` global so the Link shim's Pages-mode prefetch branch
 * writes to the same instance even when Vite resolves the router shim and
 * the link shim through different module IDs.
 *
 * Issue: https://github.com/cloudflare/vinext/issues/1526
 */
const _components = getPagesRouterComponentsMap();

function navigatePagesRouter(
  url: Url,
  as: Url | undefined,
  options: TransitionOptions | undefined,
  mode: "push" | "replace",
): Promise<boolean> {
  if (typeof window === "undefined") throwNoRouterInstance();
  // Keep preparation and validation synchronous so URL warnings and unsafe-URL
  // errors from React event handlers surface instead of becoming unobserved rejections.
  const preparedUrl = prepareUrl(url);
  const preparedAs = as ? prepareUrl(as) : undefined;
  assertSafeNavigationUrl(resolveUrl(preparedUrl));
  if (preparedAs) assertSafeNavigationUrl(resolveUrl(preparedAs));
  return performNavigation(preparedUrl, preparedAs, options, mode);
}

const RouterMethods = {
  router: null,
  readyCallbacks: [] as Array<() => unknown>,
  ready(callback: () => unknown): void {
    callback();
  },
  /** See `_components` comment above for the dual role this map plays. */
  components: _components,
  sdc: getPagesStaticDataCache(),
  push: (url: Url, as?: Url, options?: TransitionOptions) =>
    navigatePagesRouter(url, as, options, "push"),
  replace: (url: Url, as?: Url, options?: TransitionOptions) =>
    navigatePagesRouter(url, as, options, "replace"),
  back: () => {
    if (typeof window === "undefined") throwNoRouterInstance();
    window.history.back();
  },
  forward: () => {
    if (typeof window === "undefined") throwNoRouterInstance();
    window.history.forward();
  },
  reload: () => {
    if (typeof window === "undefined") throwNoRouterInstance();
    window.location.reload();
  },
  prefetch: (url: string, as?: string, options?: PrefetchOptions) => {
    if (typeof window === "undefined") throwNoRouterInstance();
    return prefetchUrl(url, as, options);
  },
  beforePopState: (cb: BeforePopStateCallback) => {
    if (typeof window === "undefined") throwNoRouterInstance();
    routerRuntimeState.beforePopStateCb = cb;
  },
  events: routerEvents,
};

const singletonRouter: typeof RouterMethods & Omit<NextRouter, keyof typeof RouterMethods> =
  Object.defineProperties(RouterMethods, {
    pathname: {
      enumerable: true,
      get(): string {
        return getPathnameAndQuery().pathname;
      },
    },
    route: {
      enumerable: true,
      get(): string {
        const { pathname } = getPathnameAndQuery();
        if (typeof window === "undefined") return pathname;
        const nextData = window.__NEXT_DATA__ as VinextNextData | undefined;
        return nextData?.page ?? pathname;
      },
    },
    query: {
      enumerable: true,
      get(): Record<string, string | string[]> {
        return getPathnameAndQuery().query;
      },
    },
    asPath: {
      enumerable: true,
      get(): string {
        return getPathnameAndQuery().asPath;
      },
    },
    basePath: { enumerable: true, value: __basePath, writable: false },
    locale: {
      enumerable: true,
      get(): string | undefined {
        if (typeof window === "undefined") return _getSSRContext()?.locale;
        return window.__VINEXT_LOCALE__;
      },
    },
    locales: {
      enumerable: true,
      get(): string[] | undefined {
        if (typeof window === "undefined") return _getSSRContext()?.locales;
        return window.__VINEXT_LOCALES__;
      },
    },
    defaultLocale: {
      enumerable: true,
      get(): string | undefined {
        if (typeof window === "undefined") return _getSSRContext()?.defaultLocale;
        return window.__VINEXT_DEFAULT_LOCALE__;
      },
    },
    domainLocales: {
      enumerable: true,
      get(): VinextNextData["domainLocales"] | undefined {
        if (typeof window === "undefined") return _getSSRContext()?.domainLocales;
        return (window.__NEXT_DATA__ as VinextNextData | undefined)?.domainLocales;
      },
    },
    isLocaleDomain: {
      enumerable: true,
      get(): boolean {
        const domainLocales =
          typeof window === "undefined"
            ? _getSSRContext()?.domainLocales
            : (window.__NEXT_DATA__ as VinextNextData | undefined)?.domainLocales;
        if (!domainLocales || typeof window === "undefined") return false;
        return domainLocales.some((domain) => domain.domain === window.location.hostname);
      },
    },
    isReady: {
      enumerable: true,
      get(): boolean {
        // `window.next.router.isReady` is used by the Next.js deploy harness as
        // a post-reload signal before starting client navigations. Keep the
        // singleton false until the generated Pages client entry's hydration
        // effect has run, so page-level `useEffect` subscriptions are installed
        // before tests/userland observe readiness. The provider-backed
        // `useRouter().isReady` uses the Pages Router constructor predicate
        // before hydration and the shared runtime bit thereafter.
        return (
          isPagesRouterReady() && (typeof window === "undefined" || window.__NEXT_HYDRATED === true)
        );
      },
    },
    isPreview: {
      enumerable: true,
      get(): boolean {
        if (typeof window === "undefined") return _getSSRContext()?.isPreview === true;
        return (window.__NEXT_DATA__ as VinextNextData | undefined)?.isPreview === true;
      },
    },
    isFallback: {
      enumerable: true,
      get(): boolean {
        if (typeof window === "undefined") return _getSSRContext()?.isFallback === true;
        return (window.__NEXT_DATA__ as VinextNextData | undefined)?.isFallback === true;
      },
    },
  }) as typeof RouterMethods & Omit<NextRouter, keyof typeof RouterMethods>;

routerRuntimeState.publicRouter = singletonRouter as Record<string, unknown>;

// Deprecated event property bridging: when userland code does
// `Router.onRouteChangeComplete = handler` (the legacy Next.js pattern),
// the handler must be called whenever the corresponding event fires.
//
// For each known router event, register a listener that reads the deprecated
// `on<EventName>` property off the singleton and calls it if present.
//
// Ported from Next.js: packages/next/src/client/router.ts (lines 105–124).
// The reference implementation wraps this in `singletonRouter.ready()` so it
// runs after the router instance is created. vinext registers directly against
// the document-wide events singleton, guarded so duplicate production chunks do
// not install duplicate bridge handlers.
const deprecatedRouterEvents = [
  "routeChangeStart",
  "beforeHistoryChange",
  "routeChangeComplete",
  "routeChangeError",
  "hashChangeStart",
  "hashChangeComplete",
] as const;

if (!routerRuntimeState.deprecatedEventBridgeInstalled) {
  routerRuntimeState.deprecatedEventBridgeInstalled = true;
  for (const event of deprecatedRouterEvents) {
    const eventField = `on${event.charAt(0).toUpperCase()}${event.substring(1)}`;
    routerEvents.on(event, (...args: unknown[]) => {
      const routerTarget =
        routerRuntimeState.publicRouter ?? (singletonRouter as Record<string, unknown>);
      const handler = routerTarget[eventField];
      if (typeof handler === "function") {
        try {
          (handler as (...a: unknown[]) => void)(...args);
        } catch (err) {
          console.error(`Error when running the Router event: ${eventField}`);
          console.error(err instanceof Error ? `${err.message}\n${err.stack}` : String(err));
        }
      }
    });
  }
}

// Expose `window.next.router` for Next.js parity. Pages Router test suites,
// userland scripts, and third-party libraries reach for this global directly
// (e.g. `window.next.router.push(...)`, `window.next.router.events.on(...)`,
// `window.next.router.pathname`).
// Without this assignment, those callers crash with
// `TypeError: Cannot read properties of undefined (reading 'router')`.
//
// Ported from Next.js: `packages/next/src/client/next.ts` (line 13). We do
// NOT use a live-binding getter like Next.js does because vinext's Router
// singleton is constructed synchronously here, so by the time this module
// finishes loading the value is final.
if (typeof window !== "undefined") {
  // Match Next.js's Router constructor: stamp the initial history entry and
  // attach the popstate listener while next/router itself is evaluating,
  // before window.next.router is exposed to userland. This install is
  // intentionally unconditional at module eval — any value import of
  // next/router (even from an App Router app) triggers it, mirroring
  // Next.js where the Router singleton's constructor runs at module eval.
  // The one Pages-Router-only side effect it carries — flipping
  // `history.scrollRestoration` to "manual" under
  // `experimental.scrollRestoration` — is gated on the document not being
  // an App Router one (see installManualScrollRestoration).
  installPagesRouterRuntime();
  // Cast: `NextRouter.push`/`replace` are typed with narrow parameters
  // (UrlObject | string) while `PagesRouterPublicInstance` accepts unknown
  // args. The two are structurally compatible at runtime; TypeScript flags
  // the narrowing of contravariant function params, which is benign here
  // because callers reading off `window.next.router` are tests/userland
  // and treat the surface as opaque.
  installWindowNext({ router: singletonRouter as unknown as PagesRouterPublicInstance });
}

// Register the Pages Router compat shim source for `next/navigation` hooks
// (useParams / useSearchParams / usePathname). The accessor is exposed
// through a well-known Symbol.for so navigation.ts can read it without
// importing this module, and pages that use those hooks don't load it.
//
// Mirrors Next.js's behavior where the pages-router server (render.tsx) and
// client (client/index.tsx) wrap pages with SearchParamsContext /
// PathParamsContext / PathnameContext providers populated from the router.
const _PAGES_NAVIGATION_ACCESSOR_KEY = Symbol.for(
  "vinext.navigation.pagesNavigationContextAccessor",
);
(globalThis as Record<PropertyKey, unknown>)[_PAGES_NAVIGATION_ACCESSOR_KEY] =
  getPagesNavigationContext;

// Internal export for unit tests that need to drive the readiness transition
// without relying on React effect timing in a Node test environment.
export { markPagesRouterReady as _markPagesRouterReady };
export { initializePagesRouterReadyFromNextData as _initializePagesRouterReadyFromNextData };
export { pagesClientRouter as _pagesClientRouter };

/**
 * The hooks vinext's Pages client entries (entries/pages-client-entry.ts and
 * server/pages-dev-hydration.ts) call, carried by `next/router`'s default.
 *
 * `next/router` resolves to the public facade (shims/next/router.ts), which
 * exports only Next.js's names, so the entries can't import these from it.
 * Importing them from `vinext/shims/router` instead would reach a second
 * router in a Pages-only dev server with vinext installed: the dep optimizer
 * pre-bundles the app's `next/*` imports together, while `vinext/*` is
 * excluded and loads raw. Reading them off the module the app also imports
 * keeps one router. A symbol key keeps them out of the router's own keys.
 */
export const PAGES_CLIENT_ENTRY_HOOKS = Symbol.for("vinext.pagesClientEntryHooks");
Object.defineProperty(singletonRouter, PAGES_CLIENT_ENTRY_HOOKS, {
  value: {
    wrapWithRouterContext,
    _initializePagesRouterReadyFromNextData: initializePagesRouterReadyFromNextData,
    _registerPagesRouteAnnouncer,
  },
});

/**
 * Constructible named export matching `next/router`'s Router class surface.
 * Vinext owns one browser history runtime, so instances delegate to that
 * shared runtime while preserving the class/static-events API used by apps.
 */
export class Router {
  static events = routerEvents;

  constructor(..._args: unknown[]) {}

  get route(): string {
    return singletonRouter.route;
  }
  get pathname(): string {
    return singletonRouter.pathname;
  }
  get query(): ParsedUrlQuery {
    return singletonRouter.query;
  }
  get asPath(): string {
    return singletonRouter.asPath;
  }
  get basePath(): string {
    return singletonRouter.basePath;
  }
  get locale(): string | undefined {
    return singletonRouter.locale;
  }
  get locales(): readonly string[] | undefined {
    return singletonRouter.locales;
  }
  get defaultLocale(): string | undefined {
    return singletonRouter.defaultLocale;
  }
  get domainLocales(): VinextNextData["domainLocales"] {
    return singletonRouter.domainLocales;
  }
  get isLocaleDomain(): boolean {
    return singletonRouter.isLocaleDomain;
  }
  get isReady(): boolean {
    return singletonRouter.isReady;
  }
  get isPreview(): boolean {
    return singletonRouter.isPreview;
  }
  get isFallback(): boolean {
    return singletonRouter.isFallback;
  }
  get events(): RouterEvents {
    return singletonRouter.events;
  }
  get components(): PagesRouterComponentsMap {
    return singletonRouter.components;
  }
  get sdc(): Record<string, Promise<Response>> {
    return singletonRouter.sdc;
  }

  push(url: Url, as?: Url, options?: TransitionOptions): Promise<boolean> {
    return singletonRouter.push(url, as, options);
  }
  replace(url: Url, as?: Url, options?: TransitionOptions): Promise<boolean> {
    return singletonRouter.replace(url, as, options);
  }
  reload(): void {
    singletonRouter.reload();
  }
  back(): void {
    singletonRouter.back();
  }
  forward(): void {
    singletonRouter.forward();
  }
  prefetch(url: string, as?: string, options?: PrefetchOptions): Promise<void> {
    return singletonRouter.prefetch(url, as, options);
  }
  beforePopState(cb: BeforePopStateCallback): void {
    singletonRouter.beforePopState(cb);
  }
}

export default singletonRouter;
