/**
 * Direct unit tests for the client-side `resolveHybridClientRouteOwner`.
 *
 * Mirrors the server-side `pagesRouteHasPriorityOverAppRoute` tests and
 * adds the manifest-mocking plumbing needed to drive the client resolver
 * with synthetic `__VINEXT_LINK_PREFETCH_ROUTES__` and
 * `__VINEXT_PAGES_LINK_PREFETCH_ROUTES__` arrays.
 *
 * The hard guarantee these tests assert: the client and the server reach
 * the same owner for the same (pages pattern, app pattern) pair. If a
 * test here ever diverges from `tests/hybrid-route-priority.test.ts`,
 * the hybrid invariant is broken and the next browser hard-navigation
 * will go to the wrong router.
 *
 * The trie matcher expects Next.js-segment-encoded patternParts: static
 * segments are plain strings, dynamic segments start with `:`, catch-alls
 * end with `+`, and optional catch-alls end with `*`. See
 * `routing/route-trie.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type {
  VinextLinkPrefetchRoute,
  VinextPagesLinkPrefetchRoute,
} from "../packages/vinext/src/client/vinext-next-data.js";
import {
  toClientRewrites,
  type ClientRewrites,
} from "../packages/vinext/src/client/client-rewrites.js";
import { hashRoutePatternParts } from "../packages/vinext/src/routing/hashed-route-patterns.js";
import {
  resolveHybridClientRewriteHref,
  resolveHybridClientRouteOwner,
} from "../packages/vinext/src/shims/internal/hybrid-client-route-owner.js";

const APP_BASE = "http://localhost/";

type WindowState = {
  app: VinextLinkPrefetchRoute[];
  handlers?: VinextLinkPrefetchRoute[];
  locales?: string[];
  pages: VinextPagesLinkPrefetchRoute[];
  rewrites?: ClientRewrites;
};

function installWindow({ app, handlers, locales, pages, rewrites }: WindowState): void {
  (globalThis as any).window = {
    location: { href: APP_BASE, origin: "http://localhost" },
    __VINEXT_APP_ROUTE_HANDLERS__: handlers,
    __VINEXT_LINK_PREFETCH_ROUTES__: app,
    __VINEXT_LOCALES__: locales,
    __VINEXT_PAGES_LINK_PREFETCH_ROUTES__: pages,
    __VINEXT_CLIENT_REWRITES__: rewrites,
  };
}

function uninstallWindow(): void {
  delete (globalThis as any).window;
}

let savedWindow: unknown;
beforeEach(() => {
  savedWindow = (globalThis as any).window;
});
afterEach(() => {
  if (savedWindow === undefined) {
    uninstallWindow();
  } else {
    (globalThis as any).window = savedWindow;
  }
});

const appRoute = (patternParts: string[], isDynamic = true): VinextLinkPrefetchRoute => ({
  canPrefetchLoadingShell: !isDynamic,
  isDynamic,
  patternParts,
});

const pagesRoute = (patternParts: string[], isDynamic = true): VinextPagesLinkPrefetchRoute => ({
  canPrefetchLoadingShell: false,
  isDynamic,
  patternParts,
});

const routeHandler = (patternParts: string[], isDynamic = true): VinextLinkPrefetchRoute => ({
  canPrefetchLoadingShell: false,
  documentOnly: true,
  isDynamic,
  patternParts: hashRoutePatternParts(patternParts),
});

describe("resolveHybridClientRouteOwner", () => {
  it("returns null when neither router has a matching manifest", () => {
    installWindow({ app: [], pages: [] });
    expect(resolveHybridClientRouteOwner("/missing", "")).toBeNull();
  });

  it("returns null when neither router matched the URL", () => {
    installWindow({
      app: [appRoute(["a"])],
      pages: [pagesRoute(["b"])],
    });
    expect(resolveHybridClientRouteOwner("/c", "")).toBeNull();
  });

  it("returns 'app' when only the App manifest matched", () => {
    installWindow({
      app: [appRoute(["a", ":slug"])],
      pages: [pagesRoute(["b"])],
    });
    expect(resolveHybridClientRouteOwner("/a/foobar", "")).toBe("app");
  });

  it("owns an unreserved escape as its canonical pathname", () => {
    // `/%61bout` is a request to `/about`, so the static App route owns it
    // rather than the dynamic Pages route.
    installWindow({
      app: [appRoute(["about"])],
      pages: [pagesRoute([":slug"])],
    });
    expect(resolveHybridClientRouteOwner("/about", "")).toBe("app");
    expect(resolveHybridClientRouteOwner("/%61bout", "")).toBe("app");
    expect(resolveHybridClientRouteOwner("/%61bout?q=1", "")).toBe("app");
  });

  it("applies a client rewrite to an unreserved escape of its source", () => {
    // The server matches config rewrites against the canonical pathname.
    installWindow({
      app: [appRoute(["app-destination"])],
      pages: [pagesRoute([":slug"])],
      rewrites: {
        afterFiles: [],
        beforeFiles: [{ source: "/source", destination: "/app-destination" }],
        fallback: [],
      },
    });
    expect(resolveHybridClientRouteOwner("/source", "")).toBe("app");
    expect(resolveHybridClientRouteOwner("/%73ource", "")).toBe("app");
  });

  it("returns 'pages' when only the Pages manifest matched", () => {
    installWindow({
      app: [appRoute(["a"])],
      pages: [pagesRoute(["b", ":slug"])],
    });
    expect(resolveHybridClientRouteOwner("/b/foobar", "")).toBe("pages");
  });

  it("returns document ownership for App route handlers and Pages API routes", () => {
    installWindow({
      app: [],
      handlers: [routeHandler(["app-api"], false)],
      pages: [pagesRoute([":slug"])],
    });

    expect(resolveHybridClientRouteOwner("/app-api", "")).toBe("document");
    expect(resolveHybridClientRouteOwner("/app-api/", "")).toBe("document");
    expect(resolveHybridClientRouteOwner("/api", "")).toBe("document");
    expect(resolveHybridClientRouteOwner("/api/test", "")).toBe("document");
    expect(resolveHybridClientRouteOwner("/other", "")).toBe("pages");
  });

  it("matches hashed route handler segments against the decoded URL", () => {
    installWindow({ app: [], handlers: [routeHandler(["café", ":id"])], pages: [] });

    expect(resolveHybridClientRouteOwner("/caf%C3%A9/1", "")).toBe("document");
    expect(resolveHybridClientRouteOwner("/cafe/1", "")).toBeNull();
  });

  it("lets a route handler beat a less specific route in either router", () => {
    installWindow({
      app: [appRoute(["docs", ":slug"]), appRoute(["blog", "intro"], false)],
      handlers: [routeHandler(["docs", "private"], false), routeHandler(["blog", ":slug"])],
      pages: [pagesRoute([":slug"])],
    });

    expect(resolveHybridClientRouteOwner("/docs/private", "")).toBe("document");
    expect(resolveHybridClientRouteOwner("/docs/intro", "")).toBe("app");
    expect(resolveHybridClientRouteOwner("/blog/intro", "")).toBe("app");
    expect(resolveHybridClientRouteOwner("/blog/rss", "")).toBe("document");
    expect(resolveHybridClientRouteOwner("/about", "")).toBe("pages");
  });

  it("keeps locale-prefixed App pages distinct from unprefixed Pages API routes", () => {
    // Next.js treats /fr/api/* as a localized page path, not a Pages API path:
    // test/e2e/i18n-api-support/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/i18n-api-support/index.test.ts
    installWindow({
      app: [appRoute([":locale", "api", "status"])],
      locales: ["en", "fr"],
      pages: [],
    });

    expect(resolveHybridClientRouteOwner("/fr/api/status", "")).toBe("app");
    expect(resolveHybridClientRouteOwner("/api/status", "")).toBe("document");
  });

  it("still locale-normalizes Pages page matching", () => {
    installWindow({
      app: [appRoute([":locale", "dashboard"])],
      locales: ["en", "fr"],
      pages: [pagesRoute(["about"], false)],
    });

    expect(resolveHybridClientRouteOwner("/fr/about", "")).toBe("pages");
  });

  it("applies document ownership only after choosing the most specific route", () => {
    installWindow({
      app: [appRoute(["api", "settings"], false), appRoute(["api", ":slug"])],
      handlers: [routeHandler(["api", "status"], false)],
      pages: [],
    });
    expect(resolveHybridClientRouteOwner("/api/settings", "")).toBe("app");
    expect(resolveHybridClientRouteOwner("/api/status", "")).toBe("document");
    // A Pages API route may outrank the dynamic App route.
    expect(resolveHybridClientRouteOwner("/api/other", "")).toBe("document");

    installWindow({
      app: [],
      handlers: [routeHandler(["docs", ":slug"])],
      pages: [pagesRoute(["docs", "settings"], false)],
    });
    expect(resolveHybridClientRouteOwner("/docs/settings", "")).toBe("pages");
  });

  it.each(["beforeFiles", "afterFiles", "fallback"] as const)(
    "resolves %s rewrites before choosing the route owner",
    (rewritePhase) => {
      installWindow({
        app: [appRoute(["app-destination"], false)],
        pages: [pagesRoute(["pages-destination"], false)],
        rewrites: {
          beforeFiles:
            rewritePhase === "beforeFiles"
              ? [{ source: "/source", destination: "/app-destination" }]
              : [],
          afterFiles:
            rewritePhase === "afterFiles"
              ? [{ source: "/source", destination: "/app-destination" }]
              : [],
          fallback:
            rewritePhase === "fallback"
              ? [{ source: "/source", destination: "/app-destination" }]
              : [],
        },
      });

      expect(resolveHybridClientRouteOwner("/source", "")).toBe("app");
    },
  );

  it("matches locale-aware rewrites against the raw App pathname", () => {
    installWindow({
      app: [appRoute([":locale", "app-destination"])],
      locales: ["en", "fr"],
      pages: [],
      rewrites: {
        afterFiles: [],
        beforeFiles: [
          {
            source: "/:nextInternalLocale(en|fr)/source",
            destination: "/:nextInternalLocale/app-destination",
          },
        ],
        fallback: [],
      },
    });

    expect(resolveHybridClientRouteOwner("/fr/source", "")).toBe("app");
  });

  it.each(["beforeFiles", "afterFiles", "fallback"] as const)(
    "returns the %s rewrite destination href",
    (rewritePhase) => {
      installWindow({
        app: [appRoute(["app-destination"], false)],
        pages: [],
        rewrites: {
          beforeFiles:
            rewritePhase === "beforeFiles"
              ? [{ source: "/source", destination: "/app-destination" }]
              : [],
          afterFiles:
            rewritePhase === "afterFiles"
              ? [{ source: "/source", destination: "/app-destination" }]
              : [],
          fallback:
            rewritePhase === "fallback"
              ? [{ source: "/source", destination: "/app-destination" }]
              : [],
        },
      });

      expect(resolveHybridClientRewriteHref("/source", "")).toBe("/app-destination");
    },
  );

  it.each(["beforeFiles", "afterFiles", "fallback"] as const)(
    "leaves %s rewrites of a Pages API URL that may be served to the document request",
    (rewritePhase) => {
      const rewrite = [{ source: "/api/test", destination: "/app-destination" }];
      installWindow({
        app: [appRoute(["app-destination"], false)],
        pages: [],
        rewrites: {
          beforeFiles: rewritePhase === "beforeFiles" ? rewrite : [],
          afterFiles: rewritePhase === "afterFiles" ? rewrite : [],
          fallback: rewritePhase === "fallback" ? rewrite : [],
        },
      });

      // Only beforeFiles rewrites run before Pages API routes on the server.
      const rewritesFirst = rewritePhase === "beforeFiles";
      expect(resolveHybridClientRouteOwner("/api/test", "")).toBe(
        rewritesFirst ? "app" : "document",
      );
      expect(resolveHybridClientRewriteHref("/api/test", "")).toBe(
        rewritesFirst ? "/app-destination" : null,
      );
    },
  );

  it.each(["afterFiles", "fallback"] as const)(
    "stops %s rewrite chains at a Pages API URL that may be served",
    (rewritePhase) => {
      const rewrite = [
        { source: "/source", destination: "/api/test" },
        { source: "/api/test", destination: "/app-destination" },
      ];
      installWindow({
        app: [appRoute(["app-destination"], false)],
        pages: [],
        rewrites: {
          beforeFiles: [],
          afterFiles: rewritePhase === "afterFiles" ? rewrite : [],
          fallback: rewritePhase === "fallback" ? rewrite : [],
        },
      });

      expect(resolveHybridClientRouteOwner("/source", "")).toBe("document");
      expect(resolveHybridClientRewriteHref("/source", "")).toBe("/api/test");
    },
  );

  it("evaluates conditional client rewrites against browser-visible context", () => {
    installWindow({
      app: [appRoute(["app-destination"], false)],
      pages: [],
      rewrites: {
        afterFiles: [],
        beforeFiles: [
          {
            source: "/source",
            destination: "/app-destination",
            has: [{ type: "query", key: "preview", value: "1" }],
          },
        ],
        fallback: [],
      },
    });

    expect(resolveHybridClientRouteOwner("/source", "")).toBeNull();
    expect(resolveHybridClientRouteOwner("/source?preview=1", "")).toBe("app");
  });

  it("hands rewrites with browser-invisible conditions back to the document request", () => {
    installWindow({
      app: [appRoute(["app-destination"], false)],
      pages: [],
      rewrites: toClientRewrites({
        afterFiles: [],
        beforeFiles: [
          {
            source: "/cookie-source",
            destination: "/app-destination",
            has: [{ type: "cookie", key: "internal-access", value: "cookie-secret" }],
          },
          {
            source: "/header-source",
            destination: "/app-destination",
            has: [{ type: "header", key: "x-origin-auth", value: "header-secret" }],
          },
        ],
        fallback: [],
      }),
    });

    expect(resolveHybridClientRewriteHref("/cookie-source", "")).toBeNull();
    expect(resolveHybridClientRouteOwner("/cookie-source", "")).toBe("document");
    expect(resolveHybridClientRewriteHref("/header-source", "")).toBeNull();
    expect(resolveHybridClientRouteOwner("/header-source", "")).toBe("document");
  });

  it("uses browser-authoritative conditions as a server handoff prefilter", () => {
    installWindow({
      app: [appRoute(["app-destination"], false)],
      pages: [],
      rewrites: toClientRewrites({
        afterFiles: [],
        beforeFiles: [
          {
            source: "/source",
            destination: "/app-destination",
            has: [
              { type: "query", key: "preview", value: "1" },
              { type: "cookie", key: "internal-access", value: "cookie-secret" },
            ],
          },
        ],
        fallback: [],
      }),
    });

    expect(resolveHybridClientRouteOwner("/source", "")).toBeNull();
    expect(resolveHybridClientRouteOwner("/source?preview=1", "")).toBe("document");
  });

  it("applies every beforeFiles rewrite before choosing ownership", () => {
    installWindow({
      app: [],
      pages: [pagesRoute(["pages-destination"], false)],
      rewrites: {
        afterFiles: [],
        beforeFiles: [
          { source: "/source", destination: "/intermediate?first=1" },
          { source: "/intermediate", destination: "/pages-destination?second=2" },
        ],
        fallback: [],
      },
    });

    expect(resolveHybridClientRouteOwner("/source?original=1", "")).toBe("pages");
  });

  it.each(["afterFiles", "fallback"] as const)(
    "continues through unmatched %s rewrite destinations",
    (rewritePhase) => {
      installWindow({
        app: [appRoute(["app-destination"], false)],
        pages: [],
        rewrites: {
          afterFiles:
            rewritePhase === "afterFiles"
              ? [
                  { source: "/source", destination: "/intermediate" },
                  { source: "/intermediate", destination: "/app-destination" },
                ]
              : [],
          beforeFiles: [],
          fallback:
            rewritePhase === "fallback"
              ? [
                  { source: "/source", destination: "/intermediate" },
                  { source: "/intermediate", destination: "/app-destination" },
                ]
              : [],
        },
      });

      expect(resolveHybridClientRouteOwner("/source", "")).toBe("app");
    },
  );

  it("lets a more specific Pages dynamic route beat an App root catch-all", () => {
    // Mirrors the server test of the same name. /pages-dir/:dynamic
    // (score 51) beats /:path+ (score 1000).
    installWindow({
      app: [appRoute([":path+"])],
      pages: [pagesRoute(["pages-dir", ":dynamic"])],
    });
    expect(resolveHybridClientRouteOwner("/pages-dir/foobar", "")).toBe("pages");
  });

  it("lets an App static route own the request when Pages only has a catch-all", () => {
    installWindow({
      app: [appRoute(["dashboard"], false)],
      pages: [pagesRoute([":path+"])],
    });
    expect(resolveHybridClientRouteOwner("/dashboard", "")).toBe("app");
  });

  it("lets a static Pages route win over a dynamic App catch-all", () => {
    // E.g. Pages has a literal `/about` page, App only has a catch-all.
    // The literal Pages hit must own the request even though the App
    // catch-all matches the same URL.
    installWindow({
      app: [appRoute([":path+"])],
      pages: [pagesRoute(["about"], false)],
    });
    expect(resolveHybridClientRouteOwner("/about", "")).toBe("pages");
  });

  it("rejects an identical static App and Pages route", () => {
    installWindow({
      app: [appRoute([], false)],
      pages: [pagesRoute([], false)],
    });
    expect(() => resolveHybridClientRouteOwner("/", "")).toThrow("Conflicting app and page routes");
  });

  it("retains Pages provider order after merged route validation", () => {
    installWindow({
      app: [appRoute([":slug"])],
      pages: [pagesRoute([":id"])],
    });
    expect(resolveHybridClientRouteOwner("/anything", "")).toBe("pages");
  });

  it("lets a static-prefix Pages catch-all beat a bare App catch-all", () => {
    // `/_sites/:slug*` (score 1951 with the static-prefix reduction)
    // must beat `/:slug*` (score 2000). The previous hand-copied
    // comparator missed the static-prefix reduction and returned 'app'
    // for this case, splitting client / server ownership.
    installWindow({
      app: [appRoute([":slug*"])],
      pages: [pagesRoute(["_sites", ":slug*"])],
    });
    expect(resolveHybridClientRouteOwner("/_sites/anything/here", "")).toBe("pages");
  });

  it("lets a static-prefix Pages dynamic beat a bare App dynamic", () => {
    installWindow({
      app: [appRoute([":subdomain"])],
      pages: [pagesRoute(["_sites", ":subdomain"])],
    });
    expect(resolveHybridClientRouteOwner("/_sites/foo", "")).toBe("pages");
  });

  it("prioritizes an earlier static App segment over a later static Pages segment", () => {
    installWindow({
      app: [appRoute(["account", ":tab"])],
      pages: [pagesRoute([":section", "details"])],
    });
    expect(resolveHybridClientRouteOwner("/account/details", "")).toBe("app");
  });

  it("keeps an exact App dynamic route ahead of a Pages optional catch-all", () => {
    installWindow({
      app: [appRoute([":section"])],
      pages: [pagesRoute([":section", ":rest*"])],
    });
    expect(resolveHybridClientRouteOwner("/foo", "")).toBe("app");
  });

  it("ignores the basePath prefix when matching", () => {
    installWindow({
      app: [appRoute(["a"])],
      pages: [pagesRoute(["pages-dir", ":dynamic"])],
    });
    // The client strips the basePath before consulting the manifest,
    // matching the server's normalisation.
    expect(resolveHybridClientRouteOwner("/base/pages-dir/foobar", "/base")).toBe("pages");
    expect(resolveHybridClientRouteOwner("/base/a", "/base")).toBe("app");
  });
});

describe("client rewrite request context", () => {
  let savedDocument: unknown;
  let savedHeaders: typeof Headers;
  let savedURL: typeof URL;
  let cookieReads = 0;
  let headersConstructed = 0;
  let urlsConstructed = 0;

  beforeEach(() => {
    savedDocument = (globalThis as any).document;
    savedHeaders = globalThis.Headers;
    savedURL = globalThis.URL;
    const RealURL = globalThis.URL;
    (globalThis as any).URL = class extends RealURL {
      constructor(url: string | URL, base?: string | URL) {
        super(url, base);
        urlsConstructed++;
      }
    };
    const RealHeaders = globalThis.Headers;
    (globalThis as any).Headers = class extends RealHeaders {
      constructor(init?: HeadersInit) {
        super(init);
        headersConstructed++;
      }
    };
    (globalThis as any).document = {
      get cookie() {
        cookieReads++;
        return "a=1; session=" + "x".repeat(2048);
      },
    };
  });

  afterEach(() => {
    (globalThis as any).document = savedDocument;
    (globalThis as any).Headers = savedHeaders;
    (globalThis as any).URL = savedURL;
  });

  // None of these can match the hrefs below.
  const unmatchedRewrites = (count: number, phase: string) =>
    Array.from({ length: count }, (_, i) => ({
      source: i % 5 === 0 ? `/${phase}/page-${i}/:slug` : `/${phase}/page-${i}`,
      destination: `/internal/${i}`,
    }));

  function countContextWork(ruleCount: number, resolve: () => void) {
    installWindow({
      app: [appRoute([":slug"])],
      pages: [],
      rewrites: toClientRewrites({
        beforeFiles: unmatchedRewrites(ruleCount, "before"),
        afterFiles: unmatchedRewrites(ruleCount, "after"),
        fallback: unmatchedRewrites(ruleCount, "fallback"),
      }),
    });
    cookieReads = 0;
    headersConstructed = 0;
    urlsConstructed = 0;
    resolve();
    return { cookieReads, headersConstructed, urlsConstructed };
  }

  it("does not rebuild the request context per rule for an unmatched href", () => {
    const work = [10, 400].map((ruleCount) =>
      countContextWork(ruleCount, () => {
        // `/item-1` matches the dynamic App route, so afterFiles run too, and
        // `/a/b` matches no route, so every phase runs.
        expect(resolveHybridClientRewriteHref("/item-1", "")).toBeNull();
        expect(resolveHybridClientRewriteHref("/a/b", "")).toBeNull();
        expect(resolveHybridClientRouteOwner("/item-1", "")).toBe("app");
        expect(resolveHybridClientRouteOwner("/a/b", "")).toBeNull();
      }),
    );
    for (const { cookieReads, headersConstructed } of work) {
      expect({ cookieReads, headersConstructed }).toEqual({
        cookieReads: 0,
        headersConstructed: 0,
      });
    }
    // The URL context is built per href, so 40x the rules parse no more URLs.
    expect(work[1]!.urlsConstructed).toBe(work[0]!.urlsConstructed);
  });

  it("resolves a malformed href to no rewrite instead of throwing", () => {
    installWindow({
      app: [appRoute([":slug"])],
      pages: [],
      rewrites: toClientRewrites({
        beforeFiles: [{ source: "/:path*", destination: "/internal/:path*" }],
        afterFiles: [],
        fallback: [],
      }),
    });

    expect(() => new savedURL("http://[", APP_BASE)).toThrow();
    expect(resolveHybridClientRewriteHref("http://[", "")).toBeNull();
    expect(resolveHybridClientRouteOwner("http://[", "")).toBeNull();
  });

  it("evaluates conditions against the href each earlier rewrite produced", () => {
    installWindow({
      app: [appRoute(["app-destination"], false)],
      pages: [],
      rewrites: {
        beforeFiles: [
          { source: "/source", destination: "/intermediate?step=1" },
          {
            source: "/intermediate",
            destination: "/app-destination",
            has: [{ type: "query", key: "step", value: "1" }],
          },
        ],
        afterFiles: [],
        fallback: [],
      },
    });

    expect(resolveHybridClientRewriteHref("/source", "")).toBe("/app-destination?step=1");
    expect(resolveHybridClientRewriteHref("/intermediate", "")).toBeNull();
  });
});
