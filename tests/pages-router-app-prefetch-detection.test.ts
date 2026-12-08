/**
 * Pages Router → App Router prefetch detection.
 *
 * Ported from Next.js: test/e2e/app-dir/app/index.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app/index.test.ts
 *   it('should successfully detect app route during prefetch', ...)
 *
 * In a hybrid Pages Router + App Router app, when the Pages Router prefetches
 * a `<Link href="/path">` whose target is actually an App Router route, Next.js
 * marks the route on the Pages Router singleton with
 * `router.components[urlPathname] = { __appRouter: true }` so the subsequent
 * navigation handoff to the App Router can be detected.
 *
 * See: .nextjs-ref/packages/next/src/shared/lib/router/router.ts:2525 — when
 * the bloom-filter `_bfl` check matches (i.e., the target is an app route),
 * Next.js records the route on `this.components` with `__appRouter: true`.
 *
 * Vinext does not use a bloom filter; the App Router prefetch route manifest
 * (`__VINEXT_LINK_PREFETCH_ROUTES__`) is available on the client and the same
 * pattern matcher used by Link's App Router auto-prefetch decides if the
 * target is an app route. This file pins that signal.
 *
 * Issue: https://github.com/cloudflare/vinext/issues/1526
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

afterEach(() => {
  vi.resetModules();
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("vinext.pagesRouter.components")];
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("vinext.pagesRouter.renderedRoutes")];
  delete (globalThis as { window?: unknown }).window;
  delete (globalThis as { document?: unknown }).document;
});

type FakeWindow = {
  location: {
    pathname: string;
    search: string;
    hash: string;
    href: string;
    origin: string;
    assign: ReturnType<typeof vi.fn>;
    replace: ReturnType<typeof vi.fn>;
  };
  history: {
    state: null;
    pushState(state: unknown, title: string, url: string): void;
    replaceState(): void;
  };
  addEventListener(): void;
  dispatchEvent(): void;
  __VINEXT_LINK_PREFETCH_ROUTES__: Array<{
    canPrefetchLoadingShell: boolean;
    patternParts: string[];
    isDynamic: boolean;
  }>;
  __VINEXT_PAGES_LINK_PREFETCH_ROUTES__?: Array<{
    canPrefetchLoadingShell: boolean;
    patternParts: string[];
    isDynamic: boolean;
  }>;
  __VINEXT_LOCALES__?: string[];
  __VINEXT_DEFAULT_LOCALE__?: string;
  next?: unknown;
};

function installFakeBrowserGlobals(
  prefetchRoutes: Array<{
    canPrefetchLoadingShell: boolean;
    patternParts: string[];
    isDynamic: boolean;
  }>,
): FakeWindow {
  // Minimal fake window/document so importing shims/router.ts (which touches
  // window at module load to attach popstate) does not crash.
  const fakeWindow: FakeWindow = {
    location: {
      pathname: "/",
      search: "",
      hash: "",
      href: "http://localhost/",
      origin: "http://localhost",
      assign: vi.fn(),
      replace: vi.fn(),
    },
    history: { state: null, pushState() {}, replaceState() {} },
    addEventListener() {},
    dispatchEvent() {},
    __VINEXT_LINK_PREFETCH_ROUTES__: prefetchRoutes,
  };
  fakeWindow.location.assign.mockImplementation((url: string) => {
    fakeWindow.location.href = url;
  });
  fakeWindow.location.replace.mockImplementation((url: string) => {
    fakeWindow.location.href = url;
  });
  (globalThis as { window?: unknown }).window = fakeWindow;
  (globalThis as { document?: unknown }).document = {
    addEventListener() {},
    createElement: () => ({
      setAttribute() {},
      set rel(_: string) {},
      set href(_: string) {},
      set as(_: string) {},
      set crossOrigin(_: string) {},
    }),
    head: { appendChild() {} },
  };
  return fakeWindow;
}

describe("Pages Router records app routes as detected on prefetch", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("exposes a `components` object on the Pages Router singleton", async () => {
    installFakeBrowserGlobals([]);
    const routerModule = await import("../packages/vinext/src/shims/router.js");
    const Router = routerModule.default;
    expect(Router.components).toBeDefined();
    expect(typeof Router.components).toBe("object");
  });

  it("marks a prefetched App Router target as { __appRouter: true } on components", async () => {
    installFakeBrowserGlobals([
      // /dashboard is a static App Router route
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ]);

    const routerModule = await import("../packages/vinext/src/shims/router.js");
    const Router = routerModule.default;

    await Router.prefetch("/dashboard");

    expect(Router.components["/dashboard"]).toEqual({ __appRouter: true });
  });

  // Next.js's `_bfl` only runs with `__NEXT_CLIENT_ROUTER_FILTER_ENABLED`
  // (shared/lib/router/router.ts:1126), which `experimental.clientRouterFilter:
  // false` turns off (build/define-env.ts:245).
  it("does not mark a prefetched App Router target when the client router filter is off", async () => {
    const fakeWindow = installFakeBrowserGlobals([
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ]) as FakeWindow & Record<string, unknown>;
    fakeWindow.__VINEXT_CLIENT_ROUTER_FILTER_DISABLED__ = true;

    const Router = (await import("../packages/vinext/src/shims/router.js")).default;
    await Router.prefetch("/dashboard");

    expect(Router.components["/dashboard"]).toBeUndefined();
  });

  it("does not mark unrelated routes that are not in the App Router manifest", async () => {
    installFakeBrowserGlobals([
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ]);

    const routerModule = await import("../packages/vinext/src/shims/router.js");
    const Router = routerModule.default;

    await Router.prefetch("/some-random-pages-route");

    expect(Router.components["/some-random-pages-route"]).toBeUndefined();
  });

  it("is exposed via window.next.router.components", async () => {
    installFakeBrowserGlobals([
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ]);

    const routerModule = await import("../packages/vinext/src/shims/router.js");
    const Router = routerModule.default;

    await Router.prefetch("/dashboard");

    // The Next.js test reads through window.next.router.components — verify
    // the singleton wired into window.next is the same object.
    const win = (
      globalThis as { window: { next?: { router?: { components?: Record<string, unknown> } } } }
    ).window;
    expect(win.next?.router?.components?.["/dashboard"]).toEqual({ __appRouter: true });
    expect(win.next?.router).toBe(Router);
  });

  it("stores the marker under the trailing-slash-stripped key (trailingSlash: true compat)", async () => {
    // When trailingSlash:true, link.tsx normalises /about → /about/ before
    // calling markAppRouteDetectedOnPrefetch. The key must still be stored
    // without the trailing slash so the read-side lookup in performNavigation
    // (which also strips) always hits regardless of which form was written.
    installFakeBrowserGlobals([
      { canPrefetchLoadingShell: false, patternParts: ["about"], isDynamic: false },
    ]);

    const routerModule = await import("../packages/vinext/src/shims/router.js");
    const Router = routerModule.default;

    // Simulate the call that link.tsx makes when trailingSlash:true adds a slash.
    await Router.prefetch("/about/");

    // Key must be the stripped form, not "/about/".
    expect(Router.components["/about"]).toEqual({ __appRouter: true });
    expect(Router.components["/about/"]).toBeUndefined();
  });

  it("fast-paths to a hard navigation when the __appRouter marker is set", async () => {
    // This pins the new performNavigation fast-path: after a prefetch that
    // records the __appRouter marker, the next navigation must set
    // window.location.href rather than falling through to the Pages Router
    // SPA fetch cycle.
    const fakeWindow = installFakeBrowserGlobals([
      { canPrefetchLoadingShell: false, patternParts: ["about"], isDynamic: false },
    ]);

    const routerModule = await import("../packages/vinext/src/shims/router.js");
    const Router = routerModule.default;

    // 1. Prefetch records the marker.
    await Router.prefetch("/about");
    expect(Router.components["/about"]).toEqual({ __appRouter: true });

    // 2. Navigate — the fast-path must update window.location.href.
    //    We don't await the returned Promise because the fast-path returns a
    //    never-resolving Promise (matching Next.js's own "freeze" pattern).
    //    There is no `await` between performNavigation entry and the
    //    fast-path return, so the href update must happen synchronously by the
    //    time `push()` returns — assert immediately to pin that synchronicity
    //    (the hard navigation must not lose a race against the SPA path).
    void Router.push("/about");

    expect(fakeWindow.location.href).toBe("/about");
  });

  it("replaces browser history when replacing a prefetched App Router route", async () => {
    const fakeWindow = installFakeBrowserGlobals([
      { canPrefetchLoadingShell: false, patternParts: ["about"], isDynamic: false },
    ]);
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;
    await Router.prefetch("/about");

    void Router.replace("/about");

    expect(fakeWindow.location.replace).toHaveBeenCalledWith("/about");
    expect(fakeWindow.location.assign).not.toHaveBeenCalled();
  });

  it("hard-navigates to an App Router route even when prefetch has not completed", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/pages-to-app-routing/pages-to-app-routing.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/pages-to-app-routing/pages-to-app-routing.test.ts
    //
    // Link viewport prefetch is asynchronous. A user can click before it has
    // written the __appRouter marker, so navigation must also consult the
    // generated App Router route manifest directly.
    const fakeWindow = installFakeBrowserGlobals([
      { canPrefetchLoadingShell: false, patternParts: ["about"], isDynamic: false },
    ]);

    const routerModule = await import("../packages/vinext/src/shims/router.js");
    const Router = routerModule.default;

    expect(Router.components["/about"]).toBeUndefined();

    void Router.push("/about");

    expect(fakeWindow.location.href).toBe("/about");
  });

  it("hard-navigates pure-Pages document-only routes", async () => {
    const fakeWindow = installFakeBrowserGlobals([]);
    // The client gets no Pages API route list: every Pages URL under /api is
    // an API route or a 404, so it always loads as a document.
    fakeWindow.__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ = [];

    const routerModule = await import("../packages/vinext/src/shims/router.js");

    void routerModule.default.push("/api/foo");

    expect(fakeWindow.location.href).toBe("/api/foo");
  });

  it.each([
    ["static route", "/about", ["about"]],
    ["dynamic route", "/blog/hello", ["blog", ":slug"]],
    ["route-group route", "/grouped", ["grouped"]],
    ["trailing slash", "/about/", ["about"]],
    ["query and hash", "/about?from=pages#details", ["about"]],
    ["interception target", "/photos/123", ["photos", ":id"]],
  ])("detects %s destinations", async (_label, href, patternParts) => {
    installFakeBrowserGlobals([
      {
        canPrefetchLoadingShell: false,
        patternParts,
        isDynamic: patternParts.some((part) => part.startsWith(":")),
      },
    ]);

    const { getPagesRouterComponentsMap, markAppRouteDetectedOnPrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-detection.js");

    await markAppRouteDetectedOnPrefetch(href, "");

    expect(
      getPagesRouterComponentsMap()[new URL(href, "http://localhost").pathname.replace(/\/$/, "")],
    ).toEqual({
      __appRouter: true,
    });
  });

  it("keeps locale prefixes for App matching and in the Pages component key", async () => {
    const fakeWindow = installFakeBrowserGlobals([
      {
        canPrefetchLoadingShell: false,
        patternParts: [":locale", "about"],
        isDynamic: true,
      },
    ]);
    fakeWindow.__VINEXT_LOCALES__ = ["en", "fr"];
    fakeWindow.__VINEXT_DEFAULT_LOCALE__ = "en";

    const { markAppRouteDetectedOnPrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-detection.js");

    await markAppRouteDetectedOnPrefetch("/docs/fr/about?from=pages#details", "/docs");

    // Next.js 16.4 keys the marker by the effective locale, so a French match
    // does not mark the English page.
    const routerModule = await import("../packages/vinext/src/shims/router.js");
    expect(routerModule.default.components["/fr/about"]).toEqual({ __appRouter: true });
    expect(routerModule.default.components["/about"]).toBeUndefined();
  });

  it("does not classify external URLs as App routes", async () => {
    installFakeBrowserGlobals([
      { canPrefetchLoadingShell: false, patternParts: ["about"], isDynamic: false },
    ]);

    const { getPagesRouterComponentsMap, markAppRouteDetectedOnPrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-detection.js");

    await markAppRouteDetectedOnPrefetch("https://example.com/about", "");
    expect(getPagesRouterComponentsMap()).toEqual({});
  });

  it("does not mark or hard-navigate a Pages-owned overlap", async () => {
    const fakeWindow = installFakeBrowserGlobals([
      { canPrefetchLoadingShell: false, patternParts: [":path+"], isDynamic: true },
    ]);
    fakeWindow.__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ = [
      {
        canPrefetchLoadingShell: false,
        patternParts: ["pages-dir", ":dynamic"],
        isDynamic: true,
      },
    ];
    const { markAppRouteDetectedOnPrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-detection.js");
    const routerModule = await import("../packages/vinext/src/shims/router.js");

    await markAppRouteDetectedOnPrefetch("/pages-dir/foobar", "");
    expect(routerModule.default.components["/pages-dir/foobar"]).toBeUndefined();

    void routerModule.default.push("/pages-dir/foobar");
    expect(fakeWindow.location.assign).not.toHaveBeenCalled();
  });
});

// Ported from Next.js: test/e2e/app-dir/pages-prefetch-as-app-route/pages-prefetch-as-app-route.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/pages-prefetch-as-app-route/pages-prefetch-as-app-route.test.ts
// and its base-path and i18n variants (vercel/next.js#98182).
describe("Pages Router keys the App Router prefetch marker by the `as` path", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  function installPagesRoutes(fakeWindow: FakeWindow, patterns: string[]): void {
    const pagesWindow = fakeWindow as FakeWindow & Record<string, unknown>;
    pagesWindow.__VINEXT_PAGE_LOADERS__ = Object.fromEntries(
      patterns.map((pattern) => [pattern, () => Promise.resolve({})]),
    );
    pagesWindow.__VINEXT_PAGE_PATTERNS__ = patterns;
    pagesWindow.__VINEXT_PAGES_SSG_PATTERNS__ = [];
    pagesWindow.__VINEXT_PAGES_SSP_PATTERNS__ = [];
    pagesWindow.__NEXT_DATA__ = { buildId: "test-build", page: "/", props: {}, query: {} };
  }

  it("marks the `as` App route when `href` is a Pages route", async () => {
    const fakeWindow = installFakeBrowserGlobals([
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ]);
    installPagesRoutes(fakeWindow, ["/"]);
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;

    await Router.prefetch("/?modal=1", "/dashboard");

    expect(Router.components["/dashboard"]).toEqual({ __appRouter: true });
    // the Pages route behind `href` stays unmarked
    expect(Router.components["/"]).toBeUndefined();
  });

  it("keys an App route that starts with the basePath by its own path", async () => {
    const fakeWindow = installFakeBrowserGlobals([
      { canPrefetchLoadingShell: false, patternParts: ["docs"], isDynamic: false },
    ]);
    installPagesRoutes(fakeWindow, ["/"]);
    vi.stubEnv("__NEXT_ROUTER_BASEPATH", "/docs");
    try {
      const Router = (await import("../packages/vinext/src/shims/router.js")).default;

      // `as` comes without the basePath
      await Router.prefetch("/docs");

      expect(Router.components["/docs"]).toEqual({ __appRouter: true });
      expect(Router.components["/"]).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keys the marker by the requested locale", async () => {
    const fakeWindow = installFakeBrowserGlobals([
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ]);
    installPagesRoutes(fakeWindow, ["/"]);
    fakeWindow.__VINEXT_LOCALES__ = ["en", "fr"];
    fakeWindow.__VINEXT_DEFAULT_LOCALE__ = "en";
    (fakeWindow as FakeWindow & { __VINEXT_LOCALE__?: string }).__VINEXT_LOCALE__ = "en";
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;

    await Router.prefetch("/dashboard", "/dashboard", { locale: "fr" });
    expect(Router.components["/fr/dashboard"]).toEqual({ __appRouter: true });
    expect(Router.components["/dashboard"]).toBeUndefined();

    // the current locale applies when none is requested
    await Router.prefetch("/dashboard");
    expect(Router.components["/en/dashboard"]).toEqual({ __appRouter: true });
  });

  it("reads the marker under the navigation's `as` path and locale", async () => {
    const fakeWindow = installFakeBrowserGlobals([]);
    installPagesRoutes(fakeWindow, ["/", "/legacy"]);
    fakeWindow.__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: [], isDynamic: false },
      { canPrefetchLoadingShell: false, patternParts: ["legacy"], isDynamic: false },
    ];
    fakeWindow.__VINEXT_LOCALES__ = ["en", "fr"];
    fakeWindow.__VINEXT_DEFAULT_LOCALE__ = "en";
    (fakeWindow as FakeWindow & { __VINEXT_LOCALE__?: string }).__VINEXT_LOCALE__ = "en";
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;
    // a filter match on the French URL only
    Router.components["/fr/legacy"] = { __appRouter: true };

    // the English page keeps its client-side navigation
    void Router.push("/legacy");
    expect(fakeWindow.location.assign).not.toHaveBeenCalled();

    void Router.push("/legacy", undefined, { locale: "fr" });
    expect(fakeWindow.location.assign).toHaveBeenCalledWith("/fr/legacy");
  });

  it("reads the marker under the `href` route when `as` differs", async () => {
    const fakeWindow = installFakeBrowserGlobals([
      { canPrefetchLoadingShell: false, patternParts: ["app-target"], isDynamic: false },
    ]);
    installPagesRoutes(fakeWindow, ["/"]);
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;
    await Router.prefetch("/app-target");
    expect(Router.components["/app-target"]).toEqual({ __appRouter: true });
    expect(Router.components["/pretty"]).toBeUndefined();

    void Router.push("/app-target", "/pretty");
    await vi.waitFor(() => expect(fakeWindow.location.assign).toHaveBeenCalledWith("/pretty"));
  });

  it("does not replace an existing entry under the key", async () => {
    installFakeBrowserGlobals([
      { canPrefetchLoadingShell: false, patternParts: ["dashboard"], isDynamic: false },
    ]);
    const { getPagesRouterComponentsMap, markAppRouteDetectedOnPrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-detection.js");
    const loaded = { Component: "loaded" };
    getPagesRouterComponentsMap()["/dashboard"] = loaded;

    await markAppRouteDetectedOnPrefetch("/dashboard", "");

    expect(getPagesRouterComponentsMap()["/dashboard"]).toBe(loaded);
  });
});

// Ported from Next.js: test/e2e/app-dir/pages-prefetch-as-app-route/pages-prefetch-as-app-route.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/pages-prefetch-as-app-route/pages-prefetch-as-app-route.test.ts
// The client router filter holds the static prefix of every dynamic App
// route (packages/next/src/lib/create-client-router-filter.ts), so a Pages
// route at that prefix matches it too.
describe("Pages Router prefetch marker follows Next.js's client router filter", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  function installModalApp(): FakeWindow {
    const fakeWindow = installFakeBrowserGlobals([
      // app/modal/[id]/page.js
      { canPrefetchLoadingShell: false, patternParts: ["modal", ":id"], isDynamic: true },
    ]);
    const pagesWindow = fakeWindow as FakeWindow & Record<string, unknown>;
    pagesWindow.__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: [], isDynamic: false },
      { canPrefetchLoadingShell: false, patternParts: ["modal"], isDynamic: false },
    ];
    pagesWindow.__VINEXT_PAGE_LOADERS__ = {
      "/": () => Promise.resolve({}),
      "/modal": () => Promise.resolve({}),
    };
    pagesWindow.__VINEXT_PAGE_PATTERNS__ = ["/", "/modal"];
    pagesWindow.__VINEXT_PAGES_SSG_PATTERNS__ = [];
    pagesWindow.__VINEXT_PAGES_SSP_PATTERNS__ = ["/modal"];
    pagesWindow.__NEXT_DATA__ = { buildId: "test-build", page: "/", props: {}, query: {} };
    pagesWindow.__VINEXT_CLIENT_REWRITES__ = {
      afterFiles: [{ source: "/pretty", destination: "/modal" }],
      beforeFiles: [],
      fallback: [],
    };
    return fakeWindow;
  }

  it("marks a Pages route at the static prefix of a dynamic App route", async () => {
    installModalApp();
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;

    await Router.prefetch("/modal");

    expect(Router.components["/modal"]).toEqual({ __appRouter: true });
  });

  it("marks a Pages route at the static prefix of a dynamic route handler", async () => {
    const fakeWindow = installModalApp();
    const { hashRoutePatternParts } =
      await import("../packages/vinext/src/routing/hashed-route-patterns.js");
    // app/modal/[id]/route.ts only: no App pages
    fakeWindow.__VINEXT_LINK_PREFETCH_ROUTES__ = [];
    (fakeWindow as FakeWindow & Record<string, unknown>).__VINEXT_APP_ROUTE_HANDLERS__ = [
      {
        canPrefetchLoadingShell: false,
        patternParts: hashRoutePatternParts(["modal", ":id"]),
        isDynamic: true,
      },
    ];
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;

    await Router.prefetch("/modal");

    expect(Router.components["/modal"]).toEqual({ __appRouter: true });
  });

  it("marks a path whose locale-qualified form is a static App route", async () => {
    const fakeWindow = installModalApp();
    fakeWindow.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      // app/fr/dashboard/page.js
      { canPrefetchLoadingShell: false, patternParts: ["fr", "dashboard"], isDynamic: false },
    ];
    fakeWindow.__VINEXT_LOCALES__ = ["en", "fr"];
    fakeWindow.__VINEXT_DEFAULT_LOCALE__ = "en";
    (fakeWindow as FakeWindow & { __VINEXT_LOCALE__?: string }).__VINEXT_LOCALE__ = "en";
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;

    await Router.prefetch("/dashboard", "/dashboard", { locale: "fr" });

    // `_bfl` checks `addLocale(as, locale)` too.
    expect(Router.components["/fr/dashboard"]).toEqual({ __appRouter: true });
  });

  it("checks the `as` path with its locale prefix as it is, under a basePath", async () => {
    const fakeWindow = installModalApp();
    fakeWindow.__VINEXT_LINK_PREFETCH_ROUTES__ = [
      // app/fr/dashboard/[id]/page.js
      { canPrefetchLoadingShell: false, patternParts: ["fr", "dashboard", ":id"], isDynamic: true },
    ];
    fakeWindow.__VINEXT_LOCALES__ = ["en", "fr"];
    fakeWindow.__VINEXT_DEFAULT_LOCALE__ = "en";
    (fakeWindow as FakeWindow & { __VINEXT_LOCALE__?: string }).__VINEXT_LOCALE__ = "en";
    vi.stubEnv("__NEXT_ROUTER_BASEPATH", "/docs");
    try {
      const Router = (await import("../packages/vinext/src/shims/router.js")).default;

      await Router.prefetch("/fr/dashboard");

      // `_bfl` checks the raw `as` path `/fr/dashboard` first.
      expect(Router.components["/fr/dashboard"]).toEqual({ __appRouter: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("marks a Pages route at the static prefix of an intercepted route", async () => {
    const fakeWindow = installModalApp();
    // app/feed/@modal/(.)photo/[id]/page.js, with no app/feed/photo/[id] page
    fakeWindow.__VINEXT_LINK_PREFETCH_ROUTES__ = [];
    (
      fakeWindow as FakeWindow & Record<string, unknown>
    ).__VINEXT_CLIENT_ROUTER_FILTER_INTERCEPTS__ = ["/feed/photo"];
    fakeWindow.__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: ["feed", "photo"], isDynamic: false },
    ];
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;

    await Router.prefetch("/feed/photo");

    expect(Router.components["/feed/photo"]).toEqual({ __appRouter: true });
  });

  it("does not mark a same-origin URL outside the basePath", async () => {
    installModalApp();
    vi.stubEnv("__NEXT_ROUTER_BASEPATH", "/docs");
    try {
      const Router = (await import("../packages/vinext/src/shims/router.js")).default;

      await Router.prefetch("http://localhost/modal");

      // Next.js's `isLocalURL` requires the basePath.
      expect(Router.components["/modal"]).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("marks the `as` path when a config rewrite resolves it to a flagged route", async () => {
    installModalApp();
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;

    await Router.prefetch("/pretty");

    expect(Router.components["/pretty"]).toEqual({ __appRouter: true });
  });

  it("matches a config rewrite against `as` with the current locale", async () => {
    const fakeWindow = installModalApp();
    fakeWindow.__VINEXT_LOCALES__ = ["en", "fr"];
    fakeWindow.__VINEXT_DEFAULT_LOCALE__ = "en";
    (fakeWindow as FakeWindow & { __VINEXT_LOCALE__?: string }).__VINEXT_LOCALE__ = "fr";
    // `{ source: "/pretty", destination: "/modal" }` with i18n
    (fakeWindow as FakeWindow & Record<string, unknown>).__VINEXT_CLIENT_REWRITES__ = {
      afterFiles: [
        {
          source: "/:nextInternalLocale(en|fr)/pretty",
          destination: "/:nextInternalLocale/modal",
        },
      ],
      beforeFiles: [],
      fallback: [],
    };
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;

    await Router.prefetch("/pretty");

    // `prefetch()` rewrites `/fr/pretty` to `/fr/modal` and checks `/modal`.
    expect(Router.components["/fr/pretty"]).toEqual({ __appRouter: true });
  });

  it("does not mark the route of the current page", async () => {
    const fakeWindow = installModalApp();
    // loaded at /pretty through the rewrite: the route is /modal
    fakeWindow.location.pathname = "/pretty";
    fakeWindow.location.href = "http://localhost/pretty";
    (fakeWindow as FakeWindow & Record<string, unknown>).__NEXT_DATA__ = {
      buildId: "test-build",
      page: "/modal",
      props: {},
      query: {},
    };
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;

    await Router.prefetch("/modal");

    expect(Router.components["/modal"]).toBeUndefined();
  });

  it("does not mark a Pages route the router has navigated away from", async () => {
    const fakeWindow = installModalApp();
    const pagesWindow = fakeWindow as FakeWindow & Record<string, unknown>;
    pagesWindow.__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ = [
      ...(fakeWindow.__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ ?? []),
      { canPrefetchLoadingShell: false, patternParts: ["other"], isDynamic: false },
    ];
    (pagesWindow.__VINEXT_PAGE_LOADERS__ as Record<string, unknown>)["/other"] = () =>
      Promise.resolve({ default: () => null });
    pagesWindow.__VINEXT_PAGE_PATTERNS__ = ["/", "/modal", "/other"];
    fakeWindow.location.pathname = "/modal";
    fakeWindow.location.href = "http://localhost/modal";
    pagesWindow.__NEXT_DATA__ = { buildId: "test-build", page: "/modal", props: {}, query: {} };
    // The root never commits, so the router stays on the render step with
    // `/other` committed to `__NEXT_DATA__`.
    pagesWindow.__VINEXT_ROOT__ = { render: vi.fn() };
    fakeWindow.history.pushState = (_state: unknown, _title: string, url: string) => {
      fakeWindow.location.pathname = new URL(url, "http://localhost").pathname;
      fakeWindow.location.href = new URL(url, "http://localhost").href;
    };
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;

    void Router.push("/other");
    await vi.waitFor(() =>
      expect((pagesWindow.__NEXT_DATA__ as { page: string }).page).toBe("/other"),
    );
    await Router.prefetch("/modal");

    // Next.js keeps `/modal`'s route info in `components`, so the prefetch
    // leaves it alone.
    expect(Router.components["/modal"]).toBeUndefined();
  });

  it("does not mark a route that a config rewrite sends to an external URL", async () => {
    const fakeWindow = installModalApp();
    // `/modal -> https://example.com/modal`: the client sees only that the
    // server evaluates it.
    (fakeWindow as FakeWindow & Record<string, unknown>).__VINEXT_CLIENT_REWRITES__ = {
      afterFiles: [],
      beforeFiles: [{ source: "/modal", requiresServerEvaluation: true }],
      fallback: [],
    };
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;

    await Router.prefetch("/modal");

    // Next.js's `prefetch()` returns on the external destination before `_bfl`.
    expect(Router.components["/modal"]).toBeUndefined();
  });

  it("drops a marker that a prefetch writes while its route is loading", async () => {
    const fakeWindow = installModalApp();
    const pagesWindow = fakeWindow as FakeWindow & Record<string, unknown>;
    pagesWindow.__VINEXT_PAGES_SSP_PATTERNS__ = [];
    let loadModal!: (pageModule: unknown) => void;
    const modalModule = new Promise((resolve) => {
      loadModal = resolve;
    });
    (pagesWindow.__VINEXT_PAGE_LOADERS__ as Record<string, unknown>)["/modal"] = () => modalModule;
    pagesWindow.__VINEXT_ROOT__ = { render: vi.fn() };
    fakeWindow.history.pushState = (_state: unknown, _title: string, url: string) => {
      fakeWindow.location.pathname = new URL(url, "http://localhost").pathname;
      fakeWindow.location.href = new URL(url, "http://localhost").href;
    };
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;

    void Router.push("/modal");
    await Router.prefetch("/modal");
    expect(Router.components["/modal"]).toEqual({ __appRouter: true });
    loadModal({ default: () => null });
    await vi.waitFor(() =>
      expect((pagesWindow.__NEXT_DATA__ as { page: string }).page).toBe("/modal"),
    );

    // Next.js stores the loaded route info over the marker.
    expect(Router.components["/modal"]).toBeUndefined();
  });

  it("hard-navigates when the flagged `href` route is pushed with another `as`", async () => {
    const fakeWindow = installModalApp();
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;
    await Router.prefetch("/modal");

    void Router.push("/modal", "/pretty");
    await vi.waitFor(() => expect(fakeWindow.location.assign).toHaveBeenCalledWith("/pretty"));
  });

  it("keeps a masked navigation whose `as` rewrites to the flagged route client-side", async () => {
    const fakeWindow = installModalApp();
    const pagesWindow = fakeWindow as FakeWindow & Record<string, unknown>;
    pagesWindow.__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ = [
      ...(fakeWindow.__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ ?? []),
      { canPrefetchLoadingShell: false, patternParts: ["other"], isDynamic: false },
    ];
    (pagesWindow.__VINEXT_PAGE_LOADERS__ as Record<string, unknown>)["/other"] = () =>
      Promise.resolve({});
    pagesWindow.__VINEXT_PAGE_PATTERNS__ = ["/", "/modal", "/other"];
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;
    await Router.prefetch("/modal");
    expect(Router.components["/modal"]).toEqual({ __appRouter: true });

    // Next.js resolves rewrites only when `href` and `as` share a pathname, so
    // the `href` route `/other` decides: it is not flagged.
    void Router.push("/other", "/pretty");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fakeWindow.location.assign).not.toHaveBeenCalled();
  });

  it("keeps a dynamic `href` masked when `as` rewrites to the flagged route", async () => {
    const fakeWindow = installModalApp();
    const pagesWindow = fakeWindow as FakeWindow & Record<string, unknown>;
    pagesWindow.__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ = [
      ...(fakeWindow.__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ ?? []),
      { canPrefetchLoadingShell: false, patternParts: ["blog", ":slug"], isDynamic: true },
    ];
    (pagesWindow.__VINEXT_PAGE_LOADERS__ as Record<string, unknown>)["/blog/[slug]"] = () =>
      Promise.resolve({});
    pagesWindow.__VINEXT_PAGE_PATTERNS__ = ["/", "/modal", "/blog/[slug]"];
    pagesWindow.__VINEXT_CLIENT_REWRITES__ = {
      afterFiles: [{ source: "/blog/a", destination: "/modal" }],
      beforeFiles: [],
      fallback: [],
    };
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;
    await Router.prefetch("/modal");
    expect(Router.components["/modal"]).toEqual({ __appRouter: true });

    // `href` and `as` pathnames differ before interpolation, so Next.js
    // doesn't resolve rewrites.
    void Router.push("/blog/[slug]", "/blog/a");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fakeWindow.location.assign).not.toHaveBeenCalled();
  });

  it("hard-navigates when a config rewrite resolves the `as` to the flagged route", async () => {
    const fakeWindow = installModalApp();
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;
    await Router.prefetch("/modal");

    void Router.push("/pretty");
    await vi.waitFor(() => expect(fakeWindow.location.assign).toHaveBeenCalledWith("/pretty"));
  });
});

// Ported from Next.js: test/e2e/app-dir/pages-prefetch-as-app-route-i18n/pages-prefetch-as-app-route-i18n.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/pages-prefetch-as-app-route-i18n/pages-prefetch-as-app-route-i18n.test.ts
// With `experimental.clientRouterFilterRedirects`, the static filter also holds
// the static redirect sources (packages/next/src/lib/create-client-router-filter.ts).
describe("Pages Router prefetch marker covers client router filter redirects", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  function installI18nApp(
    appRoutes: Array<{
      canPrefetchLoadingShell: boolean;
      patternParts: string[];
      isDynamic: boolean;
    }>,
  ): FakeWindow {
    const fakeWindow = installFakeBrowserGlobals(appRoutes);
    const pagesWindow = fakeWindow as FakeWindow & Record<string, unknown>;
    pagesWindow.__VINEXT_PAGES_LINK_PREFETCH_ROUTES__ = [
      { canPrefetchLoadingShell: false, patternParts: [], isDynamic: false },
      { canPrefetchLoadingShell: false, patternParts: ["legacy"], isDynamic: false },
    ];
    pagesWindow.__VINEXT_PAGE_LOADERS__ = {
      "/": () => Promise.resolve({}),
      "/legacy": () => Promise.resolve({}),
    };
    pagesWindow.__VINEXT_PAGE_PATTERNS__ = ["/", "/legacy"];
    pagesWindow.__VINEXT_PAGES_SSG_PATTERNS__ = [];
    pagesWindow.__VINEXT_PAGES_SSP_PATTERNS__ = [];
    pagesWindow.__NEXT_DATA__ = { buildId: "test-build", page: "/", props: {}, query: {} };
    pagesWindow.__VINEXT_LOCALES__ = ["en", "fr"];
    pagesWindow.__VINEXT_DEFAULT_LOCALE__ = "en";
    pagesWindow.__VINEXT_LOCALE__ = "en";
    // French-only redirect `{ source: "/fr/legacy", locale: false }`
    pagesWindow.__VINEXT_CLIENT_ROUTER_FILTER_REDIRECTS__ = ["/fr/legacy"];
    return fakeWindow;
  }

  const dashboard = {
    canPrefetchLoadingShell: false,
    patternParts: ["dashboard"],
    isDynamic: false,
  };

  it("marks the locale-prefixed path a static redirect source matches", async () => {
    installI18nApp([dashboard]);
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;

    await Router.prefetch("/legacy", "/legacy", { locale: "fr" });
    expect(Router.components["/fr/legacy"]).toEqual({ __appRouter: true });

    // the English URL is not a redirect source
    await Router.prefetch("/legacy");
    expect(Router.components["/en/legacy"]).toBeUndefined();
    expect(Router.components["/legacy"]).toBeUndefined();
  });

  it("marks the locale-prefixed `<Link>` URL", async () => {
    installI18nApp([dashboard]);
    const { getPagesRouterComponentsMap, markAppRouteDetectedOnPrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-detection.js");

    await markAppRouteDetectedOnPrefetch("/fr/legacy", "", "fr");

    expect(getPagesRouterComponentsMap()["/fr/legacy"]).toEqual({ __appRouter: true });
  });

  it("marks redirect sources without App routes", async () => {
    installI18nApp([]);
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;

    await Router.prefetch("/legacy", "/legacy", { locale: "fr" });

    expect(Router.components["/fr/legacy"]).toEqual({ __appRouter: true });
  });

  it("keeps the English navigation client-side after the French prefetch", async () => {
    const fakeWindow = installI18nApp([dashboard]);
    const Router = (await import("../packages/vinext/src/shims/router.js")).default;
    await Router.prefetch("/legacy", "/legacy", { locale: "fr" });
    expect(Router.components["/fr/legacy"]).toEqual({ __appRouter: true });

    void Router.push("/legacy");
    expect(fakeWindow.location.assign).not.toHaveBeenCalled();
  });
});
