import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import React from "react";
import {
  APP_INTERCEPTION_KEY,
  APP_INTERCEPTION_CONTEXT_KEY,
  APP_LAYOUT_IDS_KEY,
  APP_ROOT_LAYOUT_KEY,
  APP_ROUTE_KEY,
  APP_SOURCE_PAGE_SEGMENTS_KEY,
  APP_SLOT_BINDINGS_KEY,
  AppElementsWire,
  type AppElements,
} from "../packages/vinext/src/server/app-elements.js";
import {
  getAppPageSlotFallbackComponent,
  type AppPageErrorModule,
  type AppPageModule,
  type AppPageRouteHead,
} from "../packages/vinext/src/server/app-page-route-wiring.js";
import {
  resolveAppPageRouteHeadRef,
  type AppPageRouteHeadRef,
} from "../packages/vinext/src/server/app-page-route-head-ref.js";
import type { AppPageParams } from "../packages/vinext/src/server/app-page-boundary.js";
import type { AppPagePreparedRouteHead } from "../packages/vinext/src/server/app-page-head.js";
import { makeThenableParams } from "../packages/vinext/src/shims/thenable-params.js";
import { readStreamAsText } from "../packages/vinext/src/utils/text-stream.js";
import { useSelectedLayoutSegments } from "../packages/vinext/src/shims/navigation.js";
import {
  forbidden,
  notFound,
  unauthorized,
} from "../packages/vinext/src/shims/navigation-errors.js";
import { resolveAppPageRouteStateKey } from "../packages/vinext/src/server/app-page-segment-state.js";
import { registerFrameworkTracingIntegration } from "../packages/vinext/src/server/tracer.js";
import type { ResolvedFrameworkSpanDescriptor } from "../packages/vinext/src/server/framework-tracer.js";
import type { MetadataFileRoute } from "../packages/vinext/src/server/metadata-routes.js";
import { applyFileBasedMetadata } from "../packages/vinext/src/server/file-based-metadata.js";

// Import the function under test AFTER mocking dependencies.
// eslint-disable-next-line import/first
import {
  buildPageElements,
  resolveInterceptedSlotIdentitySegments,
  resolveInterceptedSlotSegments,
  resolveInterceptedSlotLayoutSegmentMaps,
  resolveInterceptedSlotSelectedSegments,
  resolveSiblingInterceptSegmentKeys,
  type AppPageBuildRoute,
} from "../packages/vinext/src/server/app-page-element-builder.js";
import { resolveAppPageNavigationParams } from "../packages/vinext/src/server/app-page-navigation-params.js";
import { trimRouteToInterceptSlotOwner } from "../packages/vinext/src/server/app-page-whole-intercepting-route.js";
import { isPromiseLike } from "../packages/vinext/src/utils/promise.js";
import { ClientPageRoot } from "../packages/vinext/src/shims/client-page-root.js";
import {
  ErrorBoundary,
  ForbiddenBoundary,
  NotFoundBoundary,
  UnauthorizedBoundary,
} from "../packages/vinext/src/shims/error-boundary.js";
import { HttpAccessFallbackSlot } from "../packages/vinext/src/shims/slot.js";
import { SIBLING_PAGE_INTERCEPT_SLOT_KEY } from "../packages/vinext/src/server/app-rsc-route-matching.js";
import {
  APP_PAGE_NOT_FOUND_BOUNDARY_ID,
  resolveAppPageCaughtAccessBoundaries,
  resolveAppPageShellSpecialError,
  tagAppPageSlotError,
} from "../packages/vinext/src/server/app-page-execution.js";
import { APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL } from "../packages/vinext/src/server/app-rsc-render-mode.js";

// Like Next.js's resolveImages for static metadata route files, a file image
// without a metadataBase resolves against the social-image fallback base, the
// local server outside development and Vercel. The path is the file a route
// selected.
function fallbackImagePath(url: unknown): string {
  const resolved = new URL(String(url));
  expect(resolved.origin).toBe(`http://localhost:${process.env.PORT || 3000}`);
  return `${resolved.pathname}${resolved.search}`;
}

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const { markDynamicUsageMock, markRenderRequestApiUsageMock } = vi.hoisted(() => ({
  markDynamicUsageMock: vi.fn(),
  markRenderRequestApiUsageMock: vi.fn(),
}));

// A stand-in that records its props, so tests can see what reaches Flight
// even when the page element sits inside a wrapper component.
const { clientPageRootProps } = vi.hoisted(() => ({
  clientPageRootProps: [] as Record<string, unknown>[],
}));

vi.mock("../packages/vinext/src/shims/client-page-root.js", () => ({
  ClientPageRoot(props: Record<string, unknown>) {
    clientPageRootProps.push(props);
    return null;
  },
}));

const recordedTraceDescriptors: ResolvedFrameworkSpanDescriptor[] = [];
registerFrameworkTracingIntegration({
  id: "app-page-element-builder-tracing-test",
  enterSpan(descriptor, callback) {
    recordedTraceDescriptors.push(descriptor);
    return callback({ setAttribute() {} });
  },
});

vi.mock("../packages/vinext/src/shims/headers.js", () => ({
  getHeadersAccessPhase: () => "render",
  // These builder tests render outside a draft request, so the shared "use
  // cache" path in cache-runtime.ts must see draft mode off.
  isDraftModeEnabled: () => false,
  markDynamicUsage: markDynamicUsageMock,
  markRenderRequestApiUsage: markRenderRequestApiUsageMock,
  throwIfInsideCacheScope: vi.fn(),
  throwIfStaticGenerationAccessError: vi.fn(),
}));

// The searchParams observer and cache request state read dynamic-usage state
// from the headers-state module directly.
vi.mock("../packages/vinext/src/shims/internal/headers-state.js", () => ({
  getHeadersAccessPhase: () => "render",
  isStaticGenerationAccessError: () => false,
  markDynamicUsage: markDynamicUsageMock,
  markRenderRequestApiUsage: markRenderRequestApiUsageMock,
  throwIfInsideCacheScope: vi.fn(),
  throwIfStaticGenerationAccessError: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createSyntheticRoute(overrides?: Partial<AppPageBuildRoute>): AppPageBuildRoute {
  return {
    layouts: [],
    pattern: "/test",
    routeSegments: [] as readonly string[],
    ...overrides,
  };
}

function createSyntheticPageModule(defaultExport?: unknown): AppPageModule {
  if (defaultExport !== undefined) {
    return { default: defaultExport } as AppPageModule;
  }
  return {} as AppPageModule;
}

function createSyntheticPageModuleWithoutDefault(): AppPageModule {
  return { generateMetadata: vi.fn() } as AppPageModule;
}

function createBaseOptions(overrides?: {
  route?: AppPageBuildRoute;
  params?: AppPageParams;
  routePath?: string;
  opts?: Record<string, unknown> | null;
  searchParams?: URLSearchParams | null;
  mountedSlotsHeader?: string | null;
  isProduction?: boolean;
}) {
  return {
    route:
      overrides?.route ?? createSyntheticRoute({ page: createSyntheticPageModule(() => null) }),
    params: overrides?.params ?? {},
    routePath: overrides?.routePath ?? "/test",
    pageRequest: {
      opts: overrides?.opts ?? null,
      searchParams: overrides?.searchParams ?? null,
      isRscRequest: false,
      request: new Request("http://localhost/test"),
      mountedSlotsHeader: overrides?.mountedSlotsHeader ?? null,
      ...(overrides?.isProduction === undefined ? {} : { isProduction: overrides.isProduction }),
    },
    globalErrorModule: null,
    rootNotFoundModule: null,
    rootForbiddenModule: null,
    rootUnauthorizedModule: null,
    metadataRoutes: [],
  };
}

async function buildSearchPageSearchParams(options?: {
  loadingBoundary?: boolean;
}): Promise<{ searchParams: Promise<Record<string, unknown>> }> {
  let capturedSearchParams: Promise<Record<string, unknown>> | undefined;
  function SearchPage(props: { searchParams: Promise<Record<string, unknown>> }): React.ReactNode {
    capturedSearchParams = props.searchParams;
    return React.createElement("div", null, "Search");
  }

  const route = createSyntheticRoute({
    page: createSyntheticPageModule(SearchPage),
    loading: options?.loadingBoundary ? { default: () => null } : undefined,
    layouts: [],
    routeSegments: ["search"],
    pattern: "/search",
  });

  const result = await buildPageElements(
    createBaseOptions({
      route,
      routePath: "/search",
      searchParams: new URLSearchParams("q=test"),
    }),
  );
  const record = result as Record<string, unknown>;
  const pageElement = record["page:/search"];
  if (!React.isValidElement(pageElement)) {
    throw new Error("Expected page element");
  }
  await renderNode(pageElement);
  if (!capturedSearchParams) {
    throw new Error("Expected searchParams prop");
  }

  return { searchParams: capturedSearchParams };
}

function createClientReference(): React.ComponentType & { $$typeof: symbol } {
  return Object.assign(() => null, { $$typeof: Symbol.for("react.client.reference") });
}

function findElementOfType(
  node: unknown,
  type: unknown,
): React.ReactElement<Record<string, unknown>> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementOfType(child, type);
      if (found) return found;
    }
    return null;
  }
  if (!React.isValidElement<Record<string, unknown>>(node)) return null;
  if (node.type === type) return node;
  for (const value of Object.values(node.props)) {
    const found = findElementOfType(value, type);
    if (found) return found;
  }
  return null;
}

function countElementsWithIdPrefix(node: unknown, prefix: string): number {
  if (Array.isArray(node)) {
    return node.reduce<number>(
      (count, child) => count + countElementsWithIdPrefix(child, prefix),
      0,
    );
  }
  if (!React.isValidElement<Record<string, unknown>>(node)) return 0;
  const own = typeof node.props.id === "string" && node.props.id.startsWith(prefix) ? 1 : 0;
  return Object.values(node.props).reduce<number>(
    (count, value) => count + countElementsWithIdPrefix(value, prefix),
    own,
  );
}

/** Resolve promise props the way Flight does while serializing them. */
async function serializeLikeFlight(props: Readonly<Record<string, unknown>>): Promise<string> {
  const resolved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (typeof value === "function") continue;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      resolved[key] = isPromiseLike(value)
        ? await value
        : JSON.parse(await serializeLikeFlight(value as Record<string, unknown>));
      continue;
    }
    resolved[key] = value;
  }
  return JSON.stringify(resolved);
}

async function resetUseCacheRuntime(): Promise<void> {
  const { MemoryCacheHandler, setCacheHandler } =
    await import("../packages/vinext/src/shims/cache.js");
  setCacheHandler(new MemoryCacheHandler());
}

async function renderNode(node: React.ReactNode): Promise<string> {
  const { renderToReadableStream } = await import("react-dom/server.edge");
  const stream = await renderToReadableStream(node, {
    onError(error: unknown) {
      throw error instanceof Error ? error : new Error(String(error));
    },
  });
  return readStreamAsText(stream);
}

async function renderRouteEntry(elements: AppElements, routeId: string): Promise<string> {
  const { ElementsContext, Slot } = await import("../packages/vinext/src/shims/slot.js");
  // Production Flight serialization starts every entry in the flat payload.
  // Include the page entry beside the route so page/layout ordering tests use
  // the same concurrent render shape instead of creating a route-only cycle.
  const pageEntry = Object.entries(elements).find(([key]) => key.startsWith("page:"))?.[1];
  return renderNode(
    React.createElement(
      ElementsContext.Provider,
      { value: elements },
      React.createElement(
        React.Fragment,
        null,
        pageEntry as React.ReactNode,
        React.createElement(Slot, { id: routeId }),
      ),
    ),
  );
}

/**
 * Starts the head resolution an element entry renders. React's client build,
 * which these tests load, doesn't memoise cache(), so every call resolves the
 * head again.
 */
function resolveEntryHead(
  elements: AppElements,
  entryPrefix: "__vinext_streaming_metadata_body:" | "__vinext_streaming_metadata_outlet:",
): AppPageRouteHead {
  const entry = Object.entries(elements).find(([key]) => key.startsWith(entryPrefix))?.[1];
  expect(React.isValidElement(entry)).toBe(true);
  return resolveAppPageRouteHeadRef(
    (entry as React.ReactElement<{ head: AppPageRouteHeadRef<AppPageRouteHead> }>).props.head,
  );
}

async function renderElementEntry(elements: AppElements, elementId: string): Promise<string> {
  const record = elements as Record<string, React.ReactNode>;
  const element = record[elementId];
  if (!React.isValidElement(element)) {
    throw new Error(`Expected React element for ${elementId}`);
  }

  if (elementId.startsWith("page:")) {
    return renderNode(element);
  }

  // Production Flight serialization starts every flat entry concurrently.
  // Rendering the primary page beside a dependent slot lets its invocation
  // release the page-initialization barrier just as production does.
  const pageEntry = Object.entries(record).find(([key]) => key.startsWith("page:"))?.[1];
  return renderNode(React.createElement(React.Fragment, null, pageEntry, element));
}

async function buildAndRenderElement(
  route: AppPageBuildRoute,
  elementId: string,
  query: string,
): Promise<string> {
  const result = await buildPageElements(
    createBaseOptions({
      route,
      params: { slug: "same" },
      routePath: "/cached",
      searchParams: new URLSearchParams({ q: query }),
    }),
  );
  const record = result as Record<string, unknown>;
  const element = record[elementId];
  if (!React.isValidElement(element)) {
    throw new Error(`Expected React element for ${elementId}`);
  }

  markDynamicUsageMock.mockClear();
  markRenderRequestApiUsageMock.mockClear();
  return renderElementEntry(result, elementId);
}

function expectNoSearchParamsObservation(): void {
  expect(markDynamicUsageMock).not.toHaveBeenCalled();
  expect(markRenderRequestApiUsageMock).not.toHaveBeenCalled();
}

async function expectCachedRenderIgnoresQuery(options: {
  expectedText: string;
  getCallCount: () => number;
  render: (query: string) => Promise<string>;
}): Promise<void> {
  await expect(options.render("first")).resolves.toContain(options.expectedText);
  expect(options.getCallCount()).toBe(1);
  expectNoSearchParamsObservation();

  await expect(options.render("second")).resolves.toContain(options.expectedText);
  expect(options.getCallCount()).toBe(1);
  expectNoSearchParamsObservation();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("buildPageElements", () => {
  beforeEach(() => {
    markDynamicUsageMock.mockClear();
    markRenderRequestApiUsageMock.mockClear();
    clientPageRootProps.length = 0;
    recordedTraceDescriptors.length = 0;
  });

  it("hands its special-error fallback the head with each branch's signal settled", async () => {
    // Next.js 16.2.7 keeps the route's title when its generateViewport() calls
    // notFound(), and resolves only the viewport through the not-found
    // convention.
    const prepared: AppPagePreparedRouteHead[] = [];
    const route = createSyntheticRoute({
      notFound: { default: () => null, viewport: { themeColor: "#404404" } } as AppPageModule,
      notFoundTreePosition: 0,
      page: {
        default: () => null,
        generateMetadata: () => ({ title: "Route title" }),
        generateViewport: () => notFound(),
      } as AppPageModule,
    });
    const base = createBaseOptions({ route });

    const result = await buildPageElements({
      ...base,
      pageRequest: {
        ...base.pageRequest,
        onHeadPrepared: (head: AppPagePreparedRouteHead) => prepared.push(head),
      },
    });
    resolveEntryHead(result, "__vinext_streaming_metadata_body:");

    expect(prepared).toHaveLength(1);
    expect(prepared[0].metadataPlacement).toBe("body");
    await expect(prepared[0].metadata).resolves.toEqual(
      expect.objectContaining({ title: "Route title" }),
    );
    await expect(prepared[0].viewport).resolves.toEqual(
      expect.objectContaining({ themeColor: [{ color: "#404404" }] }),
    );
  });

  // Ported from Next.js: test/e2e/opentelemetry/instrumentation/opentelemetry.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/opentelemetry/instrumentation/opentelemetry.test.ts
  it("traces only page, layout, and active parallel-route segment modules", async () => {
    function Component() {
      return null;
    }

    await buildPageElements(
      createBaseOptions({
        isProduction: true,
        route: createSyntheticRoute({
          page: createSyntheticPageModule(Component),
          layouts: [createSyntheticPageModule(Component), createSyntheticPageModule(Component)],
          layoutTreePositions: [0, 2],
          routeSegments: ["dashboard", "[slug]"],
          slots: {
            active: {
              configLayouts: [createSyntheticPageModule(Component)],
              configLayoutTreePositions: [1],
              layout: createSyntheticPageModule(Component),
              layoutIndex: 1,
              name: "active",
              page: createSyntheticPageModule(Component),
              routeSegments: ["[member]"],
            },
            inactive: {
              configLayouts: [createSyntheticPageModule(Component)],
              configLayoutTreePositions: [1],
              layoutIndex: 1,
              name: "inactive",
              routeSegments: ["inactive"],
            },
            defaulted: {
              default: createSyntheticPageModule(Component),
              layoutIndex: 1,
              name: "defaulted",
            },
            invalidPageFallback: {
              default: createSyntheticPageModule(Component),
              layoutIndex: 1,
              name: "invalidPageFallback",
              page: createSyntheticPageModuleWithoutDefault(),
            },
          },
        }),
        opts: {
          interceptBranchSegments: ["[member]"],
          interceptLayouts: [createSyntheticPageModule(Component)],
          interceptLayoutSegments: [["[member]"]],
          interceptPage: createSyntheticPageModule(Component),
          interceptParams: {},
          interceptSlotKey: "active",
        },
      }),
    );

    expect(
      recordedTraceDescriptors
        .filter(({ type }) => type === "NextNodeServer.getLayoutOrPageModule")
        .map(({ attributes }) => attributes["next.segment"]),
    ).toEqual(["__PAGE__", "", "[slug]", "__PAGE__", "[member]", "(__SLOT__)", "__PAGE__"]);
    expect(recordedTraceDescriptors).not.toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({ "next.segment": "__DEFAULT__" }),
      }),
    );
  });

  it("traces sibling interception layouts inside the component-tree walk", async () => {
    function Component() {
      return null;
    }

    await buildPageElements(
      createBaseOptions({
        route: createSyntheticRoute({
          layouts: [createSyntheticPageModule(Component)],
          layoutTreePositions: [0],
          page: createSyntheticPageModule(Component),
          routeSegments: ["feed"],
        }),
        opts: {
          interceptBranchSegments: ["feed", "(.)photo"],
          interceptLayouts: [createSyntheticPageModule(Component)],
          interceptLayoutSegments: [["feed", "(.)photo"]],
          interceptPage: createSyntheticPageModule(Component),
          interceptParams: {},
          interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
        },
      }),
    );

    expect(
      recordedTraceDescriptors
        .filter(({ type }) => type === "NextNodeServer.getLayoutOrPageModule")
        .map(({ attributes }) => attributes["next.segment"]),
    ).toEqual(["__PAGE__", "(.)photo", ""]);
  });

  it("retains ancestor layout spans when a page has no default export", async () => {
    await buildPageElements(
      createBaseOptions({
        isProduction: true,
        route: createSyntheticRoute({
          layouts: [
            createSyntheticPageModule(() => null),
            createSyntheticPageModuleWithoutDefault(),
          ],
          layoutTreePositions: [0, 1],
          page: createSyntheticPageModuleWithoutDefault(),
          routeSegments: ["broken"],
        }),
      }),
    );

    expect(
      recordedTraceDescriptors
        .filter(({ type }) => type === "NextNodeServer.getLayoutOrPageModule")
        .map(({ attributes }) => attributes["next.segment"]),
    ).toEqual(["__PAGE__", "", "broken"]);
  });

  it.each(["plain", "memo", "lazy", "forwardRef"] as const)(
    "renders a %s page before layouts that consume page-initialized request state",
    async (pageKind) => {
      // Regression from nodejs.org's next-intl integration, where the page calls
      // setRequestLocale() before the parent layout renders NextIntlClientProvider.
      // https://github.com/nodejs/nodejs.org/commit/5eace3f956c10da92880be7ce16e942bbcb47ff7
      let requestLocale = "en";

      async function LocalePage({ params }: { params: Promise<{ locale: string }> }) {
        const { locale } = await params;
        requestLocale = locale;
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        return React.createElement("main", null, `page:${requestLocale}`);
      }

      function LocaleLayout(props: Record<string, unknown>) {
        return React.createElement(
          "section",
          null,
          `layout:${requestLocale}`,
          props.children as React.ReactNode,
        );
      }

      let observedForwardRef: unknown = "not-called";
      const PageComponent =
        pageKind === "memo"
          ? React.memo(LocalePage)
          : pageKind === "lazy"
            ? React.lazy(async () => ({ default: LocalePage }))
            : pageKind === "forwardRef"
              ? React.forwardRef<unknown, { params: Promise<{ locale: string }> }>((props, ref) => {
                  observedForwardRef = ref;
                  return LocalePage(props);
                })
              : LocalePage;

      const route = createSyntheticRoute({
        page: createSyntheticPageModule(PageComponent),
        layouts: [createSyntheticPageModule(LocaleLayout)],
        layoutTreePositions: [1],
        routeSegments: ["[locale]"],
        pattern: "/:locale",
      });

      const result = await buildPageElements(
        createBaseOptions({ route, params: { locale: "de" }, routePath: "/de" }),
      );
      const html = await renderRouteEntry(result, result[APP_ROUTE_KEY] as string);

      expect(html).toContain("layout:de");
      expect(html).toContain("page:de");
      expect(html).not.toContain("layout:en");
      if (pageKind === "forwardRef") {
        expect(observedForwardRef).toBeUndefined();
      }
    },
  );

  it("lets layouts stream after page initialization without waiting for page completion", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/metadata-streaming-static-generation/metadata-streaming-static-generation.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/metadata-streaming-static-generation/metadata-streaming-static-generation.test.ts
    let requestLocale = "en";
    let resolvePage!: () => void;
    const pageCompletion = new Promise<void>((resolve) => {
      resolvePage = resolve;
    });
    let markPageInitialized!: () => void;
    const pageInitialized = new Promise<void>((resolve) => {
      markPageInitialized = resolve;
    });
    let layoutLocaleBeforePageCompletion: string | null = null;

    async function SuspensefulPage({ params }: { params: Promise<{ locale: string }> }) {
      const { locale } = await params;
      requestLocale = locale;
      markPageInitialized();
      await pageCompletion;
      return React.createElement("main", null, `page:${requestLocale}`);
    }

    function LocaleLayout(props: Record<string, unknown>) {
      layoutLocaleBeforePageCompletion = requestLocale;
      return React.createElement(
        "section",
        null,
        `layout:${requestLocale}`,
        props.children as React.ReactNode,
      );
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(SuspensefulPage),
      layouts: [createSyntheticPageModule(LocaleLayout)],
      layoutTreePositions: [0],
      routeSegments: ["[locale]"],
      pattern: "/:locale",
    });

    const result = await buildPageElements(
      createBaseOptions({ route, params: { locale: "de" }, routePath: "/de" }),
    );
    const htmlPromise = renderRouteEntry(result, result[APP_ROUTE_KEY] as string);

    await pageInitialized;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const observedBeforeCompletion = layoutLocaleBeforePageCompletion;
    resolvePage();
    const html = await htmlPromise;

    expect(observedBeforeCompletion).toBe("de");
    expect(html).toContain("layout:de");
    expect(html).toContain("page:de");
  });

  it("initializes a page before layouts but serializes its result after layout dependencies", async () => {
    // This preserves the parent/child render order used by parallel-route
    // refreshes and by completed cacheLife observation in runtime prefetches.
    // Ported from Next.js:
    // test/e2e/app-dir/parallel-routes-revalidation/parallel-routes-revalidation.test.ts
    // test/e2e/app-dir/segment-cache/staleness/segment-cache-stale-time.test.ts
    const events: string[] = [];
    let markLayoutStarted!: () => void;
    const layoutStarted = new Promise<void>((resolve) => {
      markLayoutStarted = resolve;
    });
    let resolveLayout!: () => void;
    const layoutCompletion = new Promise<void>((resolve) => {
      resolveLayout = resolve;
    });

    function PageContent() {
      events.push("page:content");
      return React.createElement("main", null, "Page content");
    }

    function Page() {
      events.push("page:init");
      return React.createElement(PageContent);
    }

    async function AsyncLayout(props: Record<string, unknown>) {
      events.push("layout:start");
      markLayoutStarted();
      await layoutCompletion;
      events.push("layout:complete");
      return React.createElement("section", null, props.children as React.ReactNode);
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(Page),
      layouts: [createSyntheticPageModule(AsyncLayout)],
      layoutTreePositions: [0],
      routeSegments: ["ordered"],
      pattern: "/ordered",
    });

    const result = await buildPageElements(createBaseOptions({ route, routePath: "/ordered" }));
    const htmlPromise = renderRouteEntry(result, result[APP_ROUTE_KEY] as string);

    await layoutStarted;
    const contentRenderedBeforeLayoutCompleted = events.includes("page:content");
    resolveLayout();
    const html = await htmlPromise;

    expect(contentRenderedBeforeLayoutCompleted).toBe(false);
    expect(events.indexOf("page:init")).toBeLessThan(events.indexOf("layout:complete"));
    expect(events.indexOf("layout:complete")).toBeLessThan(events.indexOf("page:content"));
    expect(html).toContain("Page content");
  });

  it("preserves page initialization when async syntax is lowered to a Promise return", async () => {
    let requestLocale = "en";

    function LoweredLocalePage({ params }: { params: Promise<{ locale: string }> }) {
      return params.then(({ locale }) => {
        requestLocale = locale;
        return React.createElement("main", null, `page:${requestLocale}`);
      });
    }

    function LocaleLayout(props: Record<string, unknown>) {
      return React.createElement(
        "section",
        null,
        `layout:${requestLocale}`,
        props.children as React.ReactNode,
      );
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(LoweredLocalePage),
      layouts: [createSyntheticPageModule(LocaleLayout)],
      layoutTreePositions: [0],
      routeSegments: ["[locale]"],
      pattern: "/:locale",
    });

    const result = await buildPageElements(
      createBaseOptions({ route, params: { locale: "de" }, routePath: "/de" }),
    );
    const html = await renderRouteEntry(result, result[APP_ROUTE_KEY] as string);

    expect(html).toContain("layout:de");
    expect(html).toContain("page:de");
    expect(html).not.toContain("layout:en");
  });

  // Ported from Next.js: test/e2e/app-dir/app-rendering/rendering.test.ts
  // ("should run data fetch in parallel", app/ssr-only/slow, no loading UI).
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/app-rendering/rendering.test.ts
  it("renders a layout while its sync use() page suspends without loading UI", async () => {
    let resolvePageData!: (message: string) => void;
    const pageData = new Promise<string>((resolve) => {
      resolvePageData = resolve;
    });
    let resolveLayoutData!: (message: string) => void;
    let layoutData: Promise<string> | undefined;

    function SlowPage() {
      return React.createElement("main", null, React.use(pageData));
    }

    function SlowLayout(props: Record<string, unknown>) {
      layoutData ??= new Promise<string>((resolve) => {
        resolveLayoutData = resolve;
      });
      return React.createElement(
        "section",
        null,
        React.use(layoutData),
        props.children as React.ReactNode,
      );
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(SlowPage),
      layouts: [createSyntheticPageModule(SlowLayout)],
      layoutTreePositions: [0],
      routeSegments: ["slow"],
      pattern: "/slow",
    });

    const result = await buildPageElements(createBaseOptions({ route, routePath: "/slow" }));
    const htmlPromise = renderRouteEntry(result, result[APP_ROUTE_KEY] as string);
    // The layout starts its data while the page's is still pending.
    await vi.waitFor(() => expect(layoutData).toBeDefined());
    resolveLayoutData("hello from slow layout");
    resolvePageData("hello from slow page");
    const html = await htmlPromise;

    expect(html).toContain("hello from slow layout");
    expect(html).toContain("hello from slow page");
  });

  it("does not wait for an omitted page during loading-shell prefetches", async () => {
    const Page = vi.fn(() => React.createElement("main", null, "Page content"));
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(Page),
      layouts: [
        createSyntheticPageModule((props: { children?: React.ReactNode }) =>
          React.createElement("section", null, props.children),
        ),
      ],
      layoutTreePositions: [0],
      loading: createSyntheticPageModule(() => React.createElement("p", null, "Loading shell")),
      routeSegments: ["slow"],
      pattern: "/slow",
    });
    const options = createBaseOptions({ route, routePath: "/slow" });

    const result = await buildPageElements({
      ...options,
      pageRequest: {
        ...options.pageRequest,
        renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
      },
    });
    const html = await renderRouteEntry(result, result[APP_ROUTE_KEY] as string);

    expect(html).not.toContain("Page content");
    expect(Page).not.toHaveBeenCalled();
    // The shell mirrors the full render's loading boundary without the page
    // (cloudflare/vinext#4075), so the browser's optimistic commit suspends
    // inside it and shows its fallback, as Next.js's shell and page share one
    // LoadingBoundary (layout-router.tsx).
    const findSuspenseFallback = (node: unknown): React.ReactNode => {
      if (!React.isValidElement<{ children?: unknown; fallback?: React.ReactNode }>(node)) {
        return null;
      }
      if (node.type === React.Suspense) return node.props.fallback ?? null;
      return findSuspenseFallback(node.props.children);
    };
    const pageEntry = (result as Record<string, unknown>)["page:/slow"];
    const { renderToString } = await import("react-dom/server");
    expect(
      renderToString(React.createElement(React.Fragment, null, findSuspenseFallback(pageEntry))),
    ).toContain("Loading shell");
  });

  it("returns an error element record when a page module has no default export", async () => {
    const route = createSyntheticRoute({
      page: createSyntheticPageModuleWithoutDefault(),
      layouts: [],
      routeSegments: ["test"],
      pattern: "/test",
    });

    const result = await buildPageElements(createBaseOptions({ route, isProduction: true }));

    const record = result as Record<string, unknown>;
    // The error payload uses the AppElementsWire route-id encoder for both
    // the entry key and the __route metadata.
    expect(record[APP_ROUTE_KEY]).toBe("route:/test");
    expect(record[APP_INTERCEPTION_CONTEXT_KEY]).toBe(null);
    expect(Object.prototype.hasOwnProperty.call(record, APP_ROOT_LAYOUT_KEY)).toBe(true);
    // The element itself is stored under the route ID key.
    expect(record["route:/test"]).toBeDefined();
  });

  // Ported from Next.js: test/e2e/app-dir/undefined-default-export/undefined-default-export.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/undefined-default-export/undefined-default-export.test.ts
  // Next.js checks every file of the rendered tree in development and while
  // prerendering, and names the page's path and the file
  // (packages/next/src/server/app-render/create-component-tree.tsx:113-120, :428-461).
  describe("files whose default export isn't a component", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    function Layout({ children }: { children?: React.ReactNode }): React.ReactNode {
      return children;
    }

    function Page(): React.ReactNode {
      return React.createElement("div", null, "Hello");
    }

    const namedExportOnly = (): AppPageModule =>
      ({ Component: () => React.createElement("div", null, "hello") }) as AppPageModule;

    it("fails a page without a default export, under its route's path without route groups", async () => {
      const route = createSyntheticRoute({
        layouts: [createSyntheticPageModule(Layout)],
        layoutTreePositions: [0],
        page: namedExportOnly(),
        pattern: "/specific-path/1",
        routeSegments: ["(group)", "specific-path", "1"],
      });

      await expect(buildPageElements(createBaseOptions({ route }))).rejects.toThrow(
        'The default export is not a React Component in "/specific-path/1/page"',
      );
    });

    it("fails a layout without a default export, under the page's path", async () => {
      const route = createSyntheticRoute({
        layouts: [createSyntheticPageModule(Layout), { a: 123 } as AppPageModule],
        layoutTreePositions: [0, 3],
        page: createSyntheticPageModule(Page),
        pattern: "/specific-path/2",
        routeSegments: ["(group)", "specific-path", "2"],
      });

      await expect(buildPageElements(createBaseOptions({ route }))).rejects.toThrow(
        'The default export is not a React Component in "/specific-path/2/layout"',
      );
    });

    it("fails a not-found file without a default export before the page calls notFound()", async () => {
      const notFoundModule = { NotFound: () => null } as AppPageModule;
      const route = createSyntheticRoute({
        layouts: [createSyntheticPageModule(Layout)],
        layoutTreePositions: [0],
        notFound: notFoundModule,
        notFoundTreePosition: 1,
        notFounds: [null],
        page: createSyntheticPageModule(() => notFound()),
        pattern: "/will-not-found",
        routeSegments: ["will-not-found"],
      });

      await expect(buildPageElements(createBaseOptions({ route }))).rejects.toThrow(
        'The default export is not a React Component in "/will-not-found/not-found"',
      );
    });

    it.each([
      ["error", { errors: [namedExportOnly()], errorTreePositions: [0] }],
      ["loading", { loadings: [namedExportOnly()], loadingTreePositions: [0] }],
      ["forbidden", { forbiddens: [namedExportOnly()] }],
      ["unauthorized", { unauthorizeds: [namedExportOnly()] }],
    ] as const)("fails a %s file without a default export", async (convention, files) => {
      const route = createSyntheticRoute({
        ...(files as Partial<AppPageBuildRoute>),
        layouts: [createSyntheticPageModule(Layout)],
        layoutTreePositions: [0],
        page: createSyntheticPageModule(Page),
        pattern: "/blog/:slug",
        routeSegments: ["blog", "[slug]"],
      });

      await expect(
        buildPageElements(createBaseOptions({ route, params: { slug: "a" } })),
      ).rejects.toThrow(
        `The default export is not a React Component in "/blog/[slug]/${convention}"`,
      );
    });

    it("names the root route's files without a leading path", async () => {
      const route = createSyntheticRoute({
        page: namedExportOnly(),
        pattern: "/",
      });

      await expect(buildPageElements(createBaseOptions({ route, routePath: "/" }))).rejects.toThrow(
        'The default export is not a React Component in "/page"',
      );
    });

    it("fails a sibling intercepting page without a default export", async () => {
      const route = createSyntheticRoute({
        page: createSyntheticPageModule(Page),
        pattern: "/photo/:id",
        routeSegments: ["photo", "[id]"],
      });

      await expect(
        buildPageElements(
          createBaseOptions({
            route,
            routePath: "/photo/42",
            opts: {
              interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
              interceptPage: createSyntheticPageModuleWithoutDefault(),
              interceptParams: { id: "42" },
            } as Record<string, unknown>,
          }),
        ),
      ).rejects.toThrow('The default export is not a React Component in "/photo/[id]/page"');
    });

    it("fails the build's prerender, which runs in production", async () => {
      vi.stubEnv("VINEXT_PRERENDER", "1");
      const route = createSyntheticRoute({
        page: namedExportOnly(),
        pattern: "/specific-path/1",
        routeSegments: ["specific-path", "1"],
      });

      await expect(
        buildPageElements(createBaseOptions({ route, isProduction: true })),
      ).rejects.toThrow('The default export is not a React Component in "/specific-path/1/page"');
    });

    it("leaves a production request to its fallback, as Next.js skips the check there", async () => {
      const route = createSyntheticRoute({
        layouts: [{ a: 123 } as AppPageModule],
        layoutTreePositions: [0],
        page: namedExportOnly(),
        pattern: "/specific-path/1",
      });

      await expect(
        buildPageElements(createBaseOptions({ route, isProduction: true })),
      ).resolves.toBeDefined();
    });

    it("accepts every element type React renders as a component", async () => {
      class ClassPage extends React.Component {
        render(): React.ReactNode {
          return null;
        }
      }
      for (const component of [
        Page,
        ClassPage,
        React.memo(Page),
        React.forwardRef(() => null),
        React.lazy(async () => ({ default: Page })),
        { $$typeof: Symbol.for("react.client.reference"), $$id: "page#default" },
      ]) {
        const route = createSyntheticRoute({
          layouts: [createSyntheticPageModule(Layout)],
          layoutTreePositions: [0],
          page: createSyntheticPageModule(component),
        });
        await expect(buildPageElements(createBaseOptions({ route }))).resolves.toBeDefined();
      }
    });
  });

  it("includes active parallel slot params in navigation params", () => {
    // Ported from Next.js:
    // test/e2e/app-dir/parallel-route-navigations/parallel-route-navigations.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-route-navigations/parallel-route-navigations.test.ts
    //
    // Next.js derives useParams() from the active FlightRouterState, walking all
    // parallel route branches via getSelectedParams(). A slot catch-all branch
    // must therefore contribute params even when the primary children route is
    // static below the parent dynamic segment.
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(() => null),
      layouts: [createSyntheticPageModule(() => null)],
      params: ["teamID"],
      pattern: "/:teamID/sub/folder",
      routeSegments: ["[teamID]", "sub", "folder"],
      slots: {
        "slot@app/[teamID]/@slot": {
          name: "slot",
          page: createSyntheticPageModule(() => null),
          default: createSyntheticPageModule(() => null),
          layoutIndex: 0,
          routeSegments: ["[...catchAll]"],
          slotPatternParts: [":teamID", ":catchAll+"],
          slotParamNames: ["teamID", "catchAll"],
        },
      },
    });

    expect(
      resolveAppPageNavigationParams(route, { teamID: "vercel" }, "/vercel/sub/folder", null),
    ).toEqual({
      teamID: "vercel",
      catchAll: ["sub", "folder"],
    });
  });

  it("resolves navigation params with duplicate/colliding slot and route param keys", () => {
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(() => null),
      layouts: [createSyntheticPageModule(() => null)],
      params: ["id"],
      pattern: "/:id",
      routeSegments: ["[id]"],
      slots: {
        "slot@app/[id]/@slot": {
          name: "slot",
          page: createSyntheticPageModule(() => null),
          default: createSyntheticPageModule(() => null),
          layoutIndex: 0,
          routeSegments: ["[id]"],
          slotPatternParts: [":id", ":catchAll+"],
          slotParamNames: ["id", "catchAll"],
        },
      },
    });

    expect(
      resolveAppPageNavigationParams(route, { id: "primary" }, "/slot-override/sub/folder", null),
    ).toEqual({
      id: "slot-override",
      catchAll: ["sub", "folder"],
    });
  });

  it("merges non-intercepted active slot params alongside intercepted slot params", () => {
    // Both slots have catch-all patterns that match the same URL; only @slot
    // is intercepted, so @other should still contribute its catch-all.
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(() => null),
      layouts: [createSyntheticPageModule(() => null)],
      params: ["teamID"],
      pattern: "/:teamID/sub/folder",
      routeSegments: ["[teamID]", "sub", "folder"],
      slots: {
        "slot@app/[teamID]/@slot": {
          name: "slot",
          page: createSyntheticPageModule(() => null),
          default: createSyntheticPageModule(() => null),
          layoutIndex: 0,
          routeSegments: ["[...catchAll]"],
          slotPatternParts: [":teamID", ":catchAll+"],
          slotParamNames: ["teamID", "catchAll"],
        },
        "slot@app/[teamID]/@other": {
          name: "other",
          page: createSyntheticPageModule(() => null),
          default: createSyntheticPageModule(() => null),
          layoutIndex: 0,
          routeSegments: ["[...otherCatchAll]"],
          slotPatternParts: [":teamID", ":otherCatchAll+"],
          slotParamNames: ["teamID", "otherCatchAll"],
        },
      },
    });

    expect(
      resolveAppPageNavigationParams(route, { teamID: "vercel" }, "/vercel/sub/folder", {
        interceptSlotKey: "slot@app/[teamID]/@slot",
        interceptPage: { default: vi.fn() },
        interceptParams: { teamID: "vercel", catchAll: ["intercepted-override"] },
      }),
    ).toEqual({
      teamID: "vercel",
      catchAll: ["intercepted-override"],
      otherCatchAll: ["sub", "folder"],
    });
  });

  it("uses interceptParams for an intercepted slot instead of slotParamOverrides", () => {
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(() => null),
      layouts: [createSyntheticPageModule(() => null)],
      params: ["teamID"],
      pattern: "/:teamID/sub/folder",
      routeSegments: ["[teamID]", "sub", "folder"],
      slots: {
        "slot@app/[teamID]/@slot": {
          name: "slot",
          page: createSyntheticPageModule(() => null),
          default: createSyntheticPageModule(() => null),
          layoutIndex: 0,
          routeSegments: ["[...catchAll]"],
          slotPatternParts: [":teamID", ":catchAll+"],
          slotParamNames: ["teamID", "catchAll"],
        },
      },
    });

    expect(
      resolveAppPageNavigationParams(route, { teamID: "vercel" }, "/vercel/sub/folder", {
        interceptSlotKey: "slot@app/[teamID]/@slot",
        interceptPage: { default: vi.fn() },
        interceptParams: { teamID: "vercel", catchAll: ["intercepted", "override"] },
      }),
    ).toEqual({
      teamID: "vercel",
      catchAll: ["intercepted", "override"],
    });
  });

  it("surfaces a no-default-export error for a sibling intercept page instead of rendering the source page", async () => {
    function SourcePage(): React.ReactNode {
      return React.createElement("div", null, "Source page content");
    }

    const route = createSyntheticRoute({
      // The source route has a valid default export, so the dispatch-level
      // no-export guard passes and the request reaches buildPageElements.
      page: createSyntheticPageModule(SourcePage),
      layouts: [],
      routeSegments: ["photo", "[id]"],
      pattern: "/photo/[id]",
    });

    const result = await buildPageElements(
      createBaseOptions({
        isProduction: true,
        route,
        routePath: "/photo/42",
        opts: {
          interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
          // The intercepting page module is missing its `default` export.
          interceptPage: createSyntheticPageModuleWithoutDefault(),
          interceptParams: { id: "42" },
        } as Record<string, unknown>,
      }),
    );

    const record = result as Record<string, unknown>;
    const routeKey = record[APP_ROUTE_KEY] as string;
    const errorElement = record[routeKey];
    expect(React.isValidElement(errorElement)).toBe(true);

    const html = await renderNode(errorElement as React.ReactNode);
    // The error is surfaced explicitly rather than silently falling back to
    // the source route's page component.
    expect(html).toContain("Page has no default export");
    expect(html).not.toContain("Source page content");
  });

  it("publishes the intercepting page path for sibling interception", async () => {
    function InterceptPage(): React.ReactNode {
      return React.createElement("div", null, "Intercepted");
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(() => React.createElement("div", null, "Source")),
      layouts: [],
      routeSegments: ["foo", "bar"],
      pattern: "/foo/bar",
    });

    const result = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/hoge",
        opts: {
          interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
          interceptPage: createSyntheticPageModule(InterceptPage),
          interceptParams: {},
          interceptSourcePageSegments: ["foo", "bar", "(..)(..)hoge"],
        },
      }),
    );

    // Each folder travels as its segment request key part, as Next.js encodes
    // a segment (segment-value-encoding.ts:64-75): `(..)(..)hoge` isn't
    // URL-safe, so it's `!` + base64url.
    expect((result as Record<string, unknown>)[APP_SOURCE_PAGE_SEGMENTS_KEY]).toEqual([
      "foo",
      "bar",
      "!KC4uKSguLilob2dl",
      "page",
    ]);
  });

  it("wraps a sibling intercepting page in its own not-found boundary at that file's segment", async () => {
    // Next.js renders app/feed/(.)photo/[id]/not-found.tsx for the
    // intercepting page's notFound(), inside the (.)photo layout, not the
    // source route's not-found.
    function InterceptLayout({ children }: { children?: React.ReactNode }): React.ReactNode {
      return React.createElement("section", null, children);
    }
    function InterceptNotFound(): React.ReactNode {
      return React.createElement("p", null, "Intercept not found");
    }
    const build = async (layoutTreePosition: number, notFoundTreePositions: number[]) => {
      const layoutSegments = ["(.)photo", "[id]"].slice(0, layoutTreePosition);
      const result = await buildPageElements(
        createBaseOptions({
          route: createSyntheticRoute({
            notFound: createSyntheticPageModule(() => null),
            page: createSyntheticPageModule(() => null),
            routeSegments: ["feed"],
            pattern: "/feed",
          }),
          routePath: "/feed/photo/1",
          opts: {
            interceptBranchSegments: ["(.)photo", "[id]"],
            interceptLayouts: [createSyntheticPageModule(InterceptLayout)],
            interceptLayoutSegments: [layoutSegments],
            interceptNotFounds: notFoundTreePositions.map(() =>
              createSyntheticPageModule(InterceptNotFound),
            ),
            interceptNotFoundTreePositions: notFoundTreePositions,
            interceptPage: createSyntheticPageModule(() => null),
            interceptParams: { id: "1" },
            interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
            interceptSourcePageSegments: ["feed", "(.)photo", "[id]"],
          },
        }),
      );
      const pageEntry = (result as Record<string, unknown>)["page:/feed/photo/1"];
      const boundary = findElementOfType(pageEntry, NotFoundBoundary);
      const layout = findElementOfType(pageEntry, InterceptLayout);
      if (!boundary || !layout) throw new Error("Expected the boundary and the intercept layout");
      expect(
        getAppPageSlotFallbackComponent((boundary.props.fallback as React.ReactElement).type),
      ).toBe(InterceptNotFound);
      // The head's error outlet renders beside the intercepting page, so the
      // boundary also catches its generateMetadata() notFound(), and the
      // source route's boundaries don't see it.
      const outletPrefix = "__vinext_streaming_metadata_outlet:";
      expect(countElementsWithIdPrefix(boundary.props.children, outletPrefix)).toBe(1);
      expect(countElementsWithIdPrefix(Object.values(result), outletPrefix)).toBe(1);
      return { boundary, layout };
    };

    // Beside the page, below the (.)photo layout: the layout stays.
    const beside = await build(1, [2]);
    expect(findElementOfType(beside.layout.props.children, NotFoundBoundary)).toBe(beside.boundary);
    // At (.)photo, above a layout in [id]: that layout is replaced.
    const above = await build(2, [1]);
    expect(findElementOfType(above.boundary.props.children, InterceptLayout)).toBe(above.layout);
    // With a not-found in both segments, each boundary sits in its own
    // segment, so the outer one also catches the [id] layout's notFound().
    const nested = await build(2, [1, 2]);
    expect(findElementOfType(nested.boundary.props.children, InterceptLayout)).toBe(nested.layout);
    expect(findElementOfType(nested.layout.props.children, NotFoundBoundary)).not.toBeNull();
  });

  it("wraps a sibling intercepting page in its own forbidden and unauthorized boundaries", async () => {
    // Next.js renders app/feed/(.)photo/[id]/forbidden.tsx and
    // unauthorized.tsx for the intercepting page's forbidden() and
    // unauthorized(), inside the (.)photo layout, in its per-segment order:
    // Unauthorized > Forbidden > NotFound > page.
    function InterceptLayout({ children }: { children?: React.ReactNode }): React.ReactNode {
      return React.createElement("section", null, children);
    }
    function InterceptNotFound(): React.ReactNode {
      return React.createElement("p", null, "Intercept not found");
    }
    function InterceptForbidden(): React.ReactNode {
      return React.createElement("p", null, "Intercept forbidden");
    }
    function InterceptUnauthorized(): React.ReactNode {
      return React.createElement("p", null, "Intercept unauthorized");
    }
    const result = await buildPageElements(
      createBaseOptions({
        route: createSyntheticRoute({
          forbidden: createSyntheticPageModule(() => null),
          page: createSyntheticPageModule(() => null),
          routeSegments: ["feed"],
          pattern: "/feed",
          unauthorized: createSyntheticPageModule(() => null),
        }),
        routePath: "/feed/photo/1",
        opts: {
          interceptBranchSegments: ["(.)photo", "[id]"],
          interceptForbiddens: [createSyntheticPageModule(InterceptForbidden)],
          interceptForbiddenTreePositions: [2],
          interceptLayouts: [createSyntheticPageModule(InterceptLayout)],
          interceptLayoutSegments: [["(.)photo"]],
          interceptNotFounds: [createSyntheticPageModule(InterceptNotFound)],
          interceptNotFoundTreePositions: [2],
          interceptPage: createSyntheticPageModule(() => null),
          interceptParams: { id: "1" },
          interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
          interceptSourcePageSegments: ["feed", "(.)photo", "[id]"],
          interceptUnauthorizeds: [createSyntheticPageModule(InterceptUnauthorized)],
          interceptUnauthorizedTreePositions: [2],
        },
      }),
    );
    const pageEntry = (result as Record<string, unknown>)["page:/feed/photo/1"];
    const layout = findElementOfType(pageEntry, InterceptLayout);
    if (!layout) throw new Error("Expected the intercept layout");
    const unauthorized = findElementOfType(layout.props.children, UnauthorizedBoundary);
    if (!unauthorized) throw new Error("Expected the unauthorized boundary inside the layout");
    expect(
      getAppPageSlotFallbackComponent((unauthorized.props.fallback as React.ReactElement).type),
    ).toBe(InterceptUnauthorized);
    const forbidden = findElementOfType(unauthorized.props.children, ForbiddenBoundary);
    if (!forbidden) throw new Error("Expected the forbidden boundary inside unauthorized");
    expect(
      getAppPageSlotFallbackComponent((forbidden.props.fallback as React.ReactElement).type),
    ).toBe(InterceptForbidden);
    const notFound = findElementOfType(forbidden.props.children, NotFoundBoundary);
    if (!notFound) throw new Error("Expected the not-found boundary inside forbidden");
    expect(
      getAppPageSlotFallbackComponent((notFound.props.fallback as React.ReactElement).type),
    ).toBe(InterceptNotFound);
  });

  // Next.js merges app/feed/(.)photo/opengraph-image.png with the (.)photo
  // layout, after that layout's metadataBase, though the intercepting page is
  // a segment below it.
  it("resolves a sibling intercept's file images against the intercept layout's metadataBase", async () => {
    const elements = await buildPageElements({
      ...createBaseOptions({
        route: createSyntheticRoute({
          layouts: [
            {
              default: () => null,
              metadata: { metadataBase: new URL("https://root.example") },
            } as AppPageModule,
          ],
          layoutTreePositions: [0],
          page: createSyntheticPageModule(() => null),
          routeSegments: ["feed"],
          pattern: "/feed",
        }),
        routePath: "/feed/photo/1",
        opts: {
          interceptBranchSegments: ["(.)photo", "[id]"],
          interceptLayouts: [
            {
              default: () => null,
              metadata: { metadataBase: new URL("https://photo.example") },
            } as AppPageModule,
          ],
          interceptLayoutSegments: [["(.)photo"]],
          interceptPage: {
            default: () => null,
            generateMetadata: () => ({ title: "Photo" }),
          } as AppPageModule,
          interceptParams: { id: "1" },
          interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
          interceptSourcePageSegments: ["feed", "(.)photo", "[id]"],
        },
      }),
      applyFileBasedMetadata,
      metadataRoutes: [
        {
          contentType: "image/png",
          filePath: "/app/feed/(.)photo/opengraph-image.png",
          headData: { href: "/feed/photo/opengraph-image.png", kind: "openGraph" },
          isDynamic: false,
          routePrefix: "/feed/photo",
          routeSegments: ["feed", "(.)photo"],
          servedUrl: "/feed/photo/opengraph-image.png",
          type: "opengraph-image",
        },
      ],
    } as Parameters<typeof buildPageElements>[0]);
    const metadata = (await resolveEntryHead(elements, "__vinext_streaming_metadata_body:")
      .metadata) as { openGraph?: { images?: readonly { url: unknown }[] } } | null;

    expect(metadata?.openGraph?.images).toEqual([
      expect.objectContaining({ url: "https://photo.example/feed/photo/opengraph-image.png" }),
    ]);
  });

  it("wraps a sibling intercepting page and its head's outlet in each of its own error boundaries", async () => {
    // Next.js renders app/feed/(.)photo/error.tsx inside the (.)photo layout,
    // and app/feed/(.)photo/[id]/error.tsx inside that, which also catches the
    // intercepting page's generateMetadata() errors.
    function InterceptLayout({ children }: { children?: React.ReactNode }): React.ReactNode {
      return React.createElement("section", null, children);
    }
    function OuterError(): React.ReactNode {
      return React.createElement("p", null, "(.)photo error");
    }
    function InnerError(): React.ReactNode {
      return React.createElement("p", null, "[id] error");
    }
    const result = await buildPageElements(
      createBaseOptions({
        route: createSyntheticRoute({
          page: createSyntheticPageModule(() => null),
          routeSegments: ["feed"],
          pattern: "/feed",
        }),
        routePath: "/feed/photo/1",
        opts: {
          interceptBranchSegments: ["(.)photo", "[id]"],
          interceptErrors: [
            createSyntheticPageModule(OuterError),
            createSyntheticPageModule(InnerError),
          ],
          interceptErrorTreePositions: [1, 2],
          interceptLayouts: [createSyntheticPageModule(InterceptLayout)],
          interceptLayoutSegments: [["(.)photo"]],
          interceptPage: createSyntheticPageModule(() => null),
          interceptParams: { id: "1" },
          interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
          interceptSourcePageSegments: ["feed", "(.)photo", "[id]"],
        },
      }),
    );
    const pageEntry = (result as Record<string, unknown>)["page:/feed/photo/1"];
    const layout = findElementOfType(pageEntry, InterceptLayout);
    if (!layout) throw new Error("Expected the intercept layout");
    expect(findElementOfType(pageEntry, ErrorBoundary)).toBe(
      findElementOfType(layout.props.children, ErrorBoundary),
    );
    const outer = findElementOfType(layout.props.children, ErrorBoundary);
    if (!outer) throw new Error("Expected the (.)photo error boundary inside the layout");
    expect(outer.props.fallback).toBe(OuterError);
    const inner = findElementOfType(outer.props.children, ErrorBoundary);
    if (!inner) throw new Error("Expected the [id] error boundary inside the (.)photo one");
    expect(inner.props.fallback).toBe(InnerError);
    const outletPrefix = "__vinext_streaming_metadata_outlet:";
    expect(countElementsWithIdPrefix(inner.props.children, outletPrefix)).toBe(1);
  });

  describe("a sibling intercepting layout that doesn't render the page", () => {
    // The source route's layouts wait for the page entry's page, which an
    // intercepting layout renders only through its children.
    let markSourceLayoutRendered = () => {};
    function SourceLayout(props: Record<string, unknown>): React.ReactNode {
      markSourceLayoutRendered();
      return React.createElement(
        "section",
        null,
        "source layout",
        props.children as React.ReactNode,
      );
    }

    async function renderSourceLayoutBeside(
      InterceptLayout: unknown,
      opts: Record<string, unknown> = {},
    ): Promise<{ errors: unknown[]; finished: Promise<string>; rendered: boolean }> {
      const result = await buildPageElements(
        createBaseOptions({
          route: createSyntheticRoute({
            layouts: [createSyntheticPageModule(SourceLayout)],
            layoutTreePositions: [0],
            page: createSyntheticPageModule(() => null),
            routeSegments: ["feed"],
            pattern: "/feed",
          }),
          routePath: "/feed/photo/1",
          opts: {
            interceptBranchSegments: ["(.)photo", "[id]"],
            interceptLayouts: [createSyntheticPageModule(InterceptLayout)],
            interceptLayoutSegments: [["(.)photo"]],
            interceptPage: createSyntheticPageModule(() => React.createElement("p", null, "item")),
            interceptParams: { id: "1" },
            interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
            interceptSourcePageSegments: ["feed", "(.)photo", "[id]"],
            ...opts,
          },
        }),
      );
      const record = result as Record<string, React.ReactNode>;
      const pageEntry = record["page:/feed/photo/1"];
      const layoutEntry = Object.entries(record).find(([key]) => key.startsWith("layout:"))?.[1];
      expect(React.isValidElement(layoutEntry)).toBe(true);

      const sourceLayoutRendered = new Promise<boolean>((resolve) => {
        markSourceLayoutRendered = () => resolve(true);
      });
      const { renderToReadableStream } = await import("react-dom/server.edge");
      const errors: unknown[] = [];
      const finished = renderToReadableStream(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(React.Suspense, { fallback: null }, pageEntry),
          layoutEntry,
        ),
        { onError: (error: unknown) => void errors.push(error) },
      ).then(readStreamAsText);
      const rendered = await Promise.race([
        sourceLayoutRendered,
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
      ]);
      return { errors, finished, rendered };
    }

    it("lets the source layouts render when the layout throws", async () => {
      async function InterceptLayout(): Promise<React.ReactNode> {
        await Promise.resolve();
        notFound();
      }
      const { errors, finished, rendered } = await renderSourceLayoutBeside(InterceptLayout);
      expect(rendered).toBe(true);
      expect(await finished).toContain("source layout");
      expect(errors).toHaveLength(1);
    });

    it("lets the source layouts render when the layout's element throws first", async () => {
      function Guard(): React.ReactNode {
        notFound();
      }
      function InterceptLayout(props: Record<string, unknown>): React.ReactNode {
        return React.createElement(Guard, null, props.children as React.ReactNode);
      }
      const { errors, finished, rendered } = await renderSourceLayoutBeside(InterceptLayout);
      expect(rendered).toBe(true);
      expect(await finished).toContain("source layout");
      expect(errors).toHaveLength(1);
    });

    it("lets the source layouts render when the layout leaves out its children", async () => {
      function InterceptLayout(): React.ReactNode {
        return React.createElement("aside", null, "intercept shell");
      }
      const { errors, finished, rendered } = await renderSourceLayoutBeside(InterceptLayout);
      expect(rendered).toBe(true);
      expect(await finished).toContain("intercept shell");
      expect(errors).toHaveLength(0);
    });

    it("lets the source layouts render while the layout suspends inside loading UI", async () => {
      let resolveLayout!: () => void;
      const layoutData = new Promise<void>((resolve) => {
        resolveLayout = resolve;
      });
      function InterceptLayout(props: Record<string, unknown>): React.ReactNode {
        React.use(layoutData);
        return props.children as React.ReactNode;
      }
      function InterceptLoading(): React.ReactNode {
        return React.createElement("p", null, "intercept loading");
      }
      const { finished, rendered } = await renderSourceLayoutBeside(InterceptLayout, {
        interceptLoadings: [createSyntheticPageModule(InterceptLoading)],
        interceptLoadingTreePositions: [0],
      });
      resolveLayout();
      expect(rendered).toBe(true);
      expect(await finished).toContain("item");
    });

    // A synchronous intercepting page that suspends with use(), without
    // loading UI.
    function createSuspendingPage(): { page: unknown; resolve: () => void } {
      let resolve!: () => void;
      const pageData = new Promise<string>((resolvePageData) => {
        resolve = () => resolvePageData("photo");
      });
      function InterceptPage(): React.ReactNode {
        return React.createElement("p", null, React.use(pageData));
      }
      return { page: createSyntheticPageModule(InterceptPage), resolve };
    }

    it("renders the layout's Suspense fallback while the page suspends without loading UI", async () => {
      // Like Next.js, which reads the page's data only inside the layout's
      // children, the layout and its own fallback render while it suspends.
      function InterceptLayout(props: Record<string, unknown>): React.ReactNode {
        return React.createElement(
          "aside",
          null,
          "intercept shell",
          React.createElement(
            React.Suspense,
            { fallback: "layout spinner" },
            props.children as React.ReactNode,
          ),
        );
      }
      const { page, resolve } = createSuspendingPage();
      const { errors, finished, rendered } = await renderSourceLayoutBeside(InterceptLayout, {
        interceptPage: page,
      });
      resolve();
      expect(rendered).toBe(true);
      const html = await finished;
      expect(html).toContain("intercept shell");
      expect(html).toContain("layout spinner");
      expect(html).toContain("photo");
      expect(errors).toHaveLength(0);
    });

    it("lets the source layouts render when the layout leaves out its suspending page", async () => {
      function InterceptLayout(): React.ReactNode {
        return React.createElement("aside", null, "intercept shell");
      }
      const { page, resolve } = createSuspendingPage();
      const { errors, finished, rendered } = await renderSourceLayoutBeside(InterceptLayout, {
        interceptPage: page,
      });
      resolve();
      expect(rendered).toBe(true);
      expect(await finished).toContain("intercept shell");
      expect(errors).toHaveLength(0);
    });
  });

  it("suspends a sibling intercepting page under its intercepting loading UI", async () => {
    // The page is invoked ahead of its intercepting layouts, but a use()
    // suspension still shows the loading.tsx inside them.
    const pageData = new Promise<string>(() => {});
    function InterceptPage(): React.ReactNode {
      return React.createElement("p", null, React.use(pageData));
    }
    function InterceptLayout(props: Record<string, unknown>): React.ReactNode {
      return React.createElement("aside", null, props.children as React.ReactNode);
    }
    function InterceptLoading(): React.ReactNode {
      return React.createElement("p", null, "intercept loading");
    }
    const result = await buildPageElements(
      createBaseOptions({
        route: createSyntheticRoute({
          page: createSyntheticPageModule(() => null),
          routeSegments: ["feed"],
          pattern: "/feed",
        }),
        routePath: "/feed/photo/1",
        opts: {
          interceptBranchSegments: ["(.)photo", "[id]"],
          interceptLayouts: [createSyntheticPageModule(InterceptLayout)],
          interceptLayoutSegments: [["(.)photo"]],
          interceptLoadings: [createSyntheticPageModule(InterceptLoading)],
          interceptLoadingTreePositions: [1],
          interceptPage: createSyntheticPageModule(InterceptPage),
          interceptParams: { id: "1" },
          interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
          interceptSourcePageSegments: ["feed", "(.)photo", "[id]"],
        },
      }),
    );
    const pageEntry = (result as Record<string, React.ReactNode>)["page:/feed/photo/1"];

    // renderToString renders the nearest Suspense fallback for a suspension.
    const { renderToString } = await import("react-dom/server");
    const html = renderToString(React.createElement(React.Fragment, null, pageEntry));

    expect(html).toContain("<aside>");
    expect(html).toContain("intercept loading");
  });

  it("renders a sibling intercepting page before source layouts that consume its request state", async () => {
    // The intercepting page initializes request state, as with next-intl's
    // setRequestLocale(), before the source layout reads it, through an async
    // pass-through intercepting layout.
    let requestLocale = "en";
    async function LocalePage({ params }: { params: Promise<{ locale: string }> }) {
      const { locale } = await params;
      requestLocale = locale;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      return React.createElement("main", null, `page:${requestLocale}`);
    }
    function LocaleLayout(props: Record<string, unknown>) {
      return React.createElement(
        "section",
        null,
        `layout:${requestLocale}`,
        props.children as React.ReactNode,
      );
    }
    async function InterceptLayout(props: Record<string, unknown>) {
      await props.params;
      return props.children as React.ReactNode;
    }
    const result = await buildPageElements(
      createBaseOptions({
        route: createSyntheticRoute({
          layouts: [createSyntheticPageModule(LocaleLayout)],
          layoutTreePositions: [1],
          page: createSyntheticPageModule(() => null),
          routeSegments: ["[locale]"],
          pattern: "/:locale",
        }),
        params: { locale: "de" },
        routePath: "/de/photo",
        opts: {
          interceptBranchSegments: ["(.)photo"],
          interceptLayouts: [createSyntheticPageModule(InterceptLayout)],
          interceptLayoutSegments: [["(.)photo"]],
          interceptPage: createSyntheticPageModule(LocalePage),
          interceptParams: { locale: "de" },
          interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
          interceptSourcePageSegments: ["[locale]", "(.)photo"],
        },
      }),
    );
    const html = await renderRouteEntry(result, result[APP_ROUTE_KEY] as string);

    expect(html).toContain("layout:de");
    expect(html).toContain("page:de");
    expect(html).not.toContain("layout:en");
  });

  it("keys sibling interception pages by target graph and bound params", async () => {
    function InterceptPage(): React.ReactNode {
      return React.createElement("div", null, "Intercepted");
    }

    const buildIdentity = async (
      source: string,
      sourceId: string,
      id: string,
      targetRouteGraphId: string | null = "graph-route:/photo/:id",
      interceptionGraphId = "graph-interception:/feed->/photo/:slug",
    ): Promise<string | undefined> => {
      const route = createSyntheticRoute({
        ids: {
          layouts: [],
          page: `graph-page:/${source}`,
          rootBoundary: null,
          route: `graph-route:/${source}`,
          routeHandler: null,
          slots: {},
          templates: [],
        },
        page: createSyntheticPageModule(() => React.createElement("div", null, "Source")),
        layouts: [],
        routeSegments: [source, "[sourceId]"],
        pattern: `/${source}/:sourceId`,
      });
      const result = await buildPageElements(
        createBaseOptions({
          route,
          params: { sourceId },
          routePath: `/photo/${id}`,
          opts: {
            interceptGraphId: interceptionGraphId,
            interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
            interceptPage: createSyntheticPageModule(InterceptPage),
            interceptParams: { slug: id },
            interceptSourcePageSegments: [source, "(.)photo", "[slug]"],
            interceptTargetPatternParts: ["photo", ":slug"],
            interceptTargetRouteGraphId: targetRouteGraphId,
          },
        }),
      );

      return AppElementsWire.readMetadata(result).bfcacheSegmentIdentities[`page:/photo/${id}`];
    };

    const first = await buildIdentity("feed", "a", "42");
    expect(first).toBeDefined();
    expect(await buildIdentity("feed", "a", "42")).toBe(first);
    expect(await buildIdentity("feed", "a", "43")).not.toBe(first);
    expect(await buildIdentity("feed", "b", "42")).not.toBe(first);
    expect(await buildIdentity("gallery", "a", "42")).not.toBe(first);
    expect(await buildIdentity("feed", "a", "42", null)).toBe(first);
    expect(
      await buildIdentity("feed", "a", "42", null, "graph-interception:/feed->/album/:slug"),
    ).not.toBe(first);
  });

  it("keys a sibling intercept's segment levels by the intercepting route's segments", () => {
    const photo = JSON.stringify(["(.)", "photo"]);
    const layout = createSyntheticPageModule(() => null);
    expect(
      resolveSiblingInterceptSegmentKeys(
        ["gallery", "(.)photo", "[id]"],
        ["gallery"],
        null,
        {},
        {
          id: "1",
        },
      ),
    ).toEqual(["gallery", photo, "id|1|d"]);
    // A dynamic marker segment keys per value, as in Next.js.
    expect(
      resolveSiblingInterceptSegmentKeys(["shots", "(.)[id]"], ["shots"], null, {}, { id: "2" }),
    ).toEqual(["shots", JSON.stringify(["(.)", "id|2|d"])]);
    // The levels stop above the intercepting route's first layout or boundary,
    // which render inside its page element.
    expect(
      resolveSiblingInterceptSegmentKeys(
        ["gallery", "(.)photo", "[id]"],
        ["gallery"],
        { interceptLayouts: [layout], interceptLayoutSegments: [["photo"]] },
        {},
        { id: "1" },
      ),
    ).toEqual(["gallery"]);
    expect(
      resolveSiblingInterceptSegmentKeys(
        ["gallery", "(.)photo", "[id]"],
        ["gallery"],
        { interceptLoadingTreePositions: [2] },
        {},
        { id: "1" },
      ),
    ).toEqual(["gallery", photo]);
  });

  it("keys a sibling intercept's levels above the marker by the rendered route's params", () => {
    // The rendered /teams/a route's spine keeps its own value, even when the
    // intercepted URL binds the same param name to another one.
    expect(
      resolveSiblingInterceptSegmentKeys(
        ["teams", "[team]", "(.)[member]"],
        ["teams", "[team]"],
        null,
        { team: "a" },
        { team: "b", member: "m1" },
      ),
    ).toEqual(["teams", "team|a|d", JSON.stringify(["(.)", "member|m1|d"])]);
  });

  it("keeps route template keys when the rendered route is not the marker's parent", () => {
    // A deeper source, e.g. /gallery/photo/2 intercepting /gallery/photo/3.
    expect(
      resolveSiblingInterceptSegmentKeys(
        ["gallery", "(.)photo", "[id]"],
        ["gallery", "photo", "[id]"],
        null,
        { id: "2" },
        { id: "3" },
      ),
    ).toBeNull();
    // A sibling route group that does not own the marker.
    expect(
      resolveSiblingInterceptSegmentKeys(
        ["(shop)", "gallery", "(.)photo", "[id]"],
        ["(site)", "gallery"],
        null,
        {},
        { id: "1" },
      ),
    ).toBeNull();
  });

  it("keeps interception context out of the error payload route ID", async () => {
    const route = createSyntheticRoute({
      page: createSyntheticPageModuleWithoutDefault(),
      layouts: [],
      routeSegments: ["intercepted"],
      pattern: "/intercepted",
    });

    const result = await buildPageElements(
      createBaseOptions({
        isProduction: true,
        route,
        routePath: "/intercepted",
        opts: { interceptionContext: "ctx-abc" } as Record<string, unknown>,
      }),
    );

    const record = result as Record<string, unknown>;
    expect(record[APP_ROUTE_KEY]).toBe("route:/intercepted");
    expect(record[APP_INTERCEPTION_CONTEXT_KEY]).toBe("ctx-abc");
  });

  it("computes root layout tree path for error payload when layouts exist", async () => {
    const route = createSyntheticRoute({
      page: createSyntheticPageModuleWithoutDefault(),
      layouts: [createSyntheticPageModule(() => null), createSyntheticPageModule(() => null)],
      layoutTreePositions: [0, 1],
      routeSegments: ["dashboard", "settings"],
      pattern: "/dashboard/settings",
    });

    const result = await buildPageElements(createBaseOptions({ route, isProduction: true }));

    const record = result as Record<string, unknown>;
    expect(record[APP_ROOT_LAYOUT_KEY]).toBe("/");
    expect(record[APP_LAYOUT_IDS_KEY]).toEqual(["layout:/", "layout:/dashboard"]);
  });

  it("constructs a full element tree for a page with a default export", async () => {
    function TestPage(): React.ReactNode {
      return React.createElement("div", null, "Hello");
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(TestPage),
      layouts: [],
      routeSegments: ["hello"],
      pattern: "/hello",
    });

    const result = await buildPageElements(createBaseOptions({ route, routePath: "/hello" }));

    const record = result as Record<string, unknown>;
    // Normal flow: the element tree has both route and page payload IDs.
    expect(record[APP_ROUTE_KEY]).toBe("route:/hello");
    expect(Object.prototype.hasOwnProperty.call(record, "page:/hello")).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(record, "route:/hello")).toBe(true);
  });

  it("tags the route page's notFound() as the page's, apart from a layout's", async () => {
    // When a slot's own not-found catches the slot's notFound(), the
    // document's fallback keeps the layout rendering the slot for the page's
    // own copy. An untagged one, such as a layout's or a template's, is
    // caught above that layout.
    const digest = "NEXT_HTTP_ERROR_FALLBACK;404";
    const decoded = Object.assign(new Error(digest), { digest });
    const caughtInSlot = tagAppPageSlotError(
      Object.assign(new Error(digest), { digest }),
      0,
      "slot:team:/:0",
    );
    const thrownByPage = async (page: () => unknown) => {
      const result = await buildPageElements(
        createBaseOptions({
          route: createSyntheticRoute({
            page: createSyntheticPageModule(page),
            layouts: [],
            routeSegments: ["hello"],
            pattern: "/hello",
          }),
          routePath: "/hello",
        }),
      );
      const invoker = (function find(node: unknown): React.ReactElement | null {
        if (!React.isValidElement<Record<string, unknown>>(node)) return null;
        if (typeof node.type === "function" && node.type.name === "PageInvoker") return node;
        for (const value of Object.values(node.props)) {
          const found = find(value);
          if (found) return found;
        }
        return null;
      })((result as Record<string, unknown>)["page:/hello"]);
      if (!invoker) throw new Error("expected the page's invoker");
      try {
        await (invoker.type as () => unknown)();
      } catch (error) {
        return error;
      }
      throw new Error("expected the page to throw");
    };

    for (const page of [
      () => notFound(),
      async () => {
        await Promise.resolve();
        notFound();
      },
    ]) {
      const fromPage = await thrownByPage(page);
      expect(resolveAppPageShellSpecialError(decoded, [fromPage, caughtInSlot])).toEqual({
        kind: "http-access-fallback",
        statusCode: 404,
      });
      expect(resolveAppPageCaughtAccessBoundaries(decoded, [fromPage, caughtInSlot])).toEqual([
        APP_PAGE_NOT_FOUND_BOUNDARY_ID,
        "slot:team:/:0",
      ]);
    }
    let fromLayout: unknown;
    try {
      notFound();
    } catch (error) {
      fromLayout = error;
    }
    expect(resolveAppPageShellSpecialError(decoded, [fromLayout, caughtInSlot])).toMatchObject({
      slotLayoutIndex: 0,
    });
  });

  it("keys rewritten page elements by the matched route rather than the visible pathname", async () => {
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(() => React.createElement("div", null, "Rewritten")),
      layouts: [],
      routeSegments: ["matched"],
      pattern: "/matched",
    });

    const result = await buildPageElements({
      ...createBaseOptions({ route, routePath: "/matched" }),
      displayPathname: "/visible",
    });

    const record = result as Record<string, unknown>;
    expect(record[APP_ROUTE_KEY]).toBe("route:/matched");
    expect(Object.prototype.hasOwnProperty.call(record, "page:/matched")).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(record, "route:/matched")).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(record, "page:/visible")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(record, "route:/visible")).toBe(false);
  });

  it.each([
    ["memo", React.memo(() => React.createElement("div", null, "memo page"))],
    [
      "forwardRef",
      React.forwardRef(function ForwardRefPage() {
        return React.createElement("div", null, "forwardRef page");
      }),
    ],
    [
      "lazy",
      React.lazy(async () => ({
        default: () => React.createElement("div", null, "lazy page"),
      })),
    ],
  ] as const)("renders a %s page export through React", async (_kind, PageComponent) => {
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(PageComponent),
      layouts: [],
      routeSegments: ["exotic"],
      pattern: "/exotic",
    });

    const result = await buildPageElements(
      createBaseOptions({ route, routePath: "/exotic", searchParams: new URLSearchParams("q=ok") }),
    );

    await expect(
      renderNode((result as Record<string, React.ReactNode>)["page:/exotic"]),
    ).resolves.toContain("page");
  });

  it("renders memo page exports in parallel slots", async () => {
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(() => null),
      layouts: [],
      routeSegments: ["exotic-slot"],
      pattern: "/exotic-slot",
      slots: {
        modal: {
          layoutIndex: -1,
          name: "modal",
          page: createSyntheticPageModule(
            React.memo(() => React.createElement("div", null, "memo slot")),
          ),
          routeSegments: [],
        },
      },
    });

    const result = await buildPageElements(createBaseOptions({ route, routePath: "/exotic-slot" }));

    await expect(renderElementEntry(result, "slot:modal:/")).resolves.toContain("memo slot");
  });

  it("hands a client page to ClientPageRoot without sending searchParams through Flight", async () => {
    // Next.js's ClientPageRoot gets the query where the page renders, so the
    // RSC payload carries none and serializing it reads nothing.
    // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/client/components/client-page.tsx
    const ClientPage = createClientReference();
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(ClientPage),
      layouts: [],
      routeSegments: ["client-isr"],
      pattern: "/client-isr",
    });

    const result = await buildPageElements({
      ...createBaseOptions({
        route,
        routePath: "/client-isr",
        searchParams: new URLSearchParams("q=secret"),
      }),
      pageRequest: {
        ...createBaseOptions().pageRequest,
        isRscRequest: true,
        observePageSearchParamsAccess: true,
        searchParams: new URLSearchParams("q=secret"),
      },
    });
    const pageRoot = findElementOfType(
      (result as Record<string, React.ReactNode>)["page:/client-isr"],
      ClientPageRoot,
    );
    if (!pageRoot) {
      throw new Error("Expected ClientPageRoot element");
    }

    expect(pageRoot.props.Component).toBe(ClientPage);
    expect(Object.keys(pageRoot.props)).not.toContain("searchParams");
    expect(pageRoot.props.emptySearchParams).toBeUndefined();
    expect(Object.keys(pageRoot.props.pageProps as object)).toEqual(["params"]);
    expect(await serializeLikeFlight(pageRoot.props)).not.toContain("secret");
    expect(markDynamicUsageMock).not.toHaveBeenCalled();
    expect(markRenderRequestApiUsageMock).not.toHaveBeenCalled();
  });

  describe("client page searchParams policy", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    async function buildClientPageRoot(pageRequest: {
      isForceStatic?: boolean;
      isProduction?: boolean;
    }): Promise<React.ReactElement<Record<string, unknown>>> {
      const ClientPage = createClientReference();
      const route = createSyntheticRoute({
        page: createSyntheticPageModule(ClientPage),
        layouts: [],
        routeSegments: ["client-policy"],
        pattern: "/client-policy",
      });
      const result = await buildPageElements({
        ...createBaseOptions({
          route,
          routePath: "/client-policy",
          searchParams: new URLSearchParams(),
        }),
        pageRequest: {
          ...createBaseOptions().pageRequest,
          observePageSearchParamsAccess: pageRequest.isForceStatic !== true,
          searchParams: new URLSearchParams(),
          ...pageRequest,
        },
      });
      const pageRoot = findElementOfType(
        (result as Record<string, React.ReactNode>)["page:/client-policy"],
        ClientPageRoot,
      );
      if (!pageRoot) throw new Error("Expected ClientPageRoot element");
      return pageRoot;
    }

    it("tells the browser a force-static page reads an empty query", async () => {
      // The flag travels in Flight, so client navigations keep the page's
      // searchParams empty, as SSR renders them.
      const pageRoot = await buildClientPageRoot({ isForceStatic: true });

      expect(pageRoot.props.emptySearchParams).toBe(true);
    });

    it("keeps client page searchParams empty in a static export build", async () => {
      // Each page is rendered once without a query, so a read must not make
      // the page dynamic and drop it from the export.
      vi.stubEnv("__NEXT_CONFIG_OUTPUT", "export");

      expect((await buildClientPageRoot({ isProduction: true })).props.emptySearchParams).toBe(
        true,
      );
      // The dev server renders each request, with its query.
      expect(
        (await buildClientPageRoot({ isProduction: false })).props.emptySearchParams,
      ).toBeUndefined();
    });
  });

  it("drops the route searchParams from a client slot page's props", async () => {
    const ClientSlotPage = createClientReference();
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(() => null),
      layouts: [],
      routeSegments: ["client-slot"],
      pattern: "/client-slot",
      slots: {
        modal: {
          layoutIndex: -1,
          name: "modal",
          page: createSyntheticPageModule(ClientSlotPage),
          routeSegments: [],
        },
      },
    });

    const result = await buildPageElements({
      ...createBaseOptions({
        route,
        routePath: "/client-slot",
        searchParams: new URLSearchParams("q=secret"),
      }),
      pageRequest: {
        ...createBaseOptions().pageRequest,
        observePageSearchParamsAccess: true,
        searchParams: new URLSearchParams("q=secret"),
      },
    });
    // The slot entry wraps its page in a render-dependency component, so
    // render it to reach the ClientPageRoot element.
    await renderElementEntry(result, "slot:modal:/");
    const slotRootProps = clientPageRootProps.find((props) => props.Component === ClientSlotPage);
    if (!slotRootProps) {
      throw new Error("Expected ClientPageRoot to render the slot page");
    }

    expect(Object.keys(slotRootProps.pageProps as object)).not.toContain("searchParams");
    expect(await serializeLikeFlight(slotRootProps)).not.toContain("secret");
    expect(markRenderRequestApiUsageMock).not.toHaveBeenCalled();
  });

  it("renders a client page without searchParams directly when the request has none", async () => {
    const ClientPage = createClientReference();
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(ClientPage),
      layouts: [],
      routeSegments: ["client-boundary"],
      pattern: "/client-boundary",
    });

    const result = await buildPageElements(
      createBaseOptions({ route, routePath: "/client-boundary", searchParams: null }),
    );
    const pageElement = (result as Record<string, React.ReactNode>)["page:/client-boundary"];

    expect(React.isValidElement(pageElement) && pageElement.type).toBe(ClientPage);
    expect(findElementOfType(pageElement, ClientPageRoot)).toBeNull();
  });

  it("marks a class component page that reads searchParams dynamic without a query", async () => {
    // Kept consistent with function component pages: without a query this
    // used to be observed without marking the render dynamic. React 19's
    // Flight server can't render an ES class page at all, so this renders it
    // with React DOM.
    class ClassPage extends React.Component<{ searchParams: Record<string, unknown> }> {
      render(): React.ReactNode {
        return React.createElement("div", null, `q:${String(this.props.searchParams.q)}`);
      }
    }
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(ClassPage),
      layouts: [],
      routeSegments: ["class-page"],
      pattern: "/class-page",
    });

    const result = await buildPageElements({
      ...createBaseOptions({
        route,
        routePath: "/class-page",
        searchParams: new URLSearchParams(),
      }),
      pageRequest: {
        ...createBaseOptions().pageRequest,
        observePageSearchParamsAccess: true,
        searchParams: new URLSearchParams(),
      },
    });

    await expect(renderElementEntry(result, "page:/class-page")).resolves.toContain("q:undefined");
    expect(markDynamicUsageMock).toHaveBeenCalled();
    expect(markRenderRequestApiUsageMock).toHaveBeenCalledWith("searchParams");
  });

  it("attaches route-state slot bindings for active, default, and unmatched slots", async () => {
    function TestPage(): React.ReactNode {
      return React.createElement("div", null, "Hello");
    }
    function TestLayout({ children }: { children?: React.ReactNode }): React.ReactNode {
      return children;
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(TestPage),
      layouts: [createSyntheticPageModule(TestLayout)],
      layoutTreePositions: [0],
      routeSegments: ["dashboard"],
      pattern: "/dashboard",
      slots: {
        "team@dashboard/@team": {
          id: "slot:team:/",
          name: "team",
          page: createSyntheticPageModule(() => React.createElement("div", null, "team")),
          layoutIndex: 0,
          routeSegments: [],
        },
        "analytics@dashboard/@analytics": {
          id: "slot:analytics:/",
          name: "analytics",
          default: createSyntheticPageModule(() => React.createElement("div", null, "analytics")),
          layoutIndex: 0,
          routeSegments: null,
        },
        "reports@dashboard/@reports": {
          id: "slot:reports:/",
          name: "reports",
          layoutIndex: 0,
          routeSegments: null,
        },
      },
    });

    const result = await buildPageElements(createBaseOptions({ route, routePath: "/dashboard" }));
    const record = result as Record<string, unknown>;

    expect(record[APP_SLOT_BINDINGS_KEY]).toEqual([
      {
        ownerLayoutId: "layout:/",
        slotId: "slot:analytics:/",
        state: "default",
      },
      {
        ownerLayoutId: "layout:/",
        slotId: "slot:reports:/",
        state: "unmatched",
      },
      {
        activeRouteId: "route:/dashboard",
        ownerLayoutId: "layout:/",
        slotId: "slot:team:/",
        state: "active",
      },
    ]);
  });

  it("attaches the active route identity to a synthetic children page carrier", async () => {
    function TestPage(): React.ReactNode {
      return React.createElement("div", null, "Child page");
    }
    function TestLayout({ children }: { children?: React.ReactNode }): React.ReactNode {
      return children;
    }

    const route = createSyntheticRoute({
      childrenSlot: {
        id: "slot:children:/parent",
        ownerTreePath: "/parent",
        state: "active",
      },
      page: createSyntheticPageModule(TestPage),
      layouts: [createSyntheticPageModule(TestLayout)],
      layoutTreePositions: [1],
      routeSegments: ["parent", "[id]"],
      pattern: "/parent/:id",
    });

    const result = await buildPageElements(
      createBaseOptions({ route, routePath: "/parent/two", params: { id: "two" } }),
    );
    const record = result as Record<string, unknown>;

    expect(record[APP_SLOT_BINDINGS_KEY]).toEqual([
      {
        activeRouteId: "route:/parent/two",
        ownerLayoutId: "layout:/parent",
        slotId: "slot:children:/parent",
        state: "active",
      },
    ]);
    expect(record["slot:children:/parent"]).toBeDefined();

    const intercepted = (await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/photos/two",
        params: { id: "two" },
        opts: {
          interceptionContext: "/parent/two",
          interceptSlotId: "slot:modal:/parent",
          interceptSourceMatchedUrl: "/parent/two",
        },
      }),
    )) as Record<string, unknown>;
    expect(intercepted[APP_SLOT_BINDINGS_KEY]).toEqual([
      {
        activeRouteId: "route:/parent/two",
        ownerLayoutId: "layout:/parent",
        slotId: "slot:children:/parent",
        state: "active",
      },
    ]);
  });

  it("marks intercepted slot override bindings as active", async () => {
    function TestPage(): React.ReactNode {
      return React.createElement("div", null, "Hello");
    }
    function TestLayout({ children }: { children?: React.ReactNode }): React.ReactNode {
      return children;
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(TestPage),
      layouts: [createSyntheticPageModule(TestLayout), createSyntheticPageModule(TestLayout)],
      layoutTreePositions: [0, 1],
      routeSegments: ["feed"],
      pattern: "/feed",
      slots: {
        "modal@feed/@modal": {
          id: "slot:modal:/feed",
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: 1,
          routeSegments: null,
        },
      },
    });

    const result = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/photos/42",
        opts: {
          interceptionContext: "/feed",
          interceptSlotKey: "modal@feed/@modal",
          interceptPage: createSyntheticPageModule(() =>
            React.createElement("div", null, "Intercepted"),
          ),
          interceptParams: { id: "42" },
        } as Record<string, unknown>,
      }),
    );
    const record = result as Record<string, unknown>;

    expect(record[APP_SLOT_BINDINGS_KEY]).toEqual([
      {
        activeRouteId: "route:/photos/42",
        ownerLayoutId: "layout:/feed",
        slotId: "slot:modal:/feed",
        state: "active",
      },
    ]);
  });

  it("resolves intercepted slot segments from the owning slot and actual marker", async () => {
    function TestPage(): React.ReactNode {
      return React.createElement("div", null, "Page");
    }
    function TestLayout({
      children,
      modal,
    }: {
      children?: React.ReactNode;
      modal?: React.ReactNode;
    }) {
      const modalSegments = useSelectedLayoutSegments("modal");
      return React.createElement(
        "div",
        { "data-modal-segments": modalSegments.join("|") },
        children,
        modal,
      );
    }
    function SlotError(): React.ReactNode {
      return React.createElement("div", null, "Slot error");
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(TestPage),
      layouts: [createSyntheticPageModule(TestLayout)],
      layoutTreePositions: [0],
      routeSegments: ["feed"],
      pattern: "/feed",
      slots: {
        "modal@(shell)/@outer/sub/@modal": {
          id: "slot:modal:/",
          name: "modal",
          default: createSyntheticPageModule(() => null),
          error: { default: SlotError },
          layoutIndex: 0,
          routeSegments: null,
          slotPatternParts: ["interception-dyn-seg", ":catchAll+"],
          slotParamNames: ["catchAll"],
        },
      },
    });

    const result = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/foo/1",
        opts: {
          interceptionContext: "/feed",
          interceptSlotKey: "modal@(shell)/@outer/sub/@modal",
          interceptPage: createSyntheticPageModule(() =>
            React.createElement("div", null, "Intercepted"),
          ),
          interceptParams: { username: "foo", id: "1" },
          interceptSourcePageSegments: [
            "(shell)",
            "@outer",
            "sub",
            "@modal",
            "before",
            "(group)",
            "(.)[username]",
            "@nested",
            "(nested)",
            "[id]",
          ],
        } as Record<string, unknown>,
      }),
    );

    const interceptedSegments = resolveInterceptedSlotSegments(
      [
        "(shell)",
        "@outer",
        "sub",
        "@modal",
        "before",
        "(group)",
        "(.)[username]",
        "@nested",
        "(nested)",
        "[id]",
      ],
      "modal@(shell)/@outer/sub/@modal",
    );
    const html = await renderRouteEntry(result, result[APP_ROUTE_KEY] as string);
    // As Next.js 16.4.6's loader tree names the slot's directories: the
    // groups stay, the dynamic marker segment reads its value, and the nested
    // @nested slot is a `(__SLOT__)` segment of its own (shared/lib/segment.ts).
    expect(html).toContain(
      'data-modal-segments="(__SLOT__)|before|(group)|foo|(__SLOT__)|(nested)|1"',
    );
    expect(interceptedSegments).toEqual(["before", "[username]", "[id]"]);
    expect(
      resolveInterceptedSlotIdentitySegments(
        [
          "(shell)",
          "@outer",
          "sub",
          "@modal",
          "before",
          "(group)",
          "(.)[username]",
          "@nested",
          "(nested)",
          "[id]",
        ],
        "modal@(shell)/@outer/sub/@modal",
      ),
    ).toEqual([
      { marker: null, paramSource: "route", segment: "before" },
      { marker: null, paramSource: "route", segment: "(group)" },
      { marker: "(.)", paramSource: "slot", segment: "[username]" },
      { marker: null, paramSource: "slot", segment: "(nested)" },
      { marker: null, paramSource: "slot", segment: "[id]" },
    ]);
    expect(
      resolveAppPageRouteStateKey(interceptedSegments ?? [], { username: "foo", id: "1" }),
    ).toBe(JSON.stringify(["before", "username|foo|d", "id|1|d"]));
  });

  it("resolves the interception marker owned by a nested parallel slot", () => {
    const sourceSegments = ["feed", "@outer", "(.)photo", "@inner", "(.)comments", "[id]"];
    const slotKey = "inner@feed/@outer/(.)photo/@inner";

    expect(resolveInterceptedSlotIdentitySegments(sourceSegments, slotKey)).toEqual([
      { marker: "(.)", paramSource: "slot", segment: "comments" },
      { marker: null, paramSource: "slot", segment: "[id]" },
    ]);
    expect(resolveInterceptedSlotSegments(sourceSegments, slotKey)).toEqual(["comments", "[id]"]);
  });

  // Next.js 16.4.6's useSelectedLayoutSegments(slot) reads the slot's loader
  // tree, which names the intercepting route's directories as they are
  // (probed with `next build` + `next start`, webpack and Turbopack, in
  // cloudflare/vinext#4998).
  it.each([
    {
      name: "a static segment keeps its interception marker",
      sourceSegments: ["@modal", "sub", "(.)target", "[id]"],
      expected: ["sub", "(.)target", "[id]"],
    },
    {
      name: "a dynamic marker segment reads its param",
      sourceSegments: ["@modal", "(.)[username]", "[id]"],
      expected: ["[username]", "[id]"],
    },
    {
      name: "a slot nested inside the slot is its own (__SLOT__) segment",
      sourceSegments: ["@modal", "(.)test-nested", "@sidebar"],
      expected: ["(.)test-nested", "(__SLOT__)"],
    },
    {
      name: "(..) climbs no levels and a route group stays",
      sourceSegments: ["feed", "@modal", "(g)", "(..)photos", "[id]"],
      expected: ["(g)", "(..)photos", "[id]"],
      slotKey: "modal@feed/@modal",
    },
  ])("resolves an intercepted slot's selected segments: $name", (testCase) => {
    expect(
      resolveInterceptedSlotSelectedSegments(
        testCase.sourceSegments,
        testCase.slotKey ?? "modal@@modal",
      ),
    ).toEqual(testCase.expected);
  });

  // A layout of the intercepting route renders its page in @sidebar. Below
  // it, Next.js's getSelectedLayoutSegmentPath takes the node's `children`
  // when the layout declares ordinary route content, else its first parallel
  // route, which is the slot of the page being rendered
  // (shared/lib/segment.ts, next-app-loader's resolveParallelSegments).
  const sidebarLayout = (otherSlots: { isDefault: boolean; name: string }[]) => ({
    layoutPageSlots: ["sidebar"],
    layoutSegments: [["test-nested"]],
    layoutSlots: otherSlots.map((slot) => ({ ...slot, layoutIndex: 0, segmentCount: 0 })),
  });
  it.each([
    {
      name: "children declared with a page goes into children",
      sourceSegments: ["@modal", "(.)test-nested", "@sidebar"],
      otherSlots: [{ isDefault: false, name: "children" }],
      expected: ["(.)test-nested"],
    },
    {
      name: "children declared with a page below goes into its segments",
      sourceSegments: ["@modal", "(.)test-nested", "@sidebar", "deeper"],
      otherSlots: [{ isDefault: false, name: "children" }],
      expected: ["(.)test-nested", "deeper"],
    },
    {
      name: "children rendering their default is __DEFAULT__",
      sourceSegments: ["@modal", "(.)test-nested", "@sidebar"],
      otherSlots: [{ isDefault: true, name: "children" }],
      expected: ["(.)test-nested", "__DEFAULT__"],
    },
    {
      name: "without children it follows the page's slot, not another one",
      sourceSegments: ["@modal", "(.)test-nested", "@sidebar", "deeper"],
      otherSlots: [{ isDefault: true, name: "panel" }],
      expected: ["(.)test-nested", "(__SLOT__)", "deeper"],
    },
  ])("walks an intercepting layout's branch like Next.js: $name", (testCase) => {
    expect(
      resolveInterceptedSlotSelectedSegments(
        testCase.sourceSegments,
        "modal@@modal",
        sidebarLayout(testCase.otherSlots),
      ),
    ).toEqual(testCase.expected);
  });

  // A folder without a layout still has a `children` parallel route in
  // Next.js's loader tree when it declares one, and getSelectedLayoutSegmentPath
  // (shared/lib/segment.ts:36-69) takes it before the page's own slot.
  it.each([
    {
      name: "children with a page below goes into its segments",
      sourceSegments: ["@modal", "(.)test-nested", "@sidebar", "deeper"],
      branchChildren: [{ depth: 1, isDefault: false }],
      expected: ["(.)test-nested", "deeper"],
    },
    {
      name: "children rendering their default is __DEFAULT__",
      sourceSegments: ["@modal", "(.)test-nested", "@sidebar", "deeper"],
      branchChildren: [{ depth: 1, isDefault: true }],
      expected: ["(.)test-nested", "__DEFAULT__"],
    },
    {
      name: "an undeclared children follows the page's slot",
      sourceSegments: ["@modal", "(.)test-nested", "@sidebar", "deeper"],
      branchChildren: [],
      expected: ["(.)test-nested", "(__SLOT__)", "deeper"],
    },
  ])("walks a layout-less folder's children like Next.js: $name", (testCase) => {
    expect(
      resolveInterceptedSlotSelectedSegments(testCase.sourceSegments, "modal@@modal", {
        branchChildren: testCase.branchChildren,
        layoutPageSlots: [],
        layoutSegments: [],
        layoutSlots: [],
      }),
    ).toEqual(testCase.expected);
  });

  // Next.js's layout-router gives each layout the tree below its segment.
  it.each([
    {
      name: "the page's slot, a missing children and a default slot",
      sourceSegments: ["@modal", "(.)test-nested", "@sidebar"],
      otherSlots: [{ isDefault: true, name: "panel" }],
      expected: { sidebar: ["(__SLOT__)"], children: [], panel: ["__DEFAULT__"] },
    },
    {
      name: "a slot with its own page at the path below",
      sourceSegments: ["@modal", "(.)test-nested", "@sidebar", "deeper"],
      otherSlots: [{ isDefault: false, name: "panel" }],
      expected: {
        sidebar: ["(__SLOT__)", "deeper"],
        children: [],
        panel: ["(__SLOT__)", "deeper"],
      },
    },
    {
      name: "declared children beside the page's slot",
      sourceSegments: ["@modal", "(.)test-nested", "@sidebar", "deeper"],
      otherSlots: [{ isDefault: false, name: "children" }],
      expected: { sidebar: ["(__SLOT__)", "deeper"], children: ["deeper"] },
    },
  ])("gives an intercepting layout the segments below it: $name", (testCase) => {
    expect(
      resolveInterceptedSlotLayoutSegmentMaps(
        testCase.sourceSegments,
        "modal@@modal",
        sidebarLayout(testCase.otherSlots),
      ),
    ).toEqual([testCase.expected]);
  });

  it("gives an intercepting layout rendering its page in children the segments below it", () => {
    expect(
      resolveInterceptedSlotLayoutSegmentMaps(["@modal", "(.)photos", "[id]"], "modal@@modal", {
        layoutPageSlots: ["children"],
        layoutSegments: [["photos"]],
        layoutSlots: [],
      }),
    ).toEqual([{ children: ["[id]"] }]);
  });

  it("renders an intercepting layout's own segments", async () => {
    function TestPage() {
      return React.createElement("div", null, "Page");
    }
    function RootLayout({
      children,
      modal,
    }: {
      children?: React.ReactNode;
      modal?: React.ReactNode;
    }) {
      return React.createElement("div", null, children, modal);
    }
    function PhotosLayout({ children }: { children?: React.ReactNode }) {
      const segments = useSelectedLayoutSegments();
      return React.createElement(
        "section",
        { "data-photos-layout-segments": segments.join("|") },
        children,
      );
    }
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(TestPage),
      layouts: [createSyntheticPageModule(RootLayout)],
      layoutTreePositions: [0],
      routeSegments: [],
      pattern: "/",
      slots: {
        "modal@@modal": {
          id: "slot:modal:/",
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: 0,
          routeSegments: null,
        },
      },
    });

    const result = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/photos/7",
        opts: {
          interceptionContext: "/",
          interceptSlotKey: "modal@@modal",
          interceptPage: createSyntheticPageModule(() =>
            React.createElement("div", null, "Intercepted photo"),
          ),
          interceptParams: { id: "7" },
          interceptSourcePageSegments: ["@modal", "(.)photos", "[id]"],
          interceptBranchSegments: ["photos", "[id]"],
          interceptLayouts: [createSyntheticPageModule(PhotosLayout)],
          interceptLayoutSegments: [["photos"]],
          interceptLayoutPageSlots: ["children"],
          interceptLayoutSlots: [],
        } as Record<string, unknown>,
      }),
    );

    const html = await renderRouteEntry(result, result[APP_ROUTE_KEY] as string);
    expect(html).toContain('data-photos-layout-segments="7"');
  });

  it("renders an intercepted static segment's marker in the slot's selected segments", async () => {
    function TestPage() {
      return React.createElement("div", null, "Page");
    }
    function TestLayout({
      children,
      modal,
    }: {
      children?: React.ReactNode;
      modal?: React.ReactNode;
    }) {
      const modalSegments = useSelectedLayoutSegments("modal");
      return React.createElement(
        "div",
        { "data-modal-segments": modalSegments.join("|") },
        children,
        modal,
      );
    }
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(TestPage),
      layouts: [createSyntheticPageModule(TestLayout)],
      layoutTreePositions: [0],
      routeSegments: ["sub"],
      pattern: "/sub",
      slots: {
        "modal@@modal": {
          id: "slot:modal:/",
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: 0,
          routeSegments: null,
        },
      },
    });

    const result = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/sub/target/42",
        opts: {
          interceptionContext: "/sub",
          interceptSlotKey: "modal@@modal",
          interceptPage: createSyntheticPageModule(() =>
            React.createElement("div", null, "Intercepted sub target"),
          ),
          interceptParams: { id: "42" },
          interceptSourcePageSegments: ["@modal", "sub", "(.)target", "[id]"],
        } as Record<string, unknown>,
      }),
    );

    const html = await renderRouteEntry(result, result[APP_ROUTE_KEY] as string);
    expect(html).toContain('data-modal-segments="(__SLOT__)|sub|(.)target|42"');
  });

  it.each([
    {
      expected: ["products", "[category]", "account", "[id]", "[[...rest]]"],
      markerSegment: "(.)account",
    },
    {
      expected: ["products", "account", "[id]", "[[...rest]]"],
      markerSegment: "(..)account",
    },
    {
      expected: ["account", "[id]", "[[...rest]]"],
      markerSegment: "(..)(..)account",
    },
    {
      expected: ["account", "[id]", "[[...rest]]"],
      markerSegment: "(...)account",
    },
  ])(
    "applies $markerSegment traversal before resolving intercepted dynamic segments",
    ({ expected, markerSegment }) => {
      expect(
        resolveInterceptedSlotSegments(
          [
            "root",
            "shop",
            "@modal",
            "products",
            "[category]",
            markerSegment,
            "[id]",
            "[[...rest]]",
          ],
          "modal@root/shop/@modal",
        ),
      ).toEqual(expected);
    },
  );

  it("uses the source route identity for intercepted source-route payload keys", async () => {
    function TestPage(): React.ReactNode {
      return React.createElement("div", null, "Feed");
    }
    function TestLayout({ children }: { children?: React.ReactNode }): React.ReactNode {
      return children;
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(TestPage),
      layouts: [createSyntheticPageModule(TestLayout), createSyntheticPageModule(TestLayout)],
      layoutTreePositions: [0, 1],
      routeSegments: ["feed"],
      pattern: "/feed",
      slots: {
        "modal@feed/@modal": {
          id: "slot:modal:/feed",
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: 1,
          routeSegments: null,
        },
      },
    });

    const result = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/photos/42",
        opts: {
          interceptionContext: "/feed",
          interceptSourceMatchedUrl: "/feed",
          interceptSlotId: "slot:modal:/feed",
          interceptSlotKey: "modal@feed/@modal",
          interceptPage: createSyntheticPageModule(() =>
            React.createElement("div", null, "Intercepted"),
          ),
          interceptParams: { id: "42" },
        } as Record<string, unknown>,
      }),
    );
    const record = result as Record<string, unknown>;

    expect(record[APP_ROUTE_KEY]).toBe("route:/feed");
    expect(Object.prototype.hasOwnProperty.call(record, "route:/feed")).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(record, "page:/feed")).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(record, "route:/photos/42\0/feed")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(record, "page:/photos/42\0/feed")).toBe(false);
    expect(record[APP_INTERCEPTION_KEY]).toEqual({
      sourceMatchedUrl: "/feed",
      sourceRouteId: "route:/feed",
      slotId: "slot:modal:/feed",
      targetMatchedUrl: "/photos/42",
      targetRouteId: "route:/photos/42",
    });
  });

  it("normalizes encoded interception proof paths before encoding route IDs", async () => {
    function TestPage(): React.ReactNode {
      return React.createElement("div", null, "Hello");
    }
    function TestLayout({ children }: { children?: React.ReactNode }): React.ReactNode {
      return children;
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(TestPage),
      layouts: [createSyntheticPageModule(TestLayout), createSyntheticPageModule(TestLayout)],
      layoutTreePositions: [0, 1],
      routeSegments: ["café"],
      pattern: "/café",
      slots: {
        "modal@café/@modal": {
          id: "slot:modal:/!Y2Fm6Q",
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: 1,
          routeSegments: null,
        },
      },
    });

    const result = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/photos/caf%C3%A9",
        opts: {
          interceptionContext: "/caf%C3%A9",
          interceptSourceMatchedUrl: "/caf%C3%A9",
          interceptSlotId: "slot:modal:/!Y2Fm6Q",
          interceptSlotKey: "modal@café/@modal",
          interceptPage: createSyntheticPageModule(() =>
            React.createElement("div", null, "Intercepted"),
          ),
          interceptParams: { id: "café" },
        } as Record<string, unknown>,
      }),
    );
    const record = result as Record<string, unknown>;

    expect(record[APP_INTERCEPTION_KEY]).toEqual({
      sourceMatchedUrl: "/café",
      sourceRouteId: "route:/café",
      slotId: "slot:modal:/!Y2Fm6Q",
      targetMatchedUrl: "/photos/café",
      targetRouteId: "route:/photos/café",
    });
  });

  it("uses wire slot ids only as payload addresses", async () => {
    function TestPage(): React.ReactNode {
      return React.createElement("div", null, "Hello");
    }
    function TestLayout({ children }: { children?: React.ReactNode }): React.ReactNode {
      return children;
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(TestPage),
      layouts: [createSyntheticPageModule(TestLayout), createSyntheticPageModule(TestLayout)],
      layoutTreePositions: [0, 1],
      routeSegments: ["feed"],
      pattern: "/feed",
      slots: {
        "modal@feed/@modal": {
          id: "slot:modal:/wrong",
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: 1,
          routeSegments: null,
        },
      },
    });

    const elements = await buildPageElements(createBaseOptions({ route, routePath: "/feed" }));
    const wireSlotId = AppElementsWire.encodeSlotId("modal", "/feed");
    const identities = AppElementsWire.readMetadata(elements).bfcacheSegmentIdentities;

    expect(elements[wireSlotId]).toBeDefined();
    expect(Object.hasOwn(elements, "slot:modal:/wrong")).toBe(false);
    expect(JSON.parse(identities[wireSlotId])).toContain("slot:modal:/wrong");
  });

  it("does NOT call markDynamicUsage while wiring searchParams into the render tree", async () => {
    function SearchPage(): React.ReactNode {
      return React.createElement("div", null, "Search");
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(SearchPage),
      layouts: [],
      routeSegments: ["search"],
      pattern: "/search",
    });

    const result = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/search",
        searchParams: new URLSearchParams(""),
      }),
    );
    const record = result as Record<string, unknown>;
    const pageElement = record["page:/search"];
    expect(
      React.isValidElement<{ searchParams?: Promise<Record<string, unknown>> }>(pageElement),
    ).toBe(true);

    if (!React.isValidElement<{ searchParams?: Promise<Record<string, unknown>> }>(pageElement)) {
      throw new Error("Expected page element");
    }

    expect(markDynamicUsageMock).not.toHaveBeenCalled();
    expect(markRenderRequestApiUsageMock).not.toHaveBeenCalled();
  });

  it("keeps loading-boundary render-tree searchParams status inspection inert", async () => {
    const { searchParams } = await buildSearchPageSearchParams({ loadingBoundary: true });

    Reflect.get(searchParams, "status");

    expect(markDynamicUsageMock).not.toHaveBeenCalled();
    expect(markRenderRequestApiUsageMock).not.toHaveBeenCalled();
  });

  it("keeps non-loading render-tree searchParams await inert", async () => {
    const { searchParams } = await buildSearchPageSearchParams();

    await searchParams;

    expect(markDynamicUsageMock).not.toHaveBeenCalled();
    expect(markRenderRequestApiUsageMock).not.toHaveBeenCalled();
  });

  it("keeps loading-boundary render-tree searchParams await inert without explicit observation", async () => {
    const { searchParams } = await buildSearchPageSearchParams({ loadingBoundary: true });

    await searchParams;

    expect(markDynamicUsageMock).not.toHaveBeenCalled();
    expect(markRenderRequestApiUsageMock).not.toHaveBeenCalled();
  });

  it("keeps a cached primary page query-inert through the React render path", async () => {
    await resetUseCacheRuntime();
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");

    let pageCalls = 0;
    let receivedPropKeys: string[] = [];
    const CachedPage = registerCachedFunction(
      async (props: { params: Promise<{ slug: string }> }): Promise<string> => {
        pageCalls++;
        receivedPropKeys = Object.keys(props);
        const resolvedParams = await props.params;
        return `primary:${resolvedParams.slug}`;
      },
      "/fixture/app/cached/page.tsx:default",
      "",
    );
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(CachedPage),
      loading: { default: () => null },
      layouts: [],
      routeSegments: ["cached"],
      pattern: "/cached",
    });

    await expectCachedRenderIgnoresQuery({
      expectedText: "primary:same",
      getCallCount: () => pageCalls,
      render: (query) => buildAndRenderElement(route, "page:/cached", query),
    });
    // The cache wrapper removes the `$$isPage` marker before user code runs.
    expect(receivedPropKeys).toEqual(["params", "searchParams"]);
  });

  it("keeps a cached active slot page query-inert through the React render path", async () => {
    await resetUseCacheRuntime();
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");

    function MainPage(): React.ReactNode {
      return React.createElement("div", null, "main");
    }

    let slotCalls = 0;
    const CachedSlotPage = registerCachedFunction(
      async ({ params }: { params: Promise<Record<string, unknown>> }): Promise<string> => {
        slotCalls++;
        await params;
        return "slot:cached";
      },
      "/fixture/app/cached/@modal/page.tsx:default",
      "",
    );
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(MainPage),
      loading: { default: () => null },
      layouts: [],
      routeSegments: ["cached"],
      pattern: "/cached",
      slots: {
        "@modal": {
          name: "modal",
          page: createSyntheticPageModule(CachedSlotPage),
          layoutIndex: -1,
          routeSegments: [],
        },
      },
    });

    await expectCachedRenderIgnoresQuery({
      expectedText: "slot:cached",
      getCallCount: () => slotCalls,
      render: (query) => buildAndRenderElement(route, "slot:modal:/", query),
    });
  });

  it("keeps a cached intercepting slot page query-inert through the React render path", async () => {
    await resetUseCacheRuntime();
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");

    function MainPage(): React.ReactNode {
      return React.createElement("div", null, "main");
    }

    let interceptCalls = 0;
    const CachedInterceptPage = registerCachedFunction(
      async ({ params }: { params: Promise<Record<string, unknown>> }): Promise<string> => {
        interceptCalls++;
        await params;
        return "intercept:cached";
      },
      "/fixture/app/cached/@modal/(.)photo/page.tsx:default",
      "",
    );
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(MainPage),
      loading: { default: () => null },
      layouts: [],
      routeSegments: ["cached"],
      pattern: "/cached",
      slots: {
        "@modal": {
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: -1,
          routeSegments: [],
        },
      },
    });
    const renderIntercept = async (query: string): Promise<string> => {
      const result = await buildPageElements(
        createBaseOptions({
          route,
          routePath: "/cached",
          searchParams: new URLSearchParams({ q: query }),
          opts: {
            interceptSlotKey: "@modal",
            interceptPage: createSyntheticPageModule(CachedInterceptPage),
          },
        }),
      );
      const record = result as Record<string, unknown>;
      const element = record["slot:modal:/"];
      if (!React.isValidElement(element)) {
        throw new Error("Expected intercepting slot element");
      }

      markDynamicUsageMock.mockClear();
      markRenderRequestApiUsageMock.mockClear();
      return renderElementEntry(result, "slot:modal:/");
    };

    await expectCachedRenderIgnoresQuery({
      expectedText: "intercept:cached",
      getCallCount: () => interceptCalls,
      render: renderIntercept,
    });
  });

  it("does NOT call markDynamicUsage just because the request query has content", async () => {
    function NoSearchPage(): React.ReactNode {
      return React.createElement("div", null, "No Search");
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(NoSearchPage),
      layouts: [],
      routeSegments: ["no-search"],
      pattern: "/no-search",
    });

    await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/no-search",
        searchParams: new URLSearchParams("q=test"),
      }),
    );

    expect(markDynamicUsageMock).not.toHaveBeenCalled();
    expect(markRenderRequestApiUsageMock).not.toHaveBeenCalled();
  });

  it("passes slot overrides when interception opts have a slot key and page", async () => {
    function InterceptPage(): React.ReactNode {
      return React.createElement("div", null, "Intercepted");
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(() => React.createElement("div", null, "Main")),
      layouts: [],
      routeSegments: ["feed"],
      pattern: "/feed",
    });

    const result = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/feed",
        opts: {
          interceptSlotKey: "modal",
          interceptPage: createSyntheticPageModule(InterceptPage),
          interceptLayouts: [
            createSyntheticPageModule(() => React.createElement("div", null, "Layout")),
          ],
          interceptParams: { id: "123" },
        } as Record<string, unknown>,
      }),
    );

    const record = result as Record<string, unknown>;
    expect(record[APP_ROUTE_KEY]).toBe("route:/feed");
    expect(Object.prototype.hasOwnProperty.call(record, "page:/feed")).toBe(true);
  });

  it("builds elements for a page that receives search params", async () => {
    function ParamPage(): React.ReactNode {
      return React.createElement("div", null, "Params");
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(ParamPage),
      layouts: [],
      routeSegments: ["user", "[id]"],
      pattern: "/user/[id]",
    });

    const params: AppPageParams = { id: "42" };

    const result = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/user/[id]",
        params,
        searchParams: new URLSearchParams("ref=source"),
      }),
    );

    const record = result as Record<string, unknown>;
    expect(record[APP_ROUTE_KEY]).toBe("route:/user/[id]");
    expect(Object.prototype.hasOwnProperty.call(record, "page:/user/[id]")).toBe(true);
  });

  it("passes page searchParams to active slot pages", async () => {
    function MainPage(): React.ReactNode {
      return React.createElement("div", null, "main");
    }
    let capturedSearchParams: PromiseLike<Record<string, unknown>> | undefined;
    function SlotPage(props: {
      searchParams: PromiseLike<Record<string, unknown>>;
    }): React.ReactNode {
      capturedSearchParams = props.searchParams;
      return React.createElement("span", null, "slot");
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(MainPage),
      layouts: [],
      routeSegments: ["feed"],
      pattern: "/feed",
      slots: {
        "@modal": {
          name: "modal",
          page: createSyntheticPageModule(SlotPage),
          layoutIndex: -1,
          routeSegments: [],
        },
      },
    });

    const result = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/feed",
        searchParams: new URLSearchParams("search=hello"),
      }),
    );

    const record = result as Record<string, unknown>;
    const slotElement = record["slot:modal:/"] as React.ReactNode;
    expect(slotElement).toBeDefined();
    await renderElementEntry(result, "slot:modal:/");
    await expect(capturedSearchParams).resolves.toEqual({ search: "hello" });
  });

  it("passes page searchParams to intercepting slot pages", async () => {
    function MainPage(): React.ReactNode {
      return React.createElement("div", null, "main");
    }
    let capturedSearchParams: PromiseLike<Record<string, unknown>> | undefined;
    function InterceptPage(props: {
      searchParams: PromiseLike<Record<string, unknown>>;
    }): React.ReactNode {
      capturedSearchParams = props.searchParams;
      return React.createElement("span", null, "intercept");
    }

    const route = createSyntheticRoute({
      page: createSyntheticPageModule(MainPage),
      layouts: [],
      routeSegments: ["feed"],
      pattern: "/feed",
      slots: {
        "@modal": {
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: -1,
          routeSegments: [],
        },
      },
    });

    const result = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/feed",
        searchParams: new URLSearchParams("search=hello"),
        opts: {
          interceptSlotKey: "@modal",
          interceptPage: createSyntheticPageModule(InterceptPage),
        },
      }),
    );

    const record = result as Record<string, unknown>;
    const slotElement = record["slot:modal:/"] as React.ReactNode;
    expect(slotElement).toBeDefined();
    await renderElementEntry(result, "slot:modal:/");
    await expect(capturedSearchParams).resolves.toEqual({ search: "hello" });
  });

  it("extracts slot params from routePath, not request.url, so basePath does not break the match", async () => {
    function MainPage(): React.ReactNode {
      return React.createElement("div", null, "main");
    }
    let capturedParams: PromiseLike<AppPageParams> | undefined;
    function SlotPage(props: { params: PromiseLike<AppPageParams> }): React.ReactNode {
      capturedParams = props.params;
      return React.createElement("span", null, "slot");
    }

    // Inherited slot whose mirrored sub-page has a dynamic marker (`:name`)
    // with a different name than the route's (`:id`). The slotPatternParts
    // are app-relative — basePath was already stripped during graph build.
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(MainPage),
      layouts: [],
      routeSegments: ["distinct", "[id]"],
      pattern: "/distinct/[id]",
      params: ["id"],
      slots: {
        "@bc": {
          name: "bc",
          page: createSyntheticPageModule(SlotPage),
          layoutIndex: -1,
          routeSegments: ["distinct", "[id]"],
          slotPatternParts: ["distinct", ":name"],
          slotParamNames: ["name"],
        },
      },
    });

    // Simulate a basePath-configured app: request URL still carries `/base`,
    // but the entry passes the cleaned pathname as routePath. The fix must
    // match against routePath, not against `new URL(request.url).pathname`.
    const result = await buildPageElements({
      ...createBaseOptions({
        route,
        params: { id: "alice" },
        routePath: "/distinct/alice",
      }),
      pageRequest: {
        opts: null,
        searchParams: null,
        isRscRequest: false,
        request: new Request("http://localhost/base/distinct/alice"),
        mountedSlotsHeader: null,
      },
    });

    const record = result as Record<string, unknown>;
    const slotElement = record["slot:bc:/"] as React.ReactNode;
    expect(slotElement).toBeDefined();
    await renderElementEntry(result, "slot:bc:/");
    const slotParams = await capturedParams;
    // Without the fix, urlParts would be ["base","distinct","alice"], the
    // pattern match would fail, and slotParams would silently fall back to
    // the route's matched params ({ id: "alice" }) — leaving the slot
    // page's `name` undefined. With the fix, the slot gets its own params.
    expect(slotParams).toEqual({ name: "alice" });
  });

  it("resolves ancestor not-found metadata without rerunning a throwing slot page", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/parallel-route-not-found/parallel-route-not-found.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-route-not-found/parallel-route-not-found.test.ts
    const slotGenerateMetadata = vi.fn(() => notFound());
    const boundaryGenerateViewport = vi.fn(() => {
      throw new Error("fallback viewport should not run");
    });
    const boundaryProps: Record<string, unknown>[] = [];
    const boundaryParentDescriptions: unknown[] = [];
    const notFoundModule = {
      default: () => React.createElement("div", null, "not found"),
      async generateMetadata(
        props: Record<string, unknown>,
        parent: Promise<{ description?: unknown }>,
      ) {
        boundaryProps.push(props);
        boundaryParentDescriptions.push((await parent).description);
        return { description: "Not-found description", title: "Ancestor not found" };
      },
      generateViewport: boundaryGenerateViewport,
    } as AppPageModule;
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(() => React.createElement("div", null, "page")),
      layouts: [
        createSyntheticPageModule(({ children }: { children: React.ReactNode }) => children),
        createSyntheticPageModule(({ children }: { children: React.ReactNode }) => children),
      ],
      layoutTreePositions: [0, 1],
      notFound: notFoundModule,
      notFounds: [null, notFoundModule],
      notFoundTreePosition: 1,
      routeSegments: ["[locale]", "posts", "[slug]"],
      pattern: "/[locale]/posts/[slug]",
      slots: {
        "@root": {
          name: "root",
          layout: {
            default: ({ children }: { children?: React.ReactNode }) => children,
            metadata: { description: "Root slot description" },
          } as AppPageModule,
          page: createSyntheticPageModule(() => React.createElement("aside", null, "root slot")),
          layoutIndex: 0,
          routeSegments: ["[locale]", "posts", "[slug]"],
        },
        "@sidebar": {
          name: "sidebar",
          layout: {
            default: ({ children }: { children?: React.ReactNode }) => children,
            metadata: { description: "Slot description" },
          } as AppPageModule,
          page: {
            default: () => React.createElement("aside", null, "sidebar"),
            generateMetadata: slotGenerateMetadata,
          } as AppPageModule,
          layoutIndex: 1,
          routeSegments: ["[locale]", "posts", "[slug]"],
        },
      },
    });

    const result = await buildPageElements(
      createBaseOptions({
        route,
        params: { locale: "en", slug: "hello" },
        routePath: "/en/posts/hello",
        searchParams: new URLSearchParams("source=query"),
      }),
    );
    expect(slotGenerateMetadata).not.toHaveBeenCalled();
    const metadata = await resolveEntryHead(result, "__vinext_streaming_metadata_body:").metadata;

    expect(metadata).toMatchObject({
      description: "Not-found description",
      title: "Ancestor not found",
    });
    expect(slotGenerateMetadata).toHaveBeenCalledTimes(1);
    expect(boundaryGenerateViewport).not.toHaveBeenCalled();
    expect(boundaryProps).toHaveLength(3);
    expect(boundaryParentDescriptions).toEqual([
      undefined,
      "Slot description",
      "Root slot description",
    ]);
    for (const props of boundaryProps) {
      expect(props).not.toHaveProperty("searchParams");
      await expect(props.params).resolves.toEqual({ locale: "en" });
    }
  });

  describe("with experimental.parallelRouteMetadata", () => {
    // Next.js resolves an access fallback's head along the shown branch alone
    // (metadata-parallel.tsx passes `resolution.selectedKeyPath`), with the
    // nearest not-found file on that path.
    // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/metadata/metadata-parallel.tsx
    beforeEach(() => {
      vi.stubEnv("__NEXT_PARALLEL_ROUTE_METADATA", "true");
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });
    const layout = () =>
      createSyntheticPageModule(({ children }: { children: React.ReactNode }) => children);
    const notFoundTitled = (title: string) =>
      ({
        default: () => React.createElement("div", null, title),
        metadata: { title },
      }) as AppPageModule;

    it("throws a slot's branch error from that slot's own metadata outlet only", async () => {
      // Next.js renders a MetadataOutlet in every slot's page segment, which
      // throws that branch's errors there, so children's stays clean.
      // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/app-render/create-component-tree.tsx
      const route = createSyntheticRoute({
        page: {
          default: () => React.createElement("div", null, "page"),
          metadata: { title: "Children" },
        } as AppPageModule,
        layouts: [
          layout(),
          createSyntheticPageModule(
            (props: {
              children: React.ReactNode;
              failing: React.ReactNode;
              healthy: React.ReactNode;
            }) =>
              React.createElement(
                React.Fragment,
                null,
                props.children,
                props.failing,
                props.healthy,
              ),
          ),
        ],
        layoutTreePositions: [0, 1],
        routeSegments: ["dash"],
        pattern: "/dash",
        slots: {
          "@failing": {
            name: "failing",
            page: {
              default: () => React.createElement("aside", null, "failing"),
              generateMetadata: () => notFound(),
            } as AppPageModule,
            layoutIndex: 1,
            routeSegments: [],
          },
          "@healthy": {
            name: "healthy",
            page: {
              default: () => React.createElement("aside", null, "healthy"),
              metadata: { title: "Healthy" },
            } as AppPageModule,
            layoutIndex: 1,
            routeSegments: [],
          },
        },
      });
      const result = await buildPageElements(
        createBaseOptions({ route, params: {}, routePath: "/dash" }),
      );
      // Render the route as Flight does, and collect what React reports instead
      // of failing on the first error. The outlet's Suspense boundary returns
      // the digest, which React records beside the slot it failed in.
      const errors: unknown[] = [];
      const { ElementsContext, Slot } = await import("../packages/vinext/src/shims/slot.js");
      const { renderToReadableStream } = await import("react-dom/server.edge");
      const stream = await renderToReadableStream(
        React.createElement(
          ElementsContext.Provider,
          { value: result },
          (result as Record<string, React.ReactNode>)["page:/dash"],
          React.createElement(Slot, { id: "route:/dash" }),
        ),
        {
          onError(error: unknown) {
            errors.push(error);
            return (error as { digest?: string }).digest;
          },
        },
      );
      const html = await readStreamAsText(stream);
      expect(errors).toEqual([expect.objectContaining({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" })]);
      const failingAt = html.indexOf("<aside>failing</aside>");
      const healthyAt = html.indexOf("<aside>healthy</aside>");
      const digestAt = html.indexOf('data-dgst="NEXT_HTTP_ERROR_FALLBACK;404"');
      expect(failingAt).toBeGreaterThan(-1);
      expect(healthyAt).toBeGreaterThan(failingAt);
      // The failed outlet sits in the failing slot, after its page and before
      // the healthy slot's, and the pages around it still render.
      expect(digestAt).toBeGreaterThan(failingAt);
      expect(digestAt).toBeLessThan(healthyAt);
      const head = resolveEntryHead(result, "__vinext_streaming_metadata_body:");
      await expect(head.outlet).resolves.toBeNull();
      await expect(head.metadata).resolves.toMatchObject({ title: "Children" });
    });

    it("recovers children's not-found head without a slot's not-found", async () => {
      const childrenNotFound = notFoundTitled("Children not found");
      const route = createSyntheticRoute({
        page: {
          default: () => React.createElement("div", null, "page"),
          generateMetadata: () => notFound(),
        } as AppPageModule,
        layouts: [layout(), layout()],
        layoutTreePositions: [0, 1],
        notFound: childrenNotFound,
        notFounds: [null, childrenNotFound],
        notFoundTreePosition: 1,
        routeSegments: ["dash"],
        pattern: "/dash",
        slots: {
          "@side": {
            name: "side",
            notFound: notFoundTitled("Slot not found"),
            page: {
              default: () => React.createElement("aside", null, "side"),
              metadata: { title: "Side" },
            } as AppPageModule,
            layoutIndex: 1,
            routeSegments: [],
          },
        },
      });
      const result = await buildPageElements(
        createBaseOptions({ route, params: {}, routePath: "/dash" }),
      );
      const metadata = await resolveEntryHead(result, "__vinext_streaming_metadata_body:").metadata;
      expect(metadata).toMatchObject({ title: "Children not found" });
    });

    it("recovers a shown slot's not-found head from the not-found files at or above its owner", async () => {
      const rootNotFound = notFoundTitled("Root not found");
      const route = createSyntheticRoute({
        page: createSyntheticPageModule(() => React.createElement("div", null, "item")),
        layouts: [layout(), layout()],
        layoutTreePositions: [0, 1],
        // Only children's `[id]` directory has one below the slot's owner.
        notFound: notFoundTitled("Item not found"),
        notFounds: [rootNotFound, null],
        notFoundTreePosition: 2,
        routeSegments: ["dash", "[id]"],
        pattern: "/dash/[id]",
        slots: {
          "@side": {
            name: "side",
            page: {
              default: () => React.createElement("aside", null, "side"),
              generateMetadata: () => notFound(),
            } as AppPageModule,
            layoutIndex: 1,
            routeSegments: [],
          },
        },
      });
      const result = await buildPageElements(
        createBaseOptions({ route, params: { id: "1" }, routePath: "/dash/1" }),
      );
      const metadata = await resolveEntryHead(result, "__vinext_streaming_metadata_body:").metadata;
      expect(metadata).toMatchObject({ title: "Root not found" });
    });

    it("recovers a shown slot's not-found head with the slot's own files and params", async () => {
      // The slot branch's files apply along its own directories and fill its
      // own params, not children's `[post]`.
      const slotIcon: MetadataFileRoute = {
        contentType: "image/png",
        filePath: "/app/dash/@panel/[member]/icon.png",
        headData: { href: "/dash/alice/icon.png", kind: "icon", type: "image/png" },
        isDynamic: false,
        routePrefix: "/dash/[member]",
        routeSegments: ["dash", "@panel", "[member]"],
        servedUrl: "/dash/[member]/icon.png",
        type: "icon",
      };
      const route = createSyntheticRoute({
        page: createSyntheticPageModule(() => React.createElement("div", null, "post")),
        layouts: [layout(), layout()],
        layoutTreePositions: [0, 1],
        notFounds: [notFoundTitled("Root not found"), null],
        routeSegments: ["dash", "[post]"],
        pattern: "/dash/[post]",
        slots: {
          "@panel": {
            name: "panel",
            page: {
              default: () => React.createElement("aside", null, "panel"),
              generateMetadata: () => notFound(),
            } as AppPageModule,
            layoutIndex: 1,
            routeSegments: ["[member]"],
            slotParamNames: ["member"],
            slotPatternParts: ["dash", ":member"],
          },
        },
      });
      const result = await buildPageElements({
        ...createBaseOptions({ route, params: { post: "alice" }, routePath: "/dash/alice" }),
        applyFileBasedMetadata,
        metadataRoutes: [slotIcon],
      });
      const metadata = await resolveEntryHead(result, "__vinext_streaming_metadata_body:").metadata;
      expect(metadata).toMatchObject({ title: "Root not found" });
      expect(JSON.stringify(metadata?.icons)).toContain("/dash/alice/icon.png");
    });
  });

  it("routes html-limited bot metadata errors through an unsuspended outlet", async () => {
    // Ported from Next.js metadata tag/outlet behavior:
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/metadata.tsx
    const metadataError = new Error("metadata failed");
    const route = createSyntheticRoute({
      page: {
        default: () => React.createElement("div", null, "metadata page shell"),
        async generateMetadata() {
          await Promise.resolve();
          throw metadataError;
        },
      } as AppPageModule,
      layouts: [],
      routeSegments: ["metadata-error"],
      pattern: "/metadata-error",
    });
    const baseOptions = createBaseOptions({ route, routePath: "/metadata-error" });
    const result = await buildPageElements({
      ...baseOptions,
      pageRequest: {
        ...baseOptions.pageRequest,
        request: new Request("http://localhost/metadata-error", {
          headers: { "user-agent": "Twitterbot/1.0" },
        }),
      },
    });
    const record = result as Record<string, unknown>;
    const streamingBody = Object.keys(record).find((key) =>
      key.startsWith("__vinext_streaming_metadata_body:"),
    );
    const outletKey = Object.keys(record).find((key) =>
      key.startsWith("__vinext_streaming_metadata_outlet:"),
    );

    expect(streamingBody).toBeUndefined();
    await expect(
      resolveEntryHead(result, "__vinext_streaming_metadata_outlet:").outlet,
    ).rejects.toBe(metadataError);

    record[outletKey!] = null;
    const html = await renderRouteEntry(result, record[APP_ROUTE_KEY] as string);
    expect(html).toContain("metadata page shell");
  });

  it("observes an early streaming metadata rejection while viewport resolution is pending", async () => {
    let releaseViewport!: () => void;
    const viewportGate = new Promise<void>((resolve) => {
      releaseViewport = resolve;
    });
    const metadataError = new Error("early metadata failure");
    const route = createSyntheticRoute({
      page: {
        default: () => React.createElement("div", null, "page"),
        generateMetadata() {
          throw metadataError;
        },
        async generateViewport() {
          await viewportGate;
          return {};
        },
      } as AppPageModule,
      layouts: [],
      routeSegments: ["early-metadata-error"],
      pattern: "/early-metadata-error",
    });
    const unhandledRejections: unknown[] = [];
    const captureUnhandledRejection = (error: unknown) => {
      unhandledRejections.push(error);
    };
    process.on("unhandledRejection", captureUnhandledRejection);

    try {
      const resultPromise = buildPageElements(
        createBaseOptions({ route, routePath: "/early-metadata-error" }),
      );

      const result = await resultPromise;
      const head = resolveEntryHead(result, "__vinext_streaming_metadata_outlet:");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandledRejections).toEqual([]);

      releaseViewport();
      await expect(head.outlet).rejects.toBe(metadataError);
    } finally {
      releaseViewport();
      process.off("unhandledRejection", captureUnhandledRejection);
    }
  });

  it("streams viewport HTTP signals through the outlet after resolving not-found viewport tags", async () => {
    // Ported from Next.js viewport/error outlet behavior:
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/metadata.tsx
    const throwingViewport = vi.fn(() => forbidden());
    const fallbackViewport = vi.fn(() => ({ themeColor: "#404404" }));
    const notFoundModule = {
      default: () => React.createElement("div", null, "not found"),
      generateViewport: fallbackViewport,
    } as AppPageModule;
    const route = createSyntheticRoute({
      page: {
        default: () => React.createElement("div", null, "page"),
        generateViewport: throwingViewport,
        metadata: { title: "ordinary metadata" },
      } as AppPageModule,
      layouts: [],
      notFound: notFoundModule,
      notFoundTreePosition: 0,
      routeSegments: ["private"],
      pattern: "/private",
    });

    const result = await buildPageElements(createBaseOptions({ route, routePath: "/private" }));
    const record = result as Record<string, unknown>;
    const streamingBody = Object.keys(record).find((key) =>
      key.startsWith("__vinext_streaming_metadata_body:"),
    );
    const streamingOutletKey = Object.keys(record).find((key) =>
      key.startsWith("__vinext_streaming_metadata_outlet:"),
    );

    expect(streamingBody).toBeUndefined();
    const head = resolveEntryHead(result, "__vinext_streaming_metadata_outlet:");
    await expect(head.outlet).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;403" });
    await expect(head.viewport).resolves.toMatchObject({ themeColor: [{ color: "#404404" }] });
    expect(throwingViewport).toHaveBeenCalledTimes(1);
    expect(fallbackViewport).toHaveBeenCalledTimes(1);

    record[streamingOutletKey!] = null;
    const html = await renderRouteEntry(result, record[APP_ROUTE_KEY] as string);
    expect(html).toContain('name="theme-color" content="#404404"');

    fallbackViewport.mockClear();
    fallbackViewport.mockImplementation(() => {
      throw new Error("fallback viewport failed");
    });
    const fallbackFailureResult = await buildPageElements(
      createBaseOptions({ route, routePath: "/private" }),
    );
    const fallbackFailureHead = resolveEntryHead(
      fallbackFailureResult,
      "__vinext_streaming_metadata_outlet:",
    );
    await expect(fallbackFailureHead.outlet).rejects.toMatchObject({
      digest: "NEXT_HTTP_ERROR_FALLBACK;403",
    });
    // Like Next.js's getNotFoundViewport().catch(() => null): no viewport tags.
    await expect(fallbackFailureHead.viewport).resolves.toBeNull();
    expect(fallbackViewport).toHaveBeenCalledTimes(1);
  });

  it("streams ordinary viewport errors through the paired outlet", async () => {
    // Next's Viewport tag branch renders no tags for ordinary errors while the
    // MetadataOutlet rethrows the original error under the route boundaries.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/metadata.tsx
    const viewportError = new Error("viewport failed");
    const route = createSyntheticRoute({
      page: {
        default: () => React.createElement("div", null, "viewport page shell"),
        async generateViewport() {
          await Promise.resolve();
          throw viewportError;
        },
      } as AppPageModule,
      layouts: [],
      routeSegments: ["viewport-error"],
      pattern: "/viewport-error",
    });

    const result = await buildPageElements(
      createBaseOptions({ route, routePath: "/viewport-error" }),
    );
    const record = result as Record<string, unknown>;
    const streamingOutletKey = Object.keys(record).find((key) =>
      key.startsWith("__vinext_streaming_metadata_outlet:"),
    );

    await expect(
      resolveEntryHead(result, "__vinext_streaming_metadata_outlet:").outlet,
    ).rejects.toBe(viewportError);

    record[streamingOutletKey!] = null;
    const html = await renderRouteEntry(result, record[APP_ROUTE_KEY] as string);
    expect(html).toContain("viewport page shell");

    const nonStreamingOptions = createBaseOptions({ route, routePath: "/viewport-error" });
    const nonStreamingResult = await buildPageElements({
      ...nonStreamingOptions,
      pageRequest: {
        ...nonStreamingOptions.pageRequest,
        serveStreamingMetadata: false,
      },
    });
    const nonStreamingOutlet = Object.entries(nonStreamingResult as Record<string, unknown>).find(
      ([key]) => key.startsWith("__vinext_streaming_metadata_outlet:"),
    )?.[1];
    expect(React.isValidElement(nonStreamingOutlet)).toBe(true);
  });

  it("sanitizes primitive viewport errors in production outlets", async () => {
    const route = createSyntheticRoute({
      page: {
        default: () => React.createElement("div", null, "page"),
        generateViewport() {
          throw "VIEWPORT SECRET";
        },
      } as AppPageModule,
      layouts: [],
      routeSegments: ["viewport-secret"],
      pattern: "/viewport-secret",
    });
    const baseOptions = createBaseOptions({ route, routePath: "/viewport-secret" });
    const result = await buildPageElements({
      ...baseOptions,
      pageRequest: { ...baseOptions.pageRequest, isProduction: true },
    });
    await expect(
      resolveEntryHead(result, "__vinext_streaming_metadata_outlet:").outlet,
    ).rejects.toMatchObject({ message: expect.not.stringContaining("VIEWPORT SECRET") });
  });

  it("treats a sibling intercept as the primary metadata fallback leaf", async () => {
    const boundaryParents: unknown[] = [];
    const notFoundModule = {
      default: () => React.createElement("div", null, "not found"),
      async generateMetadata(
        _props: Record<string, unknown>,
        parent: Promise<{ description?: unknown }>,
      ) {
        boundaryParents.push((await parent).description);
        return { title: "Intercept not found" };
      },
    } as AppPageModule;
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(() => React.createElement("div", null, "source")),
      layouts: [],
      notFound: notFoundModule,
      notFoundTreePosition: 0,
      routeSegments: ["feed"],
      pattern: "/feed",
    });
    const interceptPage = {
      default: () => React.createElement("div", null, "intercept"),
      generateMetadata: () => notFound(),
    } as AppPageModule;

    const result = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/photo/42",
        opts: {
          // A layout is a component, as Next.js's default export check needs
          // (app-page-default-exports.ts).
          interceptLayouts: [
            {
              default: ({ children }: { children?: React.ReactNode }) => children,
              metadata: { description: "Intercept layout" },
            },
          ],
          interceptPage,
          interceptParams: {},
          interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
          interceptSourcePageSegments: ["feed", "(..)photo", "[id]"],
        },
      }),
    );
    const metadata = await resolveEntryHead(result, "__vinext_streaming_metadata_body:").metadata;

    expect(metadata).toMatchObject({ title: "Intercept not found" });
    expect(boundaryParents).toEqual(["Intercept layout"]);
  });

  it("resolves a sibling intercept viewport before active slot viewports", async () => {
    const viewportParents: Array<{ source: string; width: unknown }> = [];
    const route = createSyntheticRoute({
      page: createSyntheticPageModule(() => React.createElement("div", null, "source")),
      layouts: [],
      routeSegments: ["feed"],
      pattern: "/feed",
      slots: {
        sidebar: {
          name: "sidebar",
          layoutIndex: 0,
          page: {
            default: () => React.createElement("aside", null, "sidebar"),
            async generateViewport(
              _props: Record<string, unknown>,
              parent: Promise<{ width?: unknown }>,
            ) {
              viewportParents.push({ source: "slot", width: (await parent).width });
              return { width: "slot-width" };
            },
          } as AppPageModule,
        },
      },
    });
    const interceptPage = {
      default: () => React.createElement("div", null, "intercept"),
      async generateViewport(
        _props: Record<string, unknown>,
        parent: Promise<{ width?: unknown }>,
      ) {
        viewportParents.push({ source: "intercept", width: (await parent).width });
        return { width: "intercept-width" };
      },
    } as AppPageModule;

    const result = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/photo/42",
        opts: {
          interceptPage,
          interceptParams: {},
          interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
          interceptSourcePageSegments: ["feed", "(..)photo", "[id]"],
        },
      }),
    );
    expect(viewportParents).toEqual([]);
    await resolveEntryHead(result, "__vinext_streaming_metadata_outlet:").viewport;

    expect(viewportParents).toEqual([
      { source: "intercept", width: "device-width" },
      { source: "slot", width: "intercept-width" },
    ]);
  });

  it("keeps the source route's head when a slot intercept's generateMetadata() calls notFound()", async () => {
    // Next.js's client shows the head of the first leaf on a children-first
    // walk of its router tree, the source page under a slot intercept, so
    // neither the intercept's metadata nor a not-found convention's heads the
    // route. The server still runs the intercept's generateMetadata(), and its
    // MetadataOutlet throws the signal.
    const primaryNotFound = {
      default: () => React.createElement("div", null, "primary not found"),
      metadata: { title: "Primary not found" },
    } as AppPageModule;
    const ordinarySlotNotFound = {
      default: () => React.createElement("div", null, "ordinary slot not found"),
      metadata: { title: "Ordinary slot not found" },
    } as AppPageModule;
    // The intercept renders inside the slot's layout, which resolves once.
    const slotLayoutGenerateMetadata = vi.fn(() => ({ creator: "Modal layout" }));
    const slotLayout = {
      default: ({ children }: { children?: React.ReactNode }) =>
        React.createElement("section", null, children),
      generateMetadata: slotLayoutGenerateMetadata,
    } as AppPageModule;
    const route = createSyntheticRoute({
      page: {
        default: () => React.createElement("div", null, "source"),
        metadata: { title: "Feed page" },
      } as AppPageModule,
      layouts: [],
      notFound: primaryNotFound,
      notFoundTreePosition: 0,
      routeSegments: ["feed"],
      pattern: "/feed",
      slots: {
        modal: {
          name: "modal",
          layout: slotLayout,
          page: createSyntheticPageModule(() => React.createElement("aside", null, "feed slot")),
          layoutIndex: -1,
          notFound: ordinarySlotNotFound,
          notFoundTreePosition: 1,
          routeSegments: ["feed"],
        },
      },
    });
    const interceptGenerateMetadata = vi.fn(() => notFound());
    const interceptPage = {
      default: () => React.createElement("div", null, "photo intercept"),
      generateMetadata: interceptGenerateMetadata,
    } as AppPageModule;
    const slotRootNotFound = {
      default: () => React.createElement("div", null, "slot root not found"),
      metadata: { title: "Slot root not found" },
    } as AppPageModule;

    for (const interceptNotFound of [{}, { interceptNotFound: slotRootNotFound }]) {
      interceptGenerateMetadata.mockClear();
      slotLayoutGenerateMetadata.mockClear();
      const result = await buildPageElements(
        createBaseOptions({
          route,
          routePath: "/photo/42",
          opts: {
            interceptBranchSegments: ["(.)photo", "[id]"],
            ...interceptNotFound,
            interceptNotFoundTreePosition: 0,
            interceptPage,
            interceptParams: { id: "42" },
            interceptSlotKey: "modal",
            interceptSourcePageSegments: ["@modal", "(.)photo", "[id]"],
          },
        }),
      );
      const head = resolveEntryHead(result, "__vinext_streaming_metadata_body:");

      await expect(head.metadata).resolves.toMatchObject({ title: "Feed page" });
      // Next.js 16.2.7 renders the MetadataOutlet in the intercepting page's
      // segment: the signal reaches the slot's boundaries, not the route's.
      await expect(head.outlet).resolves.toBeNull();
      expect(interceptGenerateMetadata).toHaveBeenCalledTimes(1);
      expect(slotLayoutGenerateMetadata).toHaveBeenCalledTimes(1);

      // The slot's own subtree throws the signal, beside the intercepting page.
      // (Outside a Flight request, cache() no longer shares the head.)
      const { renderToReadableStream } = await import("react-dom/server.edge");
      const record = result as Record<string, React.ReactNode>;
      const slotErrors: unknown[] = [];
      await readStreamAsText(
        await renderToReadableStream(
          React.createElement(
            React.Fragment,
            null,
            Object.entries(record).find(([key]) => key.startsWith("page:"))?.[1],
            record["slot:modal:/"],
          ),
          { onError: (error: unknown) => void slotErrors.push(error) },
        ),
      );
      expect(slotErrors).toContainEqual(
        expect.objectContaining({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" }),
      );
    }
  });

  it("recovers the source route's head from the source tree when its page's generateMetadata() calls notFound() under a slot intercept", async () => {
    // The visible head stays on the source tree, so does the not-found head
    // it falls back to: never the intercept's layouts or its own not-found.
    const prepared: AppPagePreparedRouteHead[] = [];
    const route = createSyntheticRoute({
      page: {
        default: () => React.createElement("div", null, "source"),
        generateMetadata: () => notFound(),
      } as AppPageModule,
      layouts: [],
      notFound: {
        default: () => null,
        metadata: { title: "Primary not found" },
      } as AppPageModule,
      notFoundTreePosition: 0,
      routeSegments: ["feed"],
      pattern: "/feed",
      slots: {
        modal: {
          name: "modal",
          page: {
            default: () => React.createElement("aside", null, "feed slot"),
            metadata: { description: "Feed slot" },
          } as AppPageModule,
          layoutIndex: -1,
          notFound: {
            default: () => null,
            metadata: { title: "Ordinary slot not found" },
          } as AppPageModule,
          notFoundTreePosition: 1,
          routeSegments: ["feed"],
        },
      },
    });
    const base = createBaseOptions({
      route,
      routePath: "/photo/42",
      opts: {
        interceptBranchSegments: ["(.)photo", "[id]"],
        interceptLayouts: [
          {
            default: ({ children }: { children?: React.ReactNode }) =>
              React.createElement("section", null, children),
            metadata: { creator: "Intercept layout" },
          } as AppPageModule,
        ],
        interceptLayoutSegments: [["(.)photo"]],
        interceptNotFound: {
          default: () => null,
          metadata: { title: "Intercept not found" },
        } as AppPageModule,
        interceptNotFoundTreePosition: 0,
        interceptPage: {
          default: () => React.createElement("div", null, "photo intercept"),
          metadata: { title: "Intercept page" },
        } as AppPageModule,
        interceptParams: { id: "42" },
        interceptSlotKey: "modal",
        interceptSourcePageSegments: ["@modal", "(.)photo", "[id]"],
      },
    });

    const result = await buildPageElements({
      ...base,
      pageRequest: {
        ...base.pageRequest,
        onHeadPrepared: (head: AppPagePreparedRouteHead) => prepared.push(head),
      },
    });
    resolveEntryHead(result, "__vinext_streaming_metadata_body:");

    expect(prepared).toHaveLength(1);
    // As the source route's own fallback resolves it: its slot's page branch,
    // whose not-found title merges after the primary one's.
    await expect(prepared[0].metadata).resolves.toEqual({ title: "Ordinary slot not found" });
  });

  it("resolves every layout a slot intercept shares with the slot's page once", async () => {
    // @modal/layout.tsx and @modal/feed/layout.tsx sit above both
    // @modal/feed/page.tsx and @modal/feed/(.)photo/page.tsx, so each is one
    // segment of the loader tree, and its generate functions run once.
    const createLayout = (name: string) => {
      const generateMetadata = vi.fn(() => ({ creator: name }));
      const generateViewport = vi.fn(() => ({ colorScheme: "dark" as const }));
      return {
        generateMetadata,
        generateViewport,
        module: {
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement("section", null, children),
          generateMetadata,
          generateViewport,
        } as AppPageModule,
      };
    };
    const slotLayout = createLayout("Modal layout");
    const feedLayout = createLayout("Feed layout");
    const photoLayout = createLayout("Photo layout");
    const route = createSyntheticRoute({
      page: {
        default: () => React.createElement("div", null, "source"),
        metadata: { title: "Feed page" },
      } as AppPageModule,
      layouts: [],
      routeSegments: ["feed"],
      pattern: "/feed",
      slots: {
        modal: {
          name: "modal",
          layout: slotLayout.module,
          configLayouts: [feedLayout.module],
          configLayoutTreePositions: [1],
          page: createSyntheticPageModule(() => React.createElement("aside", null, "feed slot")),
          layoutIndex: -1,
          routeSegments: ["feed"],
        },
      },
    });
    const interceptGenerateMetadata = vi.fn(() => ({ title: "Photo" }));

    const result = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/feed/photo",
        opts: {
          interceptBranchSegments: ["feed", "(.)photo"],
          interceptLayouts: [feedLayout.module, photoLayout.module],
          interceptLayoutSegments: [["feed"], ["feed", "(.)photo"]],
          interceptPage: {
            default: () => React.createElement("div", null, "photo intercept"),
            generateMetadata: interceptGenerateMetadata,
          } as AppPageModule,
          interceptParams: {},
          interceptSlotKey: "modal",
          interceptSourcePageSegments: ["@modal", "feed", "(.)photo"],
        },
      }),
    );
    const head = resolveEntryHead(result, "__vinext_streaming_metadata_body:");

    await expect(head.metadata).resolves.toMatchObject({ title: "Feed page" });
    await expect(head.outlet).resolves.toBeNull();
    for (const layout of [slotLayout, feedLayout, photoLayout]) {
      expect(layout.generateMetadata).toHaveBeenCalledTimes(1);
      expect(layout.generateViewport).toHaveBeenCalledTimes(1);
    }
    expect(interceptGenerateMetadata).toHaveBeenCalledTimes(1);
  });

  it("heads a slot intercept by the intercepting render when no page comes before its slot", async () => {
    // Next.js 16.2.7 (Turbopack): a layout rendering only @bar, with
    // @bar/first/page.tsx and @bar/(.)photo/page.tsx, titles the soft
    // navigation /nc/first -> /nc/photo "PHOTO INTERCEPT @bar". findHeadInCache
    // skips the `children` default and reaches the intercept's leaf. A page in
    // an earlier slot is reached first, and keeps the source route's head.
    const barSlot = {
      name: "bar",
      layoutIndex: 0,
      page: {
        default: () => React.createElement("p", null, "first @bar"),
        generateMetadata: () => ({ title: "FIRST @bar" }),
      } as AppPageModule,
      routeSegments: ["first"],
    };
    const titles: unknown[] = [];
    for (const alphaPage of [
      null,
      // A page is a component, as Next.js's default export check needs.
      {
        default: () => React.createElement("p", null, "alpha"),
        metadata: { applicationName: "Alpha" },
      },
    ]) {
      const route = createSyntheticRoute({
        childrenSlot: { id: "children:/nc", ownerTreePath: "/nc", state: "unmatched" },
        layouts: [
          {
            default: ({ bar }: { bar?: React.ReactNode }) => React.createElement("div", null, bar),
            metadata: { title: "NC LAYOUT" },
          } as AppPageModule,
        ],
        layoutTreePositions: [1],
        page: null,
        pattern: "/nc/first",
        routeSegments: ["nc", "first"],
        slots: {
          ...(alphaPage
            ? { alpha: { name: "alpha", layoutIndex: 0, page: alphaPage as AppPageModule } }
            : {}),
          bar: barSlot,
        },
      });
      const result = await buildPageElements(
        createBaseOptions({
          route,
          routePath: "/nc/photo",
          opts: {
            interceptBranchSegments: ["nc", "(.)photo"],
            interceptPage: {
              default: () => React.createElement("p", null, "photo intercept @bar"),
              generateMetadata: () => ({ title: "PHOTO INTERCEPT @bar" }),
            } as AppPageModule,
            interceptParams: {},
            interceptSlotKey: "bar",
            interceptSourcePageSegments: ["nc", "@bar", "(.)photo"],
          },
        }),
      );
      titles.push(
        (await resolveEntryHead(result, "__vinext_streaming_metadata_body:").metadata)?.title,
      );
    }

    expect(titles).toEqual(["PHOTO INTERCEPT @bar", "FIRST @bar"]);
  });

  it("throws a heading slot intercept's generateMetadata() signals inside its own boundaries", async () => {
    // Next.js 16.2.7 (Turbopack): a layout rendering only @bar, whose
    // @bar/(.)photo/[kind]/page.tsx calls notFound(), forbidden() or
    // unauthorized() from generateMetadata(), renders that segment's
    // not-found.tsx, forbidden.tsx or unauthorized.tsx inside the slot on the
    // soft navigation, keeps the layout, and titles it from the layouts.
    function InterceptNotFound(): React.ReactNode {
      return React.createElement("p", null, "Intercept not found");
    }
    function InterceptForbidden(): React.ReactNode {
      return React.createElement("p", null, "Intercept forbidden");
    }
    function InterceptUnauthorized(): React.ReactNode {
      return React.createElement("p", null, "Intercept unauthorized");
    }
    const route = createSyntheticRoute({
      childrenSlot: { id: "children:/nc", ownerTreePath: "/nc", state: "unmatched" },
      layouts: [
        {
          default: ({ bar }: { bar?: React.ReactNode }) => React.createElement("div", null, bar),
          metadata: { title: "NC LAYOUT" },
        } as AppPageModule,
      ],
      layoutTreePositions: [1],
      page: null,
      pattern: "/nc/first",
      routeSegments: ["nc", "first"],
      slots: {
        bar: {
          name: "bar",
          layoutIndex: 0,
          page: createSyntheticPageModule(() => React.createElement("p", null, "first @bar")),
          routeSegments: ["first"],
        },
      },
    });
    const signals = [
      [notFound, "NEXT_HTTP_ERROR_FALLBACK;404"],
      [forbidden, "NEXT_HTTP_ERROR_FALLBACK;403"],
      [unauthorized, "NEXT_HTTP_ERROR_FALLBACK;401"],
    ] as const;
    for (const [signal, digest] of signals) {
      const result = await buildPageElements(
        createBaseOptions({
          route,
          routePath: "/nc/photo/x",
          opts: {
            interceptBranchSegments: ["(.)photo", "[kind]"],
            interceptForbiddens: [createSyntheticPageModule(InterceptForbidden)],
            interceptForbiddenTreePositions: [2],
            interceptNotFound: createSyntheticPageModule(InterceptNotFound),
            interceptNotFoundTreePosition: 2,
            interceptNotFounds: [createSyntheticPageModule(InterceptNotFound)],
            interceptNotFoundTreePositions: [2],
            interceptPage: {
              default: () => React.createElement("p", null, "photo intercept @bar"),
              generateMetadata: () => signal(),
            } as AppPageModule,
            interceptParams: { kind: "x" },
            interceptSlotKey: "bar",
            interceptSourcePageSegments: ["nc", "@bar", "(.)photo", "[kind]"],
            interceptUnauthorizeds: [createSyntheticPageModule(InterceptUnauthorized)],
            interceptUnauthorizedTreePositions: [2],
          },
        }),
      );
      const head = resolveEntryHead(result, "__vinext_streaming_metadata_body:");
      await expect(head.metadata).resolves.toMatchObject({ title: "NC LAYOUT" });
      await expect(head.outlet).resolves.toBeNull();

      // The slot's own subtree throws the signal, beside the intercepting page,
      // where the route wiring wraps it in that segment's boundaries.
      const { renderToReadableStream } = await import("react-dom/server.edge");
      const record = result as Record<string, React.ReactNode>;
      const slotErrors: unknown[] = [];
      await readStreamAsText(
        await renderToReadableStream(
          React.createElement(
            React.Fragment,
            null,
            ...Object.entries(record)
              .filter(([key, entry]) => !key.startsWith("__") && React.isValidElement(entry))
              .map(([key, entry]) => React.createElement(React.Fragment, { key }, entry)),
          ),
          { onError: (error: unknown) => void slotErrors.push(error) },
        ),
      );
      expect(slotErrors).toContainEqual(expect.objectContaining({ digest }));
    }
  });

  // A source without the intercepted slot, such as a page in a sibling route
  // group, shares none of the intercepting route's tree. Next.js then renders
  // that tree whole: the owner's default in its children, the other slots'
  // defaults and the intercepting route's head, under the target's own
  // identity, keeping nothing of the source.
  it("renders the whole intercepting route for a source without the slot", async () => {
    const calls: string[] = [];
    const component =
      (name: string) =>
      ({ children }: { children?: React.ReactNode }) => {
        calls.push(name);
        return React.createElement("div", null, name, children);
      };
    const route = createSyntheticRoute({
      layouts: [
        { default: component("root layout") } as AppPageModule,
        { default: component("club layout") } as AppPageModule,
      ],
      layoutTreePositions: [0, 2],
      page: {
        default: component("club page"),
        generateMetadata: () => ({ title: "Club" }),
      } as AppPageModule,
      pattern: "/club/:slug",
      params: ["slug"],
      routeSegments: ["club", "[slug]"],
      slots: {
        modal: {
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: 1,
          routeSegments: [],
        },
        sidebar: {
          name: "sidebar",
          page: { default: component("sidebar page") } as AppPageModule,
          default: { default: component("sidebar default") } as AppPageModule,
          layoutIndex: 1,
          routeSegments: [],
        },
      },
    });
    const build = (interceptOwnerDefault: AppPageModule | null) =>
      buildPageElements(
        createBaseOptions({
          route,
          params: { slug: "static" },
          routePath: "/club/static/pics/1",
          opts: {
            interceptionContext: "/club/static",
            interceptOwnerDefault,
            interceptPage: {
              default: component("pic modal"),
              generateMetadata: () => ({ title: "Pic modal" }),
            } as AppPageModule,
            interceptParams: { id: "1", slug: "static" },
            interceptSlotId: "slot:modal:/club/$d$slug",
            interceptSlotKey: "modal",
            interceptSourceMatchedUrl: "/club/static",
            interceptSourcePageSegments: ["club", "[slug]", "@modal", "(.)pics", "[id]"],
            rendersInterceptionSource: true,
            rendersWholeInterceptingRoute: true,
          },
        }),
      );
    const renderAll = (elements: AppElements) => {
      const record = elements as Record<string, React.ReactNode>;
      return renderNode(
        React.createElement(
          React.Fragment,
          null,
          ...Object.entries(record)
            .filter(([key, entry]) => !key.startsWith("__") && React.isValidElement(entry))
            .map(([key, entry]) => React.createElement(React.Fragment, { key }, entry)),
        ),
      );
    };

    const elements = await build({ default: component("club default") } as AppPageModule);
    const metadata = AppElementsWire.readMetadata(elements);
    expect(metadata.retainedElementIds).toEqual([]);
    expect(metadata.interception).toBeNull();
    // It still renders for its source, which the client keeps sending.
    expect(metadata.interceptionContext).toBe("/club/static");
    expect(metadata.wholeInterceptionSource).toBe("/club/static");
    // Its source page runs through the slot to the intercepting page.
    expect(metadata.sourcePage).toBe("/club/[slug]/(.)pics/[id]/page");
    expect(metadata.routeId).toBe("route:/club/static/pics/1");
    expect(Object.keys(elements).some((id) => id.includes(":/club/static\0"))).toBe(false);
    await expect(
      resolveEntryHead(elements, "__vinext_streaming_metadata_body:").metadata,
    ).resolves.toMatchObject({ title: "Pic modal" });
    await renderAll(elements);
    expect(calls).toEqual(
      expect.arrayContaining([
        "root layout",
        "club layout",
        "club default",
        "pic modal",
        "sidebar default",
      ]),
    );
    expect(calls).not.toContain("club page");
    expect(calls).not.toContain("sidebar page");

    // Without a `default`, the owner's children render nothing.
    calls.length = 0;
    const withoutDefault = await build(null);
    expect(Object.keys(withoutDefault)).toContain("page:/club/static/pics/1");
    const html = await renderAll(withoutDefault);
    expect(html).toContain("pic modal");
    expect(html).not.toContain("club default");
    expect(calls).not.toContain("club page");
  });

  // The whole intercepting route's children are the owner's default, which
  // Next.js resolves as that tree's page in the head, before the slot. Every
  // other slot shows its default alone, as Next.js's `__DEFAULT__` segment,
  // without the layouts of the branch its page takes.
  it("heads and renders the whole intercepting route as its own tree", async () => {
    const calls: string[] = [];
    const component =
      (name: string) =>
      ({ children }: { children?: React.ReactNode }) => {
        calls.push(name);
        return React.createElement("div", null, name, children);
      };
    const route = createSyntheticRoute({
      layouts: [
        { default: component("root layout") } as AppPageModule,
        { default: component("club layout") } as AppPageModule,
      ],
      layoutTreePositions: [0, 2],
      page: {
        default: component("club page"),
        generateMetadata: () => ({ title: "Club" }),
      } as AppPageModule,
      pattern: "/club/:slug",
      params: ["slug"],
      routeSegments: ["club", "[slug]"],
      slots: {
        aside: {
          name: "aside",
          page: { default: component("aside page") } as AppPageModule,
          default: { default: component("aside default") } as AppPageModule,
          configLayouts: [{ default: component("aside club layout") } as AppPageModule],
          configLayoutTreePositions: [1],
          layoutIndex: 0,
          ownerTreePosition: 0,
          routeSegments: ["club", "[slug]"],
        },
        modal: {
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: 1,
          routeSegments: [],
        },
      },
    });
    const elements = await buildPageElements(
      createBaseOptions({
        route,
        params: { slug: "static" },
        routePath: "/club/static/pics/1",
        opts: {
          interceptionContext: "/club/static",
          interceptOwnerDefault: {
            default: component("club default"),
            generateMetadata: () => ({ title: "Club default", description: "Club default" }),
          } as AppPageModule,
          interceptPage: {
            default: component("pic modal"),
            generateMetadata: () => ({ description: "Pic modal" }),
          } as AppPageModule,
          interceptParams: { id: "1", slug: "static" },
          interceptSlotId: "slot:modal:/club/$d$slug",
          interceptSlotKey: "modal",
          interceptSourceMatchedUrl: "/club/static",
          interceptSourcePageSegments: ["club", "[slug]", "@modal", "(.)pics", "[id]"],
          rendersInterceptionSource: true,
          rendersWholeInterceptingRoute: true,
        },
      }),
    );

    await expect(
      resolveEntryHead(elements, "__vinext_streaming_metadata_body:").metadata,
    ).resolves.toMatchObject({ title: "Club default", description: "Pic modal" });
    const record = elements as Record<string, React.ReactNode>;
    await renderNode(
      React.createElement(
        React.Fragment,
        null,
        ...Object.entries(record)
          .filter(([key, entry]) => !key.startsWith("__") && React.isValidElement(entry))
          .map(([key, entry]) => React.createElement(React.Fragment, { key }, entry)),
      ),
    );
    expect(calls).toEqual(expect.arrayContaining(["club default", "pic modal", "aside default"]));
    expect(calls).not.toContain("aside page");
    expect(calls).not.toContain("aside club layout");
  });

  // Each other slot of the whole intercepting route is Next.js's lone
  // `__DEFAULT__` segment, which carries none of the slot directory's files.
  it("renders the whole intercepting route's other slots as clean, fresh defaults", async () => {
    const calls: string[] = [];
    const component =
      (name: string) =>
      ({ children }: { children?: React.ReactNode }) => {
        calls.push(name);
        return React.createElement("div", null, name, children);
      };
    const route = createSyntheticRoute({
      layouts: [],
      layoutTreePositions: [],
      page: { default: component("club page") } as AppPageModule,
      pattern: "/club/:slug",
      params: ["slug"],
      routeSegments: ["club", "[slug]"],
      slots: {
        aside: {
          name: "aside",
          page: { default: component("aside page") } as AppPageModule,
          default: { default: component("aside default") } as AppPageModule,
          error: { default: () => React.createElement("div", null, "aside error") },
          layout: { default: component("aside slot layout") } as AppPageModule,
          layoutIndex: -1,
          loading: { default: () => React.createElement("div", null, "aside loading") },
          notFound: { default: () => React.createElement("div", null, "aside not found") },
          notFoundTreePosition: 0,
          notFounds: [{ default: () => React.createElement("div", null, "aside not found") }],
          notFoundTreePositions: [0],
          ownerTreePosition: 0,
          routeSegments: ["club", "[slug]"],
        },
        modal: {
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: -1,
          routeSegments: [],
        },
      },
    });
    const options = createBaseOptions({
      route,
      params: { slug: "static" },
      routePath: "/club/static/pics/1",
      opts: {
        interceptionContext: "/club/static",
        interceptOwnerDefault: null,
        interceptPage: { default: component("pic modal") } as AppPageModule,
        interceptParams: { id: "1", slug: "static" },
        interceptSlotId: "slot:modal:/",
        interceptSlotKey: "modal",
        interceptSourceMatchedUrl: "/club/static",
        interceptSourcePageSegments: ["club", "[slug]", "@modal", "(.)pics", "[id]"],
        rendersInterceptionSource: true,
        rendersWholeInterceptingRoute: true,
      },
    });
    const elements = await buildPageElements({
      ...options,
      pageRequest: { ...options.pageRequest, isRscRequest: true },
    });

    const aside = (elements as Record<string, React.ReactNode>)["slot:aside:/"];
    expect(aside).toBeDefined();
    expect(findElementOfType(aside, ErrorBoundary)).toBeNull();
    expect(findElementOfType(aside, React.Suspense)).toBeNull();
    expect(await renderElementEntry(elements, "slot:aside:/")).toContain("aside default");
    expect(calls).not.toContain("aside slot layout");
    expect(calls).not.toContain("aside page");
  });

  // A slot the client has mounted belongs to a layout the source's tree and
  // the whole intercepting route share, so it keeps what the client shows,
  // on a refresh too, as Next.js keeps a `__DEFAULT__` segment's current one.
  it("keeps the whole intercepting route's slots the client has mounted", async () => {
    const calls: string[] = [];
    const component =
      (name: string) =>
      ({ children }: { children?: React.ReactNode }) => {
        calls.push(name);
        return React.createElement("div", null, name, children);
      };
    const route = createSyntheticRoute({
      layouts: [],
      layoutTreePositions: [],
      page: { default: component("club page") } as AppPageModule,
      pattern: "/club/:slug",
      params: ["slug"],
      routeSegments: ["club", "[slug]"],
      slots: {
        aside: {
          name: "aside",
          page: { default: component("aside page") } as AppPageModule,
          default: { default: component("aside default") } as AppPageModule,
          error: { default: () => React.createElement("div", null, "aside error") },
          layout: { default: component("aside slot layout") } as AppPageModule,
          layoutIndex: -1,
          loading: { default: () => React.createElement("div", null, "aside loading") },
          notFound: { default: () => React.createElement("div", null, "aside not found") },
          notFoundTreePosition: 0,
          notFounds: [{ default: () => React.createElement("div", null, "aside not found") }],
          notFoundTreePositions: [0],
          ownerTreePosition: 0,
          routeSegments: ["club", "[slug]"],
        },
        modal: {
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: -1,
          routeSegments: [],
        },
      },
    });
    const options = createBaseOptions({
      route,
      params: { slug: "static" },
      routePath: "/club/static/pics/1",
      mountedSlotsHeader: "slot:aside:/",
      opts: {
        interceptionContext: "/club/static",
        interceptOwnerDefault: null,
        interceptPage: { default: component("pic modal") } as AppPageModule,
        interceptParams: { id: "1", slug: "static" },
        interceptSlotId: "slot:modal:/",
        interceptSlotKey: "modal",
        interceptSourceMatchedUrl: "/club/static",
        interceptSourcePageSegments: ["club", "[slug]", "@modal", "(.)pics", "[id]"],
        rendersInterceptionSource: true,
        rendersWholeInterceptingRoute: true,
      },
    });
    const elements = await buildPageElements({
      ...options,
      pageRequest: { ...options.pageRequest, isRscRequest: true },
    });

    expect(Object.hasOwn(elements, "slot:aside:/")).toBe(false);
    expect(await renderElementEntry(elements, "slot:modal:/")).toContain("pic modal");
    expect(calls).not.toContain("aside default");
  });

  // An owner whose slot has URL subroutes holds a children slot for its page.
  // The whole intercepting route shows the owner `default` there, Next.js's
  // `__DEFAULT__` segment, so it is bound as a default, as a slot subroute's
  // is, not as the owner's active page.
  it("binds the whole intercepting route's children as the owner default", async () => {
    const route = createSyntheticRoute({
      childrenSlot: { id: "children:/club/[slug]", ownerTreePath: "/club/[slug]", state: "active" },
      layouts: [
        createSyntheticPageModule(({ children }: { children?: React.ReactNode }) => children),
      ],
      layoutTreePositions: [2],
      page: createSyntheticPageModule(() => React.createElement("div", null, "club page")),
      pattern: "/club/:slug",
      params: ["slug"],
      routeSegments: ["club", "[slug]"],
      slots: {
        modal: {
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: 0,
          routeSegments: [],
        },
      },
    });
    const bindingsFor = async (interceptOwnerDefault: AppPageModule | null) => {
      const elements = await buildPageElements(
        createBaseOptions({
          route,
          params: { slug: "static" },
          routePath: "/club/static/pics/1",
          opts: {
            interceptionContext: "/club/static",
            interceptOwnerDefault,
            interceptPage: createSyntheticPageModule(() =>
              React.createElement("div", null, "pic modal"),
            ),
            interceptParams: { id: "1", slug: "static" },
            interceptSlotId: "slot:modal:/club/$d$slug",
            interceptSlotKey: "modal",
            interceptSourceMatchedUrl: "/club/static",
            interceptSourcePageSegments: ["club", "[slug]", "@modal", "(.)pics", "[id]"],
            rendersInterceptionSource: true,
            rendersWholeInterceptingRoute: true,
          },
        }),
      );
      return (elements as Record<string, unknown>)[APP_SLOT_BINDINGS_KEY];
    };

    const ownerDefault = createSyntheticPageModule(() =>
      React.createElement("div", null, "club default"),
    );
    expect(await bindingsFor(ownerDefault)).toContainEqual({
      ownerLayoutId: "layout:/club/$d$slug",
      slotId: "slot:children:/club/$d$slug",
      state: "default",
    });
    expect(await bindingsFor(null)).toContainEqual({
      ownerLayoutId: "layout:/club/$d$slug",
      slotId: "slot:children:/club/$d$slug",
      state: "unmatched",
    });
  });

  // A children slot of an ancestor layout, whose own slot has URL subroutes,
  // holds the owner's tree, which the whole intercepting route renders anew.
  it("keeps an ancestor's children slot of the whole intercepting route active", async () => {
    const segmentsLayout = (name: string) =>
      createSyntheticPageModule(({ children }: { children?: React.ReactNode }) =>
        React.createElement(
          "div",
          { [`data-${name}-children`]: useSelectedLayoutSegments().join("|") },
          children,
        ),
      );
    const route = createSyntheticRoute({
      childrenSlot: { id: "children:/", ownerTreePath: "/", state: "active" },
      layouts: [segmentsLayout("root"), segmentsLayout("club")],
      layoutTreePositions: [0, 2],
      page: createSyntheticPageModule(() => React.createElement("div", null, "club page")),
      pattern: "/club/:slug",
      params: ["slug"],
      routeSegments: ["club", "[slug]"],
      slots: {
        modal: {
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: 1,
          ownerTreePosition: 2,
          routeSegments: [],
        },
      },
    });
    const elements = await buildPageElements(
      createBaseOptions({
        route,
        params: { slug: "static" },
        routePath: "/club/static/pics/1",
        opts: {
          interceptionContext: "/club/static",
          interceptOwnerDefault: createSyntheticPageModule(() =>
            React.createElement("div", null, "club default"),
          ),
          interceptPage: createSyntheticPageModule(() =>
            React.createElement("div", null, "pic modal"),
          ),
          interceptParams: { id: "1", slug: "static" },
          interceptSlotId: "slot:modal:/club/$d$slug",
          interceptSlotKey: "modal",
          interceptSourceMatchedUrl: "/club/static",
          interceptSourcePageSegments: ["club", "[slug]", "@modal", "(.)pics", "[id]"],
          rendersInterceptionSource: true,
          rendersWholeInterceptingRoute: true,
        },
      }),
    );

    expect((elements as Record<string, unknown>)[APP_SLOT_BINDINGS_KEY]).toContainEqual(
      expect.objectContaining({ slotId: "slot:children:/", state: "active" }),
    );
    // The owner's default renders in the owner layout's children, Next.js's
    // `__DEFAULT__` segment, though the root layout owns the children slot.
    // Production Flight starts every flat entry. The whole intercepting route
    // has no page entry, so start the children slot that holds its page.
    const { ElementsContext, Slot } = await import("../packages/vinext/src/shims/slot.js");
    const html = await renderNode(
      React.createElement(
        ElementsContext.Provider,
        { value: elements },
        React.createElement(
          React.Fragment,
          null,
          (elements as Record<string, React.ReactNode>)["slot:children:/"],
          React.createElement(Slot, { id: elements[APP_ROUTE_KEY] as string }),
        ),
      ),
    );
    expect(html).toContain('data-club-children="__DEFAULT__"');
    expect(html).toContain('data-root-children="club|static|__DEFAULT__"');
  });

  // club/(children)/page.tsx beside club/@modal: Next.js's whole intercepting
  // route stops at club, whose default takes its children, so neither the
  // group's layout and template nor the slots it owns render, and the group
  // layout's metadata doesn't apply.
  it("renders the whole intercepting route without the files of a route group below the owner", async () => {
    const calls: string[] = [];
    const component =
      (name: string) =>
      ({ children }: { children?: React.ReactNode }) => {
        calls.push(name);
        return React.createElement("div", null, name, children);
      };
    const route = createSyntheticRoute({
      layouts: [
        { default: component("root layout") } as AppPageModule,
        { default: component("club layout") } as AppPageModule,
        {
          default: component("group layout"),
          generateMetadata: () => ({ description: "Group" }),
        } as AppPageModule,
      ],
      layoutTreePositions: [0, 1, 2],
      page: { default: component("club page") } as AppPageModule,
      pattern: "/club",
      routeSegments: ["club", "(children)"],
      slots: {
        aside: {
          name: "aside",
          default: { default: component("aside default") } as AppPageModule,
          layoutIndex: 1,
          ownerTreePosition: 1,
          routeSegments: null,
        },
        modal: {
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: 1,
          ownerTreePosition: 1,
          routeSegments: [],
        },
        side: {
          name: "side",
          default: { default: component("side default") } as AppPageModule,
          layoutIndex: 2,
          ownerTreePosition: 2,
          page: { default: component("side page") } as AppPageModule,
          routeSegments: [],
        },
      },
      templates: [
        { default: component("club template") } as AppPageModule,
        { default: component("group template") } as AppPageModule,
      ],
      templateTreePositions: [1, 2],
    });
    const elements = await buildPageElements(
      createBaseOptions({
        route,
        routePath: "/club/pics",
        opts: {
          interceptionContext: "/other",
          interceptOwnerDefault: { default: component("club default") } as AppPageModule,
          interceptPage: {
            default: component("pic modal"),
            generateMetadata: () => ({ title: "Pic modal" }),
          } as AppPageModule,
          interceptParams: {},
          interceptSlotId: "slot:modal:/club",
          interceptSlotKey: "modal",
          interceptSourceMatchedUrl: "/other",
          interceptSourcePageSegments: ["club", "@modal", "(.)pics"],
          rendersInterceptionSource: true,
          rendersWholeInterceptingRoute: true,
        },
      }),
    );
    const record = elements as Record<string, React.ReactNode>;

    expect(Object.keys(record).filter((id) => id.includes("(children)"))).toEqual([]);
    expect(
      (record[APP_SLOT_BINDINGS_KEY] as unknown as { slotId: string }[]).map(
        (binding) => binding.slotId,
      ),
    ).not.toContain("slot:side:/club/!KGNoaWxkcmVuKQ");
    const head = await resolveEntryHead(elements, "__vinext_streaming_metadata_body:").metadata;
    expect(head).toMatchObject({ title: "Pic modal" });
    expect(head?.description).toBeUndefined();
    await renderNode(
      React.createElement(
        React.Fragment,
        null,
        ...Object.entries(record)
          .filter(([key, entry]) => !key.startsWith("__") && React.isValidElement(entry))
          .map(([key, entry]) => React.createElement(React.Fragment, { key }, entry)),
      ),
    );
    expect(calls).toEqual(
      expect.arrayContaining([
        "root layout",
        "club layout",
        "club template",
        "club default",
        "pic modal",
        "aside default",
      ]),
    );
    for (const name of ["group layout", "group template", "side default", "side page"]) {
      expect(calls).not.toContain(name);
    }
  });

  // The segment files a whole intercepting route renders around the owner's
  // default are the owner folder's and those above it, as for an owner whose
  // page is in its own folder; the route group's own `loading`, `error` and
  // nearest not-found file make way for the owner folder's.
  it("trims a whole intercepting route's segment files to the owner's folder", () => {
    const file = (name: string) => ({ default: () => name }) as AppPageModule;
    const errorFile = (name: string) => ({ default: () => name }) as AppPageErrorModule;
    const [clubLoading, groupLoading] = [file("club loading"), file("group loading")];
    const [clubError, groupError] = [errorFile("club error"), errorFile("group error")];
    const [rootNotFound, groupNotFound, groupForbidden] = [
      file("root not found"),
      file("group not found"),
      file("group forbidden"),
    ];
    const route = createSyntheticRoute({
      childrenSlot: {
        id: "children:/club/(children)",
        ownerTreePath: "/club/(children)",
        state: "active",
      },
      error: groupError,
      errorPaths: [clubError, groupError],
      errorTreePositions: [1, 2],
      errors: [null, clubError, groupError],
      forbidden: groupForbidden,
      forbiddenTreePosition: 2,
      forbiddens: [null, null, groupForbidden],
      layouts: [file("root layout"), file("club layout"), file("group layout")],
      layoutTreePositions: [0, 1, 2],
      loading: groupLoading,
      loadings: [clubLoading, groupLoading],
      loadingTreePositions: [1, 2],
      notFound: groupNotFound,
      notFoundTreePosition: 2,
      notFounds: [rootNotFound, null, groupNotFound],
      routeSegments: ["club", "(children)"],
      segmentForbiddens: [groupForbidden],
      segmentForbiddenTreePositions: [2],
      segmentNotFounds: [rootNotFound, groupNotFound],
      segmentNotFoundTreePositions: [0, 2],
      slots: {
        modal: { name: "modal", layoutIndex: 1, ownerTreePosition: 1 },
        side: { name: "side", layoutIndex: 2, ownerTreePosition: 2 },
      },
      templates: [file("club template"), file("group template")],
      templateTreePositions: [1, 2],
    });

    expect(trimRouteToInterceptSlotOwner(route, "modal")).toEqual({
      ...route,
      childrenRouteSegments: null,
      childrenSlot: null,
      error: clubError,
      errorPaths: [clubError],
      errorTreePositions: [1],
      errors: [null, clubError],
      forbidden: null,
      forbiddenTreePosition: null,
      forbiddens: [null, null],
      layouts: route.layouts.slice(0, 2),
      layoutTreePositions: [0, 1],
      loading: clubLoading,
      loadings: [clubLoading],
      loadingTreePositions: [1],
      notFound: rootNotFound,
      notFoundTreePosition: 0,
      notFounds: [rootNotFound, null],
      routeSegments: ["club"],
      segmentForbiddens: [],
      segmentForbiddenTreePositions: [],
      segmentNotFounds: [rootNotFound],
      segmentNotFoundTreePositions: [0],
      segmentUnauthorizeds: undefined,
      segmentUnauthorizedTreePositions: undefined,
      slots: { modal: route.slots!.modal },
      templates: route.templates!.slice(0, 1),
      templateTreePositions: [1],
      unauthorized: null,
      unauthorizedTreePosition: null,
      unauthorizeds: undefined,
    });
    // An owner whose page is in its own folder renders that route whole.
    const ownFolderRoute = { ...route, routeSegments: ["club"] };
    expect(trimRouteToInterceptSlotOwner(ownFolderRoute, "modal")).toBe(ownFolderRoute);
  });

  it("trims a whole intercepting route below nested groups and below a root slot owner", () => {
    const file = (name: string) => ({ default: () => name }) as AppPageModule;
    // app/club/@modal with app/club/(a)/(b)/page.tsx.
    const [clubNotFound, aNotFound, bNotFound] = [
      file("club not found"),
      file("(a) not found"),
      file("(b) not found"),
    ];
    const nested = createSyntheticRoute({
      layouts: [file("root layout"), file("club layout"), file("(a) layout"), file("(b) layout")],
      layoutTreePositions: [0, 1, 2, 3],
      notFound: bNotFound,
      notFoundTreePosition: 3,
      notFounds: [null, clubNotFound, aNotFound, bNotFound],
      routeSegments: ["club", "(a)", "(b)"],
      segmentNotFounds: [clubNotFound, aNotFound, bNotFound],
      segmentNotFoundTreePositions: [1, 2, 3],
      slots: {
        modal: { name: "modal", layoutIndex: 1, ownerTreePosition: 1 },
        aside: { name: "aside", layoutIndex: 2, ownerTreePosition: 2 },
      },
      templates: [file("(a) template"), file("(b) template")],
      templateTreePositions: [2, 3],
    });
    const trimmedNested = trimRouteToInterceptSlotOwner(nested, "modal");
    expect(Object.keys(trimmedNested.slots ?? {})).toEqual(["modal"]);
    expect(trimmedNested).toMatchObject({
      layouts: nested.layouts.slice(0, 2),
      layoutTreePositions: [0, 1],
      notFound: clubNotFound,
      notFoundTreePosition: 1,
      notFounds: [null, clubNotFound],
      routeSegments: ["club"],
      segmentNotFounds: [clubNotFound],
      segmentNotFoundTreePositions: [1],
      slots: { modal: nested.slots!.modal },
      templates: [],
      templateTreePositions: [],
    });

    // app/@modal with app/(group)/page.tsx.
    const [rootNotFound, groupNotFound, groupLoading] = [
      file("root not found"),
      file("group not found"),
      file("group loading"),
    ];
    const rootOwned = createSyntheticRoute({
      layouts: [file("root layout"), file("group layout")],
      layoutTreePositions: [0, 1],
      loading: groupLoading,
      loadings: [groupLoading],
      loadingTreePositions: [1],
      notFound: groupNotFound,
      notFoundTreePosition: 1,
      notFounds: [rootNotFound, groupNotFound],
      routeSegments: ["(group)"],
      segmentNotFounds: [rootNotFound, groupNotFound],
      segmentNotFoundTreePositions: [0, 1],
      slots: { modal: { name: "modal", layoutIndex: 0, ownerTreePosition: 0 } },
    });
    const trimmedRootOwned = trimRouteToInterceptSlotOwner(rootOwned, "modal");
    expect(Object.keys(trimmedRootOwned.slots ?? {})).toEqual(["modal"]);
    expect(trimmedRootOwned).toMatchObject({
      layouts: rootOwned.layouts.slice(0, 1),
      layoutTreePositions: [0],
      loading: null,
      loadings: [],
      loadingTreePositions: [],
      notFound: rootNotFound,
      notFoundTreePosition: 0,
      notFounds: [rootNotFound],
      routeSegments: [],
      segmentNotFounds: [rootNotFound],
      segmentNotFoundTreePositions: [0],
      slots: { modal: rootOwned.slots!.modal },
    });
  });

  // Next.js rejects a `default` file whose default export isn't a component,
  // as it does a page's, so the owner's children never render as empty.
  it("surfaces a no-default-export error for a whole intercepting route's owner default", async () => {
    const route = createSyntheticRoute({
      layouts: [],
      page: createSyntheticPageModule(() => React.createElement("div", null, "club page")),
      pattern: "/club/:slug",
      params: ["slug"],
      routeSegments: ["club", "[slug]"],
      slots: {
        modal: {
          name: "modal",
          default: createSyntheticPageModule(() => null),
          layoutIndex: -1,
          routeSegments: [],
        },
      },
    });
    const elements = await buildPageElements(
      createBaseOptions({
        isProduction: true,
        route,
        params: { slug: "static" },
        routePath: "/club/static/pics/1",
        opts: {
          interceptionContext: "/club/static",
          interceptOwnerDefault: createSyntheticPageModuleWithoutDefault(),
          interceptPage: createSyntheticPageModule(() =>
            React.createElement("div", null, "pic modal"),
          ),
          interceptParams: { id: "1", slug: "static" },
          interceptSlotId: "slot:modal:/club/$d$slug",
          interceptSlotKey: "modal",
          interceptSourceMatchedUrl: "/club/static",
          interceptSourcePageSegments: ["club", "[slug]", "@modal", "(.)pics", "[id]"],
          rendersInterceptionSource: true,
          rendersWholeInterceptingRoute: true,
        },
      }),
    );

    const record = elements as Record<string, unknown>;
    const metadata = AppElementsWire.readMetadata(elements);
    expect(metadata.interception).toBeNull();
    expect(metadata.wholeInterceptionSource).toBe("/club/static");
    const html = await renderNode(record[record[APP_ROUTE_KEY] as string] as React.ReactNode);
    expect(html).toContain("Page has no default export");
    expect(html).not.toContain("club page");
    expect(html).not.toContain("pic modal");
  });

  // Its intercepting page is the whole intercepting route's own page, so one
  // without a default export doesn't leave the slot to its default.
  it("surfaces a no-default-export error for a whole intercepting route's intercepting page", async () => {
    const route = createSyntheticRoute({
      layouts: [],
      page: createSyntheticPageModule(() => React.createElement("div", null, "club page")),
      pattern: "/club/:slug",
      params: ["slug"],
      routeSegments: ["club", "[slug]"],
      slots: {
        modal: {
          name: "modal",
          default: createSyntheticPageModule(() => React.createElement("div", null, "no modal")),
          layoutIndex: -1,
          routeSegments: [],
        },
      },
    });
    const elements = await buildPageElements(
      createBaseOptions({
        isProduction: true,
        route,
        params: { slug: "static" },
        routePath: "/club/static/pics/1",
        opts: {
          interceptionContext: "/club/static",
          interceptOwnerDefault: createSyntheticPageModule(() =>
            React.createElement("div", null, "club default"),
          ),
          interceptPage: createSyntheticPageModuleWithoutDefault(),
          interceptParams: { id: "1", slug: "static" },
          interceptSlotId: "slot:modal:/club/$d$slug",
          interceptSlotKey: "modal",
          interceptSourceMatchedUrl: "/club/static",
          interceptSourcePageSegments: ["club", "[slug]", "@modal", "(.)pics", "[id]"],
          rendersInterceptionSource: true,
          rendersWholeInterceptingRoute: true,
        },
      }),
    );

    const record = elements as Record<string, unknown>;
    expect(AppElementsWire.readMetadata(elements).wholeInterceptionSource).toBe("/club/static");
    const html = await renderNode(record[record[APP_ROUTE_KEY] as string] as React.ReactNode);
    expect(html).toContain("Page has no default export");
    expect(html).not.toContain("club default");
    expect(html).not.toContain("no modal");
  });

  describe("the source route beneath a slot intercept", () => {
    // Next.js renders the intercepting route's tree for an intercepted
    // navigation: the layouts down to the slot's owner and the intercepting
    // branch. Its client keeps the source page and the other slots it shows
    // (reuseActiveSegmentInDefaultSlot in
    // client/components/router-reducer/ppr-navigations.ts), and its title stays
    // the source page's.
    function createSourceFixture(options: {
      interceptPage?: Partial<AppPageModule>;
      interceptSlotId?: string;
      modalSlot?: { layoutIndex: number; ownerTreePosition: number };
      sidebarSlot?: {
        layoutIndex?: number;
        ownerTreePosition?: number;
        routeSegments?: string[];
        slotParamNames?: string[];
        slotPatternParts?: string[];
      };
      route?: Partial<AppPageBuildRoute>;
      sourcePageFirst: boolean;
    }) {
      const calls: string[] = [];
      const component =
        (name: string) =>
        ({ children }: { children?: React.ReactNode }) => {
          calls.push(name);
          return React.createElement("div", null, name, children);
        };
      const metadata = (name: string, title: string) =>
        vi.fn(() => {
          calls.push(`${name} metadata`);
          return { title };
        });
      const route = createSyntheticRoute({
        layouts: [
          { default: component("root layout") } as AppPageModule,
          {
            default: component("members layout"),
            generateMetadata: metadata("members layout", "Members"),
          } as AppPageModule,
          {
            default: component("member layout"),
            generateMetadata: metadata("member layout", "Member layout"),
          } as AppPageModule,
        ],
        layoutTreePositions: [0, 1, 2],
        page: options.sourcePageFirst
          ? ({
              default: component("member page"),
              generateMetadata: metadata("member page", "Member 7"),
            } as AppPageModule)
          : null,
        pattern: "/members/:id",
        params: ["id"],
        routeSegments: ["members", "[id]"],
        templates: [
          { default: component("members template") } as AppPageModule,
          { default: component("member template") } as AppPageModule,
        ],
        templateTreePositions: [1, 2],
        ...options.route,
        slots: {
          modal: {
            name: "modal",
            default: createSyntheticPageModule(() => null),
            layoutIndex: 1,
            routeSegments: [],
            ...options.modalSlot,
          },
          sidebar: {
            name: "sidebar",
            page: {
              default: component("sidebar page"),
              generateMetadata: metadata("sidebar page", "Sidebar"),
            } as AppPageModule,
            layoutIndex: 1,
            routeSegments: ["[id]"],
            ...options.sidebarSlot,
          },
        },
      });
      const interceptPage = {
        default: component("photo modal"),
        generateMetadata: metadata("photo modal", "Photo 1"),
        ...options.interceptPage,
      } as AppPageModule;
      return {
        calls,
        options: createBaseOptions({
          route,
          params: { id: "7" },
          routePath: "/photos/1",
          opts: {
            interceptionContext: "/members/7",
            interceptPage,
            interceptParams: { id: "1" },
            interceptSlotId: options.interceptSlotId ?? "slot:modal:/members",
            interceptSlotKey: "modal",
            interceptSourceMatchedUrl: "/members/7",
            interceptSourcePageSegments: ["members", "@modal", "(...)photos", "[id]"],
            rendersInterceptionSource: true,
          },
        }),
      };
    }

    // The client keeps what the payload retains only while it holds the route
    // and identities the source's own render gave it, which bind the route and
    // the slot's own params to the source's pathname.
    it("retains what the source's own render gave the client", async () => {
      const sidebarSlot = {
        routeSegments: ["[...catchAll]"],
        slotParamNames: ["catchAll"],
        slotPatternParts: ["members", ":catchAll+"],
      };
      const readIdentity = (elements: Awaited<ReturnType<typeof buildPageElements>>) => {
        const metadata = AppElementsWire.readMetadata(elements);
        return {
          routeId: metadata.routeId,
          sidebarIdentities: Object.entries(metadata.bfcacheSegmentIdentities).filter(([id]) =>
            id.includes("sidebar"),
          ),
        };
      };
      for (const sourcePathname of ["/members/7", "/members/caf%C3%A9"]) {
        const interceptionContext = sourcePathname;
        const { options } = createSourceFixture({ sidebarSlot, sourcePageFirst: true });
        const ownElements = await buildPageElements({
          ...options,
          routePath: sourcePathname,
          pageRequest: { ...options.pageRequest, opts: null },
        });
        const interceptedElements = await buildPageElements({
          ...options,
          pageRequest: {
            ...options.pageRequest,
            opts: {
              ...options.pageRequest.opts,
              interceptionContext,
              interceptSourceMatchedUrl: interceptionContext,
            },
          },
        });
        const own = readIdentity(ownElements);
        const intercepted = readIdentity(interceptedElements);
        expect(own.sidebarIdentities.length).toBeGreaterThan(0);
        expect(intercepted).toEqual(own);
        const retained = AppElementsWire.readMetadata(interceptedElements).retainedElementIds;
        expect(retained).toContain(own.routeId.replace(/^route:/, "page:"));
        for (const id of retained) expect(Object.hasOwn(ownElements, id)).toBe(true);
      }
    });

    it("leaves the source page and what lies beside it for the client to keep", async () => {
      const { calls, options } = createSourceFixture({ sourcePageFirst: true });
      const elements = await buildPageElements(options);
      const metadata = AppElementsWire.readMetadata(elements);
      const retained = [
        "page:/members/7",
        "layout:/members/$d$id",
        // The slot owner's template wraps only its children, not the slot.
        "template:/members",
        "template:/members/$d$id",
        "slot:sidebar:/members",
        "__vinext_route_head:route:/members/7",
        "__vinext_streaming_metadata_body:route:/members/7",
      ];

      expect([...metadata.retainedElementIds].sort()).toEqual([...retained].sort());
      for (const id of retained) expect(Object.hasOwn(elements, id)).toBe(false);
      expect(metadata.interception).toMatchObject({ slotId: "slot:modal:/members" });
      expect(Object.keys(elements)).toEqual(
        expect.arrayContaining(["layout:/", "layout:/members", "slot:modal:/members"]),
      );

      // Flight renders every entry at once, so the layouts release the slot.
      const record = elements as Record<string, React.ReactNode>;
      await renderNode(
        React.createElement(
          React.Fragment,
          null,
          record["layout:/"],
          record["layout:/members"],
          record["slot:modal:/members"],
        ),
      );
      // The outlet beside the route still settles every head the server runs.
      await expect(
        resolveEntryHead(elements, "__vinext_streaming_metadata_outlet:").outlet,
      ).resolves.toBeNull();
      expect(calls).toContain("photo modal");
      expect(calls).toContain("photo modal metadata");
      expect(calls).toContain("members layout metadata");
      for (const name of [
        "member page",
        "member page metadata",
        "member layout",
        "member layout metadata",
        "members template",
        "member template",
        "sidebar page",
        "sidebar page metadata",
      ]) {
        expect(calls).not.toContain(name);
      }
    });

    // The boundaries of the segments the client keeps aren't the intercepting
    // tree's, so their fallbacks don't render: the payload leaves their
    // elements for the client to keep with those segments.
    it("renders no fallback of the segments beneath the slot owner", async () => {
      const fallback = (name: string) => ({ default: () => name }) as AppPageModule;
      const membersNotFound = fallback("members not-found");
      const memberNotFound = fallback("member not-found");
      const memberForbidden = fallback("member forbidden");
      const memberLoading = fallback("member loading");
      const pageLoading = fallback("page loading");
      const pageUnauthorized = fallback("page unauthorized");
      const { options } = createSourceFixture({
        route: {
          loading: pageLoading,
          loadings: [memberLoading],
          loadingTreePositions: [2],
          segmentForbiddens: [memberForbidden],
          segmentForbiddenTreePositions: [2],
          segmentNotFounds: [membersNotFound, memberNotFound],
          segmentNotFoundTreePositions: [1, 2],
          unauthorized: pageUnauthorized,
        },
        sourcePageFirst: true,
      });
      const elements = await buildPageElements(options);
      const record = elements as Record<string, unknown>;
      const fallbackTypes = new Set<unknown>();
      const fallbackSlotIds: string[] = [];
      const visit = (node: unknown) => {
        if (Array.isArray(node)) {
          for (const child of node) visit(child);
          return;
        }
        if (!React.isValidElement(node)) return;
        const props = node.props as Record<string, unknown>;
        if (React.isValidElement(props.fallback)) {
          fallbackTypes.add(getAppPageSlotFallbackComponent(props.fallback.type));
          if (props.fallback.type === HttpAccessFallbackSlot) {
            fallbackSlotIds.push((props.fallback.props as { id: string }).id);
          }
        }
        for (const value of Object.values(props)) visit(value);
      };
      visit(record["route:/members/7"]);

      const fallbackId = (status: 401 | 403 | 404, position: number | "page") =>
        AppElementsWire.encodeRouteFallbackId("route:/members/7", status, position);
      const keptIds = [fallbackId(404, 2), fallbackId(403, 2), fallbackId(401, "page")];
      // The client keeps the access fallbacks it has from the source's render.
      expect(AppElementsWire.readMetadata(elements).retainedElementIds).toEqual(
        expect.arrayContaining(keptIds),
      );
      for (const id of keptIds) expect(Object.hasOwn(record, id)).toBe(false);
      // The root's default fallbacks and the owner's are the intercepting tree's.
      const renderedIds = [fallbackId(404, 0), fallbackId(403, 0), fallbackId(401, 0)];
      renderedIds.push(fallbackId(404, 1));
      for (const id of renderedIds) expect(Object.hasOwn(record, id)).toBe(true);
      expect(fallbackSlotIds.sort()).toEqual([...renderedIds, ...keptIds].sort());
      expect(await renderNode(record[fallbackId(404, 1)] as React.ReactNode)).toContain(
        "members not-found",
      );
      for (const module of [
        membersNotFound,
        memberNotFound,
        memberForbidden,
        memberLoading,
        pageLoading,
        pageUnauthorized,
      ]) {
        expect(fallbackTypes).not.toContain(module.default);
      }
    });

    // A boundary the client keeps renders the fallback element it holds, and
    // passes the signal up when it holds none.
    it("renders a kept fallback from the element the client holds", async () => {
      const { ElementsContext } = await import("../packages/vinext/src/shims/slot.js");
      const id = AppElementsWire.encodeRouteFallbackId("route:/members/7", 403, 2);
      const fallbackIn = (elements: Record<string, React.ReactNode>) =>
        React.createElement(
          ElementsContext.Provider,
          { value: elements as AppElements },
          React.createElement(HttpAccessFallbackSlot, { id, status: 403 }),
        );
      expect(await renderNode(fallbackIn({ [id]: "member forbidden" }))).toContain(
        "member forbidden",
      );
      // A held fragment around a file that renders nothing still catches it.
      expect(await renderNode(fallbackIn({ [id]: React.createElement(React.Fragment) }))).toBe("");
      const { renderToReadableStream } = await import("react-dom/server.edge");
      await expect(renderToReadableStream(fallbackIn({}), { onError() {} })).rejects.toMatchObject({
        digest: "NEXT_HTTP_ERROR_FALLBACK;403",
      });
    });

    // Flight drops an entry whose component returns no value, but serializes a
    // keyed element as itself, so a file that renders nothing stays present.
    it("keeps the entry of a fallback file that renders nothing", async () => {
      const { options } = createSourceFixture({
        route: {
          segmentNotFounds: [{ default: () => undefined } as unknown as AppPageModule],
          segmentNotFoundTreePositions: [1],
        },
        sourcePageFirst: true,
      });
      const elements = (await buildPageElements(options)) as Record<string, unknown>;
      const entry = elements[AppElementsWire.encodeRouteFallbackId("route:/members/7", 404, 1)];
      expect(React.isValidElement(entry) && entry.key !== null).toBe(true);
      expect(await renderNode(entry as React.ReactNode)).toBe("");
    });

    // The route's own boundaries wrap only its page, which the client keeps
    // even when the intercepted slot sits in the page's own folder.
    it("keeps the page's fallbacks when the slot sits in the page's folder", async () => {
      const fallback = (name: string) => ({ default: () => name }) as AppPageModule;
      const pageLoading = fallback("page loading");
      const pageNotFound = fallback("page not-found");
      const pageUnauthorized = fallback("page unauthorized");
      const { options } = createSourceFixture({
        interceptSlotId: AppElementsWire.encodeSlotId("modal", "/members/[id]"),
        modalSlot: { layoutIndex: 2, ownerTreePosition: 2 },
        route: {
          loading: pageLoading,
          notFound: pageNotFound,
          unauthorized: pageUnauthorized,
        },
        sourcePageFirst: true,
      });
      const elements = await buildPageElements(options);
      const retainedElementIds = AppElementsWire.readMetadata(elements).retainedElementIds;
      expect(retainedElementIds).toContain("page:/members/7");
      for (const status of [404, 401] as const) {
        expect(retainedElementIds).toContain(
          AppElementsWire.encodeRouteFallbackId("route:/members/7", status, "page"),
        );
      }
      const fallbackTypes = new Set<unknown>();
      let loadingFallbacks = 0;
      const visit = (node: unknown) => {
        if (Array.isArray(node)) {
          for (const child of node) visit(child);
          return;
        }
        if (!React.isValidElement(node)) return;
        const props = node.props as Record<string, unknown>;
        if (node.type === React.Suspense && React.isValidElement(props.fallback))
          loadingFallbacks++;
        if (React.isValidElement(props.fallback)) {
          fallbackTypes.add(getAppPageSlotFallbackComponent(props.fallback.type));
        }
        for (const value of Object.values(props)) visit(value);
      };
      visit((elements as Record<string, unknown>)["route:/members/7"]);

      for (const module of [pageLoading, pageNotFound, pageUnauthorized]) {
        expect(fallbackTypes).not.toContain(module.default);
      }
      expect(loadingFallbacks).toBe(0);
    });

    it("recovers the intercepting head through the not-found files down to the slot owner", async () => {
      const notFoundModule = (title: string) =>
        ({ default: () => null, metadata: { title } }) as AppPageModule;
      const { options } = createSourceFixture({
        interceptPage: { generateMetadata: () => notFound() },
        route: {
          notFound: notFoundModule("Member page not found"),
          notFoundTreePosition: 2,
          notFounds: [
            null,
            notFoundModule("Members not found"),
            notFoundModule("Member not found"),
          ] as AppPageModule[],
        },
        sourcePageFirst: false,
      });
      const elements = await buildPageElements(options);

      await expect(
        resolveEntryHead(elements, "__vinext_streaming_metadata_body:").metadata,
      ).resolves.toMatchObject({ title: "Members not found" });
    });

    it("recovers the intercepting head through a not-found above the owner without a layout", async () => {
      const notFoundModule = (title: string) =>
        ({ default: () => null, metadata: { title } }) as AppPageModule;
      const pageNotFound = notFoundModule("Member page not found");
      const { options } = createSourceFixture({
        interceptPage: { generateMetadata: () => notFound() },
        interceptSlotId: "slot:modal:/!KHNoZWxsKQ/members",
        route: {
          // app/(shell)/not-found.tsx sits above the members layout that owns
          // the slot, on a segment without a layout of its own.
          layoutTreePositions: [0, 2, 3],
          notFound: pageNotFound,
          notFoundTreePosition: 3,
          routeSegments: ["(shell)", "members", "[id]"],
          segmentNotFounds: [notFoundModule("Shell not found"), pageNotFound],
          segmentNotFoundTreePositions: [1, 3],
          templateTreePositions: [2, 3],
        },
        sourcePageFirst: false,
      });
      const elements = await buildPageElements(options);

      await expect(
        resolveEntryHead(elements, "__vinext_streaming_metadata_body:").metadata,
      ).resolves.toMatchObject({ title: "Shell not found" });
    });

    // app/(shell)/@modal sits in a folder without a layout, beneath the root
    // layout that renders it. That folder's segment is the intercepting tree's.
    it("renders the segment of a slot owner without a layout", async () => {
      const notFoundModule = (title: string) =>
        ({ default: () => title, metadata: { title } }) as AppPageModule;
      const shellNotFound = notFoundModule("Shell not found");
      const pageNotFound = notFoundModule("Member page not found");
      const shellFile: MetadataFileRoute = {
        contentType: "image/png",
        filePath: "/app/(shell)/opengraph-image.png",
        isDynamic: false,
        routePrefix: "/",
        routeSegments: ["(shell)"],
        servedUrl: "/opengraph-image.png",
        type: "opengraph-image",
      };
      const applyFileBasedMetadata = vi.fn(
        async (
          metadata: unknown,
          _routePath: string,
          _params: unknown,
          _metadataRoutes: readonly MetadataFileRoute[],
        ) => metadata,
      );
      const { options } = createSourceFixture({
        interceptPage: { generateMetadata: () => notFound() },
        interceptSlotId: "slot:modal:/",
        modalSlot: { layoutIndex: 0, ownerTreePosition: 1 },
        // Beside the root layout, the sidebar leaves the modal heading the route.
        sidebarSlot: { layoutIndex: 0, ownerTreePosition: 0 },
        route: {
          layoutTreePositions: [0, 2, 3],
          notFound: pageNotFound,
          notFoundTreePosition: 3,
          routeSegments: ["(shell)", "members", "[id]"],
          segmentNotFounds: [shellNotFound, pageNotFound],
          segmentNotFoundTreePositions: [1, 3],
          templateTreePositions: [2, 3],
        },
        sourcePageFirst: false,
      });
      const elements = await buildPageElements({
        ...options,
        applyFileBasedMetadata,
        metadataRoutes: [shellFile],
      } as Parameters<typeof buildPageElements>[0]);
      const fallbackTypes = new Set<unknown>();
      const visit = (node: unknown) => {
        if (Array.isArray(node)) {
          for (const child of node) visit(child);
          return;
        }
        if (!React.isValidElement(node)) return;
        const props = node.props as Record<string, unknown>;
        if (React.isValidElement(props.fallback)) {
          fallbackTypes.add(getAppPageSlotFallbackComponent(props.fallback.type));
        }
        for (const value of Object.values(props)) visit(value);
      };
      const record = elements as Record<string, unknown>;
      visit(record["route:/members/7"]);

      const fallbackId = (position: number) =>
        AppElementsWire.encodeRouteFallbackId("route:/members/7", 404, position);
      expect(await renderNode(record[fallbackId(1)] as React.ReactNode)).toContain(
        "Shell not found",
      );
      expect(Object.hasOwn(record, fallbackId(3))).toBe(false);
      expect(fallbackTypes).not.toContain(shellNotFound.default);
      expect(fallbackTypes).not.toContain(pageNotFound.default);
      await expect(
        resolveEntryHead(elements, "__vinext_streaming_metadata_body:").metadata,
      ).resolves.toMatchObject({ title: "Shell not found" });
      expect(applyFileBasedMetadata).toHaveBeenCalled();
      for (const call of applyFileBasedMetadata.mock.calls) {
        expect(call[3]).toEqual([shellFile]);
      }
    });

    it("reads only the metadata files of the segments down to the slot owner and of its slot", async () => {
      const metadataFile = (routeSegments: string[]): MetadataFileRoute => ({
        contentType: "image/png",
        filePath: `/app/${routeSegments.join("/")}/opengraph-image.png`,
        isDynamic: false,
        routePrefix: `/${routeSegments.join("/")}`,
        routeSegments,
        servedUrl: `/${routeSegments.join("/")}/opengraph-image.png`,
        type: "opengraph-image",
      });
      const membersFile = metadataFile(["members"]);
      const modalFile = metadataFile(["members", "@modal"]);
      const memberFile = metadataFile(["members", "[id]"]);
      const sidebarFile = metadataFile(["members", "@sidebar"]);
      const applyFileBasedMetadata = vi.fn(
        async (
          metadata: unknown,
          _routePath: string,
          _params: unknown,
          _metadataRoutes: readonly MetadataFileRoute[],
        ) => metadata,
      );
      const { options } = createSourceFixture({ sourcePageFirst: false });
      const elements = await buildPageElements({
        ...options,
        applyFileBasedMetadata,
        metadataRoutes: [membersFile, modalFile, memberFile, sidebarFile],
      } as Parameters<typeof buildPageElements>[0]);
      await resolveEntryHead(elements, "__vinext_streaming_metadata_body:").metadata;

      expect(applyFileBasedMetadata).toHaveBeenCalled();
      for (const call of applyFileBasedMetadata.mock.calls) {
        expect(call[3]).toEqual([membersFile, modalFile]);
      }
    });

    // Next.js reads the metadata files of every segment the intercepting tree
    // renders, which includes the slot's folders above the interception marker.
    it("reads the metadata files of the slot's folders above the interception marker", async () => {
      const metadataFile = (routeSegments: string[], href: string): MetadataFileRoute => ({
        contentType: "image/png",
        filePath: `/app/${routeSegments.join("/")}/opengraph-image.png`,
        headData: { href, kind: "openGraph" },
        isDynamic: false,
        routePrefix: "/members/[id]",
        routeSegments,
        servedUrl: "/members/[id]/opengraph-image.png",
        type: "opengraph-image",
      });
      const { options } = createSourceFixture({ sourcePageFirst: false });
      const elements = await buildPageElements({
        ...options,
        applyFileBasedMetadata,
        metadataRoutes: [
          metadataFile(["members", "@modal", "[id]"], "/modal-image.png"),
          metadataFile(["members", "@sidebar", "[id]"], "/sidebar-image.png"),
        ],
        pageRequest: {
          ...options.pageRequest,
          opts: {
            ...options.pageRequest.opts,
            interceptSourcePageSegments: ["members", "@modal", "[id]", "(...)photos", "[id]"],
          },
        },
      } as Parameters<typeof buildPageElements>[0]);
      const metadata = (await resolveEntryHead(elements, "__vinext_streaming_metadata_body:")
        .metadata) as { openGraph?: { images?: readonly { url: unknown }[] } } | null;

      expect(metadata?.openGraph?.images?.map((image) => fallbackImagePath(image.url))).toEqual([
        "/modal-image.png",
      ]);
    });

    // Next.js's intercepting tree renders every folder of the slot down to the
    // intercepting page, its route groups, the marker's folder and the page's
    // own, and the deepest file of each kind heads the route.
    describe("the metadata files of the intercepting page's own path", () => {
      const metadataFile = (
        type: "opengraph-image" | "twitter-image",
        routeSegments: string[],
        options: { href?: string; servedUrl?: string } = {},
      ): MetadataFileRoute => ({
        contentType: "image/png",
        filePath: `/app/${routeSegments.join("/")}/${type}.png`,
        ...(options.href
          ? {
              headData: {
                href: options.href,
                kind: type === "twitter-image" ? "twitter" : "openGraph",
              },
            }
          : {}),
        isDynamic: !options.href,
        ...(options.href ? {} : { module: {} }),
        routePrefix: "/members",
        routeSegments,
        servedUrl: options.servedUrl ?? `/${type}.png`,
        type,
      });
      const imageUrls = (metadata: unknown, kind: "openGraph" | "twitter"): string[] | undefined =>
        (metadata as Record<string, { images?: readonly { url: unknown }[] }> | null)?.[
          kind
        ]?.images?.map((image) => fallbackImagePath(image.url));
      const interceptOpts = (
        options: ReturnType<typeof createSourceFixture>["options"],
        interceptSourcePageSegments: string[],
      ) => ({
        ...options.pageRequest,
        opts: { ...options.pageRequest.opts, interceptSourcePageSegments },
      });

      it("heads the route by the deepest file down to the intercepting page", async () => {
        const { options } = createSourceFixture({ sourcePageFirst: false });
        const elements = await buildPageElements({
          ...options,
          applyFileBasedMetadata,
          metadataRoutes: [
            metadataFile("opengraph-image", ["members", "@modal"], { href: "/modal-og.png" }),
            metadataFile("opengraph-image", ["members", "@modal", "(grp)", "(...)photos", "[id]"], {
              href: "/(...)photos/-/opengraph-image.png",
            }),
            metadataFile("twitter-image", ["members", "@modal", "(grp)"], {
              href: "/group-twitter.png",
            }),
            metadataFile("opengraph-image", ["members", "[id]"], { href: "/member-og.png" }),
            metadataFile("twitter-image", ["photos", "[id]"], { href: "/photo-twitter.png" }),
          ],
          pageRequest: interceptOpts(options, [
            "members",
            "@modal",
            "(grp)",
            "(...)photos",
            "[id]",
          ]),
        } as Parameters<typeof buildPageElements>[0]);
        const metadata = await resolveEntryHead(elements, "__vinext_streaming_metadata_body:")
          .metadata;

        expect(imageUrls(metadata, "openGraph")).toEqual(["/(...)photos/-/opengraph-image.png"]);
        expect(imageUrls(metadata, "twitter")).toEqual(["/group-twitter.png"]);
      });

      it("fills a dynamic file with the intercepting route's params", async () => {
        const { options } = createSourceFixture({ sourcePageFirst: false });
        const elements = await buildPageElements({
          ...options,
          applyFileBasedMetadata,
          metadataRoutes: [
            metadataFile("opengraph-image", ["members", "@modal", "(...)photos", "[id]"], {
              servedUrl: "/members/(...)photos/[id]/opengraph-image-abc",
            }),
          ],
        } as Parameters<typeof buildPageElements>[0]);
        const metadata = await resolveEntryHead(elements, "__vinext_streaming_metadata_body:")
          .metadata;

        expect(imageUrls(metadata, "openGraph")).toEqual([
          "/members/(...)photos/1/opengraph-image-abc",
        ]);
      });

      // Next.js fills the param after the marker of a marker-prefixed dynamic
      // segment and keeps the marker: `@modal/(...)[id]` heads by `/(...)1/`.
      it("fills a dynamic file below a marker-prefixed dynamic segment", async () => {
        const { options } = createSourceFixture({ sourcePageFirst: false });
        const elements = await buildPageElements({
          ...options,
          applyFileBasedMetadata,
          metadataRoutes: [
            metadataFile("opengraph-image", ["members", "@modal", "(...)[id]"], {
              servedUrl: "/members/(...)[id]/opengraph-image-abc",
            }),
          ],
          pageRequest: interceptOpts(options, ["members", "@modal", "(...)[id]"]),
        } as Parameters<typeof buildPageElements>[0]);
        const metadata = await resolveEntryHead(elements, "__vinext_streaming_metadata_body:")
          .metadata;

        expect(imageUrls(metadata, "openGraph")).toEqual(["/members/(...)1/opengraph-image-abc"]);
      });

      // A source URL without a page of its own renders the route whole, where
      // the intercept still heads the route.
      it("fills the intercepting page's files when the route renders whole", async () => {
        const { options } = createSourceFixture({ sourcePageFirst: false });
        const { rendersInterceptionSource: _mark, ...opts } = options.pageRequest.opts as Record<
          string,
          unknown
        >;
        const elements = await buildPageElements({
          ...options,
          applyFileBasedMetadata,
          metadataRoutes: [
            metadataFile("opengraph-image", ["members", "@modal", "(...)photos", "[id]"], {
              servedUrl: "/members/(...)photos/[id]/opengraph-image-abc",
            }),
          ],
          pageRequest: { ...options.pageRequest, opts },
        } as Parameters<typeof buildPageElements>[0]);
        const metadata = await resolveEntryHead(elements, "__vinext_streaming_metadata_body:")
          .metadata;

        expect(imageUrls(metadata, "openGraph")).toEqual([
          "/members/(...)photos/1/opengraph-image-abc",
        ]);
      });

      it("recovers the intercepting head with the intercepting page's files", async () => {
        const { options } = createSourceFixture({
          interceptPage: { generateMetadata: () => notFound() },
          sourcePageFirst: false,
        });
        const elements = await buildPageElements({
          ...options,
          applyFileBasedMetadata,
          metadataRoutes: [
            metadataFile("opengraph-image", ["members", "@modal"], { href: "/modal-og.png" }),
            metadataFile("opengraph-image", ["members", "@modal", "(...)photos", "[id]"], {
              servedUrl: "/members/(...)photos/[id]/opengraph-image-abc",
            }),
          ],
        } as Parameters<typeof buildPageElements>[0]);
        const metadata = await resolveEntryHead(elements, "__vinext_streaming_metadata_body:")
          .metadata;

        expect(imageUrls(metadata, "openGraph")).toEqual([
          "/members/(...)photos/1/opengraph-image-abc",
        ]);
      });

      // A sibling intercept's tree is the intercepting page's path, with a
      // default in the owner's slots.
      it("heads a sibling intercept by the files of the intercepting page's path", async () => {
        const route = createSyntheticRoute({
          page: createSyntheticPageModule(() => null),
          pattern: "/members",
          routeSegments: ["members"],
          slots: {
            modal: {
              name: "modal",
              default: createSyntheticPageModule(() => null),
              layoutIndex: -1,
              routeSegments: [],
            },
          },
        });
        const elements = await buildPageElements({
          ...createBaseOptions({
            route,
            routePath: "/members/photo/1",
            opts: {
              interceptPage: {
                default: () => null,
                generateMetadata: () => ({ title: "Photo 1" }),
              } as AppPageModule,
              interceptParams: { id: "1" },
              interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
              interceptSourcePageSegments: ["members", "(.)photo", "[id]"],
            },
          }),
          applyFileBasedMetadata,
          metadataRoutes: [
            metadataFile("opengraph-image", ["members", "@modal"], { href: "/modal-og.png" }),
            metadataFile("opengraph-image", ["members", "(.)photo", "[id]"], {
              servedUrl: "/members/(.)photo/[id]/opengraph-image-abc",
            }),
          ],
        } as Parameters<typeof buildPageElements>[0]);
        const metadata = await resolveEntryHead(elements, "__vinext_streaming_metadata_body:")
          .metadata;

        expect(imageUrls(metadata, "openGraph")).toEqual([
          "/members/(.)photo/1/opengraph-image-abc",
        ]);
      });

      // Next.js's interception rewrite captures the params above the marker
      // from the source URL, so `/en/feed` intercepting `/fr/photos/1` heads
      // by `/en/feed/(..)photos/1/...`.
      it.each([
        {
          kind: "slot",
          opts: {
            interceptSlotId: "slot:modal:/$d$lang/feed",
            interceptSlotKey: "modal",
            interceptSourcePageSegments: ["[lang]", "feed", "@modal", "(..)photos", "[id]"],
            rendersInterceptionSource: true,
          },
          file: ["[lang]", "feed", "@modal", "(..)photos", "[id]"],
          expected: "/en/feed/@modal/(..)photos/1/opengraph-image-abc",
        },
        {
          kind: "sibling",
          opts: {
            interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
            interceptSourcePageSegments: ["[lang]", "feed", "(..)photos", "[id]"],
          },
          file: ["[lang]", "feed", "(..)photos", "[id]"],
          expected: "/en/feed/(..)photos/1/opengraph-image-abc",
        },
      ])(
        "fills a $kind intercept's params above the marker from the source",
        async ({ kind, opts, file, expected }) => {
          const route = createSyntheticRoute({
            layouts: [{ default: ({ children }) => children } as AppPageModule],
            layoutTreePositions: [2],
            // A source page of its own would keep the source's head.
            page: kind === "slot" ? null : createSyntheticPageModule(() => null),
            params: ["lang"],
            pattern: "/:lang/feed",
            routeSegments: ["[lang]", "feed"],
            slots: {
              modal: {
                name: "modal",
                default: createSyntheticPageModule(() => null),
                layoutIndex: 0,
                ownerTreePosition: 2,
                routeSegments: [],
              },
            },
          });
          const elements = await buildPageElements({
            ...createBaseOptions({
              route,
              params: { lang: "en" },
              routePath: "/fr/photos/1",
              opts: {
                interceptionContext: "/en/feed",
                interceptPage: {
                  default: () => null,
                  generateMetadata: () => ({ title: "Photo 1" }),
                } as AppPageModule,
                interceptParams: { id: "1", lang: "fr" },
                interceptSourceMatchedUrl: "/en/feed",
                ...opts,
              },
            }),
            applyFileBasedMetadata,
            metadataRoutes: [
              metadataFile("opengraph-image", file, {
                servedUrl: `/${file.join("/")}/opengraph-image-abc`,
              }),
            ],
          } as Parameters<typeof buildPageElements>[0]);
          const metadata = await resolveEntryHead(elements, "__vinext_streaming_metadata_body:")
            .metadata;

          expect(imageUrls(metadata, "openGraph")).toEqual([expected]);
        },
      );

      // A static source route doesn't declare the slot's own dynamic folder
      // above the marker, which the rewrite still captures from its URL.
      // A dotted param name such as `[variant.id]` is filled the same way.
      it.each(["team", "variant.id"])(
        "fills a slot's dynamic folder [%s] above the marker from a static source's URL",
        async (name) => {
          const route = createSyntheticRoute({
            layouts: [{ default: ({ children }) => children } as AppPageModule],
            layoutTreePositions: [1],
            page: null,
            pattern: "/teams/acme",
            routeSegments: ["teams", "acme"],
            slots: {
              modal: {
                name: "modal",
                default: createSyntheticPageModule(() => null),
                layoutIndex: 0,
                ownerTreePosition: 1,
                routeSegments: [],
              },
            },
          });
          const file = ["teams", "@modal", `[${name}]`, "(.)pics", "[id]"];
          const elements = await buildPageElements({
            ...createBaseOptions({
              route,
              routePath: "/teams/bravo/pics/1",
              opts: {
                interceptionContext: "/teams/acme",
                interceptPage: {
                  default: () => null,
                  generateMetadata: () => ({ title: "Pic 1" }),
                } as AppPageModule,
                interceptParams: { id: "1", [name]: "bravo" },
                interceptSlotId: "slot:modal:/teams",
                interceptSlotKey: "modal",
                interceptSourceMatchedUrl: "/teams/acme",
                interceptSourcePageSegments: file,
                rendersInterceptionSource: true,
              },
            }),
            applyFileBasedMetadata,
            metadataRoutes: [
              metadataFile("opengraph-image", file, {
                servedUrl: `/teams/[${name}]/(.)pics/[id]/opengraph-image-abc`,
              }),
            ],
          } as Parameters<typeof buildPageElements>[0]);
          const metadata = await resolveEntryHead(elements, "__vinext_streaming_metadata_body:")
            .metadata;

          expect(imageUrls(metadata, "openGraph")).toEqual([
            "/teams/acme/(.)pics/1/opengraph-image-abc",
          ]);
        },
      );
    });

    // Only the kept head's own render knew where it placed its streamed tags,
    // as a prerender of the source page puts them in the head.
    it("leaves the head's streamed body to the client whatever this render places", async () => {
      const { options } = createSourceFixture({ sourcePageFirst: true });
      const elements = await buildPageElements({
        ...options,
        pageRequest: { ...options.pageRequest, placeStreamedMetadataInHead: true },
      });
      const bodyId = "__vinext_streaming_metadata_body:route:/members/7";

      expect(AppElementsWire.readMetadata(elements).retainedElementIds).toContain(bodyId);
      expect(Object.hasOwn(elements, bodyId)).toBe(false);
    });

    // The client reads an empty page carrier it holds as a loading shell's, so
    // a source without a page gets it again rather than keeping it.
    it("sends the empty page carrier of a source without a page", async () => {
      const { options } = createSourceFixture({ sourcePageFirst: false });
      const elements = await buildPageElements(options);

      expect(AppElementsWire.readMetadata(elements).retainedElementIds).not.toContain(
        "page:/members/7",
      );
      expect(Object.hasOwn(elements, "page:/members/7")).toBe(true);
    });

    it("heads the route by the intercepting tree alone when no source page comes first", async () => {
      const { calls, options } = createSourceFixture({ sourcePageFirst: false });
      const elements = await buildPageElements(options);
      const metadata = AppElementsWire.readMetadata(elements);

      expect(metadata.retainedElementIds).not.toContain("__vinext_route_head:route:/members/7");
      expect(Object.hasOwn(elements, "__vinext_route_head:route:/members/7")).toBe(true);
      await expect(
        resolveEntryHead(elements, "__vinext_streaming_metadata_body:").metadata,
      ).resolves.toMatchObject({ title: "Photo 1" });
      expect(calls).not.toContain("member layout metadata");
      expect(calls).not.toContain("sidebar page metadata");
    });

    it("renders the source route whole without the mark", async () => {
      const { calls, options } = createSourceFixture({ sourcePageFirst: true });
      const { rendersInterceptionSource: _mark, ...opts } = options.pageRequest.opts as Record<
        string,
        unknown
      >;
      const elements = await buildPageElements({
        ...options,
        pageRequest: { ...options.pageRequest, opts },
      });

      expect(AppElementsWire.readMetadata(elements).retainedElementIds).toEqual([]);
      for (const id of [
        "page:/members/7",
        "layout:/members/$d$id",
        "template:/members",
        "template:/members/$d$id",
        "slot:sidebar:/members",
        "__vinext_route_head:route:/members/7",
      ]) {
        expect(Object.hasOwn(elements, id)).toBe(true);
      }
      await resolveEntryHead(elements, "__vinext_streaming_metadata_body:").metadata;
      expect(calls).toContain("member page metadata");
    });
  });

  it("makeThenableParams wraps params as a proxy supporting both Promise and property access", () => {
    const plainParams: AppPageParams = { id: "99" };
    const thenable = makeThenableParams(plainParams);

    expect(typeof thenable.then).toBe("function");
    expect(Reflect.get(thenable as object, "id")).toBe("99");

    return thenable.then((resolved: AppPageParams) => {
      expect(resolved).toEqual(plainParams);
    });
  });
});
