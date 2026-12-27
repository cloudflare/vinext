/**
 * Pages Router development HMR data refresh during navigation.
 *
 * Ported from Next.js:
 * test/development/hmr-data-change-during-navigation/hmr-data-change-during-navigation.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/development/hmr-data-change-during-navigation/hmr-data-change-during-navigation.test.ts
 */
import { describe, it, expect, afterEach, vi } from "vite-plus/test";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PAGES_SERVER_ONLY_CHANGES_EVENT } from "../packages/vinext/src/client/pages-dev-hmr.js";
import { startFixtureServer } from "./helpers.js";

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeHot() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const disposeCallbacks: Array<(data: Record<string, unknown>) => void> = [];
  const data: Record<string, unknown> = {};
  return {
    data,
    on(event: string, cb: (...args: unknown[]) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(cb);
    },
    off(event: string, cb: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(cb);
    },
    dispose(cb: (d: Record<string, unknown>) => void) {
      disposeCallbacks.push(cb);
    },
    emit(event: string, payload: unknown) {
      const snapshot = Array.from(listeners.get(event) ?? []);
      for (const cb of snapshot) {
        cb(payload);
      }
    },
    runDispose() {
      for (const cb of disposeCallbacks) cb(data);
    },
  };
}

function createPagesNavHarness() {
  const renderedProps: Array<{ page: string; pageProps: Record<string, unknown> }> = [];
  const hardNavigations: string[] = [];
  let currentHref = "http://localhost/";
  const syncLocation = (rawUrl: string) => {
    const next = new URL(rawUrl, currentHref);
    currentHref = next.href;
    win.location.pathname = next.pathname;
    win.location.search = next.search;
    win.location.hash = next.hash;
    win.location.href = next.href;
  };
  const makePageComponent = (page: string) => {
    function Page(props: Record<string, unknown>) {
      return { page, props };
    }
    return Page;
  };

  const render = vi.fn((element: any) => {
    // Unwrap CommitBoundary -> Provider -> PageComponent
    const inner = element?.props?.children?.props?.children;
    if (inner && typeof inner === "object" && "props" in inner) {
      renderedProps.push({
        page: win.__NEXT_DATA__.page,
        pageProps: inner.props as Record<string, unknown>,
      });
    }
    element?.props?.onCommit?.();
  });

  const locationObj: any = {
    pathname: "/",
    search: "",
    hash: "",
    origin: "http://localhost",
    hostname: "localhost",
    reload: vi.fn(),
    assign: vi.fn((url: string) => {
      hardNavigations.push(url);
    }),
    replace: vi.fn((url: string) => {
      hardNavigations.push(url);
    }),
  };
  Object.defineProperty(locationObj, "href", {
    enumerable: true,
    configurable: true,
    get() {
      return currentHref;
    },
    set(value: string) {
      hardNavigations.push(String(value));
    },
  });

  const win: any = {
    location: locationObj,
    history: {
      state: null,
      pushState: vi.fn((state: unknown, _title: string, url: string) => {
        win.history.state = state;
        syncLocation(url);
      }),
      replaceState: vi.fn((state: unknown, _title: string, url: string) => {
        win.history.state = state;
        syncLocation(url);
      }),
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    scrollTo: vi.fn(),
    scrollX: 0,
    scrollY: 0,
    __VINEXT_ROOT__: { render },
    __VINEXT_PAGE_LOADERS__: {
      "/": async () => ({ default: makePageComponent("/") }),
      "/p": async () => ({ default: makePageComponent("/p") }),
      "/b": async () => ({ default: makePageComponent("/b") }),
    },
    __VINEXT_PAGE_PATTERNS__: ["/", "/p", "/b"],
    __VINEXT_PAGES_SSG_PATTERNS__: [],
    __VINEXT_PAGES_SSP_PATTERNS__: ["/", "/p", "/b"],
    __NEXT_DATA__: {
      page: "/",
      query: {},
      buildId: "development",
      props: { pageProps: { data: "a one" } },
      gssp: true,
      isFallback: false,
    },
    __NEXT_HYDRATED: true,
  };

  return { win, render, renderedProps, hardNavigations };
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function jsonDataResponse(data: string): Response {
  return new Response(JSON.stringify({ pageProps: { data }, __N_SSP: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Pages Router dev HMR data refresh during navigation", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
    globalThis.fetch = originalFetch;
    vi.resetModules();
  });

  async function setupClientHarness() {
    vi.resetModules();
    const harness = createPagesNavHarness();
    (globalThis as { window?: unknown }).window = harness.win;
    const routerMod = await import("../packages/vinext/src/shims/router.js");
    const hmrMod = await import("../packages/vinext/src/client/pages-dev-hmr.js");
    const hot = createFakeHot();
    const markHydrated = hmrMod.installPagesDevHmr(hot);
    return { ...harness, Router: routerMod.default, hot, markHydrated };
  }

  it("refreshes a destination page's data when it changes while navigating to it", async () => {
    const { Router, hot, markHydrated, renderedProps } = await setupClientHarness();
    markHydrated();

    const firstP = createDeferred<Response>();
    let pCalls = 0;
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      const target = requestUrl(url);
      if (target.includes("/_next/data/development/p.json")) {
        pCalls += 1;
        if (pCalls === 1) return firstP.promise;
        return Promise.resolve(jsonDataResponse("p two"));
      }
      throw new Error(`Unexpected fetch: ${target}`);
    }) as typeof fetch;

    const nav = Router.push("/p");
    await vi.waitFor(() => expect(pCalls).toBe(1));

    // Server-side data for /p changes while the navigation is still in flight.
    hot.emit(PAGES_SERVER_ONLY_CHANGES_EVENT, { pages: ["/p"] });
    expect(pCalls).toBe(1);

    // Pre-change response arrives; after navigation settles, /p refreshes.
    firstP.resolve(jsonDataResponse("p one"));
    await nav;

    await vi.waitFor(() => {
      expect(pCalls).toBe(2);
      expect(renderedProps.at(-1)).toEqual({ page: "/p", pageProps: { data: "p two" } });
    });
  });

  it("refreshes the current page's data when a change arrives during a canceled navigation", async () => {
    const { Router, hot, markHydrated, renderedProps, win } = await setupClientHarness();
    markHydrated();

    const firstB = createDeferred<Response>();
    let indexCalls = 0;
    let bCalls = 0;
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      const target = requestUrl(url);
      if (target.includes("/_next/data/development/b.json")) {
        bCalls += 1;
        return firstB.promise;
      }
      if (target.includes("/_next/data/development/index.json")) {
        indexCalls += 1;
        return Promise.resolve(jsonDataResponse("a two"));
      }
      throw new Error(`Unexpected fetch: ${target}`);
    }) as typeof fetch;

    const pendingToB = Router.push("/b");
    await vi.waitFor(() => expect(bCalls).toBe(1));

    hot.emit(PAGES_SERVER_ONLY_CHANGES_EVENT, { pages: ["/"] });
    expect(indexCalls).toBe(0);

    // Cancel /b with a replacement navigation that aborts inside routeChangeStart.
    const abort = (url: unknown) => {
      if (url === "/b?aborted=1") {
        Router.events.off("routeChangeStart", abort);
        throw new Error("Abort navigation");
      }
    };
    Router.events.on("routeChangeStart", abort);
    await expect(Router.push("/b?aborted=1")).rejects.toThrow("Abort navigation");

    await vi.waitFor(() => {
      expect(indexCalls).toBe(1);
      expect(renderedProps.at(-1)).toEqual({ page: "/", pageProps: { data: "a two" } });
    });
    expect(win.location.reload).not.toHaveBeenCalled();

    firstB.resolve(jsonDataResponse("b"));
    await pendingToB;
  });

  it("does not lose recovery across a second canceled navigation", async () => {
    const { Router, hot, markHydrated, renderedProps } = await setupClientHarness();
    markHydrated();

    const firstB = createDeferred<Response>();
    const secondB = createDeferred<Response>();
    let indexCalls = 0;
    let bCalls = 0;
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      const target = requestUrl(url);
      if (target.includes("/_next/data/development/b.json")) {
        bCalls += 1;
        return bCalls === 1 ? firstB.promise : secondB.promise;
      }
      if (target.includes("/_next/data/development/index.json")) {
        indexCalls += 1;
        return Promise.resolve(jsonDataResponse("a two"));
      }
      throw new Error(`Unexpected fetch: ${target}`);
    }) as typeof fetch;

    const nav1 = Router.push("/b?first=1");
    await vi.waitFor(() => expect(bCalls).toBe(1));

    hot.emit(PAGES_SERVER_ONLY_CHANGES_EVENT, { pages: ["/"] });

    // Second navigation cancels the first, then is itself canceled by a third aborting nav.
    const nav2 = Router.push("/b?second=1");
    await vi.waitFor(() => expect(bCalls).toBe(2));

    const abort = (url: unknown) => {
      if (url === "/b?aborted=1") {
        Router.events.off("routeChangeStart", abort);
        throw new Error("Abort navigation");
      }
    };
    Router.events.on("routeChangeStart", abort);
    await expect(Router.push("/b?aborted=1")).rejects.toThrow("Abort navigation");

    await vi.waitFor(() => {
      expect(indexCalls).toBe(1);
      expect(renderedProps.at(-1)).toEqual({ page: "/", pageProps: { data: "a two" } });
    });

    firstB.resolve(jsonDataResponse("b"));
    secondB.resolve(jsonDataResponse("b"));
    await Promise.all([nav1, nav2]);
  });

  it("refreshes the current page's data after a same-route shallow navigation cancels a pending navigation", async () => {
    const { Router, hot, markHydrated, renderedProps, win } = await setupClientHarness();
    markHydrated();

    const firstB = createDeferred<Response>();
    const indexUrls: string[] = [];
    let bCalls = 0;
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      const target = requestUrl(url);
      if (target.includes("/_next/data/development/b.json")) {
        bCalls += 1;
        return firstB.promise;
      }
      if (target.includes("/_next/data/development/index.json")) {
        indexUrls.push(target);
        return Promise.resolve(jsonDataResponse("a two"));
      }
      throw new Error(`Unexpected fetch: ${target}`);
    }) as typeof fetch;

    const pendingToB = Router.push("/b");
    await vi.waitFor(() => expect(bCalls).toBe(1));

    hot.emit(PAGES_SERVER_ONLY_CHANGES_EVENT, { pages: ["/"] });
    expect(indexUrls).toEqual([]);

    await Router.replace("/?tab=1", undefined, { shallow: true });

    await vi.waitFor(() => {
      expect(indexUrls).toEqual(["/_next/data/development/index.json?tab=1"]);
      expect(renderedProps.at(-1)).toEqual({ page: "/", pageProps: { data: "a two" } });
    });
    expect(win.location.search).toBe("?tab=1");
    expect(win.location.reload).not.toHaveBeenCalled();

    firstB.resolve(jsonDataResponse("b"));
    await pendingToB;
  });

  it("does not trigger a spurious refresh on a cross-route shallow navigation", async () => {
    const { Router, hot, markHydrated, renderedProps } = await setupClientHarness();
    markHydrated();

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    let pCalls = 0;
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      const target = requestUrl(url);
      if (target.includes("/_next/data/development/p.json")) {
        pCalls += 1;
        return Promise.resolve(jsonDataResponse("p two"));
      }
      throw new Error(`Unexpected fetch: ${target}`);
    }) as typeof fetch;

    hot.emit(PAGES_SERVER_ONLY_CHANGES_EVENT, { pages: ["/p"] });

    // Cross-route `{ shallow: true }` ignores shallow and fetches fresh `/p` data.
    await Router.push("/p", undefined, { shallow: true });
    await Promise.resolve();
    await Promise.resolve();

    expect(pCalls).toBe(1);
    expect(renderedProps.at(-1)).toEqual({ page: "/p", pageProps: { data: "p two" } });
    expect(
      logSpy.mock.calls.filter(([msg]) => String(msg).includes("Refreshing page data")),
    ).toEqual([]);
  });

  it("still refreshes data after a never-settling API hard navigation and during a non-unloading hard navigation", async () => {
    const { Router, hot, markHydrated, renderedProps, hardNavigations } =
      await setupClientHarness();
    markHydrated();

    const noContent = createDeferred<Response>();
    let indexCalls = 0;
    let noContentCalls = 0;
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      const target = requestUrl(url);
      if (target.endsWith("/no-content")) {
        noContentCalls += 1;
        return noContent.promise;
      }
      if (target.includes("/_next/data/development/index.json")) {
        indexCalls += 1;
        return Promise.resolve(jsonDataResponse(indexCalls === 1 ? "a two" : "a three"));
      }
      throw new Error(`Unexpected fetch: ${target}`);
    }) as typeof fetch;

    // Navigating to an API route triggers a hard navigation whose promise never
    // settles; untracking it keeps subsequent HMR data refreshes working.
    void Router.push("/api/no-content");
    expect(hardNavigations).toContain("/api/no-content");

    hot.emit(PAGES_SERVER_ONLY_CHANGES_EVENT, { pages: ["/"] });
    await vi.waitFor(() => {
      expect(indexCalls).toBe(1);
      expect(renderedProps.at(-1)).toEqual({ page: "/", pageProps: { data: "a two" } });
    });

    // A non-API unmapped route fetches HTML before scheduling a hard navigation;
    // a change arriving while it is in flight must defer until hard navigation
    // untracks and then refresh the current page.
    const hardNav = Router.push("/no-content");
    await vi.waitFor(() => expect(noContentCalls).toBe(1));

    hot.emit(PAGES_SERVER_ONLY_CHANGES_EVENT, { pages: ["/"] });
    expect(indexCalls).toBe(1);

    noContent.resolve(new Response(null, { status: 204 }));
    await expect(hardNav).resolves.toBe(false);
    expect(hardNavigations).toContain("/no-content");

    await vi.waitFor(() => {
      expect(indexCalls).toBe(2);
      expect(renderedProps.at(-1)).toEqual({ page: "/", pageProps: { data: "a three" } });
    });
  });

  it("fetches fresh data when re-navigating to a page after a server-side change", async () => {
    const { Router, hot, markHydrated, renderedProps } = await setupClientHarness();
    markHydrated();

    const firstP = createDeferred<Response>();
    let pCalls = 0;
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      const target = requestUrl(url);
      if (target.includes("/_next/data/development/p.json")) {
        pCalls += 1;
        if (pCalls === 1) return firstP.promise;
        return Promise.resolve(jsonDataResponse("p two"));
      }
      throw new Error(`Unexpected fetch: ${target}`);
    }) as typeof fetch;

    const nav1 = Router.push("/p");
    await vi.waitFor(() => expect(pCalls).toBe(1));

    hot.emit(PAGES_SERVER_ONLY_CHANGES_EVENT, { pages: ["/p"] });

    // Re-navigate to /p while the first pre-edit fetch is still open.
    const nav2 = Router.push("/p");
    await nav2;

    expect(pCalls).toBe(2);
    expect(renderedProps.at(-1)).toEqual({ page: "/p", pageProps: { data: "p two" } });

    firstP.resolve(jsonDataResponse("p one"));
    await nav1;
    // Must not schedule a redundant refresh because nav2 already fetched post-change data.
    expect(pCalls).toBe(2);
  });

  it("coalesces server-only changes received before hydration commits", async () => {
    const { hot, markHydrated, renderedProps } = await setupClientHarness();

    let indexCalls = 0;
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      const target = requestUrl(url);
      if (target.includes("/_next/data/development/index.json")) {
        indexCalls += 1;
        return Promise.resolve(jsonDataResponse("a hydrated"));
      }
      throw new Error(`Unexpected fetch: ${target}`);
    }) as typeof fetch;

    hot.emit(PAGES_SERVER_ONLY_CHANGES_EVENT, { pages: ["/"] });
    hot.emit(PAGES_SERVER_ONLY_CHANGES_EVENT, { pages: ["/", "/p"] });
    expect(indexCalls).toBe(0);

    markHydrated();
    await vi.waitFor(() => {
      expect(indexCalls).toBe(1);
      expect(renderedProps.at(-1)).toEqual({ page: "/", pageProps: { data: "a hydrated" } });
    });
  });
});

describe("vinext:pages-router SSR hotUpdate server-only change notices", () => {
  it("announces server-only dependency edits for getServerSideProps/getStaticProps pages and clears SSR cache", async () => {
    const tmpRoot = await fsp.realpath(
      await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-server-hmr-")),
    );
    const pDataFile = path.join(tmpRoot, "lib", "p-data.ts");
    const staticDataFile = path.join(tmpRoot, "lib", "static-data.ts");
    const plainPageFile = path.join(tmpRoot, "pages", "plain.tsx");
    try {
      await fsp.symlink(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(tmpRoot, "node_modules"),
        "junction",
      );
      await fsp.mkdir(path.join(tmpRoot, "lib"), { recursive: true });
      await fsp.mkdir(path.join(tmpRoot, "pages"), { recursive: true });
      await fsp.writeFile(pDataFile, 'export const data = "p one";\n');
      await fsp.writeFile(staticDataFile, 'export const data = "s one";\n');
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "p.tsx"),
        [
          'import { data } from "../lib/p-data";',
          "export function getServerSideProps() { return { props: { data } }; }",
          "export default function P({ data }: { data: string }) { return <p>{data}</p>; }",
        ].join("\n"),
      );
      await fsp.writeFile(
        path.join(tmpRoot, "pages", "static.tsx"),
        [
          'import { data } from "../lib/static-data";',
          "export function getStaticProps() { return { props: { data } }; }",
          "export default function S({ data }: { data: string }) { return <p>{data}</p>; }",
        ].join("\n"),
      );
      await fsp.writeFile(
        plainPageFile,
        "export default function Plain() { return <p>plain</p>; }\n",
      );

      const { server, baseUrl } = await startFixtureServer(tmpRoot);
      const wsSend = vi.spyOn(server.ws, "send");
      try {
        // Render pages first so SSR module graph tracks their server-only dependencies.
        const pHtml = await fetch(`${baseUrl}/p`).then((r) => r.text());
        expect(pHtml).toContain("p one");
        const buildId = JSON.parse(
          pHtml.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1] ?? "{}",
        ).buildId as string;
        expect(buildId).toBeTruthy();
        expect(await fetch(`${baseUrl}/static`).then((r) => r.text())).toContain("s one");
        expect(await fetch(`${baseUrl}/plain`).then((r) => r.text())).toContain("plain");

        const pagesPlugin = server.config.plugins.find(
          (plugin): plugin is any => plugin.name === "vinext:pages-router",
        );
        expect(pagesPlugin).toBeDefined();
        const hotUpdate = pagesPlugin.hotUpdate;

        // Edit server-only dependency for /p and run SSR hotUpdate.
        await fsp.writeFile(pDataFile, 'export const data = "p two";\n');
        const pDataModules = [
          ...(server.environments.ssr.moduleGraph.getModulesByFile(pDataFile) ?? []),
        ];
        expect(pDataModules.length).toBeGreaterThan(0);

        await hotUpdate.handler.call(
          { environment: server.environments.ssr },
          {
            type: "update",
            file: pDataFile,
            timestamp: Date.now(),
            modules: pDataModules,
            read: () => fsp.readFile(pDataFile, "utf8"),
            server,
          },
        );

        expect(wsSend).toHaveBeenCalledWith({
          type: "custom",
          event: PAGES_SERVER_ONLY_CHANGES_EVENT,
          data: { pages: ["/p"] },
        });

        // Immediate `/_next/data` request must reflect the updated server-only module.
        const freshData = await fetch(`${baseUrl}/_next/data/${buildId}/p.json`).then((r) =>
          r.json(),
        );
        expect(freshData).toMatchObject({ pageProps: { data: "p two" } });

        // Edit server-only dependency for getStaticProps page /static.
        wsSend.mockClear();
        await fsp.writeFile(staticDataFile, 'export const data = "s two";\n');
        const staticDataModules = [
          ...(server.environments.ssr.moduleGraph.getModulesByFile(staticDataFile) ?? []),
        ];
        await hotUpdate.handler.call(
          { environment: server.environments.ssr },
          {
            type: "update",
            file: staticDataFile,
            timestamp: Date.now(),
            modules: staticDataModules,
            read: () => fsp.readFile(staticDataFile, "utf8"),
            server,
          },
        );
        expect(wsSend).toHaveBeenCalledWith({
          type: "custom",
          event: PAGES_SERVER_ONLY_CHANGES_EVENT,
          data: { pages: ["/static"] },
        });

        // Editing a plain page without gSSP/gSP must not announce server-only data changes.
        wsSend.mockClear();
        await fsp.writeFile(
          plainPageFile,
          "export default function Plain() { return <p>plain two</p>; }\n",
        );
        const plainModules = [
          ...(server.environments.ssr.moduleGraph.getModulesByFile(plainPageFile) ?? []),
        ];
        await hotUpdate.handler.call(
          { environment: server.environments.ssr },
          {
            type: "update",
            file: plainPageFile,
            timestamp: Date.now(),
            modules: plainModules,
            read: () => fsp.readFile(plainPageFile, "utf8"),
            server,
          },
        );
        expect(wsSend).not.toHaveBeenCalledWith(
          expect.objectContaining({
            event: PAGES_SERVER_ONLY_CHANGES_EVENT,
            data: { pages: expect.arrayContaining(["/plain"]) },
          }),
        );
      } finally {
        wsSend.mockRestore();
        await server.close();
      }
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
