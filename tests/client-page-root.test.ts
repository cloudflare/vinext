import React from "react";
import { renderToReadableStream } from "react-dom/server.edge";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createClientPageSsrSearchParamsSource,
  makeClientPageSsrSearchParamsThenable,
} from "../packages/vinext/src/server/app-page-search-params-observation.js";
import {
  createClientPageSearchParamsHang,
  resolveClientPageSearchParamsGate,
  startCandidateSearchParamsGate,
} from "../packages/vinext/src/server/app-ssr-search-params-gate.js";
import {
  ClientPageRoot,
  createClientPageSearchParams,
} from "../packages/vinext/src/shims/client-page-root.js";
import {
  consumeDynamicUsage,
  consumeRenderRequestApiUsage,
  headersContextFromRequest,
  isRenderDynamicLatched,
  runWithHeadersContext,
} from "../packages/vinext/src/shims/headers.js";
import { markDynamicUsage } from "../packages/vinext/src/shims/internal/headers-state.js";
import { setNavigationContext, useSearchParams } from "../packages/vinext/src/shims/navigation.js";

type SearchParamsProps = { searchParams: Promise<Record<string, string | string[]>> };

function ReadingPage({ searchParams }: SearchParamsProps): React.ReactNode {
  const { q } = React.use(searchParams);
  return React.createElement("p", null, `page:${String(q)}`);
}

const caughtSearchParams = new WeakMap<object, Promise<Record<string, string | string[]>>>();

/** Catches its searchParams' rejection, as a page that doesn't trust them might. */
function CatchingPage({ searchParams }: SearchParamsProps): React.ReactNode {
  let caught = caughtSearchParams.get(searchParams);
  if (!caught) {
    caught = searchParams.catch(() => ({ q: "caught" }));
    caughtSearchParams.set(searchParams, caught);
  }
  const { q } = React.use(caught);
  return React.createElement("p", null, `page:${String(q)}`);
}

function IgnoringPage(): React.ReactNode {
  return React.createElement("p", null, "page:static");
}

function SyncReadingPage({ searchParams }: SearchParamsProps): React.ReactNode {
  return React.createElement("p", null, `page:${String(Reflect.get(searchParams, "q"))}`);
}

/** Reads React's promise fields directly. `status` and `value` are reserved. */
function FieldsPage({ searchParams }: SearchParamsProps): React.ReactNode {
  const status = String(Reflect.get(searchParams, "status"));
  const value = String(Reflect.get(searchParams, "value"));
  return React.createElement("p", null, `status:${status} value:${value}`);
}

function SearchValue(): React.ReactNode {
  return React.createElement("p", null, `hook:${useSearchParams().get("q") ?? ""}`);
}

function inRequest<T>(fn: () => Promise<T>): Promise<T> {
  return runWithHeadersContext(
    headersContextFromRequest(new Request("https://example.test/client?q=secret")),
    fn,
  );
}

/**
 * Set up SSR navigation state as handleSsr does for a candidate render, with
 * Cache Components when `isCacheComponents` is set.
 */
function startCandidateSsr(options?: {
  isPprFallbackShell?: boolean;
  isCacheComponents?: boolean;
}) {
  const searchParams = new URLSearchParams("q=secret");
  const gate = startCandidateSearchParamsGate();
  const hang =
    options?.isCacheComponents && !options.isPprFallbackShell
      ? createClientPageSearchParamsHang(undefined, "/page")
      : null;
  setNavigationContext({
    pathname: "/client",
    searchParams,
    params: {},
    searchParamsGate: gate.gate,
    getClientPageSearchParams: createClientPageSsrSearchParamsSource(searchParams, {
      isPprFallbackShell: options?.isPprFallbackShell,
      searchParamsGate: options?.isCacheComponents ? gate.gate : undefined,
      onSearchParamsHang: hang?.onHang,
    }),
  });
  return Object.assign(gate, { hang });
}

/** Settle a candidate gate as handleSsr does once SSR has read the whole payload. */
async function settleCandidateGate(gate: ReturnType<typeof startCandidateSsr>) {
  const ended = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
  const settled = gate.settleWhenConsumed(ended);
  await new Response(gate.hang ? gate.hang.trackFlightConsumed(settled) : settled).text();
}

async function renderPage(
  Component: React.ComponentType<SearchParamsProps>,
  extra?: React.ReactNode,
  rootProps?: { emptySearchParams?: boolean; pageProps?: Record<string, unknown> },
): Promise<string> {
  const stream = await renderToReadableStream(
    React.createElement(
      React.Fragment,
      null,
      React.createElement(ClientPageRoot, {
        Component: Component as React.ComponentType<Record<string, unknown>>,
        pageProps: { params: Promise.resolve({}) },
        ...rootProps,
      }),
      extra,
    ),
    { onError: () => {} },
  );
  await stream.allReady;
  return new Response(stream).text();
}

/**
 * Render to HTML once everything settles. A page suspends the first time it
 * uses a searchParams promise React hasn't tracked yet.
 */
async function renderMarkup(element: React.ReactNode, signal?: AbortSignal): Promise<string> {
  const stream = await renderToReadableStream(element, signal ? { signal } : undefined);
  await stream.allReady;
  return new Response(stream).text();
}

afterEach(() => {
  setNavigationContext(null);
});

describe("ClientPageRoot in SSR", () => {
  it("marks a candidate render dynamic when the page reads searchParams", async () => {
    await inRequest(async () => {
      const gate = startCandidateSsr();
      const html = await renderPage(
        ReadingPage,
        React.createElement(
          React.Suspense,
          { fallback: React.createElement("p", null, "fallback") },
          React.createElement(SearchValue),
        ),
      );

      // The read is a dynamic API, so the render won't be stored and the
      // page and useSearchParams() both render the real query.
      expect(html).toContain("page:secret");
      expect(html).toContain("hook:secret");
      expect(gate.gate.decision).toBe("real");
      expect(isRenderDynamicLatched()).toBe(true);
      expect(consumeDynamicUsage()).toBe(true);
      expect(consumeRenderRequestApiUsage()).toContain("searchParams");
    });
  });

  it("marks a synchronous property read dynamic and returns the real value", async () => {
    await inRequest(async () => {
      startCandidateSsr();
      const html = await renderPage(SyncReadingPage);

      expect(html).toContain("page:secret");
      expect(isRenderDynamicLatched()).toBe(true);
    });
  });

  it("leaves a candidate render static when the page never reads searchParams", async () => {
    await inRequest(async () => {
      const gate = startCandidateSsr();
      const html = await renderPage(IgnoringPage);

      expect(html).toContain("page:static");
      expect(html).not.toContain("secret");
      expect(gate.gate.decision).toBeNull();
      expect(isRenderDynamicLatched()).toBe(false);
      expect(consumeDynamicUsage()).toBe(false);
      expect(consumeRenderRequestApiUsage()).not.toContain("searchParams");
    });
  });

  it("hands a force-static page an empty, untracked query", async () => {
    await inRequest(async () => {
      startCandidateSsr();
      const html = await renderPage(ReadingPage, null, { emptySearchParams: true });

      expect(html).toContain("page:undefined");
      expect(html).not.toContain("secret");
      expect(isRenderDynamicLatched()).toBe(false);
      expect(consumeRenderRequestApiUsage()).not.toContain("searchParams");
    });
  });

  it("hands a PPR fallback shell its query untracked", async () => {
    await inRequest(async () => {
      startCandidateSsr({ isPprFallbackShell: true });
      const html = await renderPage(ReadingPage);

      expect(html).toContain("page:secret");
      expect(isRenderDynamicLatched()).toBe(false);
      expect(consumeRenderRequestApiUsage()).not.toContain("searchParams");
    });
  });

  it("observes a force-static navigation context's query untracked", async () => {
    // handleSsr's own force-static guard, behind the page's emptySearchParams.
    await inRequest(async () => {
      const searchParams = makeClientPageSsrSearchParamsThenable(new URLSearchParams(), {
        isForceStatic: true,
      });

      expect({ ...(await searchParams) }).toEqual({});
      expect(isRenderDynamicLatched()).toBe(false);
      expect(consumeRenderRequestApiUsage()).not.toContain("searchParams");
    });
  });

  it("marks a direct own-property check dynamic and answers it like the browser", async () => {
    await inRequest(async () => {
      startCandidateSsr();
      function OwnPropertyPage({ searchParams }: SearchParamsProps): React.ReactNode {
        return React.createElement("p", null, `own:${String(searchParams.hasOwnProperty("q"))}`);
      }
      const html = await renderPage(OwnPropertyPage);

      expect(html).toContain("own:true");
      expect(isRenderDynamicLatched()).toBe(true);
    });
  });

  it("keeps handing the page the same promise across renders", async () => {
    await inRequest(async () => {
      startCandidateSsr();
      const received: unknown[] = [];
      function RecordingPage({ searchParams }: SearchParamsProps): React.ReactNode {
        received.push(searchParams);
        return null;
      }
      const pageProps = { params: Promise.resolve({}) };
      await renderPage(RecordingPage, null, { pageProps });
      await renderPage(RecordingPage, null, { pageProps });
      // Another page, such as a parallel slot's, gets its own.
      await renderPage(RecordingPage);

      expect(received).toHaveLength(3);
      expect(received[0]).toBe(received[1]);
      expect(received[2]).not.toBe(received[0]);
    });
  });
});

// Like Next.js's prerender (`createSearchParamsFromClient` → `makeHangingPromise`),
// a static render's client page searchParams never settle, and the render is
// aborted so React renders the page's boundary in the browser.
describe("ClientPageRoot in SSR with Cache Components", () => {
  const inSuspense = (child: React.ReactNode) =>
    React.createElement(
      React.Suspense,
      { fallback: React.createElement("p", null, "fallback") },
      child,
    );

  it("renders a static render's page in the browser, as Next.js's prerender does", async () => {
    await inRequest(async () => {
      const gate = startCandidateSsr({ isCacheComponents: true });
      const rendering = renderMarkup(
        inSuspense(
          React.createElement(ClientPageRoot, {
            Component: ReadingPage as React.ComponentType<Record<string, unknown>>,
            pageProps: { params: Promise.resolve({}) },
          }),
        ),
        gate.hang?.signal,
      );
      await settleCandidateGate(gate);
      const html = await rendering;

      // The page's boundary renders in the browser, so the render stays
      // static and its HTML never carries the query.
      expect(html).toContain("fallback");
      expect(html).not.toContain("secret");
      expect(gate.gate.decision).toBe("bailout");
      expect(isRenderDynamicLatched()).toBe(false);
      expect(consumeDynamicUsage()).toBe(false);
      expect(consumeRenderRequestApiUsage()).not.toContain("searchParams");
    });
  });

  it("renders a static generation's page in the browser at once, like its useSearchParams()", async () => {
    // A regeneration renders with no gate and no query to give the page.
    await inRequest(async () => {
      const searchParams = new URLSearchParams("q=secret");
      const hang = createClientPageSearchParamsHang(undefined, "/page");
      setNavigationContext({
        pathname: "/client",
        searchParams,
        params: {},
        isStaticGeneration: true,
        getClientPageSearchParams: createClientPageSsrSearchParamsSource(searchParams, {
          searchParamsGate: resolveClientPageSearchParamsGate(undefined, true),
          onSearchParamsHang: hang.onHang,
        }),
      });
      const rendering = renderMarkup(
        inSuspense(
          React.createElement(ClientPageRoot, {
            Component: ReadingPage as React.ComponentType<Record<string, unknown>>,
            pageProps: { params: Promise.resolve({}) },
          }),
        ),
        hang.signal,
      );
      // SSR reads the whole payload.
      const ended = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
      await new Response(hang.trackFlightConsumed(ended)).text();
      const html = await rendering;

      expect(html).toContain("fallback");
      expect(html).not.toContain("secret");
      expect(isRenderDynamicLatched()).toBe(false);
      expect(consumeRenderRequestApiUsage()).not.toContain("searchParams");
    });
  });

  it("reports a hung searchParams rejection after the abort as the abort", async () => {
    const hang = createClientPageSearchParamsHang(undefined, "/page");
    const rejection = hang.onHang().catch((error: unknown) => error);
    // SSR reads the whole payload, so the hung render aborts.
    const ended = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
    await new Response(hang.trackFlightConsumed(ended)).text();
    const error = await rejection;

    expect(error).toMatchObject({ name: "HangingPromiseRejectionError" });
    expect(hang.reportedError(error)).toBe(hang.signal.reason);
    expect(hang.signal.reason).toMatchObject({ reason: "searchParams" });
    const other = new Error("render failed");
    expect(hang.reportedError(other)).toBe(other);
    hang.dispose();
  });

  it("never lets a static render's page catch the bail-out", async () => {
    // The page's searchParams reject only once React aborts the render, so its
    // catch branch runs but never reaches the stored HTML.
    await inRequest(async () => {
      const gate = startCandidateSsr({ isCacheComponents: true });
      let caught: Promise<unknown> | undefined;
      function RecordingCatchPage(props: SearchParamsProps): React.ReactNode {
        caught ??= props.searchParams.catch(() => "caught");
        return CatchingPage(props);
      }
      const rendering = renderMarkup(
        React.createElement(
          React.Fragment,
          null,
          inSuspense(
            React.createElement(ClientPageRoot, {
              Component: RecordingCatchPage as React.ComponentType<Record<string, unknown>>,
              pageProps: { params: Promise.resolve({}) },
            }),
          ),
          React.createElement("p", null, "static sibling"),
        ),
        gate.hang?.signal,
      );
      await settleCandidateGate(gate);
      const html = await rendering;

      await expect(caught).resolves.toBe("caught");
      expect(html).toContain("fallback");
      expect(html).toContain("static sibling");
      expect(html).not.toContain("caught");
      expect(html).not.toContain("secret");
      expect(gate.gate.decision).toBe("bailout");
      expect(isRenderDynamicLatched()).toBe(false);
    });
  });

  it("aborts a hung render only once SSR has read the whole payload", async () => {
    await inRequest(async () => {
      const gate = startCandidateSsr({ isCacheComponents: true });
      let flight!: ReadableStreamDefaultController<Uint8Array>;
      const consumed = new Response(
        gate.hang!.trackFlightConsumed(
          new ReadableStream<Uint8Array>({ start: (controller) => (flight = controller) }),
        ),
      ).text();
      const rendering = renderMarkup(
        inSuspense(
          React.createElement(ClientPageRoot, {
            Component: CatchingPage as React.ComponentType<Record<string, unknown>>,
            pageProps: { params: Promise.resolve({}) },
          }),
        ),
        gate.hang?.signal,
      );
      // The gate bails out, but the payload is still streaming.
      const ended = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
      await new Response(gate.settleWhenConsumed(ended)).text();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(gate.hang!.signal.aborted).toBe(false);

      flight.close();
      await consumed;
      const html = await rendering;
      expect(gate.hang!.signal.aborted).toBe(true);
      expect(html).toContain("fallback");
      expect(html).not.toContain("caught");
    });
  });

  it("hands the page the query once the render is dynamic", async () => {
    await inRequest(async () => {
      const gate = startCandidateSsr({ isCacheComponents: true });
      const rendering = renderMarkup(
        inSuspense(
          React.createElement(ClientPageRoot, {
            Component: ReadingPage as React.ComponentType<Record<string, unknown>>,
            pageProps: { params: Promise.resolve({}) },
          }),
        ),
        gate.hang?.signal,
      );
      markDynamicUsage();
      const html = await rendering;

      expect(html).toContain("page:secret");
      expect(gate.gate.decision).toBe("real");
      expect(consumeRenderRequestApiUsage()).toContain("searchParams");
    });
  });
});

describe("createClientPageSearchParams", () => {
  it("builds a settled promise with the query readable synchronously", async () => {
    const searchParams = createClientPageSearchParams(
      new URLSearchParams("q=one&tag=a&tag=b&status=y&value=z&then=x"),
    );
    const record = await searchParams;

    // Reserved names aren't query keys, and React adds its bookkeeping only
    // once it tracks the promise, as it does with the SSR thenable.
    expect(Reflect.get(searchParams, "status")).toBeUndefined();
    expect(Reflect.get(searchParams, "value")).toBeUndefined();
    expect(Reflect.get(searchParams, "q")).toBe("one");
    expect(Reflect.get(searchParams, "tag")).toEqual(["a", "b"]);
    // Names Promise and React rely on keep their meaning, and stay readable
    // once awaited.
    expect(typeof searchParams.then).toBe("function");
    expect(Reflect.get(record, "then")).toBe("x");
    expect(Reflect.get(record, "status")).toBe("y");
    expect(Reflect.get(record, "value")).toBe("z");
    expect(Object.keys(record)).toEqual(["q", "tag", "status", "value", "then"]);
  });

  it("builds an empty record without a query", async () => {
    expect({ ...(await createClientPageSearchParams(null)) }).toEqual({});
  });

  it("enumerates like the SSR thenable, so hydration sees the same keys", async () => {
    const query = "q=one&status=y&value=z&then=x&constructor=c&tag=a&tag=b";
    const browser = createClientPageSearchParams(new URLSearchParams(query));
    const ssr = makeClientPageSsrSearchParamsThenable(new URLSearchParams(query), {
      isPprFallbackShell: true,
    });

    // React's bookkeeping and the reserved names aren't query keys.
    expect(Object.keys(browser)).toEqual(["q", "constructor", "tag"]);
    expect(Object.keys(browser)).toEqual(Object.keys(ssr));
    // What `{ ...searchParams }` copies.
    expect(Object.entries(browser)).toEqual(Object.entries(ssr));
    expect({ ...(await browser) }).toEqual({ ...(await ssr) });
  });

  it("answers direct own-property checks like the SSR thenable", async () => {
    const query = "q=one&then=x";
    const browser = createClientPageSearchParams(new URLSearchParams(query));
    const ssr = makeClientPageSsrSearchParamsThenable(new URLSearchParams(query), {
      isPprFallbackShell: true,
    });

    for (const searchParams of [browser, ssr]) {
      expect(searchParams.hasOwnProperty("q")).toBe(true);
      expect(searchParams.propertyIsEnumerable("q")).toBe(true);
      expect(searchParams.hasOwnProperty("missing")).toBe(false);
      // A reserved name isn't a query key.
      expect(searchParams.hasOwnProperty("then")).toBe(false);
    }
  });

  it("resolves to a plain object, like the SSR thenable", async () => {
    const record = await createClientPageSearchParams(new URLSearchParams("q=one&__proto__=x"));
    const ssrRecord = await makeClientPageSsrSearchParamsThenable(
      new URLSearchParams("q=one&__proto__=x"),
      { isPprFallbackShell: true },
    );

    expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(record)).toBe(Object.getPrototypeOf(ssrRecord));
    expect(record.hasOwnProperty("q")).toBe(true);
    // A `__proto__` key stays an ordinary entry.
    expect(Object.keys(record)).toEqual(["q", "__proto__"]);
    expect(Object.getOwnPropertyDescriptor(record, "__proto__")?.value).toBe("x");
  });

  it("reads a query key named constructor like the SSR thenable, and stays awaitable", async () => {
    const query = "constructor=c&q=one";
    const browser = createClientPageSearchParams(new URLSearchParams(query));
    const ssr = makeClientPageSsrSearchParamsThenable(new URLSearchParams(query), {
      isPprFallbackShell: true,
    });

    for (const searchParams of [browser, ssr]) {
      expect(Reflect.get(searchParams, "constructor")).toBe("c");
      const record = await searchParams;
      expect(Reflect.get(record, "constructor")).toBe("c");
      expect(Reflect.get(record, "q")).toBe("one");
      await expect(searchParams.finally(() => {})).resolves.toBe(record);
    }
  });
});

type BrowserModules = {
  ClientPageRoot: typeof ClientPageRoot;
  navigation: typeof import("../packages/vinext/src/shims/navigation.js");
  slot: typeof import("../packages/vinext/src/shims/slot.js");
};

/** Load the shims as the browser does: with a `window`. */
async function withBrowserModules(run: (modules: BrowserModules) => Promise<void>): Promise<void> {
  const previousWindow = Reflect.get(globalThis, "window");
  Reflect.set(globalThis, "window", {
    location: {
      hash: "",
      href: "http://localhost/feed/bar",
      origin: "http://localhost",
      pathname: "/feed/bar",
      search: "",
    },
    history: { state: null, pushState() {}, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
  });
  try {
    vi.resetModules();
    const { ClientPageRoot: BrowserClientPageRoot } =
      await import("../packages/vinext/src/shims/client-page-root.js");
    const navigation = await import("../packages/vinext/src/shims/navigation.js");
    const slot = await import("../packages/vinext/src/shims/slot.js");
    await run({ ClientPageRoot: BrowserClientPageRoot, navigation, slot });
  } finally {
    vi.resetModules();
    if (previousWindow === undefined) {
      Reflect.deleteProperty(globalThis, "window");
    } else {
      Reflect.set(globalThis, "window", previousWindow);
    }
  }
}

function QueryPage({ searchParams }: SearchParamsProps): React.ReactNode {
  const record = React.use(searchParams);
  return React.createElement("p", null, `query:${JSON.stringify(record)}`);
}

function renderInBrowser(
  modules: BrowserModules,
  snapshot: ReturnType<BrowserModules["navigation"]["createClientNavigationRenderSnapshot"]>,
  pageProps: Record<string, unknown>,
  rootProps?: { emptySearchParams?: boolean },
): Promise<string> {
  const Context = modules.navigation.getClientNavigationRenderContext();
  if (!Context) throw new Error("Expected client navigation render context");
  return renderMarkup(
    React.createElement(
      Context.Provider,
      { value: snapshot },
      React.createElement(modules.ClientPageRoot, {
        Component: QueryPage as React.ComponentType<Record<string, unknown>>,
        pageProps,
        ...rootProps,
      }),
    ),
  );
}

describe("ClientPageRoot in the browser", () => {
  it("reads the query the server rendered, which a rewrite may change", async () => {
    // A rewrite from /feed/:tab to /feed?tab=:tab: the browser URL has no
    // query, and the navigation response names the rendered one.
    await withBrowserModules(async (modules) => {
      const snapshot = modules.navigation.createClientNavigationRenderSnapshot(
        "http://localhost/feed/bar",
        {},
        "/feed?tab=bar",
      );

      expect(snapshot.renderedSearch).toBe("?tab=bar");
      expect(await renderInBrowser(modules, snapshot, { params: {} })).toContain(
        "query:{&quot;tab&quot;:&quot;bar&quot;}",
      );
    });
  });

  it("reads the browser URL's query when the rendered one is unknown", async () => {
    await withBrowserModules(async (modules) => {
      const snapshot = modules.navigation.createClientNavigationRenderSnapshot(
        "http://localhost/feed?tab=hot",
        {},
      );

      expect(snapshot.renderedSearch).toBeUndefined();
      expect(await renderInBrowser(modules, snapshot, { params: {} })).toContain(
        "query:{&quot;tab&quot;:&quot;hot&quot;}",
      );
    });
  });

  it("keeps a mounted page's query when a later navigation changes the URL", async () => {
    // /feed?tab=hot, then an intercepted /photo/1 opens in @modal. The router
    // keeps the feed page's server output, so its props object is the same.
    await withBrowserModules(async (modules) => {
      const feedProps = { params: {} };
      const feed = modules.navigation.createClientNavigationRenderSnapshot(
        "http://localhost/feed?tab=hot",
        {},
        "/feed?tab=hot",
      );
      const photo = modules.navigation.createClientNavigationRenderSnapshot(
        "http://localhost/photo/1",
        { id: "1" },
        "/photo/1",
      );

      expect(await renderInBrowser(modules, feed, feedProps)).toContain("tab&quot;:&quot;hot");
      expect(await renderInBrowser(modules, photo, feedProps)).toContain("tab&quot;:&quot;hot");
      // A new server render of the page reads the navigation that sent it.
      expect(await renderInBrowser(modules, photo, { params: {} })).toContain("query:{}");
    });
  });

  it("reads the query a refreshed kept branch rendered with", async () => {
    // A refresh under an intercepted /photo/1 fetches the kept /feed?tab=hot
    // source page from its own URL and merges it into the navigation's tree.
    await withBrowserModules(async (modules) => {
      const Context = modules.navigation.getClientNavigationRenderContext();
      if (!Context) throw new Error("Expected client navigation render context");
      const photo = modules.navigation.createClientNavigationRenderSnapshot(
        "http://localhost/photo/1",
        { id: "1" },
        "/photo/1",
      );
      const renderSlot = (elements: Record<string, React.ReactNode>) =>
        renderMarkup(
          React.createElement(
            Context.Provider,
            { value: photo },
            React.createElement(
              modules.slot.ElementsContext.Provider,
              { value: elements },
              React.createElement(modules.slot.Slot, { id: "page:/feed" }),
            ),
          ),
        );
      const feedPage = () =>
        React.createElement(modules.ClientPageRoot, {
          Component: QueryPage as React.ComponentType<Record<string, unknown>>,
          pageProps: { params: {} },
        });

      const refreshed = { "page:/feed": feedPage() };
      modules.slot.setAppElementsRenderedSearch(refreshed, "?tab=hot");
      expect(await renderSlot(refreshed)).toContain("query:{&quot;tab&quot;:&quot;hot&quot;}");
      // The navigation's own output reads the navigation's query.
      expect(await renderSlot({ "page:/feed": feedPage() })).toContain("query:{}");
    });
  });

  it("reads its own navigation's query when a kept branch first renders under a later one", async () => {
    // /feed?tab=hot commits its loading shell while the page is still
    // streaming. An intercepted /photo/1 then keeps that branch, and the page
    // first renders under /photo/1.
    await withBrowserModules(async (modules) => {
      const { AppElementsWire, normalizeAppElements } =
        await import("../packages/vinext/src/server/app-elements.js");
      const { FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN, createPendingNavigationCommitFromElements } =
        await import("../packages/vinext/src/server/app-browser-state.js");
      const Context = modules.navigation.getClientNavigationRenderContext();
      if (!Context) throw new Error("Expected client navigation render context");
      const feed = modules.navigation.createClientNavigationRenderSnapshot(
        "http://localhost/feed?tab=hot",
        {},
        "/feed?tab=hot",
      );
      const photo = modules.navigation.createClientNavigationRenderSnapshot(
        "http://localhost/photo/1",
        { id: "1" },
        "/photo/1",
      );
      const createElements = (routeId: string, entries: Record<string, unknown>) =>
        normalizeAppElements({
          ...AppElementsWire.createMetadataEntries({
            interception: null,
            interceptionContext: null,
            layoutIds: [],
            rootLayoutTreePath: null,
            routeId,
            slotBindings: [],
            sourcePage: null,
          }),
          ...entries,
        });
      const feedPage = () =>
        React.createElement(modules.ClientPageRoot, {
          Component: QueryPage as React.ComponentType<Record<string, unknown>>,
          pageProps: { params: {} },
        });
      // A kept branch a refresh fetched from its own URL, merged in first.
      const refreshed = { "page:/refreshed": feedPage() };
      modules.slot.setAppElementsRenderedSearch(refreshed, "?tab=new");
      const feedElements = createElements("route:/feed", {
        "page:/feed": feedPage(),
        ...refreshed,
      });

      createPendingNavigationCommitFromElements({
        currentState: {
          activeOperation: null,
          bfcacheIds: {},
          elements: createElements("route:/", {}),
          interception: null,
          interceptionContext: null,
          layoutIds: [],
          navigationSnapshot: modules.navigation.createClientNavigationRenderSnapshot(
            "http://localhost/",
            {},
          ),
          previousNextUrl: null,
          renderId: 0,
          rootLayoutTreePath: null,
          routeId: "route:/",
          slotBindings: [],
          visibleCommitVersion: 0,
        },
        navigationSnapshot: feed,
        nextElements: feedElements,
        operationLane: "navigation",
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        renderId: 1,
        type: "navigate",
      });

      const renderSlot = (id: string) =>
        renderMarkup(
          React.createElement(
            Context.Provider,
            { value: photo },
            React.createElement(
              modules.slot.ElementsContext.Provider,
              { value: feedElements },
              React.createElement(modules.slot.Slot, { id }),
            ),
          ),
        );
      expect(await renderSlot("page:/feed")).toContain("query:{&quot;tab&quot;:&quot;hot&quot;}");
      expect(await renderSlot("page:/refreshed")).toContain(
        "query:{&quot;tab&quot;:&quot;new&quot;}",
      );
    });
  });

  it("keeps handing a kept page the same promise", async () => {
    await withBrowserModules(async (modules) => {
      const received: unknown[] = [];
      function RecordingPage({ searchParams }: SearchParamsProps): React.ReactNode {
        received.push(searchParams);
        return null;
      }
      const Context = modules.navigation.getClientNavigationRenderContext();
      if (!Context) throw new Error("Expected client navigation render context");
      const pageProps = { params: {} };
      for (const href of ["http://localhost/feed?tab=hot", "http://localhost/feed?tab=new"]) {
        await renderMarkup(
          React.createElement(
            Context.Provider,
            { value: modules.navigation.createClientNavigationRenderSnapshot(href, {}) },
            React.createElement(modules.ClientPageRoot, {
              Component: RecordingPage as React.ComponentType<Record<string, unknown>>,
              pageProps,
            }),
          ),
        );
      }

      expect(received).toHaveLength(2);
      expect(received[0]).toBe(received[1]);
    });
  });

  it("hydrates a direct read of React's promise fields as SSR rendered it", async () => {
    // `status` and `value` are reserved on both sides, so these query keys
    // don't shadow them, and neither promise carries React's bookkeeping yet.
    const query = "status=y&value=z";
    const ssrHtml = await inRequest(async () => {
      const searchParams = new URLSearchParams(query);
      setNavigationContext({
        pathname: "/client",
        searchParams,
        params: {},
        getClientPageSearchParams: createClientPageSsrSearchParamsSource(searchParams, {}),
      });
      return renderPage(FieldsPage);
    });

    await withBrowserModules(async (modules) => {
      const Context = modules.navigation.getClientNavigationRenderContext();
      if (!Context) throw new Error("Expected client navigation render context");
      const browserHtml = await renderMarkup(
        React.createElement(
          Context.Provider,
          {
            value: modules.navigation.createClientNavigationRenderSnapshot(
              `http://localhost/client?${query}`,
              {},
            ),
          },
          React.createElement(modules.ClientPageRoot, {
            Component: FieldsPage as React.ComponentType<Record<string, unknown>>,
            pageProps: { params: {} },
          }),
        ),
      );

      expect(ssrHtml).toContain("status:undefined value:undefined");
      expect(browserHtml).toBe(ssrHtml);
    });
  });

  it("hydrates a sibling's promise fields as SSR rendered them when another page uses its query", async () => {
    // Parallel client pages: one unwraps searchParams with use(), which makes
    // React write its bookkeeping onto that page's promise. The browser builds
    // one promise per page, so SSR must too, or the sibling sees those fields.
    const query = "q=one";
    const pages = (Root: typeof ClientPageRoot) =>
      React.createElement(
        React.Fragment,
        null,
        React.createElement(Root, {
          Component: ReadingPage as React.ComponentType<Record<string, unknown>>,
          pageProps: { params: {} },
        }),
        React.createElement(Root, {
          Component: FieldsPage as React.ComponentType<Record<string, unknown>>,
          pageProps: { params: {} },
        }),
      );
    const ssrHtml = await inRequest(async () => {
      const searchParams = new URLSearchParams(query);
      setNavigationContext({
        pathname: "/client",
        searchParams,
        params: {},
        getClientPageSearchParams: createClientPageSsrSearchParamsSource(searchParams, {}),
      });
      return renderMarkup(pages(ClientPageRoot));
    });

    await withBrowserModules(async (modules) => {
      const Context = modules.navigation.getClientNavigationRenderContext();
      if (!Context) throw new Error("Expected client navigation render context");
      const browserHtml = await renderMarkup(
        React.createElement(
          Context.Provider,
          {
            value: modules.navigation.createClientNavigationRenderSnapshot(
              `http://localhost/client?${query}`,
              {},
            ),
          },
          pages(modules.ClientPageRoot),
        ),
      );

      expect(ssrHtml).toContain("page:one");
      expect(ssrHtml).toContain("status:undefined value:undefined");
      expect(browserHtml).toBe(ssrHtml);
    });
  });

  it("reads the public URL's query with Cache Components, not a rewritten one", async () => {
    // Next.js builds the prop from SearchParamsContext in this mode, the query
    // useSearchParams() reads. A rewrite from /feed/:tab to /feed?tab=:tab
    // stays internal.
    vi.stubEnv("__NEXT_CACHE_COMPONENTS", "true");
    try {
      await withBrowserModules(async (modules) => {
        const snapshot = modules.navigation.createClientNavigationRenderSnapshot(
          "http://localhost/feed/bar",
          {},
          "/feed?tab=bar",
        );
        modules.navigation.activateNavigationSnapshot();

        expect(snapshot.renderedSearch).toBe("?tab=bar");
        expect(await renderInBrowser(modules, snapshot, { params: {} })).toContain("query:{}");
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("follows the URL with Cache Components when a navigation keeps the page", async () => {
    vi.stubEnv("__NEXT_CACHE_COMPONENTS", "true");
    try {
      await withBrowserModules(async (modules) => {
        const feedProps = { params: {} };
        const feed = modules.navigation.createClientNavigationRenderSnapshot(
          "http://localhost/feed?tab=hot",
          {},
          "/feed?tab=hot",
        );
        const photo = modules.navigation.createClientNavigationRenderSnapshot(
          "http://localhost/photo/1?tab=new",
          { id: "1" },
          "/photo/1?tab=new",
        );
        modules.navigation.activateNavigationSnapshot();

        expect(await renderInBrowser(modules, feed, feedProps)).toContain("tab&quot;:&quot;hot");
        expect(await renderInBrowser(modules, photo, feedProps)).toContain("tab&quot;:&quot;new");
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // Ported from Next.js: test/e2e/app-dir/client-params-shallow-routing
  // (vercel/next.js#99611). With Cache Components the page's searchParams
  // promise is rebuilt whenever the URL's query changes, including on a
  // shallow history.pushState/replaceState. It must already read as
  // fulfilled, or use() suspends and the nearest fallback hides the page.
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/client-params-shallow-routing/client-params-shallow-routing.test.ts
  it("does not suspend a client page's use(searchParams) with Cache Components", async () => {
    vi.stubEnv("__NEXT_CACHE_COMPONENTS", "true");
    try {
      await withBrowserModules(async (modules) => {
        const { renderToString } = await import("react-dom/server");
        const snapshot = modules.navigation.createClientNavigationRenderSnapshot(
          "http://localhost/feed?q=typed",
          {},
          "/feed?q=typed",
        );
        modules.navigation.activateNavigationSnapshot();
        const Context = modules.navigation.getClientNavigationRenderContext();
        if (!Context) throw new Error("Expected client navigation render context");

        // renderToString never waits: a suspending page renders the fallback.
        const html = renderToString(
          React.createElement(
            React.Suspense,
            { fallback: "fallback" },
            React.createElement(
              Context.Provider,
              { value: snapshot },
              React.createElement(modules.ClientPageRoot, {
                Component: QueryPage as React.ComponentType<Record<string, unknown>>,
                pageProps: { params: {} },
              }),
            ),
          ),
        );

        expect(html).not.toContain("fallback");
        expect(html).toContain("q&quot;:&quot;typed");
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps a force-static page's query empty during a navigation", async () => {
    // SSR renders force-static pages with an empty query, and so does Next.js
    // in the browser, whatever the destination URL.
    await withBrowserModules(async (modules) => {
      const snapshot = modules.navigation.createClientNavigationRenderSnapshot(
        "http://localhost/static?value=hidden",
        {},
        "/static?value=hidden",
      );
      modules.navigation.activateNavigationSnapshot();

      expect(
        await renderInBrowser(modules, snapshot, { params: {} }, { emptySearchParams: true }),
      ).toContain("query:{}");
    });
  });
});
