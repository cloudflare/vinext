/**
 * Pages Router development HMR handler for server-side data changes.
 *
 * Mirrors Next.js's `pageBootstrap` `SERVER_ONLY_CHANGES` handling in
 * `packages/next/src/client/page-bootstrap.ts`:
 * - Buffers server-only page change notices that arrive before hydration.
 * - Drops cached and in-flight `_next/data` entries on every server-side
 *   change so subsequent navigations never reuse a pre-change promise.
 * - Tracks per-page server change sequence numbers against the count at the
 *   start of the last non-shallow navigation commit, refreshing the active
 *   page once all in-flight navigations settle whenever newer server changes
 *   arrived during navigation, cancellation, or same-route shallow updates.
 */
import Router, {
  _hasActivePagesDevNavigations,
  _invalidatePagesDevDataCache,
  _setPagesDevNavigationIdleHandler,
} from "vinext/shims/router";

export const PAGES_SERVER_ONLY_CHANGES_EVENT = "vinext:pages-server-only-changes";

const PAGES_DEV_HMR_CLEANUP_KEY = "__vinextPagesDevHmrCleanup";

type PagesServerOnlyChangesPayload = {
  pages?: unknown;
};

type ViteHotContextLike = {
  data: Record<string, unknown>;
  on(event: string, cb: (payload: PagesServerOnlyChangesPayload) => void): void;
  off?(event: string, cb: (payload: PagesServerOnlyChangesPayload) => void): void;
  dispose?(cb: (data: Record<string, unknown>) => void): void;
};

function isViteHotContext(value: unknown): value is ViteHotContextLike {
  if (!value || typeof value !== "object") return false;
  const hot = value as Partial<ViteHotContextLike>;
  return typeof hot.on === "function" && !!hot.data && typeof hot.data === "object";
}

function buildRefreshHref(): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(Router.query)) {
    if (Array.isArray(value)) {
      for (const entry of value) params.append(key, entry);
    } else if (value !== undefined) {
      params.append(key, String(value));
    }
  }
  // Match Next.js's `assign(urlQueryToSearchParams(router.query), new URLSearchParams(location.search))`
  // so visible location search parameters override stale router.query values.
  const locationParams = new URLSearchParams(window.location.search);
  for (const key of new Set(locationParams.keys())) {
    params.delete(key);
    for (const value of locationParams.getAll(key)) {
      params.append(key, value);
    }
  }
  const queryString = params.toString();
  return queryString ? `${Router.pathname}?${queryString}` : Router.pathname;
}

/**
 * Install the Pages Router dev HMR listener for server-side data changes.
 *
 * Returns a callback to invoke once initial hydration has committed; any
 * change notices received before then are coalesced and processed on ready.
 */
export function installPagesDevHmr(hot: unknown): () => void {
  if (!isViteHotContext(hot) || typeof window === "undefined") {
    return () => {};
  }

  const previousCleanup = hot.data[PAGES_DEV_HMR_CLEANUP_KEY];
  if (typeof previousCleanup === "function") {
    previousCleanup();
  }

  let hydrated = false;
  let disposed = false;
  let reloading = false;
  const earlyPages = new Set<string>();

  let serverChanges = 0;
  const lastServerChangeByPage = new Map<string, number>();
  const shownServerChangesByPage = new Map<string, number>();
  let serverChangesAtNavigationStart = 0;
  let routeAtNavigationStart = Router.route;
  let activeRefresh: Promise<unknown> | null = null;

  function refreshPageData(): void {
    console.log("Refreshing page data due to server-side change");
    const refresh = Router.replace(buildRefreshHref(), Router.asPath, { scroll: false })
      .then((succeeded) => {
        if (succeeded === false) {
          reloading = true;
        }
      })
      .catch(() => {
        // Trigger a hard reload when refreshing data fails so the error
        // overlay surfaces cleanly.
        reloading = true;
        window.location.reload();
      })
      .finally(() => {
        if (activeRefresh === refresh) activeRefresh = null;
      });
    activeRefresh = refresh;
  }

  function refreshIfChangedDuringNavigation(): void {
    if (disposed || reloading) return;
    if (
      (lastServerChangeByPage.get(Router.pathname) ?? 0) >
      (shownServerChangesByPage.get(Router.pathname) ?? 0)
    ) {
      refreshPageData();
    }
  }

  function handleServerOnlyChanges(pages: readonly string[]): void {
    if (disposed || reloading || pages.length === 0) return;

    serverChanges += 1;
    for (const page of pages) {
      lastServerChangeByPage.set(page, serverChanges);
    }
    // Drop cached and in-flight data promises so navigations starting after
    // this change fetch fresh data instead of reusing a pre-edit promise.
    _invalidatePagesDevDataCache();

    if (!_hasActivePagesDevNavigations() && !activeRefresh) {
      refreshIfChangedDuringNavigation();
    }
  }

  const onRouteChangeStart = () => {
    serverChangesAtNavigationStart = serverChanges;
    routeAtNavigationStart = Router.route;
  };

  const onRouteChangeComplete = (_url: unknown, routeProps?: unknown) => {
    activeRefresh = null;
    const shallow =
      typeof routeProps === "object" &&
      routeProps !== null &&
      (routeProps as { shallow?: unknown }).shallow === true;
    // Only a same-route shallow navigation skips fetching the page's data;
    // cross-route navigations ignore `shallow` and fetch fresh data.
    const isShallow = shallow && Router.route === routeAtNavigationStart;
    if (!isShallow) {
      shownServerChangesByPage.set(Router.pathname, serverChangesAtNavigationStart);
    }
  };

  const onRouteChangeError = (err: unknown) => {
    // Clear `activeRefresh` on cancellation so recovery isn't blocked while
    // the canceled fetch settles. Keep it set on real errors so the refresh's
    // `.catch` / hard-navigation fallback finishes without starting another one.
    if (
      typeof err === "object" &&
      err !== null &&
      (err as { cancelled?: unknown }).cancelled === true
    ) {
      activeRefresh = null;
    }
  };

  const onNavigationIdle = () => {
    if (!activeRefresh) {
      refreshIfChangedDuringNavigation();
    }
  };

  const onHmrMessage = (payload: PagesServerOnlyChangesPayload) => {
    if (disposed || reloading) return;
    const pages = Array.isArray(payload?.pages)
      ? payload.pages.filter((page): page is string => typeof page === "string")
      : [];
    if (pages.length === 0) return;

    if (!hydrated) {
      for (const page of pages) earlyPages.add(page);
      return;
    }
    handleServerOnlyChanges(pages);
  };

  hot.on(PAGES_SERVER_ONLY_CHANGES_EVENT, onHmrMessage);

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    hot.off?.(PAGES_SERVER_ONLY_CHANGES_EVENT, onHmrMessage);
    Router.events.off("routeChangeStart", onRouteChangeStart);
    Router.events.off("routeChangeComplete", onRouteChangeComplete);
    Router.events.off("routeChangeError", onRouteChangeError);
    _setPagesDevNavigationIdleHandler(undefined);
    if (hot.data[PAGES_DEV_HMR_CLEANUP_KEY] === cleanup) {
      delete hot.data[PAGES_DEV_HMR_CLEANUP_KEY];
    }
  };

  hot.data[PAGES_DEV_HMR_CLEANUP_KEY] = cleanup;
  hot.dispose?.(() => {
    cleanup();
  });

  return () => {
    if (disposed || hydrated) return;
    hydrated = true;
    routeAtNavigationStart = Router.route;
    Router.events.on("routeChangeStart", onRouteChangeStart);
    Router.events.on("routeChangeComplete", onRouteChangeComplete);
    Router.events.on("routeChangeError", onRouteChangeError);
    _setPagesDevNavigationIdleHandler(onNavigationIdle);

    if (earlyPages.size > 0) {
      const coalesced = [...earlyPages];
      earlyPages.clear();
      handleServerOnlyChanges(coalesced);
    }
  };
}
