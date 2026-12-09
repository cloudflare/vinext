import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import React from "react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { AppElementsWire } from "../packages/vinext/src/server/app-elements.js";
import { APP_STATIC_STAGE_BYTE_LENGTH_KEY } from "../packages/vinext/src/server/app-elements-wire.js";
import {
  dispatchAppPage,
  selectStagedFallbackParamNames,
  usesPartialPrefetching,
} from "../packages/vinext/src/server/app-page-dispatch.js";
import { resolveAppPageStaticGeneration } from "../packages/vinext/src/server/app-page-static-generation.js";
import { setPrerenderedAppRoutePatterns } from "../packages/vinext/src/server/pregenerated-concrete-paths.js";
import { renderAppPageHttpAccessFallback } from "../packages/vinext/src/server/app-page-boundary-render.js";
import { resolveAppPageInterceptSegmentConfig } from "../packages/vinext/src/server/app-page-intercept-segment-config.js";
import {
  tagAppPageLayoutError,
  tagAppPagePageError,
  tagAppPageSlotError,
} from "../packages/vinext/src/server/app-page-execution.js";
import {
  DEFAULT_FORBIDDEN_MODULE,
  DEFAULT_NOT_FOUND_MODULE,
  DEFAULT_UNAUTHORIZED_MODULE,
} from "../packages/vinext/src/server/default-http-access-fallback-modules.js";
import {
  buildPageElements,
  type AppPageBuildRoute,
} from "../packages/vinext/src/server/app-page-element-builder.js";
import {
  buildRenderObservation,
  buildRenderRequestApiObservations,
  type RenderObservation,
} from "../packages/vinext/src/server/cache-proof.js";
import {
  APP_RSC_RENDER_MODE_NAVIGATION,
  APP_RSC_RENDER_MODE_PREFETCH_DYNAMIC_SHELL,
  APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
  APP_RSC_RENDER_MODE_PREFETCH_APP_SHELL,
  APP_RSC_RENDER_MODE_PREFETCH_PARTIAL,
  APP_RSC_RENDER_MODE_PREFETCH_PARTIAL_NAVIGATION,
  APP_RSC_RENDER_MODE_PREFETCH_STATIC_SHELL,
} from "../packages/vinext/src/server/app-rsc-render-mode.js";
import {
  createPprFallbackShellRequestDataSuspensePromise,
  createPprFallbackShellSuspensePromise,
  getPprFallbackShellState,
} from "../packages/vinext/src/shims/ppr-fallback-shell.js";
import { after } from "../packages/vinext/src/shims/server.js";
import { getRootParam } from "../packages/vinext/src/shims/root-params.js";
import { makeThenableParams } from "../packages/vinext/src/shims/thenable-params.js";
import {
  validateAppPageRouteDynamicParams,
  resolveAppPageGenerateStaticParamsSources,
} from "../packages/vinext/src/server/app-page-request.js";
import type { AppPageMiddlewareContext } from "../packages/vinext/src/server/app-page-response.js";
import type { AppPagePreparedRouteHead } from "../packages/vinext/src/server/app-page-head.js";
import type { AppPagePprShellResume } from "../packages/vinext/src/server/app-page-stream.js";
import {
  appIsrStaticShellRscKey,
  type ISRCacheEntry,
} from "../packages/vinext/src/server/isr-cache.js";
import type { CachedAppPageValue } from "../packages/vinext/src/shims/cache.js";
import {
  formatAppPprShellState,
  markAppPprDynamicFallbackShellHtml,
  parseAppPprShellState,
} from "../packages/vinext/src/server/app-ppr-fallback-shell.js";
import { appPagePprRuntime } from "../packages/vinext/src/server/app-page-ppr-runtime.js";
import {
  _getResumeDataCacheCollector,
  _getResumeDataCacheSeed,
  _isOnDemandRevalidate,
  _setRequestScopedCacheLife,
  shouldRevalidateStaleCacheEntryInForeground,
} from "../packages/vinext/src/shims/cache-request-state.js";
import { collectUseCacheResumeDataCacheEntry } from "../packages/vinext/src/shims/resume-data-cache.js";
import {
  runWithExecutionContext,
  type ExecutionContextLike,
} from "../packages/vinext/src/shims/request-context.js";
import {
  CACHEABILITY_REQUEST_STATE,
  type RouteCacheabilityState,
} from "../packages/vinext/src/shims/cacheability-classification.js";
import {
  cacheabilityManifestRouteKey,
  parseCacheabilityManifest,
} from "../packages/vinext/src/server/cacheability-manifest.js";
import {
  createRequestContext,
  getRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";
import { cacheForRequest } from "../packages/vinext/src/shims/cache-for-request.js";
import {
  consumeDynamicUsage,
  consumeRenderRequestApiUsage,
  cookies,
  draftMode,
  getDraftModeCookieHeader,
  getHeadersContext,
  headers,
  headersContextFromRequest,
  markDynamicUsage,
  markRenderRequestApiUsage,
  setHeadersContext,
} from "../packages/vinext/src/shims/headers.js";
import { PRERENDER_BINDINGS_UNAVAILABLE_KEY } from "../packages/vinext/src/server/prerender-bindings-unavailable.js";
import { addCollectedRequestTags } from "../packages/vinext/src/shims/fetch-cache-state.js";
import { isPromiseLike } from "../packages/vinext/src/utils/promise.js";
import { isUnknownRecord } from "../packages/vinext/src/utils/record.js";
import { extractRscCompletionMetadata } from "../packages/vinext/src/server/rsc-completion-metadata.js";
import {
  NEXT_ROUTER_PREFETCH_HEADER,
  NEXT_ROUTER_STATE_TREE_HEADER,
  VINEXT_DYNAMIC_STALE_TIME_HEADER,
  VINEXT_INTERCEPTION_ID_HEADER,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
  VINEXT_ROUTE_MISS_HEADER,
  VINEXT_RSC_REDIRECT_HEADER,
} from "../packages/vinext/src/server/headers.js";
import {
  hasFrameworkLinkHeaders,
  markFrameworkLinkHeaders,
} from "../packages/vinext/src/server/app-response-header-provenance.js";
import {
  createWorkerCacheabilityAdmissionContext,
  finalizeWorkerCacheabilityResponse,
} from "../packages/vinext/src/server/cacheability-request.js";
import { withResponseStageCacheability } from "../packages/vinext/src/server/response-stage-cacheability.js";
import {
  usePathname,
  useSearchParams,
  type NavigationContext,
} from "../packages/vinext/src/shims/navigation.js";
import { BailoutToCSRError, notFound } from "../packages/vinext/src/shims/navigation-errors.js";
import { SIBLING_PAGE_INTERCEPT_SLOT_KEY } from "../packages/vinext/src/server/app-rsc-route-matching.js";
import { cacheLife, io, navigation, prefetch } from "../packages/vinext/src/shims/cache.js";
import {
  setCurrentFetchCacheMode,
  setCurrentFetchRevalidate,
  setCurrentForceDynamicFetchDefault,
} from "../packages/vinext/src/shims/fetch-cache.js";
import {
  DefaultCdnCacheAdapter,
  setCdnCacheAdapter,
} from "../packages/vinext/src/shims/cdn-cache.js";
import { CloudflareCdnCacheAdapter } from "../packages/cloudflare/src/cache/cdn-adapter.runtime.js";

// handleSsr's build-time modules. The stand-in Flight client hands SSR the
// payload the stand-in Flight render last serialized, once it has read the
// stream's first chunk, and keeps draining the rest.
const ssrFlight = vi.hoisted(() => ({ payload: undefined as unknown }));
vi.mock("virtual:vite-rsc/client-references", () => ({ default: {}, routeClientReferences: null }));
// Spies on the fetch defaults a render activates, which have no reader.
vi.mock("vinext/shims/fetch-cache", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../packages/vinext/src/shims/fetch-cache.js")>();
  return {
    ...actual,
    setCurrentFetchCacheMode: vi.fn(actual.setCurrentFetchCacheMode),
    setCurrentFetchRevalidate: vi.fn(actual.setCurrentFetchRevalidate),
    setCurrentForceDynamicFetchDefault: vi.fn(actual.setCurrentForceDynamicFetchDefault),
  };
});
vi.mock("virtual:vinext-pages-client-assets", () => ({ default: {} }));
vi.mock("@vitejs/plugin-rsc/ssr", () => ({
  async createFromReadableStream(stream: ReadableStream<Uint8Array>) {
    const payload = ssrFlight.payload;
    const reader = stream.getReader();
    await reader.read();
    void (async () => {
      while (!(await reader.read()).done) {
        // drain
      }
    })();
    return payload;
  },
}));

type TestRoute = {
  error?: { default?: unknown } | null;
  errors?: readonly ({ default?: unknown } | null | undefined)[];
  forbiddens?: readonly ({ default?: unknown } | null | undefined)[];
  segmentForbiddens?: readonly ({ default?: unknown } | null | undefined)[];
  segmentForbiddenTreePositions?: readonly number[];
  segmentNotFounds?: readonly ({ default?: unknown } | null | undefined)[];
  segmentNotFoundTreePositions?: readonly number[];
  segmentUnauthorizeds?: readonly ({ default?: unknown } | null | undefined)[];
  segmentUnauthorizedTreePositions?: readonly number[];
  isDynamic: boolean;
  layouts: readonly {
    default?: unknown;
    dynamic?: unknown;
    generateStaticParams?: unknown;
    revalidate?: unknown;
    unstable_instant?: unknown;
  }[];
  layoutTreePositions?: readonly number[];
  loading?: { default?: unknown } | null;
  loadings?: readonly ({ default?: unknown } | null | undefined)[];
  loadingTreePositions?: readonly number[];
  notFound?: { default?: unknown } | null;
  notFoundTreePosition?: number | null;
  notFounds?: readonly ({ default?: unknown } | null | undefined)[];
  page?: { default?: unknown; dynamic?: unknown; ensureStatic?: unknown } | null;
  params: readonly string[];
  pattern: string;
  rootParamNames?: readonly string[];
  routeSegments: readonly string[];
  slots?: Readonly<
    Record<
      string,
      {
        configLayouts?: readonly (Record<string, unknown> | null | undefined)[] | null;
        configLayoutTreePositions?: readonly number[] | null;
        default?: { default?: unknown } | null;
        layout?: Record<string, unknown> | null;
        layoutIndex?: number;
        loading?: { default?: unknown } | null;
        loadings?: readonly ({ default?: unknown } | null | undefined)[] | null;
        loadingTreePositions?: readonly number[] | null;
        name?: string;
        ownerTreePosition?: number | null;
        page?: { default?: unknown; dynamic?: unknown; generateMetadata?: unknown } | null;
        routeSegments?: readonly string[] | null;
        slotParamNames?: readonly string[] | null;
        slotPatternParts?: readonly string[] | null;
      }
    >
  >;
  unauthorizeds?: readonly ({ default?: unknown } | null | undefined)[];
};
type DispatchOptions = Parameters<typeof dispatchAppPage<TestRoute>>[0];

function createStream(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }
      controller.close();
    },
  });
}

function captureRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !React.isValidElement(value) && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new Error("Expected AppElements record payload");
}

function isCachedAppPageValue(value: unknown): value is CachedAppPageValue {
  return isUnknownRecord(value) && value.kind === "APP_PAGE";
}

function isQueryRecord(value: unknown): value is Record<string, string | string[] | undefined> {
  return isUnknownRecord(value);
}

function isDispatchReactNode(value: unknown): value is React.ReactNode {
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint"
  ) {
    return true;
  }
  if (React.isValidElement(value)) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isDispatchReactNode);
  }
  return false;
}

function toDispatchElementRecord(
  elements: Readonly<Record<string, unknown>>,
): Readonly<Record<string, React.ReactNode>> {
  const dispatchElements: Record<string, React.ReactNode> = {};
  for (const [key, value] of Object.entries(elements)) {
    if (isDispatchReactNode(value)) {
      dispatchElements[key] = value;
    }
  }
  return dispatchElements;
}

function findPageElement(payload: unknown): React.ReactElement | null {
  const record = captureRecord(payload);
  for (const [key, value] of Object.entries(record)) {
    if (key.startsWith("page:") && React.isValidElement(value)) {
      return value;
    }
  }
  return null;
}

function findMetadataOutletElements(payload: unknown): React.ReactElement[] {
  return Object.entries(captureRecord(payload)).flatMap(([key, value]) =>
    key.startsWith("__vinext_streaming_metadata_outlet:") && React.isValidElement(value)
      ? [value]
      : [],
  );
}

async function renderReactNodeText(node: unknown): Promise<string> {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number" || typeof node === "bigint") {
    return String(node);
  }
  if (isPromiseLike(node)) {
    return renderReactNodeText(await node);
  }
  if (Array.isArray(node)) {
    const rendered = await Promise.all(node.map((child) => renderReactNodeText(child)));
    return rendered.join("");
  }
  if (!React.isValidElement<{ children?: unknown }>(node)) return "";

  if (
    node.type === React.Fragment ||
    node.type === React.Suspense ||
    typeof node.type === "string"
  ) {
    return renderReactNodeText(node.props.children);
  }
  if (typeof node.type === "function") {
    return renderReactNodeText(Reflect.apply(node.type, undefined, [node.props]));
  }
  return "";
}

function renderPagePayloadToStream(payload: unknown): ReadableStream<Uint8Array> {
  let didRender = false;
  return new ReadableStream({
    async pull(controller) {
      if (didRender) {
        controller.close();
        return;
      }
      didRender = true;
      const pageElement = findPageElement(payload);
      // Flight renders every entry, so the head resolves during the render.
      // Its outlet awaits generateMetadata() and generateViewport(). None of
      // these tests expects a head error, so a rejection fails the render.
      const [text] = await Promise.all([
        pageElement ? renderReactNodeText(pageElement) : "",
        ...findMetadataOutletElements(payload).map((outlet) => renderReactNodeText(outlet)),
      ]);
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function buildISRCacheEntry(value: CachedAppPageValue, isStale = false): ISRCacheEntry {
  return {
    isStale,
    value: {
      lastModified: Date.now(),
      value,
    },
  };
}

function buildCachedAppPageValue(
  html: string,
  rscData?: ArrayBuffer,
  status?: number,
  renderObservation?: RenderObservation,
): CachedAppPageValue {
  const value: CachedAppPageValue = {
    kind: "APP_PAGE",
    html,
    rscData,
    headers: undefined,
    postponed: undefined,
    status,
  };
  if (renderObservation) {
    value.renderObservation = renderObservation;
  }
  return value;
}

// Lists `/posts/listed` as static; every other `/posts/[slug]` path has no state.
function createPostsCacheabilityManifest() {
  return parseCacheabilityManifest(
    JSON.stringify({
      buildId: "build-a",
      routes: {
        [cacheabilityManifestRouteKey("app-page", "/posts/[slug]")]: {
          kind: "app-page",
          pattern: "/posts/[slug]",
          state: "runtime-check",
          staticPaths: { html: ["/posts/listed"], "rsc-full": ["/posts/listed"] },
        },
      },
      version: 1,
    }),
    "build-a",
  );
}

function expectCachedAppPageSearchParamsObservation(value: unknown, html: string): void {
  expect(isCachedAppPageValue(value)).toBe(true);
  if (!isCachedAppPageValue(value)) {
    throw new Error("Expected an APP_PAGE cache value");
  }
  expect(value.html).toBe(html);
  expect(
    value.renderObservation?.requestApis.find((requestApi) => requestApi.kind === "searchParams")
      ?.status,
  ).toBe("observed");
}

function buildQueryInvariantRenderObservation(): RenderObservation {
  return buildRenderObservation({
    boundaryOutcome: { kind: "success" },
    cacheability: "public",
    cacheTags: [],
    completeness: "complete",
    dynamicFetches: [],
    output: {
      kind: "app-html",
      renderEpoch: null,
      rootBoundaryId: null,
      routeId: "route:/posts/[slug]",
    },
    pathTags: [],
    requestApis: buildRenderRequestApiObservations({
      completeness: "complete",
      observed: [],
    }),
  });
}

function createRoute(overrides: Partial<TestRoute> = {}): TestRoute {
  return {
    isDynamic: false,
    layouts: [],
    params: [],
    pattern: "/posts/[slug]",
    routeSegments: ["posts", "[slug]"],
    ...overrides,
  };
}

type CreateDispatchOptionsOverrides = {
  buildPageElement?: DispatchOptions["buildPageElement"];
  renderWholeDocument?: DispatchOptions["renderWholeDocument"];
  bypassInterceptionContextCache?: DispatchOptions["bypassInterceptionContextCache"];
  cleanPathname?: string;
  clearRequestContext?: DispatchOptions["clearRequestContext"];
  createRscOnErrorHandler?: DispatchOptions["createRscOnErrorHandler"];
  dynamicConfig?: DispatchOptions["dynamicConfig"];
  dynamicParamsConfig?: DispatchOptions["dynamicParamsConfig"];
  findIntercept?: DispatchOptions["findIntercept"];
  ensureRouteLoaded?: DispatchOptions["ensureRouteLoaded"];
  generateStaticParams?: DispatchOptions["generateStaticParams"];
  hasAnyGenerateStaticParams?: DispatchOptions["hasAnyGenerateStaticParams"];
  hasGenerateStaticParams?: DispatchOptions["hasGenerateStaticParams"];
  isStaticGenerationEdgeRuntime?: DispatchOptions["isStaticGenerationEdgeRuntime"];
  formState?: DispatchOptions["formState"];
  getSourceRoute?: DispatchOptions["getSourceRoute"];
  getNavigationContext?: DispatchOptions["getNavigationContext"];
  actionError?: DispatchOptions["actionError"];
  actionFailed?: boolean;
  interceptionContext?: string | null;
  isProgressiveActionRender?: DispatchOptions["isProgressiveActionRender"];
  isProduction?: boolean;
  isRscRequest?: boolean;
  isrRscKey?: DispatchOptions["isrRscKey"];
  isrGet?: DispatchOptions["isrGet"];
  isrSet?: DispatchOptions["isrSet"];
  loadSsrHandler?: DispatchOptions["loadSsrHandler"];
  middlewareContext?: AppPageMiddlewareContext;
  mountedSlotsHeader?: string | null;
  params?: Record<string, string | string[]>;
  pprFallbackCacheShells?: DispatchOptions["pprFallbackCacheShells"];
  pprFallbackShell?: DispatchOptions["pprFallbackShell"];
  pprRuntime?: DispatchOptions["pprRuntime"];
  probeLayoutAt?: DispatchOptions["probeLayoutAt"];
  renderedConcreteUrlPaths?: DispatchOptions["renderedConcreteUrlPaths"];
  renderMode?: DispatchOptions["renderMode"];
  renderToReadableStream?: DispatchOptions["renderToReadableStream"];
  request?: Request;
  revalidateSeconds?: number | null;
  rootParams?: DispatchOptions["rootParams"];
  resolveRouteFetchCacheMode?: DispatchOptions["resolveRouteFetchCacheMode"];
  resolveRouteRevalidateSeconds?: DispatchOptions["resolveRouteRevalidateSeconds"];
  resolveRouteDynamicConfig?: DispatchOptions["resolveRouteDynamicConfig"];
  resolveRouteStaticEligible?: DispatchOptions["resolveRouteStaticEligible"];
  route?: TestRoute;
  scheduleBackgroundRegeneration?: DispatchOptions["scheduleBackgroundRegeneration"];
  searchParams?: URLSearchParams;
  setNavigationContext?: DispatchOptions["setNavigationContext"];
};

function createDispatchOptions(overrides: CreateDispatchOptionsOverrides = {}) {
  const route = overrides.route ?? createRoute();
  const buildPageElement =
    overrides.buildPageElement ?? (async () => React.createElement("main", null, "page"));
  const clearRequestContext = overrides.clearRequestContext ?? (() => {});
  const isrGet = overrides.isrGet ?? (async () => null);
  const params = overrides.params ?? { slug: "hello" };
  const setNavigationContext = overrides.setNavigationContext ?? (() => {});
  const renderToReadableStream: DispatchOptions["renderToReadableStream"] =
    overrides.renderToReadableStream ?? (() => createStream(["flight"]));
  const loadSsrHandler: DispatchOptions["loadSsrHandler"] =
    overrides.loadSsrHandler ??
    (async () => ({
      async handleSsr() {
        return createStream(["<html>page</html>"]);
      },
    }));
  const options: DispatchOptions = {
    buildPageElement,
    bypassInterceptionContextCache: overrides.bypassInterceptionContextCache,
    cleanPathname: overrides.cleanPathname ?? "/posts/hello",
    clearRequestContext,
    createRscOnErrorHandler: overrides.createRscOnErrorHandler ?? (() => () => undefined),
    draftModeSecret: "draft-secret",
    dynamicConfig: overrides.dynamicConfig,
    dynamicParamsConfig: overrides.dynamicParamsConfig,
    ensureRouteLoaded: overrides.ensureRouteLoaded,
    findIntercept: overrides.findIntercept ?? (() => null),
    generateStaticParams: overrides.generateStaticParams ?? null,
    getFontLinks() {
      return [];
    },
    getFontPreloads() {
      return [];
    },
    getFontStyles() {
      return [];
    },
    getNavigationContext:
      overrides.getNavigationContext ??
      (() => ({
        pathname: "/posts/hello",
        searchParams: new URLSearchParams(),
        params: { slug: "hello" },
      })),
    getSourceRoute: overrides.getSourceRoute ?? (() => undefined),
    hasAnyGenerateStaticParams:
      overrides.hasAnyGenerateStaticParams ??
      overrides.hasGenerateStaticParams ??
      typeof overrides.generateStaticParams === "function",
    hasGenerateStaticParams:
      overrides.hasGenerateStaticParams ?? typeof overrides.generateStaticParams === "function",
    hasPageDefaultExport: true,
    hasPageModule: true,
    handlerStart: 10,
    formState: overrides.formState,
    actionError: overrides.actionError,
    actionFailed: overrides.actionFailed,
    interceptionContext: overrides.interceptionContext ?? null,
    isProgressiveActionRender: overrides.isProgressiveActionRender,
    isStaticGenerationEdgeRuntime: overrides.isStaticGenerationEdgeRuntime,
    isProduction: overrides.isProduction ?? false,
    isRscRequest: overrides.isRscRequest ?? false,
    isrGet,
    // Like the default CDN adapter, `isrGet` reads where shells are stored.
    isrGetReadsFallbackShells: true,
    isrPageReadsFindOwnShells: true,
    isrFallbackShellHtmlKey(pathname: string) {
      return `shell:${pathname}`;
    },
    isrHtmlKey(pathname: string) {
      return `html:${pathname}`;
    },
    isrRscKey:
      overrides.isrRscKey ??
      ((pathname: string, mountedSlotsHeader?: string | null) =>
        mountedSlotsHeader ? `rsc:${pathname}:${mountedSlotsHeader}` : `rsc:${pathname}`),
    isrSet: overrides.isrSet ?? vi.fn(async () => {}),
    loadSsrHandler,
    middlewareContext: overrides.middlewareContext ?? {
      headers: null,
      status: null,
    },
    mountedSlotsHeader: overrides.mountedSlotsHeader,
    params,
    pprFallbackCacheShells: overrides.pprFallbackCacheShells,
    pprFallbackShell: overrides.pprFallbackShell,
    pprRuntime: overrides.pprRuntime,
    probeLayoutAt: overrides.probeLayoutAt ?? (() => null),
    renderedConcreteUrlPaths: overrides.renderedConcreteUrlPaths,
    renderMode: overrides.renderMode,
    renderErrorBoundaryPage: vi.fn(async () => null),
    renderHttpAccessFallbackPage: vi.fn(async () => null),
    renderToReadableStream,
    request: overrides.request ?? new Request("https://example.test/posts/hello"),
    revalidateSeconds: overrides.revalidateSeconds ?? null,
    rootParams: overrides.rootParams,
    renderWholeDocument: overrides.renderWholeDocument,
    resolveRouteFetchCacheMode: overrides.resolveRouteFetchCacheMode,
    resolveRouteRevalidateSeconds: overrides.resolveRouteRevalidateSeconds,
    resolveRouteDynamicConfig: overrides.resolveRouteDynamicConfig,
    resolveRouteStaticEligible:
      overrides.resolveRouteStaticEligible ?? ((candidate) => !candidate.isDynamic),
    route,
    runWithSuppressedHookWarning<T>(probe: () => Promise<T>) {
      return probe();
    },
    scheduleBackgroundRegeneration: overrides.scheduleBackgroundRegeneration ?? vi.fn(),
    searchParams: overrides.searchParams ?? new URLSearchParams(),
    setNavigationContext,
    withRequest(request) {
      // Like the generated entry, rebuild what closes over the request.
      return {
        ...options,
        ...request,
        probeLayoutAt: overrides.probeLayoutAt ?? (() => null),
      };
    },
  };

  return {
    buildPageElement,
    clearRequestContext,
    isrGet,
    route,
    setNavigationContext,
    options,
  };
}

const pprBlogFallbackShells = [
  {
    fallbackParamNames: ["slug"],
    params: { locale: "en", slug: "[slug]" },
    pathname: "/en/blog/[slug]",
  },
] satisfies NonNullable<DispatchOptions["pprFallbackCacheShells"]>;

function createPprBlogRoute(): TestRoute {
  return createRoute({
    isDynamic: true,
    params: ["locale", "slug"],
    pattern: "/:locale/blog/:slug",
    routeSegments: ["[locale]", "blog", "[slug]"],
  });
}

function createParamTextPageElement(prefix = "element") {
  return vi.fn(
    async (
      _route: TestRoute,
      params: Record<string, string | string[]>,
      _opts: Parameters<DispatchOptions["buildPageElement"]>[2],
      searchParams: URLSearchParams,
    ) => `${prefix}:${JSON.stringify(params)}${searchParams.size > 0 ? `?${searchParams}` : ""}`,
  );
}

function createPprBlogDispatchOptions(overrides: CreateDispatchOptionsOverrides = {}) {
  return createDispatchOptions({
    cleanPathname: "/en/blog/new-post",
    // The /en/blog/[slug] shell derives from the generated `en` locale.
    generateStaticParams: async () => [{ locale: "en", slug: "hello" }],
    isProduction: true,
    params: { locale: "en", slug: "new-post" },
    pprFallbackCacheShells: pprBlogFallbackShells,
    pprRuntime: appPagePprRuntime,
    revalidateSeconds: 60,
    route: createPprBlogRoute(),
    ...overrides,
  });
}

/** A path's own shell, whose prelude its requests send before their holes. */
function buildOwnShellEntry(body: string, isStale: boolean): ISRCacheEntry {
  return buildISRCacheEntry(
    {
      ...buildCachedAppPageValue(
        markAppPprDynamicFallbackShellHtml(`<!DOCTYPE html><html><head></head><body>${body}`),
      ),
      postponed: formatAppPprShellState({
        prelude: true,
        postponed: { resumableState: {} },
        resumeDataCache: null,
        generated: null,
      }),
    },
    isStale,
  );
}

function createResumeRecordingSsrHandler(resumes: unknown[]): DispatchOptions["loadSsrHandler"] {
  return async () => ({
    async handleSsr(_rsc, _navigation, _fonts, ssrOptions) {
      resumes.push(ssrOptions?.pprShellResume);
      return createStream(["</body></html>"]);
    },
  });
}

function createPprBlogFallbackShellGetter(stale: boolean) {
  return vi.fn(async (key: string) => {
    if (key === "shell:/en/blog/[slug]") {
      return buildISRCacheEntry(
        buildCachedAppPageValue("<html><head></head><body>Locale: en</body></html>"),
        stale,
      );
    }
    return null;
  });
}

/** A fallback shell entry recording the generated params under it. */
function buildRecordedFallbackShellEntry(
  html: string,
  generated: Record<string, unknown>[],
  isStale = false,
): ISRCacheEntry {
  return buildISRCacheEntry(
    {
      ...buildCachedAppPageValue(html),
      postponed: formatAppPprShellState({
        prelude: false,
        postponed: null,
        resumeDataCache: null,
        generated,
      }),
    },
    isStale,
  );
}

/** A blog page's generateStaticParams as a build passes it: one top-down chain. */
function createChainedBlogStaticParams(generateStaticParams: () => Promise<unknown[]>) {
  return resolveAppPageGenerateStaticParamsSources({
    page: { generateStaticParams },
    routeSegments: ["[locale]", "blog", "[slug]"],
  });
}

function createFreshBodySsrHandler(body: string): DispatchOptions["loadSsrHandler"] {
  return async () => ({
    async handleSsr() {
      return createStream([`<html><head></head><body>${body}</body></html>`]);
    },
  });
}

/**
 * A render whose layout at `layoutIndex` threw `digest`: the RSC render
 * reports the tagged error, and SSR rejects its shell with the error decoded
 * from the Flight digest.
 */
function createLayoutSignalRender(
  digest: string,
  layoutIndex: number,
): Pick<CreateDispatchOptionsOverrides, "loadSsrHandler" | "renderToReadableStream"> {
  return {
    renderToReadableStream(_element, { onError }) {
      const thrown = Object.assign(new Error(digest), { digest });
      onError(tagAppPageLayoutError(thrown, layoutIndex), undefined, undefined);
      return createStream(["flight"]);
    },
    loadSsrHandler: async () => ({
      async handleSsr() {
        throw Object.assign(new Error(digest), { digest });
      },
    }),
  };
}

describe("app page dispatch", () => {
  it("probes only layouts above an active loading boundary for an untagged notFound()", async () => {
    const digest = "NEXT_HTTP_ERROR_FALLBACK;404";
    const probeLayoutAt = vi.fn((_layoutIndex: number) => null);
    const route = createRoute({
      layouts: [{}, {}, {}],
      layoutTreePositions: [0, 1, 2],
      loading: null,
      loadings: [{ default: () => null }],
      loadingTreePositions: [1],
      routeSegments: ["parent", "slow"],
    });
    const { options } = createDispatchOptions({
      loadSsrHandler: async () => ({
        async handleSsr() {
          throw Object.assign(new Error(digest), { digest });
        },
      }),
      probeLayoutAt,
      renderToReadableStream(_element, { onError }) {
        onError(Object.assign(new Error(digest), { digest }), undefined, undefined);
        return createStream(["flight"]);
      },
      route,
    });

    const response = await dispatchAppPage(options);
    await response.text();

    // The loading at position 1 catches descendants, but not a layout at the
    // same position. Probe the root and co-located layout only.
    expect(probeLayoutAt.mock.calls.map(([layoutIndex]) => layoutIndex)).toEqual([0, 1]);
  });

  it("catches a page's signal beside the route's parallel slots whichever user agent renders", async () => {
    // Next.js stores one error shell for every user agent, so the route alone
    // decides whether the page's boundary catches in the document, and only
    // the page's own signal: the flat payload still renders the entries below
    // a layout that threw.
    const digest = "NEXT_HTTP_ERROR_FALLBACK;403";
    const resolveCaught = async (
      userAgent: string,
      tag: (error: Error) => Error,
      slots: TestRoute["slots"],
      pageRejections = 0,
    ) => {
      let caught: readonly string[] | null | undefined;
      const { options } = createDispatchOptions({
        request: new Request("https://example.test/posts/hello", {
          headers: { "user-agent": userAgent },
        }),
        route: createRoute({
          layouts: [{}, {}],
          layoutTreePositions: [0, 1],
          ...(slots ? { slots } : {}),
        }),
        renderToReadableStream(_element, { onError }) {
          onError(tag(Object.assign(new Error(digest), { digest })), undefined, undefined);
          return createStream(["flight"]);
        },
        loadSsrHandler: async () => ({
          async handleSsr(_rscStream, _navigationContext, _fontData, ssrOptions) {
            caught = ssrOptions?.resolveCaughtNotFoundBoundaries?.(
              Object.assign(new Error(digest), { digest }),
              () => pageRejections,
            );
            return createStream(["<html>page</html>"]);
          },
        }),
      });
      await (await dispatchAppPage(options)).text();
      return caught;
    };
    const slots: TestRoute["slots"] = {
      "sidebar@app/posts/@sidebar": { slotParamNames: [], slotPatternParts: [] },
    };
    const browser = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";
    const bot = "Mozilla/5.0 (compatible; Twitterbot/1.0)";

    for (const userAgent of [browser, bot]) {
      expect(await resolveCaught(userAgent, tagAppPagePageError, slots)).toEqual(["page:403"]);
      // A layout's signal, and one nothing tags, keep the fallback.
      expect(
        await resolveCaught(userAgent, (error) => tagAppPageLayoutError(error, 1), slots),
      ).toBeNull();
      expect(await resolveCaught(userAgent, (error) => error, slots)).toBeNull();
      // One a component in the page's subtree threw, which only the page's
      // entry renders, is the page's too.
      expect(await resolveCaught(userAgent, (error) => error, slots, 1)).toEqual(["page:403"]);
      expect(
        await resolveCaught(userAgent, (error) => tagAppPageLayoutError(error, 1), slots, 1),
      ).toBeNull();
    }
    // Without named slots, the fallback document renders.
    expect(await resolveCaught(browser, tagAppPagePageError, undefined)).toBeNull();
  });

  it.each([
    { digest: "NEXT_HTTP_ERROR_FALLBACK;404", status: 404 },
    { digest: "NEXT_HTTP_ERROR_FALLBACK;403", status: 403 },
  ])(
    "renders the root $status boundary inside a first-layer route group's root layout",
    async ({ digest, status }) => {
      // app/(site)/layout is the root layout and app/ holds the boundary file.
      const rootBoundary = { default: () => null };
      const layouts = [{ default: () => null }, { default: () => null }];
      const route = createRoute({
        layouts,
        layoutTreePositions: [1, 2],
        routeSegments: ["(site)", "[slug]"],
        ...(status === 404
          ? { segmentNotFounds: [rootBoundary], segmentNotFoundTreePositions: [0] }
          : { segmentForbiddens: [rootBoundary], segmentForbiddenTreePositions: [0] }),
      });
      const renderHttpAccessFallbackPage = vi.fn(
        async () => new Response("<html>fallback</html>", { status }),
      );
      const { options } = createDispatchOptions({
        ...createLayoutSignalRender(digest, 1),
        route,
      });
      options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

      const response = await dispatchAppPage(options);

      expect(response.status).toBe(status);
      expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
        status,
        expect.objectContaining({ boundaryModule: rootBoundary, layouts: layouts.slice(0, 1) }),
        null,
      );
    },
  );

  it("renders a boundary file above a deeper root layout inside that layout", async () => {
    // app/(site)/not-found.tsx sits above the app/(site)/[lang]/layout.tsx
    // root layout, which holds the <html> element.
    const siteNotFound = { default: () => null };
    const layouts = [{ default: () => null }, { default: () => null }];
    const route = createRoute({
      layouts,
      layoutTreePositions: [2, 3],
      routeSegments: ["(site)", "[lang]", "shop", "[id]"],
      segmentNotFounds: [siteNotFound],
      segmentNotFoundTreePositions: [1],
    });
    const renderHttpAccessFallbackPage = vi.fn(
      async () => new Response("<html>not found</html>", { status: 404 }),
    );
    const { options } = createDispatchOptions({
      ...createLayoutSignalRender("NEXT_HTTP_ERROR_FALLBACK;404", 1),
      route,
    });
    options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

    const response = await dispatchAppPage(options);

    expect(response.status).toBe(404);
    expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
      404,
      expect.objectContaining({ boundaryModule: siteNotFound, layouts: layouts.slice(0, 1) }),
      null,
    );
  });
  it.each([
    {
      // The root layout lives in a first-layer route group, where Next.js
      // also puts its built-in not-found.
      name: "a first-layer route group",
      layoutTreePositions: [1, 2],
      routeSegments: ["(site)", "[slug]"],
      throwingLayoutIndex: 1,
      renderedLayoutCount: 1,
    },
    {
      name: "a first-layer route group below the root layout",
      layoutTreePositions: [0, 1, 3],
      routeSegments: ["(group)", "posts", "[slug]"],
      throwingLayoutIndex: 2,
      renderedLayoutCount: 2,
    },
    {
      name: "the root segment",
      layoutTreePositions: [0, 1, 2],
      routeSegments: ["posts", "[slug]"],
      throwingLayoutIndex: 2,
      renderedLayoutCount: 1,
    },
    {
      // app/[lang]/layout is the root layout and holds the <html> element.
      name: "a root layout below app/",
      layoutTreePositions: [1, 2],
      routeSegments: ["[lang]", "shop"],
      throwingLayoutIndex: 1,
      renderedLayoutCount: 1,
    },
  ])(
    "renders the built-in not-found for a layout's notFound() in $name",
    async ({ layoutTreePositions, renderedLayoutCount, routeSegments, throwingLayoutIndex }) => {
      const layouts = layoutTreePositions.map(() => ({ default: () => null }));
      const route = createRoute({ layouts, layoutTreePositions, routeSegments });
      const renderHttpAccessFallbackPage = vi.fn(
        async () => new Response("<html>not found</html>", { status: 404 }),
      );
      const { options } = createDispatchOptions({
        ...createLayoutSignalRender("NEXT_HTTP_ERROR_FALLBACK;404", throwingLayoutIndex),
        route,
      });
      options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

      const response = await dispatchAppPage(options);

      expect(response.status).toBe(404);
      expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
        404,
        expect.objectContaining({
          boundaryModule: DEFAULT_NOT_FOUND_MODULE,
          layouts: layouts.slice(0, renderedLayoutCount),
        }),
        null,
      );
    },
  );

  it("attributes an untagged notFound() only to a layout whose subtree throws the same status", async () => {
    const digest = "NEXT_HTTP_ERROR_FALLBACK;404";
    const layouts = [0, 1, 3].map(() => ({ default: () => null }));
    const route = createRoute({
      layouts,
      layoutTreePositions: [0, 1, 3],
      routeSegments: ["(group)", "posts", "[slug]"],
    });
    const renderHttpAccessFallbackPage = vi.fn(
      async () => new Response("<html>not found</html>", { status: 404 }),
    );
    const probeLayoutAt = vi.fn((layoutIndex: number) => {
      // The posts layout's subtree throws forbidden(), the inner one's notFound().
      const thrown = ["", "NEXT_HTTP_ERROR_FALLBACK;403", digest][layoutIndex];
      if (thrown) throw Object.assign(new Error(thrown), { digest: thrown });
      return null;
    });
    const { options } = createDispatchOptions({
      loadSsrHandler: async () => ({
        async handleSsr() {
          throw Object.assign(new Error(digest), { digest });
        },
      }),
      probeLayoutAt,
      // A component the inner layout renders throws notFound(), so nothing tags it.
      renderToReadableStream(_element, { onError }) {
        onError(Object.assign(new Error(digest), { digest }), undefined, undefined);
        return createStream(["flight"]);
      },
      route,
    });
    options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

    const response = await dispatchAppPage(options);

    expect(response.status).toBe(404);
    expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
      404,
      expect.objectContaining({ layouts: layouts.slice(0, 2) }),
      null,
    );
  });

  // https://github.com/cloudflare/vinext/issues/4092
  it.each([
    {
      // [lang]/not-found.tsx sits in a segment without a layout, so it
      // replaces the shop layout, but every layout keeps its metadata.
      name: "a segment boundary without a layout",
      boundaryTreePositions: [1],
      layoutTreePositions: [0, 2],
      routeSegments: ["[lang]", "shop", "[slug]"],
      renderedLayoutCount: 1,
      builtIn: false,
    },
    {
      // A file beside the page wraps only the page.
      name: "a boundary beside the page",
      boundaryTreePositions: [1, 3],
      layoutTreePositions: [0, 2],
      routeSegments: ["[lang]", "shop", "[slug]"],
      renderedLayoutCount: 2,
      builtIn: false,
    },
    {
      // The root file renders inside the first-layer route group's layout.
      name: "the root boundary below a first-layer route group",
      boundaryTreePositions: [0],
      layoutTreePositions: [0, 1, 2],
      routeSegments: ["(site)", "posts", "[slug]"],
      renderedLayoutCount: 2,
      builtIn: false,
    },
    {
      // Without a file, Next.js renders its built-in not-found at the root.
      name: "no boundary file",
      boundaryTreePositions: [],
      layoutTreePositions: [0, 1],
      routeSegments: ["posts", "[slug]"],
      renderedLayoutCount: 1,
      builtIn: true,
    },
    {
      // app/[lang]/layout is the root layout and holds the <html> element.
      name: "a root layout below app/",
      boundaryTreePositions: [],
      layoutTreePositions: [1, 2],
      routeSegments: ["[lang]", "shop", "[slug]"],
      renderedLayoutCount: 1,
      builtIn: true,
    },
    {
      // app/(site)/not-found.tsx renders inside the app/(site)/[lang] root
      // layout rather than above it.
      name: "a boundary file above a deeper root layout",
      boundaryTreePositions: [1],
      layoutTreePositions: [2, 3],
      routeSegments: ["(site)", "[lang]", "shop", "[slug]"],
      renderedLayoutCount: 1,
      builtIn: false,
    },
  ])(
    "renders a page's notFound() in $name",
    async ({
      boundaryTreePositions,
      builtIn,
      layoutTreePositions,
      renderedLayoutCount,
      routeSegments,
    }) => {
      const boundaries = boundaryTreePositions.map(() => ({ default: () => null }));
      const layouts = layoutTreePositions.map(() => ({ default: () => null }));
      const route = createRoute({
        layouts,
        layoutTreePositions,
        routeSegments,
        segmentNotFounds: boundaries,
        segmentNotFoundTreePositions: boundaryTreePositions,
      });
      const renderHttpAccessFallbackPage = vi.fn(
        async () => new Response("<html>not found</html>", { status: 404 }),
      );
      const { options } = createDispatchOptions({
        async buildPageElement() {
          throw Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), {
            digest: "NEXT_HTTP_ERROR_FALLBACK;404",
          });
        },
        route,
      });
      options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

      const response = await dispatchAppPage(options);

      expect(response.status).toBe(404);
      expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
        404,
        expect.objectContaining({
          boundaryModule: builtIn ? DEFAULT_NOT_FOUND_MODULE : boundaries[boundaries.length - 1],
          headLayouts: layouts,
          layouts: layouts.slice(0, renderedLayoutCount),
        }),
        null,
      );
    },
  );

  // Next.js gives the root segment its built-in forbidden and unauthorized
  // pages when the app has no file, as it does for not-found.
  // https://github.com/vercel/next.js/blob/canary/crates/next-core/src/app_structure.rs
  const builtInAccessPages = [
    { statusCode: 403, builtInModule: DEFAULT_FORBIDDEN_MODULE },
    { statusCode: 401, builtInModule: DEFAULT_UNAUTHORIZED_MODULE },
  ];
  const builtInAccessPlacements = [
    {
      name: "the root segment",
      layoutTreePositions: [0, 1],
      routeSegments: ["posts", "[slug]"],
      renderedLayoutCount: 1,
    },
    {
      // The first-layer route group inherits the root segment's page.
      name: "a first-layer route group below the root layout",
      layoutTreePositions: [0, 1, 3],
      routeSegments: ["(group)", "posts", "[slug]"],
      renderedLayoutCount: 2,
    },
    {
      // The root layout lives in a first-layer route group.
      name: "a first-layer route group root layout",
      layoutTreePositions: [1, 3],
      routeSegments: ["(site)", "posts", "[slug]"],
      renderedLayoutCount: 1,
    },
  ];

  it.each(
    builtInAccessPages.flatMap((page) =>
      builtInAccessPlacements.map((placement) => ({ ...page, ...placement })),
    ),
  )(
    "renders the built-in $statusCode page for a page's signal in $name",
    async ({
      builtInModule,
      layoutTreePositions,
      renderedLayoutCount,
      routeSegments,
      statusCode,
    }) => {
      const layouts = layoutTreePositions.map(() => ({ default: () => null }));
      const route = createRoute({
        layouts,
        layoutTreePositions,
        routeSegments,
        segmentForbiddens: [],
        segmentForbiddenTreePositions: [],
        segmentUnauthorizeds: [],
        segmentUnauthorizedTreePositions: [],
      });
      const renderHttpAccessFallbackPage = vi.fn(
        async () => new Response("<html>denied</html>", { status: statusCode }),
      );
      const { options } = createDispatchOptions({
        async buildPageElement() {
          throw Object.assign(new Error(`NEXT_HTTP_ERROR_FALLBACK;${statusCode}`), {
            digest: `NEXT_HTTP_ERROR_FALLBACK;${statusCode}`,
          });
        },
        route,
      });
      // The "/" route's file can belong to another route group's subtree.
      options.rootForbiddenModule = { default: () => null };
      options.rootUnauthorizedModule = { default: () => null };
      options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

      const response = await dispatchAppPage(options);

      expect(response.status).toBe(statusCode);
      expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
        statusCode,
        expect.objectContaining({
          boundaryModule: builtInModule,
          headLayouts: layouts,
          layouts: layouts.slice(0, renderedLayoutCount),
        }),
        null,
      );
    },
  );

  it.each(
    builtInAccessPages.flatMap((page) =>
      builtInAccessPlacements.map((placement) => ({ ...page, ...placement })),
    ),
  )(
    "renders the built-in $statusCode page for a layout's signal in $name",
    async ({
      builtInModule,
      layoutTreePositions,
      renderedLayoutCount,
      routeSegments,
      statusCode,
    }) => {
      const layouts = layoutTreePositions.map(() => ({ default: () => null }));
      const throwingLayoutIndex = layouts.length - 1;
      const route = createRoute({
        layouts,
        layoutTreePositions,
        routeSegments,
        segmentForbiddens: [],
        segmentForbiddenTreePositions: [],
        segmentUnauthorizeds: [],
        segmentUnauthorizedTreePositions: [],
      });
      const renderHttpAccessFallbackPage = vi.fn(
        async () => new Response("<html>denied</html>", { status: statusCode }),
      );
      const { options } = createDispatchOptions({
        ...createLayoutSignalRender(`NEXT_HTTP_ERROR_FALLBACK;${statusCode}`, throwingLayoutIndex),
        route,
      });
      options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

      const response = await dispatchAppPage(options);

      expect(response.status).toBe(statusCode);
      expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
        statusCode,
        expect.objectContaining({
          boundaryModule: builtInModule,
          layouts: layouts.slice(0, renderedLayoutCount),
        }),
        null,
      );
    },
  );

  it.each([
    // A slot's notFound() is caught above the layout that renders the slot,
    // as Next.js attaches the boundaries only to each segment's `children`.
    { name: "a parallel slot", slotLayoutIndex: 1, boundaryIndex: 0, renderedLayoutCount: 1 },
    // A slot beside the root layout keeps it: Next.js re-renders the root
    // layout around the root segment's not-found.
    {
      name: "a root layout's parallel slot",
      slotLayoutIndex: 0,
      boundaryIndex: 0,
      renderedLayoutCount: 1,
    },
    // The page's is caught by the route's deepest boundary.
    { name: "the page", slotLayoutIndex: null, boundaryIndex: 1, renderedLayoutCount: 2 },
  ])(
    "renders the boundary catching $name's notFound() that rejected the shell",
    async ({ boundaryIndex, renderedLayoutCount, slotLayoutIndex }) => {
      const digest = "NEXT_HTTP_ERROR_FALLBACK;404";
      const boundaries = [{ default: () => null }, { default: () => null }];
      const layouts = [{ default: () => null }, { default: () => null }];
      const route = createRoute({
        layouts,
        layoutTreePositions: [0, 1],
        routeSegments: ["dashboard"],
        segmentNotFounds: boundaries,
        segmentNotFoundTreePositions: [0, 1],
      });
      const renderHttpAccessFallbackPage = vi.fn(
        async () => new Response("<html>not found</html>", { status: 404 }),
      );
      const { options } = createDispatchOptions({
        cleanPathname: "/dashboard",
        // The RSC render reports the error the slot or page threw, and SSR
        // rejects its shell with the error decoded from the Flight digest.
        renderToReadableStream(_element, { onError }) {
          const thrown = Object.assign(new Error(digest), { digest });
          onError(
            slotLayoutIndex === null ? thrown : tagAppPageSlotError(thrown, slotLayoutIndex),
            undefined,
            undefined,
          );
          return createStream(["flight"]);
        },
        loadSsrHandler: async () => ({
          async handleSsr() {
            throw Object.assign(new Error(digest), { digest });
          },
        }),
        params: {},
        route,
      });
      options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

      const response = await dispatchAppPage(options);

      expect(response.status).toBe(404);
      expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
        404,
        expect.objectContaining({
          boundaryModule: boundaries[boundaryIndex],
          // The head takes the deepest boundary file's metadata, as Next.js's does.
          ...(slotLayoutIndex === null ? {} : { headBoundaryModule: boundaries[1] }),
          headLayouts: layouts,
          layouts: layouts.slice(0, renderedLayoutCount),
        }),
        null,
      );
    },
  );

  it.each([
    { statusCode: 404, kind: "notFound", layout: "server" },
    { statusCode: 404, kind: "notFound", layout: "client" },
    { statusCode: 403, kind: "forbidden", layout: "client" },
  ] as const)(
    "lets a root layout without a children slot leave its slot's $kind() to the built-in page ($layout layout)",
    async ({ kind, layout, statusCode }) => {
      // With experimental.explicitParallelRouteChildren a root layout that
      // only renders named slots has no `children`, and Next.js re-renders a
      // root layout around its segment's boundaries only when it has one
      // (isRootLayoutWithChildrenSlotAndAtLeastOneMoreSlot), so the root
      // segment's file never catches the slot's signal.
      // Ported from Next.js: test/e2e/app-dir/explicit-parallel-route-children-known-limitations
      const digest = `NEXT_HTTP_ERROR_FALLBACK;${statusCode}`;
      const boundaries = [{ default: () => null }];
      const layouts = [
        {
          default:
            layout === "client"
              ? Object.assign(() => null, { $$typeof: Symbol.for("react.client.reference") })
              : () => null,
        },
      ];
      const route = {
        ...createRoute({
          layouts,
          layoutTreePositions: [0],
          routeSegments: ["dashboard"],
          ...(kind === "forbidden"
            ? { segmentForbiddens: boundaries, segmentForbiddenTreePositions: [0] }
            : { segmentNotFounds: boundaries, segmentNotFoundTreePositions: [0] }),
        }),
        childrenSlot: { omitted: true, ownerTreePath: "/", state: "unmatched" },
      };
      const renderHttpAccessFallbackPage = vi.fn(
        async () => new Response("<html>fallback</html>", { status: statusCode }),
      );
      const { options } = createDispatchOptions({
        cleanPathname: "/dashboard",
        renderToReadableStream(_element, { onError }) {
          onError(
            tagAppPageSlotError(Object.assign(new Error(digest), { digest }), 0),
            undefined,
            undefined,
          );
          return createStream(["flight"]);
        },
        loadSsrHandler: async () => ({
          async handleSsr() {
            throw Object.assign(new Error(digest), { digest });
          },
        }),
        params: {},
        route,
      });
      options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

      const response = await dispatchAppPage(options);

      expect(response.status).toBe(statusCode);
      expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
        statusCode,
        expect.objectContaining({
          boundaryModule:
            kind === "forbidden" ? DEFAULT_FORBIDDEN_MODULE : DEFAULT_NOT_FOUND_MODULE,
          layouts: [],
        }),
        null,
      );
    },
  );

  it.each([
    { statusCode: 403, kind: "forbidden", layout: "server" },
    { statusCode: 401, kind: "unauthorized", layout: "server" },
    { statusCode: 403, kind: "forbidden", layout: "client" },
    { statusCode: 401, kind: "unauthorized", layout: "client" },
  ] as const)(
    "handles a root layout's parallel slot's $kind() under a $layout root layout",
    async ({ kind, layout, statusCode }) => {
      // Next.js re-renders a server root layout with a named slot around its
      // not-found only, so the root segment's forbidden or unauthorized file
      // can't catch the slot's signal, and the built-in page renders without
      // the root layout. A client root layout re-renders around all three.
      const digest = `NEXT_HTTP_ERROR_FALLBACK;${statusCode}`;
      const boundaries = [{ default: () => null }];
      const layouts = [
        {
          default:
            layout === "client"
              ? Object.assign(() => null, { $$typeof: Symbol.for("react.client.reference") })
              : () => null,
        },
      ];
      const route = createRoute({
        layouts,
        layoutTreePositions: [0],
        routeSegments: ["dashboard"],
        ...(kind === "forbidden"
          ? { segmentForbiddens: boundaries, segmentForbiddenTreePositions: [0] }
          : { segmentUnauthorizeds: boundaries, segmentUnauthorizedTreePositions: [0] }),
      });
      const renderHttpAccessFallbackPage = vi.fn(
        async () => new Response("<html>fallback</html>", { status: statusCode }),
      );
      const { options } = createDispatchOptions({
        cleanPathname: "/dashboard",
        renderToReadableStream(_element, { onError }) {
          onError(
            tagAppPageSlotError(Object.assign(new Error(digest), { digest }), 0),
            undefined,
            undefined,
          );
          return createStream(["flight"]);
        },
        loadSsrHandler: async () => ({
          async handleSsr() {
            throw Object.assign(new Error(digest), { digest });
          },
        }),
        params: {},
        route,
      });
      options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

      const response = await dispatchAppPage(options);

      expect(response.status).toBe(statusCode);
      expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
        statusCode,
        expect.objectContaining(
          layout === "server"
            ? {
                boundaryModule:
                  kind === "forbidden" ? DEFAULT_FORBIDDEN_MODULE : DEFAULT_UNAUTHORIZED_MODULE,
                layouts: [],
              }
            : { boundaryModule: boundaries[0], layouts },
        ),
        null,
      );
    },
  );

  it("disables streaming metadata while producing prerendered HTML", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () =>
      React.createElement("main", null, "page"),
    );
    const { options } = createDispatchOptions({ buildPageElement });

    const response = await dispatchAppPage(options);

    expect(response.status).toBe(200);
    expect(buildPageElement.mock.calls[0]?.[4]).toMatchObject({
      serveStreamingMetadata: false,
    });
  });

  it("marks the error page of a prerender whose page fails to build", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    const renderErrorPage = (
      isStaticGenerationEdgeRuntime?: boolean,
      usesDynamicApi = false,
      buildError: unknown = new Error("build failed"),
    ) => {
      const { options } = createDispatchOptions({
        buildPageElement: async () => {
          if (usesDynamicApi) markDynamicUsage();
          throw buildError;
        },
        isStaticGenerationEdgeRuntime,
      });
      options.renderErrorBoundaryPage = vi.fn(async () => new Response("error", { status: 500 }));
      return dispatchAppPage(options);
    };

    const response = await renderErrorPage();
    expect(response.status).toBe(500);
    expect(response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");
    // Next.js doesn't prerender an edge runtime page.
    const edgeResponse = await renderErrorPage(true);
    expect(edgeResponse.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
    // Nor a binding the prerender can't provide.
    const bindingError = new Error("Cloudflare bindings are unavailable");
    Object.defineProperty(bindingError, Symbol.for(PRERENDER_BINDINGS_UNAVAILABLE_KEY), {
      value: true,
    });
    const bindingResponse = await renderErrorPage(false, false, bindingError);
    expect(bindingResponse.status).toBe(500);
    expect(bindingResponse.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
    // Nor a page that turned dynamic before it failed. Last, since the dynamic
    // usage outlives this render.
    const dynamicResponse = await renderErrorPage(false, true);
    expect(dynamicResponse.status).toBe(500);
    expect(dynamicResponse.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
  });

  it("fails a prerendered page's build on the errors of the fallback answering its signal", async () => {
    const renderFallback = async (isStaticGenerationEdgeRuntime?: boolean) => {
      const { options } = createDispatchOptions({
        buildPageElement: async () => {
          throw Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), {
            digest: "NEXT_HTTP_ERROR_FALLBACK;404",
          });
        },
        isStaticGenerationEdgeRuntime,
      });
      const renderHttpAccessFallbackPage = vi.fn<DispatchOptions["renderHttpAccessFallbackPage"]>(
        async () => new Response("<html>not found</html>", { status: 404 }),
      );
      options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;
      const response = await dispatchAppPage(options);
      expect(response.status).toBe(404);
      expect(renderHttpAccessFallbackPage).toHaveBeenCalledTimes(1);
      return renderHttpAccessFallbackPage.mock.calls[0]?.[1];
    };

    // A runtime render tracks nothing.
    expect(await renderFallback()).not.toHaveProperty("tracksPrerenderRenderErrors");
    vi.stubEnv("VINEXT_PRERENDER", "1");
    expect(await renderFallback()).toMatchObject({ tracksPrerenderRenderErrors: true });
    // Next.js doesn't prerender an edge runtime page.
    expect(await renderFallback(true)).not.toHaveProperty("tracksPrerenderRenderErrors");
  });

  it("doesn't mark the error page of a runtime render whose page fails to build", async () => {
    const { options } = createDispatchOptions({
      buildPageElement: async () => {
        throw new Error("build failed");
      },
    });
    options.renderErrorBoundaryPage = vi.fn(async () => new Response("error", { status: 500 }));
    const response = await dispatchAppPage(options);
    expect(response.status).toBe(500);
    expect(response.headers.has(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe(false);
  });

  it("preserves request-time metadata placement for PPR fallback-shell prerenders", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () =>
      React.createElement("main", null, "page"),
    );
    const { options } = createDispatchOptions({
      buildPageElement,
      pprFallbackShell: {
        fallbackParamNames: ["slug"],
        routePattern: "/posts/[slug]",
      },
    });

    const response = await dispatchAppPage(options);

    expect(response.status).toBe(200);
    expect(buildPageElement.mock.calls[0]?.[4]).toMatchObject({
      serveStreamingMetadata: true,
    });
  });

  // Only a render that can never be stored may skip the layouts a navigation's
  // client holds. Only a render without PPR sends just the route tree for a
  // loading-shell prefetch without a loading boundary (buildAppPageElements).
  it.each([
    {
      name: "a production static route",
      overrides: { isProduction: true },
      expected: false,
      ppr: false,
    },
    {
      name: "a PPR fallback shell",
      overrides: {
        isProduction: true,
        dynamicConfig: "force-dynamic" as const,
        pprFallbackShell: { fallbackParamNames: ["slug"], routePattern: "/posts/[slug]" },
      },
      expected: false,
      ppr: true,
    },
    {
      name: "a dynamic route without generateStaticParams",
      overrides: { isProduction: true, route: createRoute({ isDynamic: true }) },
      expected: true,
      ppr: false,
    },
    { name: "dev", overrides: { isProduction: false }, expected: true, ppr: false },
    {
      name: "a force-dynamic route",
      overrides: { isProduction: true, dynamicConfig: "force-dynamic" as const },
      expected: true,
      ppr: false,
    },
    {
      name: "a draft-mode render",
      overrides: {
        isProduction: true,
        request: new Request("https://example.com/posts/hello", {
          headers: { cookie: "__prerender_bypass=draft-secret" },
        }),
      },
      expected: true,
      ppr: false,
    },
    // Next.js renders layouts for every production prefetch with Cache
    // Components (isRoutePPREnabled in walkTreeWithFlightRouterState()).
    {
      name: "a Cache Components draft-mode render",
      overrides: {
        isProduction: true,
        pprRuntime: appPagePprRuntime,
        request: new Request("https://example.com/posts/hello", {
          headers: { cookie: "__prerender_bypass=draft-secret" },
        }),
      },
      expected: false,
      ppr: true,
    },
    {
      name: "a Cache Components dev render",
      overrides: { isProduction: false, pprRuntime: appPagePprRuntime },
      expected: true,
      ppr: false,
    },
  ])("marks $name as uncacheable: $expected, PPR: $ppr", async ({ overrides, expected, ppr }) => {
    const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () =>
      React.createElement("main", null, "page"),
    );
    const { options } = createDispatchOptions({
      ...overrides,
      buildPageElement,
      revalidateSeconds: 60,
    });

    const response = await dispatchAppPage(options);
    await response.text();

    expect(buildPageElement.mock.calls[0]?.[4]?.isUncacheableRender).toBe(expected);
    expect(buildPageElement.mock.calls[0]?.[4]?.routeTreeOnlyPrefetchShell).toBe(!ppr);
  });

  // Next.js renders only below where a navigation diverges from the client's
  // router state. vinext does so only for a render that's never stored.
  // The client on /posts/hello sends its tree: the root layout is held.
  const HELD_TREE = encodeURIComponent(
    JSON.stringify([
      "",
      {
        children: [
          "posts",
          { children: [["slug", "hello", "d", null], { children: ["__PAGE__", {}] }] },
        ],
      },
    ]),
  );
  const HELD_LAYOUTS = ["layout:/"];
  const routeWithRootLayout = (overrides: Partial<TestRoute> = {}) =>
    createRoute({ layouts: [{}], layoutTreePositions: [0], ...overrides });
  it.each<{
    name: string;
    overrides: CreateDispatchOptionsOverrides;
    header?: string;
    expected: boolean;
  }>([
    { name: "a dev RSC navigation", overrides: {}, expected: true },
    {
      name: "a production static route",
      overrides: { isProduction: true },
      expected: false,
    },
    {
      name: "a production force-dynamic route",
      overrides: { isProduction: true, dynamicConfig: "force-dynamic" as const },
      expected: true,
    },
    { name: "a document request", overrides: { isRscRequest: false }, expected: false },
    {
      name: "a prefetch",
      overrides: { renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL },
      expected: false,
    },
    {
      name: "a navigation from an intercepted route",
      overrides: { interceptionContext: "/feed" },
      expected: false,
    },
    {
      name: "vinext's prefetch state",
      overrides: {},
      header: encodeURIComponent(JSON.stringify({ pathAndSearch: "/posts/hello" })),
      expected: false,
    },
  ])("passes the client's layouts to $name: $expected", async (testCase) => {
    const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () =>
      React.createElement("main", null, "page"),
    );
    const { options } = createDispatchOptions({
      isRscRequest: true,
      ...testCase.overrides,
      buildPageElement,
      request: new Request("https://example.com/posts/hello", {
        headers: { [NEXT_ROUTER_STATE_TREE_HEADER]: testCase.header ?? HELD_TREE },
      }),
      revalidateSeconds: 60,
      route: routeWithRootLayout(),
    });

    const response = await dispatchAppPage(options);
    await response.text();

    const mountedLayouts = buildPageElement.mock.calls[0]?.[4]?.mountedLayouts;
    expect(mountedLayouts ? [...mountedLayouts] : null).toEqual(
      testCase.expected ? HELD_LAYOUTS : null,
    );
  });

  // A <Link unstable_dynamicOnHover> prefetch (a full prefetch) marks in its
  // tree the segments its segment cache holds. Like Next.js's dynamic request after the shell, which renders
  // only the segments its segment cache misses, the render leaves them out
  // even for a Cache Components production route, whose navigations render
  // whole, and is never stored.
  // test/e2e/app-dir/segment-cache/dynamic-on-hover/dynamic-on-hover.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/segment-cache/dynamic-on-hover/dynamic-on-hover.test.ts
  it.each<{
    name: string;
    overrides: CreateDispatchOptionsOverrides;
    expected: boolean;
  }>([
    {
      name: "a Cache Components production navigation",
      overrides: { isProduction: true, pprRuntime: appPagePprRuntime },
      expected: true,
    },
    { name: "a production static route", overrides: { isProduction: true }, expected: true },
    { name: "a document request", overrides: { isRscRequest: false }, expected: false },
    {
      name: "a prefetch shell",
      overrides: { renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL },
      expected: false,
    },
    {
      name: "an intercepted navigation",
      overrides: { interceptionContext: "/feed" },
      expected: false,
    },
  ])(
    "leaves a hover prefetch's shell layouts out of $name: $expected",
    async ({ expected, overrides }) => {
      const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () =>
        React.createElement("main", null, "page"),
      );
      const { options } = createDispatchOptions({
        isRscRequest: true,
        ...overrides,
        buildPageElement,
        request: new Request("https://example.com/posts/hello", {
          headers: {
            [NEXT_ROUTER_STATE_TREE_HEADER]: HELD_TREE,
            [NEXT_ROUTER_PREFETCH_HEADER]: "1",
          },
        }),
        revalidateSeconds: 60,
        route: routeWithRootLayout(),
      });

      const response = await dispatchAppPage(options);
      await response.text();

      const buildOptions = buildPageElement.mock.calls[0]?.[4];
      const mountedLayouts = buildOptions?.mountedLayouts;
      expect(mountedLayouts ? [...mountedLayouts] : null).toEqual(expected ? HELD_LAYOUTS : null);
      // The wiring leaves layouts out only of a render that's never stored.
      if (expected) expect(buildOptions?.isUncacheableRender).toBe(true);
    },
  );

  // Below a held layout without `children`, a slot gets the metadata outlet,
  // so a render that may be stored reads the client's layouts too. Next.js
  // renders a Cache Components dev navigation's whole tree, so that slot gets
  // no outlet there (explicit-parallel-route-children-known-limitations).
  // A request that bypasses its caches in dev renders from below the held
  // layouts again (isBypassingCachesInDev in app-render.tsx).
  it.each<{
    name: string;
    overrides: CreateDispatchOptionsOverrides;
    headers?: Record<string, string>;
    fullTree: boolean;
  }>([
    { name: "a production static route", overrides: { isProduction: true }, fullTree: false },
    {
      name: "a Cache Components dev route",
      overrides: { isProduction: false, pprRuntime: appPagePprRuntime },
      fullTree: true,
    },
    {
      name: "a Cache Components dev route in draft mode",
      overrides: { isProduction: false, pprRuntime: appPagePprRuntime },
      headers: { cookie: "__prerender_bypass=draft-secret" },
      fullTree: false,
    },
    {
      name: "a Cache Components dev route requested with no-cache",
      overrides: { isProduction: false, pprRuntime: appPagePprRuntime },
      headers: { "cache-control": "no-cache" },
      fullTree: false,
    },
  ])(
    "passes a route without a children slot its client's layouts on $name",
    async ({ fullTree, headers, overrides }) => {
      const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () =>
        React.createElement("main", null, "page"),
      );
      const route = {
        ...routeWithRootLayout(),
        childrenSlot: { omitted: true, ownerTreePath: "/", state: "unmatched" },
      };
      const { options } = createDispatchOptions({
        isRscRequest: true,
        ...overrides,
        buildPageElement,
        request: new Request("https://example.com/posts/hello", {
          headers: { ...headers, [NEXT_ROUTER_STATE_TREE_HEADER]: HELD_TREE },
        }),
        revalidateSeconds: 60,
        route,
      });

      const response = await dispatchAppPage(options);
      await response.text();

      const buildOptions = buildPageElement.mock.calls[0]?.[4];
      const mountedLayouts = buildOptions?.mountedLayouts;
      expect(mountedLayouts ? [...mountedLayouts] : null).toEqual(HELD_LAYOUTS);
      expect(buildOptions?.usesFullTreeForNavigation).toBe(fullTree);
    },
  );

  // A request without the shell asks for it in the background mode; collecting
  // the resume data cache still refreshes stale entries first.
  it("refreshes stale fetches before collecting a PPR fallback shell's resume data cache", async () => {
    const refreshInForeground: boolean[] = [];
    const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () => {
      refreshInForeground.push(shouldRevalidateStaleCacheEntryInForeground());
      return React.createElement("main", null, "page");
    });
    const { options } = createDispatchOptions({
      buildPageElement,
      pprFallbackShell: {
        fallbackParamNames: ["slug"],
        routePattern: "/posts/[slug]",
      },
      pprRuntime: appPagePprRuntime,
    });

    const response = await runWithRequestContext(
      createRequestContext({ unstableCacheRevalidation: "background" }),
      () => dispatchAppPage(options),
    );

    expect(response.status).toBe(200);
    expect(refreshInForeground[0]).toBe(true);
  });

  // Like Next.js, a Cache Components page's prefetch gets its static shell: a
  // stored prerender of the page that stops at its dynamic holes.
  describe("static-shell prefetch", () => {
    function createStaticShellOptions(overrides: CreateDispatchOptionsOverrides = {}) {
      const created = createDispatchOptions({
        cleanPathname: "/posts",
        isProduction: true,
        isRscRequest: true,
        pprRuntime: appPagePprRuntime,
        renderMode: APP_RSC_RENDER_MODE_PREFETCH_STATIC_SHELL,
        request: new Request("https://example.test/posts"),
        route: createRoute({ pattern: "/posts", routeSegments: ["posts"] }),
        ...overrides,
      });
      const stored = new Map<string, CachedAppPageValue>();
      const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
        async (key, value) => {
          stored.set(key, value);
        },
      );
      created.options.isrGetFallbackShell = vi.fn(async (key: string) => {
        const value = stored.get(key);
        return value ? buildISRCacheEntry(value) : null;
      });
      created.options.isrSetFallbackShell = isrSetFallbackShell;
      return { ...created, isrSetFallbackShell, stored };
    }

    it("never stores a static shell as the page's own payload", async () => {
      const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
      const waitUntilPromises: Promise<unknown>[] = [];
      const executionContext = {
        waitUntil(promise) {
          waitUntilPromises.push(promise);
        },
      } satisfies ExecutionContextLike;
      const { options, isrSetFallbackShell } = createStaticShellOptions({
        isrSet,
        revalidateSeconds: 60,
      });

      const response = await runWithExecutionContext(executionContext, () =>
        runWithRequestContext(createRequestContext(), () => dispatchAppPage(options)),
      );
      await response.arrayBuffer();
      await Promise.all(waitUntilPromises.splice(0));
      expect(isrSetFallbackShell).toHaveBeenCalledTimes(1);
      // A navigation to the page must render it whole, not replay the shell.
      expect(isrSet).not.toHaveBeenCalled();
    });

    it("renders, stores and then serves a page's static shell", async () => {
      const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () =>
        React.createElement("main", null, "page"),
      );
      const { options, isrSetFallbackShell } = createStaticShellOptions({ buildPageElement });

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      expect(response.headers.get("x-vinext-static-shell")).toBe("complete");
      expect(response.headers.get("cache-control")).toBe("no-store, must-revalidate");
      // With no cacheLife claim, the client keeps it for staleTimes.static.
      expect(response.headers.get("x-nextjs-stale-time")).toBe("300");
      await expect(response.text()).resolves.toBe("flight");
      expect(isrSetFallbackShell).toHaveBeenCalledTimes(1);
      expect(isrSetFallbackShell.mock.calls[0]?.[0]).toContain("app-static-shell");
      // One render, without a warmup.
      expect(buildPageElement).toHaveBeenCalledTimes(1);

      buildPageElement.mockImplementation(async () => {
        throw new Error("a stored shell is served without rendering");
      });
      const cached = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      expect(cached.headers.get("x-vinext-static-shell")).toBe("complete");
      await expect(cached.text()).resolves.toBe("flight");
    });

    // A Response Store data revalidator replays the request that stored the
    // entry; a cached function or fetch the shell reads runs only when it renders.
    it("renders the shell past a stored one, without storing it, when it recomputes a data entry", async () => {
      const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () =>
        React.createElement("main", null, "page"),
      );
      const { options, isrSetFallbackShell } = createStaticShellOptions({ buildPageElement });
      await (
        await runWithRequestContext(createRequestContext(), () => dispatchAppPage(options))
      ).text();
      vi.mocked(options.isrGetFallbackShell!).mockClear();

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({ ...options, regeneratesDataEntry: true }),
      );
      await expect(response.text()).resolves.toBe("flight");
      expect(options.isrGetFallbackShell).not.toHaveBeenCalled();
      expect(buildPageElement).toHaveBeenCalledTimes(2);
      // The stored shell refreshes when it goes stale itself, as Next.js
      // doesn't rewrite a prerender when a data entry it read revalidates.
      expect(isrSetFallbackShell).toHaveBeenCalledTimes(1);
    });

    it("stores the shell's lifetime and tags without replaying their headers", async () => {
      const { options, isrSetFallbackShell, stored } = createStaticShellOptions({
        async buildPageElement() {
          _setRequestScopedCacheLife({ stale: 60, revalidate: 120, expire: 600 });
          addCollectedRequestTags(["post"]);
          return React.createElement("main", null, "page");
        },
      });

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      expect(response.headers.get("x-nextjs-stale-time")).toBe("60");
      expect(isrSetFallbackShell.mock.calls[0]?.[2]?.tags).toContain("post");
      const [value] = [...stored.values()];
      expect(Object.keys(value?.headers ?? {})).not.toContain("x-next-cache-tags");
      expect(Object.keys(value?.headers ?? {})).not.toContain("x-vinext-prerender-cache-life");

      const cached = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      expect(cached.headers.get("x-next-cache-tags")).toBeNull();
      expect(cached.headers.get("x-vinext-prerender-cache-life")).toBeNull();
    });

    // Like Next.js's `varyParams`, the client reuses the shell for another URL
    // of the route with the same values for the params it read.
    it("sends the params the shell read, also from a stored shell", async () => {
      const { options } = createStaticShellOptions({
        async buildPageElement() {
          const params = makeThenableParams({ id: "1", lang: "en", tab: "a" });
          return React.createElement("main", null, params.id, getRootParam("lang"));
        },
        cleanPathname: "/en/posts/1/a",
        route: createRoute({
          pattern: "/:lang/posts/:id/:tab",
          routeSegments: ["[lang]", "posts", "[id]", "[tab]"],
        }),
      });

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      expect(response.headers.get("x-vinext-vary-params")).toBe('["id","lang"]');
      await response.arrayBuffer();
      const cached = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      expect(cached.headers.get("x-vinext-vary-params")).toBe('["id","lang"]');
    });

    // Ported from Next.js: test/e2e/app-dir/segment-cache/vary-params
    // ("renders cached loading state instantly during navigation", "reuses
    // prefetched page segment with in-page loading boundary across different
    // params"). A path the build didn't generate gets the route's fallback
    // shell: the params generateStaticParams doesn't fix are holes, so a
    // layout reading only a generated param shares the shell with every value
    // of the params below it.
    it.each([
      {
        name: "leaves the params below the generated ones to holes",
        generated: [{ category: "electronics" }],
        expected: ["itemId"],
      },
      {
        name: "leaves every param to a hole without generated params",
        generated: [],
        expected: ["category", "itemId"],
      },
      {
        name: "renders a generated path with its params",
        generated: [{ category: "electronics", itemId: "phone" }],
        expected: [],
      },
    ])("$name in a static shell", async ({ generated, expected }) => {
      const fallbackParamNames: string[][] = [];
      const { options } = createStaticShellOptions({
        async buildPageElement() {
          fallbackParamNames.push([...(getPprFallbackShellState()?.fallbackParamNames ?? [])]);
          return React.createElement("main", null, "page");
        },
        cleanPathname: "/instant-loading/electronics/phone",
        generateStaticParams: async () => generated,
        params: { category: "electronics", itemId: "phone" },
        request: new Request("https://example.test/instant-loading/electronics/phone"),
        route: createRoute({
          isDynamic: true,
          params: ["category", "itemId"],
          pattern: "/instant-loading/:category/:itemId",
          routeSegments: ["instant-loading", "[category]", "[itemId]"],
        }),
      });

      await runWithRequestContext(createRequestContext(), () => dispatchAppPage(options));
      expect(fallbackParamNames).toEqual([expected]);
    });

    it("leaves what follows io() a hole", async () => {
      const { options } = createStaticShellOptions({
        async buildPageElement() {
          void io();
          return React.createElement("main", null, "page");
        },
      });

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      expect(response.headers.get("x-vinext-static-shell")).toBe("partial");
    });

    it("marks a shell that left dynamic holes partial", async () => {
      const { options } = createStaticShellOptions({
        async buildPageElement() {
          // A request API's hole, as `connection()` leaves it.
          void createPprFallbackShellSuspensePromise("`connection()`");
          return React.createElement("main", null, "page");
        },
      });

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      expect(response.headers.get("x-vinext-static-shell")).toBe("partial");
    });

    it("renders a mounted-slot variant's shell without storing it", async () => {
      const { options, isrSetFallbackShell } = createStaticShellOptions({
        mountedSlotsHeader: "slot:navbar:/",
      });

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      expect(response.headers.get("x-vinext-static-shell")).toBe("complete");
      await expect(response.text()).resolves.toBe("flight");
      expect(isrSetFallbackShell).not.toHaveBeenCalled();
    });

    it("serves each request's own middleware headers over a shared shell", async () => {
      const { options, stored } = createStaticShellOptions({
        middlewareContext: { headers: new Headers({ "x-middleware": "first" }), status: null },
      });

      const first = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      expect(first.headers.get("x-middleware")).toBe("first");
      const [value] = [...stored.values()];
      expect(value?.headers).not.toHaveProperty("x-middleware");

      options.middlewareContext = {
        headers: new Headers({ "x-middleware": "second" }),
        status: 203,
      };
      const second = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      expect(second.headers.get("x-middleware")).toBe("second");
      expect(second.status).toBe(203);
    });

    it("keys a rewritten page's shell by its cache pathname and keeps mounted slots", async () => {
      const created = createStaticShellOptions();
      const withRequest = vi.fn(created.options.withRequest!);
      const options = {
        ...created.options,
        cachePathname: "/source",
        mountedSlotsHeader: "slot:navbar:/",
        withRequest,
      };

      await runWithRequestContext(createRequestContext(), () => dispatchAppPage(options));
      expect(withRequest.mock.calls[0]?.[0]).toMatchObject({
        cachePathname: "/source",
        cleanPathname: "/posts",
        middlewareContext: { headers: null, status: null },
        mountedSlotsHeader: "slot:navbar:/",
      });

      await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({ ...options, mountedSlotsHeader: null }),
      );
      expect([...created.stored.keys()]).toEqual([expect.stringContaining("/source")]);
    });

    // Next.js prerenders a runtime prefetch (`unstable_instant`'s
    // `prefetch: "runtime"`) for the request, instead of serving the static
    // shell: the request's cookies render, and `connection()` leaves a hole.
    describe("runtime prefetch", () => {
      const runtimeRoute = () =>
        createRoute({
          layouts: [{ default: () => null, unstable_instant: { prefetch: "runtime" } }],
          pattern: "/posts",
          routeSegments: ["posts"],
        });

      it("renders the request's cookies and leaves io() a hole", async () => {
        const seenCookies: (string | undefined)[] = [];
        const request = new Request("https://example.test/posts", {
          headers: { cookie: "theme=dark" },
        });
        const { options, isrSetFallbackShell } = createStaticShellOptions({
          async buildPageElement() {
            seenCookies.push((await cookies()).get("theme")?.value);
            void io();
            return React.createElement("main", null, "page");
          },
          request,
          route: runtimeRoute(),
        });
        const requestContext = createRequestContext({
          headersContext: headersContextFromRequest(request),
        });

        const response = await runWithRequestContext(requestContext, () =>
          dispatchAppPage(options),
        );
        expect(seenCookies).toEqual(["dark"]);
        expect(response.headers.get("x-vinext-static-shell")).toBe("partial");
        expect(response.headers.get("cache-control")).toBe("no-store, must-revalidate");
        // It holds the request's data, so it's never stored.
        expect(isrSetFallbackShell).not.toHaveBeenCalled();
      });
      it("renders the request's search params and a fallback shell's params", async () => {
        const seen: { params: unknown; query: string }[] = [];
        const { options, isrSetFallbackShell } = createStaticShellOptions({
          async buildPageElement(_route, params, _opts, searchParams) {
            seen.push({ params, query: searchParams.toString() });
            return React.createElement("main", null, "page");
          },
          params: { lang: "en" },
          pprFallbackShell: { fallbackParamNames: ["lang"], routePattern: "/posts" },
          route: runtimeRoute(),
          searchParams: new URLSearchParams("q=1"),
        });

        const response = await runWithRequestContext(createRequestContext(), () =>
          dispatchAppPage(options),
        );
        expect(seen).toEqual([{ params: { lang: "en" }, query: "q=1" }]);
        expect(response.headers.get("x-vinext-static-shell")).toBe("complete");
        expect(isrSetFallbackShell).not.toHaveBeenCalled();
      });

      it.each(["page", "layout", "config layout"] as const)(
        "prefetches at runtime for a parallel slot's %s config",
        async (moduleKind) => {
          const seenQueries: string[] = [];
          const panelModule = { default: () => null, unstable_instant: { prefetch: "runtime" } };
          const page = { default: () => null };
          const panelSlot =
            moduleKind === "page"
              ? { page: panelModule }
              : moduleKind === "layout"
                ? { layout: panelModule, page }
                : { configLayouts: [panelModule], page };
          const { options } = createStaticShellOptions({
            async buildPageElement(_route, _params, _opts, searchParams) {
              seenQueries.push(searchParams.toString());
              return React.createElement("main", null, "page");
            },
            route: createRoute({
              pattern: "/posts",
              routeSegments: ["posts"],
              slots: {
                panel: panelSlot,
              },
            }),
            searchParams: new URLSearchParams("q=1"),
          });

          const response = await runWithRequestContext(createRequestContext(), () =>
            dispatchAppPage(options),
          );
          expect(seenQueries).toEqual(["q=1"]);
          expect(response.headers.get("x-vinext-static-shell")).toBe("complete");
        },
      );

      it("answers a draft mode prefetch with the page's payload", async () => {
        const { options, isrSetFallbackShell } = createStaticShellOptions({
          request: new Request("https://example.test/posts", {
            headers: { cookie: "__prerender_bypass=draft-secret" },
          }),
          route: runtimeRoute(),
        });
        const withRequest = vi.fn(options.withRequest!);

        const response = await runWithRequestContext(createRequestContext(), () =>
          dispatchAppPage({ ...options, withRequest }),
        );
        expect(response.headers.get("x-vinext-static-shell")).toBe("runtime");
        expect(isrSetFallbackShell).not.toHaveBeenCalled();
        // Rebuilt, so what closes over the render mode renders the payload.
        expect(withRequest).toHaveBeenCalledWith({ renderMode: APP_RSC_RENDER_MODE_NAVIGATION });
      });
    });

    // Like Next.js's static prefetch, the shell never renders search params
    // (`makeHangingSearchParams`), so every query string of the page shares it.
    it("serves an href with a query string the page's shared shell", async () => {
      const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () => {
        const searchParams = makeThenableParams({}, undefined, { isSearchParams: true });
        // Like Next.js's prerender, the shell leaves the read to a hole.
        try {
          Reflect.get(searchParams, "q");
        } catch {}
        return React.createElement("main", null, "page");
      });
      const { options, stored } = createStaticShellOptions({
        buildPageElement,
        request: new Request("https://example.test/posts?q=1"),
        searchParams: new URLSearchParams("q=1"),
      });
      options.renderedPathAndSearch = "/posts?q=1";

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      expect(response.headers.get("x-vinext-static-shell")).toBe("partial");
      // Each request gets its own URL, and the shell its reads of params alone.
      expect(response.headers.get("x-vinext-rendered-path-and-search")).toBe(
        encodeURIComponent("/posts?q=1"),
      );
      expect(response.headers.get("x-vinext-vary-params")).toBe("[]");
      expect([...stored.keys()]).toEqual([appIsrStaticShellRscKey("/posts")]);
      expect(Object.keys(stored.values().next().value?.headers ?? {})).not.toContain(
        "x-vinext-rendered-path-and-search",
      );

      const bare = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({
          ...options,
          renderedPathAndSearch: "/posts",
          request: new Request("https://example.test/posts"),
          searchParams: new URLSearchParams(),
        }),
      );
      expect(bare.headers.get("x-vinext-static-shell")).toBe("partial");
      expect(bare.headers.get("x-vinext-rendered-path-and-search")).toBe(
        encodeURIComponent("/posts"),
      );
      expect(buildPageElement).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["an interception", { interceptionContext: "/feed" }],
      ["a development server", { isProduction: false }],
    ] satisfies [string, CreateDispatchOptionsOverrides][])(
      "answers a prefetch with %s with the loading shell",
      async (_name, overrides) => {
        const { options, isrSetFallbackShell } = createStaticShellOptions(overrides);
        const withRequest = vi.fn(options.withRequest!);

        const response = await runWithRequestContext(createRequestContext(), () =>
          dispatchAppPage({ ...options, withRequest }),
        );
        expect(response.headers.get("x-vinext-static-shell")).toBeNull();
        expect(isrSetFallbackShell).not.toHaveBeenCalled();
        // Rebuilt, so what closes over the render mode renders the loading shell.
        expect(withRequest).toHaveBeenCalledWith({
          renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
        });
      },
    );

    // Next.js's Partial Prefetching (vercel/next.js#94448, #94510): a link's
    // automatic prefetch gets the App Shell, `prefetch={true}` the page's
    // cached content rendered for the request, and `prefetch="navigation"`
    // what follows `navigation()` too.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/request/cache-stages.ts
    describe("Partial Prefetching", () => {
      beforeEach(() => {
        vi.stubEnv("__NEXT_CACHE_COMPONENTS", "true");
      });
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      const stagedPage = (seen: string[]) => async () => {
        void prefetch().then(() => seen.push("prefetch"));
        void navigation().then(() => seen.push("navigation"));
        return React.createElement("main", null, "page");
      };

      it("stores and serves an App Shell without what follows prefetch() and navigation()", async () => {
        const seen: string[] = [];
        const { options, isrSetFallbackShell } = createStaticShellOptions({
          buildPageElement: stagedPage(seen),
          renderMode: APP_RSC_RENDER_MODE_PREFETCH_APP_SHELL,
        });

        const response = await runWithRequestContext(createRequestContext(), () =>
          dispatchAppPage(options),
        );
        expect(response.headers.get("x-vinext-static-shell")).toBe("partial");
        expect(seen).toEqual([]);
        expect(isrSetFallbackShell).toHaveBeenCalledTimes(1);
        expect(isrSetFallbackShell.mock.calls[0]?.[0]).toContain("app-app-shell");
      });

      // Ported from Next.js: test/e2e/app-dir/segment-cache/app-shell-root-params
      // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache/app-shell-root-params/app-shell-root-params.test.ts
      // The App Shell leaves every param but the root params to holes, so it
      // answers every path that shares them (vercel/next.js@643e34a). The
      // static shell of a path the build didn't generate is its route's
      // fallback shell: with no generateStaticParams, every param but the root
      // params is a fallback param (Next.js 16.4.6 build/static-paths/app.ts:
      // 1212-1230, served through build/templates/app-page-runtime.ts:747-760).
      it.each([
        [APP_RSC_RENDER_MODE_PREFETCH_APP_SHELL, ["region", "id"]],
        [APP_RSC_RENDER_MODE_PREFETCH_STATIC_SHELL, ["region", "id"]],
      ] as const)(
        "leaves the params of the %s render below its root params",
        async (renderMode, holes) => {
          const fallbackParamNames: string[][] = [];
          const { options } = createStaticShellOptions({
            async buildPageElement() {
              fallbackParamNames.push([...(getPprFallbackShellState()?.fallbackParamNames ?? [])]);
              return React.createElement("main", null, "page");
            },
            cleanPathname: "/en/uk/posts/1",
            params: { id: "1", lang: "en", region: "uk" },
            renderMode,
            request: new Request("https://example.test/en/uk/posts/1"),
            rootParams: { lang: "en" },
            route: createRoute({
              isDynamic: true,
              params: ["lang", "region", "id"],
              pattern: "/:lang/:region/posts/:id",
              routeSegments: ["[lang]", "[region]", "posts", "[id]"],
            }),
          });

          await runWithRequestContext(createRequestContext(), () => dispatchAppPage(options));
          expect(fallbackParamNames).toEqual([holes]);
        },
      );

      // Ported from Next.js: test/e2e/app-dir/segment-cache/static-shell-vary-params-regression
      // A path the build generated answers the shell prefetch with its own
      // render, so its page content is there and its vary params key it.
      it("renders a generated path's App Shell with its params", async () => {
        const fallbackParamNames: string[][] = [];
        const { options } = createStaticShellOptions({
          async buildPageElement() {
            fallbackParamNames.push([...(getPprFallbackShellState()?.fallbackParamNames ?? [])]);
            return React.createElement("main", null, "page");
          },
          cleanPathname: "/en/uk/posts/1",
          params: { id: "1", lang: "en", region: "uk" },
          renderedConcreteUrlPaths: new Set(["/en/uk/posts/1"]),
          renderMode: APP_RSC_RENDER_MODE_PREFETCH_APP_SHELL,
          request: new Request("https://example.test/en/uk/posts/1"),
          rootParams: { lang: "en" },
          route: createRoute({
            isDynamic: true,
            params: ["lang", "region", "id"],
            pattern: "/:lang/:region/posts/:id",
            routeSegments: ["[lang]", "[region]", "posts", "[id]"],
          }),
        });

        await runWithRequestContext(createRequestContext(), () => dispatchAppPage(options));
        expect(fallbackParamNames).toEqual([[]]);
      });

      // Like Next.js's `needsRuntimeRequest`: a hole for request data means a
      // runtime App Shell request returns more, and a `connection()` hole
      // doesn't, since only the navigation fills it.
      // Ref: test/e2e/app-dir/segment-cache/prefetch-static-shell
      it.each([
        ["request data", "`cookies()`", "1"],
        ["connection()", "`connection()`", null],
      ] as const)(
        "reports whether an App Shell's %s hole needs a runtime request",
        async (_name, expression, expected) => {
          const { options, stored } = createStaticShellOptions({
            async buildPageElement() {
              void (expression === "`cookies()`"
                ? createPprFallbackShellRequestDataSuspensePromise(expression)
                : createPprFallbackShellSuspensePromise(expression));
              return React.createElement("main", null, "page");
            },
            renderMode: APP_RSC_RENDER_MODE_PREFETCH_APP_SHELL,
          });

          const response = await runWithRequestContext(createRequestContext(), () =>
            dispatchAppPage(options),
          );
          expect(response.headers.get("x-vinext-static-shell")).toBe("partial");
          expect(response.headers.get("x-vinext-needs-runtime-request")).toBe(expected);
          // The stored shell replays it.
          const replayed = await runWithRequestContext(createRequestContext(), () =>
            dispatchAppPage(options),
          );
          expect(replayed.headers.get("x-vinext-needs-runtime-request")).toBe(expected);
          expect(stored.size).toBe(1);
        },
      );

      // Next.js's static App Shell attempt falls back to a runtime shell
      // request (`Next-Router-Prefetch: 3`), which renders the request's data.
      it("renders an App Shell asked for at runtime for the request", async () => {
        const seen: string[] = [];
        const request = new Request("https://example.test/posts", {
          headers: { cookie: "theme=dark", "next-router-prefetch": "3" },
        });
        const { options, isrSetFallbackShell } = createStaticShellOptions({
          async buildPageElement() {
            seen.push(`theme ${(await cookies()).get("theme")?.value}`);
            return stagedPage(seen)();
          },
          renderMode: APP_RSC_RENDER_MODE_PREFETCH_APP_SHELL,
          request,
        });
        const requestContext = createRequestContext({
          headersContext: headersContextFromRequest(request),
        });

        const response = await runWithRequestContext(requestContext, () =>
          dispatchAppPage(options),
        );
        expect(response.headers.get("x-vinext-static-shell")).toBe("partial");
        expect(response.headers.get("x-vinext-needs-runtime-request")).toBeNull();
        // Its App Shell stops before prefetch() and navigation().
        expect(seen).toEqual(["theme dark"]);
        // It holds the request's data, so it's never stored.
        expect(isrSetFallbackShell).not.toHaveBeenCalled();
      });

      it("keeps both in the static shell", async () => {
        const seen: string[] = [];
        const { options, isrSetFallbackShell } = createStaticShellOptions({
          buildPageElement: stagedPage(seen),
        });

        const response = await runWithRequestContext(createRequestContext(), () =>
          dispatchAppPage(options),
        );
        expect(response.headers.get("x-vinext-static-shell")).toBe("complete");
        expect(seen.sort()).toEqual(["navigation", "prefetch"]);
        expect(isrSetFallbackShell.mock.calls[0]?.[0]).toContain("app-static-shell");
      });

      it("renders a prefetch for the request, without what follows navigation()", async () => {
        const seen: string[] = [];
        const request = new Request("https://example.test/posts", {
          headers: { cookie: "theme=dark" },
        });
        const { options, isrSetFallbackShell } = createStaticShellOptions({
          async buildPageElement() {
            seen.push(`theme ${(await cookies()).get("theme")?.value}`);
            return stagedPage(seen)();
          },
          renderMode: APP_RSC_RENDER_MODE_PREFETCH_PARTIAL,
          request,
        });
        const requestContext = createRequestContext({
          headersContext: headersContextFromRequest(request),
        });

        const response = await runWithRequestContext(requestContext, () =>
          dispatchAppPage(options),
        );
        expect(response.headers.get("x-vinext-static-shell")).toBe("partial");
        expect(seen).toEqual(["theme dark", "prefetch"]);
        // It holds the request's data, so it's never stored.
        expect(isrSetFallbackShell).not.toHaveBeenCalled();
      });

      it("renders a navigation-stage prefetch through navigation()", async () => {
        const seen: string[] = [];
        const { options, isrSetFallbackShell } = createStaticShellOptions({
          buildPageElement: stagedPage(seen),
          renderMode: APP_RSC_RENDER_MODE_PREFETCH_PARTIAL_NAVIGATION,
        });

        const response = await runWithRequestContext(createRequestContext(), () =>
          dispatchAppPage(options),
        );
        expect(response.headers.get("x-vinext-static-shell")).toBe("complete");
        expect(seen.sort()).toEqual(["navigation", "prefetch"]);
        expect(isrSetFallbackShell).not.toHaveBeenCalled();
      });

      // Next.js's speculative static attempt (segment-cache/scheduler.ts:
      // 2300-2334): a prefetch past the App Shell sent as a static request
      // (`Next-Router-Prefetch: 1`) gets the static prefetch of its stage.
      it("answers a static attempt at the prefetch stage with its stored static prefetch", async () => {
        const seen: string[] = [];
        const request = new Request("https://example.test/posts", {
          headers: { "next-router-prefetch": "1", "next-router-segment-prefetch": "1" },
        });
        const { options, isrSetFallbackShell, stored } = createStaticShellOptions({
          buildPageElement: stagedPage(seen),
          renderMode: APP_RSC_RENDER_MODE_PREFETCH_PARTIAL,
          request,
        });

        const response = await runWithRequestContext(createRequestContext(), () =>
          dispatchAppPage(options),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("x-vinext-static-shell")).not.toBeNull();
        expect(response.headers.get("x-vinext-needs-runtime-request")).toBeNull();
        // It stops before navigation(), and is stored for the next attempt.
        expect(seen).toEqual(["prefetch"]);
        expect(isrSetFallbackShell.mock.calls[0]?.[0]).toContain("app-prefetch-shell");
        expect(stored.size).toBe(1);
      });

      // Like Next.js's `needsRuntimeRequest` (dynamic-rendering-utils.ts:
      // 401-477): session data counts at every stage, URL data only past the
      // App Shell.
      it.each([
        [
          "session data at the prefetch stage",
          APP_RSC_RENDER_MODE_PREFETCH_PARTIAL,
          "session",
          "1",
        ],
        ["URL data at the prefetch stage", APP_RSC_RENDER_MODE_PREFETCH_PARTIAL, "url", "1"],
        ["URL data in the App Shell", APP_RSC_RENDER_MODE_PREFETCH_APP_SHELL, "url", null],
      ] as const)(
        "reports whether a static response with %s needs a runtime request",
        async (_name, renderMode, kind, expected) => {
          const request = new Request("https://example.test/posts", {
            headers: { "next-router-prefetch": "1", "next-router-segment-prefetch": "1" },
          });
          const { options } = createStaticShellOptions({
            async buildPageElement() {
              if (kind === "session") {
                void createPprFallbackShellRequestDataSuspensePromise("`cookies()`");
              } else {
                getPprFallbackShellState()!.hasUrlDataAccess = true;
                void createPprFallbackShellSuspensePromise("`searchParams`");
              }
              return React.createElement("main", null, "page");
            },
            renderMode,
            request,
          });

          const response = await runWithRequestContext(createRequestContext(), () =>
            dispatchAppPage(options),
          );
          expect(response.headers.get("x-vinext-needs-runtime-request")).toBe(expected);
        },
      );
    });
  });

  it("seeds a PPR fallback shell's final render with what its warmup collected", async () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");
    const caches: { collector: unknown; seed: unknown }[] = [];
    const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () => {
      caches.push({ collector: _getResumeDataCacheCollector(), seed: _getResumeDataCacheSeed() });
      return React.createElement("main", null, "page");
    });
    const { options } = createDispatchOptions({
      buildPageElement,
      pprFallbackShell: {
        fallbackParamNames: ["slug"],
        routePattern: "/posts/[slug]",
      },
      pprRuntime: appPagePprRuntime,
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage(options),
    );

    expect(response.status).toBe(200);
    expect(caches).toHaveLength(2);
    expect(caches[0]!.seed).toBeNull();
    expect(caches[1]!.seed).not.toBeNull();
    expect(caches[1]!.seed).toBe(caches[0]!.collector);
  });

  afterEach(() => {
    consumeDynamicUsage();
    consumeRenderRequestApiUsage();
    // Tests that run outside a request share the fallback state, whose dynamic
    // latch is otherwise only reset by a new headers context.
    setHeadersContext(headersContextFromRequest(new Request("https://example.test/")));
    setHeadersContext(null);
    vi.unstubAllEnvs();
  });

  it("serves cached production HTML instead of revalidating params or rendering", async () => {
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("cache hit should not render the page");
      },
      async generateStaticParams() {
        throw new Error("cache hit should not validate static params");
      },
      isProduction: true,
      isrGet: vi.fn(async () => buildISRCacheEntry(buildCachedAppPageValue("<html>cached</html>"))),
      revalidateSeconds: 60,
      route: createRoute({ isDynamic: true, params: ["slug"] }),
    });

    const response = await dispatchAppPage(options);

    expect(response.status).toBe(200);
    expect(response.headers.get("x-vinext-cache")).toBe("HIT");
    await expect(response.text()).resolves.toBe("<html>cached</html>");
  });

  it("sends the request's navigation params and path on a cached RSC hit", async () => {
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("cache hit should not render the page");
      },
      cleanPathname: "/posts/first",
      isProduction: true,
      isRscRequest: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("", new TextEncoder().encode("flight").buffer)),
      ),
      hasGenerateStaticParams: true,
      params: { slug: "first" },
      revalidateSeconds: 60,
      route: createRoute({
        isDynamic: true,
        params: ["slug"],
        // An active slot's params are part of what a fresh render sends.
        slots: {
          "sidebar@app/posts/@sidebar": {
            page: { default: "sidebar-page" },
            slotParamNames: ["section"],
            slotPatternParts: [":section", ":slug"],
          },
        },
      }),
    });
    options.renderedPathAndSearch = "/posts/first";

    const response = await dispatchAppPage(options);

    expect(response.headers.get("x-vinext-cache")).toBe("HIT");
    expect(response.headers.get("x-vinext-params")).toBe(
      encodeURIComponent(JSON.stringify({ slug: "first", section: "posts" })),
    );
    expect(response.headers.get("x-vinext-rendered-path-and-search")).toBe(
      encodeURIComponent("/posts/first"),
    );
  });

  it("hydrates an intercepting source route before resolving a cached RSC hit's params", async () => {
    // The source route's slots are lazy until ensureRouteLoaded runs.
    const sidebarSlot: {
      page?: { default?: unknown } | null;
      slotParamNames: readonly string[];
      slotPatternParts: readonly string[];
    } = { slotParamNames: ["catchAll"], slotPatternParts: [":catchAll+"] };
    const sourceRoute = createRoute({
      params: [],
      pattern: "/feed",
      routeSegments: ["feed"],
      slots: {
        "modal@app/feed/@modal": {
          page: { default: "modal-page" },
          slotParamNames: ["id"],
          slotPatternParts: ["photos", ":id"],
        },
        "sidebar@app/feed/@sidebar": sidebarSlot,
      },
    });
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("cache hit should not render the page");
      },
      cleanPathname: "/photos/123",
      async ensureRouteLoaded(loadedRoute) {
        if (loadedRoute === sourceRoute) sidebarSlot.page = { default: "sidebar-page" };
      },
      hasGenerateStaticParams: true,
      isProduction: true,
      isRscRequest: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("", new TextEncoder().encode("flight").buffer)),
      ),
      params: { id: "123" },
      revalidateSeconds: 60,
      route: createRoute({ isDynamic: true, params: ["id"], pattern: "/photos/[id]" }),
    });

    const response = await dispatchAppPage({
      ...options,
      findIntercept() {
        return {
          interceptBranchSegments: ["(.)photos", "[id]"],
          interceptionGraphId: "graph-interception:/feed->/photos/:id",
          matchedParams: { id: "123" },
          page: { default: "modal-page" },
          slotKey: "modal@app/feed/@modal",
          sourceRouteIndex: 1,
        };
      },
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1 ? sourceRoute : undefined;
      },
    });

    expect(response.headers.get("x-vinext-cache")).toBe("HIT");
    expect(response.headers.get("x-vinext-params")).toBe(
      encodeURIComponent(JSON.stringify({ id: "123", catchAll: ["photos", "123"] })),
    );
  });

  it("validates generated params before hydrating a route for cached RSC hit params", async () => {
    const ensureRouteLoaded = vi.fn(async () => {
      throw new Error("route modules should not load for a generated-param miss");
    });
    const renderHttpAccessFallbackPage = vi.fn(
      async () => new Response("not found", { status: 404 }),
    );
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("unknown static params should not render the page");
      },
      ensureRouteLoaded,
      async generateStaticParams() {
        return [{ slug: "known" }];
      },
      isProduction: true,
      isRscRequest: true,
      isrGet: vi.fn(async () => null),
      revalidateSeconds: 60,
      route: createRoute({ isDynamic: true, params: ["slug"] }),
    });
    options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

    const response = await dispatchAppPage({ ...options, dynamicParamsConfig: false });

    expect(response.status).toBe(404);
    expect(ensureRouteLoaded).not.toHaveBeenCalled();
  });

  // Ported from Next.js (vercel/next.js#98964, cloudflare/vinext#3425): a
  // closed route's admission comes from the current build, not the cache.
  it("404s a closed path this build didn't generate despite a stored entry for it", async () => {
    const isrGet = vi.fn(async () =>
      buildISRCacheEntry(buildCachedAppPageValue("<html>removed by this build</html>")),
    );
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("an unlisted closed path never renders");
      },
      cleanPathname: "/posts/removed",
      async generateStaticParams() {
        return [{ slug: "known" }];
      },
      isProduction: true,
      isrGet,
      params: { slug: "removed" },
      renderedConcreteUrlPaths: new Set(["/posts/known"]),
      revalidateSeconds: 60,
      route: createRoute({ isDynamic: true, params: ["slug"] }),
    });
    options.renderHttpAccessFallbackPage = vi.fn(
      async () => new Response("not found", { status: 404 }),
    );

    const response = await dispatchAppPage({ ...options, dynamicParamsConfig: false });

    expect(response.status).toBe(404);
    expect(isrGet).not.toHaveBeenCalledWith("html:/posts/removed");
  });

  it("serves a closed path this build generated from its stored entry", async () => {
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("cache hit should not render the page");
      },
      cleanPathname: "/posts/known",
      async generateStaticParams() {
        throw new Error("the build's paths admit a generated path");
      },
      isProduction: true,
      isrGet: vi.fn(async () => buildISRCacheEntry(buildCachedAppPageValue("<html>known</html>"))),
      params: { slug: "known" },
      renderedConcreteUrlPaths: new Set(["/posts/known"]),
      revalidateSeconds: 60,
      route: createRoute({ isDynamic: true, params: ["slug"] }),
    });

    const response = await dispatchAppPage({ ...options, dynamicParamsConfig: false });

    expect(response.headers.get("x-vinext-cache")).toBe("HIT");
    await expect(response.text()).resolves.toBe("<html>known</html>");
  });

  it("renders a closed path this build generated once its entry is gone", async () => {
    const { options } = createDispatchOptions({
      async buildPageElement() {
        return React.createElement("p", null, "regenerated");
      },
      cleanPathname: "/posts/known",
      async generateStaticParams() {
        return [{ slug: "known" }];
      },
      isProduction: true,
      isrGet: vi.fn(async () => null),
      params: { slug: "known" },
      renderedConcreteUrlPaths: new Set(["/posts/known"]),
      revalidateSeconds: 60,
      route: createRoute({ isDynamic: true, params: ["slug"] }),
    });

    const response = await dispatchAppPage({ ...options, dynamicParamsConfig: false });

    expect(response.status).toBe(200);
  });

  // Ported from Next.js (vercel/next.js#99370): Draft Mode renders a path
  // `dynamicParams = false` would reject for an ordinary request.
  it("renders an ungenerated closed param in Draft Mode (#3547)", async () => {
    const { options } = createDispatchOptions({
      async buildPageElement() {
        return React.createElement("p", null, "draft");
      },
      async generateStaticParams() {
        return [{ slug: "known" }];
      },
      isProduction: true,
      isRscRequest: true,
      isrGet: vi.fn(async () => null),
      request: new Request("http://localhost/posts/unknown", {
        headers: { cookie: "__prerender_bypass=draft-secret" },
      }),
      revalidateSeconds: 60,
      route: createRoute({ isDynamic: true, params: ["slug"] }),
    });

    const response = await dispatchAppPage({ ...options, dynamicParamsConfig: false });

    expect(response.status).toBe(200);
  });

  it("gives a route's generators their parent params as root params", async () => {
    // The request's root params never reach a generator. With no parent
    // generator, reading `lang` throws as in Next.js's generate-static-params
    // work unit (server/request/root-params.ts).
    let rootParamError: unknown;
    const { options } = createDispatchOptions({
      async buildPageElement() {
        return "page";
      },
      async generateStaticParams() {
        try {
          await getRootParam("lang");
        } catch (error) {
          rootParamError = error;
        }
        return [{ lang: "fr" }];
      },
      params: { lang: "fr" },
      renderToReadableStream(element) {
        return createStream([typeof element === "string" ? element : "unexpected-element"]);
      },
      rootParams: { lang: "fr" },
      route: createRoute({
        isDynamic: true,
        params: ["lang"],
        pattern: "/[lang]",
        rootParamNames: ["lang"],
        routeSegments: ["[lang]"],
      }),
    });
    const response = await runWithRequestContext(
      createRequestContext({ rootParams: { lang: "fr" } }),
      () => dispatchAppPage({ ...options, dynamicParamsConfig: false }),
    );

    expect(response.status).toBe(200);
    expect(String(rootParamError)).toContain(
      "Route /[lang] used `import('next/root-params').lang()` inside `generateStaticParams`, but the `lang` parameter was not provided by a parent `generateStaticParams`.",
    );
  });

  it.each([
    { firstFetchCache: "force-cache", expected: "force-cache" },
    { firstFetchCache: undefined, expected: null },
  ] as const)(
    "reruns a skipped generator with the fetchCache of its place in the chain ($expected)",
    async ({ firstFetchCache, expected }) => {
      const lastMode = () => vi.mocked(setCurrentFetchCacheMode).mock.calls.at(-1)?.[0];
      const modes: unknown[] = [];
      await runWithRequestContext(createRequestContext(), () =>
        validateAppPageRouteDynamicParams({
          dynamicParamsConfig: false,
          hasGenerateStaticParams: true,
          generateStaticParams: [
            {
              chained: true,
              ...(firstFetchCache ? { fetchCache: firstFetchCache } : {}),
              generateStaticParams: async () => [{ a: "x" }, { a: "y" }],
              parentParamNames: [],
            },
            {
              chained: true,
              // Rewriting a parent param makes the check rerun every parent.
              async generateStaticParams({ params }) {
                modes.push([params.a, lastMode()]);
                return [{ a: params.a === "x" ? "z" : params.a, b: "1" }];
              },
              parentParamNames: [],
            },
            {
              chained: true,
              fetchCache: "force-no-store",
              generateStaticParams: async () => [{ c: "1" }],
              parentParamNames: [],
            },
          ],
          isDynamicRoute: true,
          isProduction: false,
          params: { a: "x", b: "1", c: "1" },
          pathname: "/x/1/1",
          routePattern: "/:a/:b/:c",
        }),
      );

      expect(modes).toEqual([
        ["x", expected],
        ["y", expected],
      ]);
    },
  );

  it("keeps a rejected param's generator cacheForRequest values out of its 404", async () => {
    const readRequestData = vi.fn(() => ({}));
    const cachedRequestData = cacheForRequest(readRequestData);
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("unknown static params should not render the page");
      },
      async generateStaticParams() {
        cachedRequestData();
        return [{ slug: "known" }];
      },
      isProduction: true,
      route: createRoute({ isDynamic: true, params: ["slug"] }),
    });
    options.renderHttpAccessFallbackPage = vi.fn(async () => {
      cachedRequestData();
      return new Response("not found", { status: 404 });
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({ ...options, dynamicParamsConfig: false }),
    );

    expect(response.status).toBe(404);
    // Next.js runs generateStaticParams apart from the request, so the 404
    // computes its own value.
    expect(readRequestData).toHaveBeenCalledTimes(2);
  });

  it("keeps a rejected param's generator fetches out of its 404's request memoization", async () => {
    let hits = 0;
    const server = createServer((_request, response) => {
      hits += 1;
      response.end(String(hits));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/slugs`;
    try {
      const { options } = createDispatchOptions({
        async buildPageElement() {
          throw new Error("unknown static params should not render the page");
        },
        async generateStaticParams() {
          await (await fetch(url, { cache: "no-store" })).text();
          return [{ slug: "known" }];
        },
        isProduction: true,
        route: createRoute({ isDynamic: true, params: ["slug"] }),
      });
      let notFoundData = "";
      options.renderHttpAccessFallbackPage = vi.fn(async () => {
        notFoundData = await (await fetch(url, { cache: "no-store" })).text();
        return new Response("not found", { status: 404 });
      });

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({ ...options, dynamicParamsConfig: false }),
      );

      expect(response.status).toBe(404);
      // The 404 fetches anew rather than reading the generator's response.
      expect(notFoundData).toBe("2");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("renders an unlisted param in draft mode, also when middleware enabled it", async () => {
    for (const [draft, dynamicConfig] of [
      ["cookie", undefined],
      ["middleware", undefined],
      ["middleware", "force-static"],
    ] as const) {
      const renderHttpAccessFallbackPage = vi.fn(
        async () => new Response("not found", { status: 404 }),
      );
      const isrGet = vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("<html>cached</html>")),
      );
      const { options } = createDispatchOptions({
        dynamicConfig,
        async generateStaticParams() {
          return [{ slug: "known" }];
        },
        isProduction: true,
        isrGet,
        request: new Request("https://example.com/posts/unknown", {
          headers: draft === "cookie" ? { cookie: "__prerender_bypass=draft-secret" } : {},
        }),
        revalidateSeconds: 60,
        route: createRoute({ isDynamic: true, params: ["slug"] }),
      });
      options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;
      if (draft === "middleware") {
        setHeadersContext({ cookies: new Map(), draftModeEnabled: true, headers: new Headers() });
      }

      const response = await dispatchAppPage({ ...options, dynamicParamsConfig: false });

      // Draft mode bypasses the cache and renders the param on demand.
      expect(response.status).toBe(200);
      expect(await response.text()).not.toBe("<html>cached</html>");
      expect(isrGet).not.toHaveBeenCalled();
      expect(renderHttpAccessFallbackPage).not.toHaveBeenCalled();
      setHeadersContext(null);
    }
  });

  it("bounds a redirect from a generated-param miss by the route's dynamic stale time (#3745)", async () => {
    // A not-found boundary that calls redirect() answers an RSC request with
    // a streamed redirect, which a prefetch may replay.
    const renderHttpAccessFallbackPage = vi.fn(
      async () =>
        new Response("flight", {
          headers: { [VINEXT_RSC_REDIRECT_HEADER]: "/login" },
        }),
    );
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("unknown static params should not render the page");
      },
      async generateStaticParams() {
        return [{ slug: "known" }];
      },
      // A production `revalidate = 0` route admits every param.
      isProduction: false,
      isRscRequest: true,
      revalidateSeconds: 0,
      route: createRoute({ isDynamic: true, params: ["slug"] }),
    });
    options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

    const response = await dispatchAppPage({
      ...options,
      dynamicParamsConfig: false,
      dynamicStaleTimeSeconds: 45,
    });

    expect(renderHttpAccessFallbackPage).toHaveBeenCalled();
    expect(response.headers.get(VINEXT_RSC_REDIRECT_HEADER)).toBe("/login");
    expect(response.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER)).toBe("45");
  });

  it("treats unproofed cached production HTML as a miss for query-bearing requests", async () => {
    const isrGet = vi.fn(async () =>
      buildISRCacheEntry(buildCachedAppPageValue("<html>cached empty query</html>")),
    );
    const { options } = createDispatchOptions({
      isProduction: true,
      isrGet,
      loadSsrHandler: async () => ({
        async handleSsr() {
          return new ReadableStream<Uint8Array>({
            start(controller) {
              markDynamicUsage();
              markRenderRequestApiUsage("searchParams");
              controller.enqueue(new TextEncoder().encode("<html>page</html>"));
              controller.close();
            },
          });
        },
      }),
      revalidateSeconds: 60,
      searchParams: new URLSearchParams("search=hello"),
    });

    const response = await dispatchAppPage(options);

    expect(isrGet).toHaveBeenCalled();
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    await expect(response.text()).resolves.toBe("<html>page</html>");
  });

  it("renders query-bearing HTML as a cache candidate and stores it when searchParams is unread", async () => {
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
    const ssrOptions: { isCacheCandidate?: boolean }[] = [];
    const waitUntilPromises: Promise<unknown>[] = [];
    const executionContext = {
      waitUntil(promise) {
        waitUntilPromises.push(promise);
      },
    } satisfies ExecutionContextLike;
    const { options } = createDispatchOptions({
      isProduction: true,
      isrSet,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, handleSsrOptions) {
          ssrOptions.push({ isCacheCandidate: handleSsrOptions?.isCacheCandidate });
          return createStream(["<html>page</html>"]);
        },
      }),
      revalidateSeconds: 60,
      searchParams: new URLSearchParams("utm_source=google"),
    });

    const response = await runWithExecutionContext(executionContext, () =>
      dispatchAppPage(options),
    );

    // SSR keeps the query out of the output unless the render turns dynamic,
    // so a candidate miss reports MISS with or without a query.
    expect(ssrOptions).toEqual([{ isCacheCandidate: true }]);
    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    // The stored MISS is sent with its entry's policy, as Next.js 16.4.6
    // buffers an SSG page's MISS (build/templates/app-page-runtime.ts:
    // 2089-2109); App Router's cache key leaves the query out.
    expect(response.headers.get("cache-control")).toBe("s-maxage=60, stale-while-revalidate");
    await expect(response.text()).resolves.toBe("<html>page</html>");
    await Promise.all(waitUntilPromises.splice(0));
    expect(isrSet).toHaveBeenCalledTimes(1);
    const [cacheKey, cacheValue, cachePolicy] = isrSet.mock.calls[0]!;
    expect(cacheKey).toBe("html:/posts/hello");
    expect(cacheValue).toMatchObject({
      kind: "APP_PAGE",
      renderObservation: {
        requestApis: expect.arrayContaining([{ kind: "searchParams", status: "notObserved" }]),
      },
    });
    expect(cachePolicy.cacheControl.revalidate).toBe(60);
    expect(cachePolicy.tags).toEqual(expect.arrayContaining(["_N_T_/posts/hello"]));
    expect(cachePolicy.cacheControl.expire).toBeUndefined();
  });

  it("renders draft-mode and dev HTML outside cache-candidate mode", async () => {
    for (const overrides of [
      {
        isProduction: true,
        request: new Request("https://example.com/posts/hello?q=1", {
          headers: { cookie: "__prerender_bypass=draft-secret" },
        }),
      },
      { isProduction: false },
    ]) {
      const ssrOptions: { isCacheCandidate?: boolean }[] = [];
      const { options } = createDispatchOptions({
        ...overrides,
        loadSsrHandler: async () => ({
          async handleSsr(_rscStream, _navigationContext, _fontData, handleSsrOptions) {
            ssrOptions.push({ isCacheCandidate: handleSsrOptions?.isCacheCandidate });
            return createStream(["<html>page</html>"]);
          },
        }),
        revalidateSeconds: 60,
        searchParams: new URLSearchParams("q=1"),
      });

      const response = await dispatchAppPage(options);
      await response.text();
      expect(ssrOptions).toEqual([{ isCacheCandidate: false }]);
    }
  });

  // The deploy probe must render the way the runtime does, or the manifest it
  // produces would certify a render the runtime never serves.
  it("renders the Workers Cache deploy probe in cache-candidate mode without reading the cache", async () => {
    const isrGet = vi.fn<DispatchOptions["isrGet"]>(async () => null);
    const ssrOptions: { isCacheCandidate?: boolean }[] = [];
    const context: ExecutionContextLike = { waitUntil() {} };
    const state: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 10_000,
      mode: "probe",
    };
    Reflect.set(context, CACHEABILITY_REQUEST_STATE, state);
    const { options } = createDispatchOptions({
      isProduction: true,
      isrGet,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, handleSsrOptions) {
          ssrOptions.push({ isCacheCandidate: handleSsrOptions?.isCacheCandidate });
          return createStream(["<html>page</html>"]);
        },
      }),
      revalidateSeconds: 60,
    });

    const response = await runWithExecutionContext(context, () => dispatchAppPage(options));
    await response.text();

    expect(ssrOptions).toEqual([{ isCacheCandidate: true }]);
    expect(isrGet).not.toHaveBeenCalled();
  });

  // Discovery can list paths of a route Next.js classifies as dynamic, such as
  // one whose only generateStaticParams sits above its last dynamic segment.
  // The probe must report the whole pattern dynamic so it gets no entry.
  it("reports a route that isn't statically generated as pattern-dynamic to the deploy probe", async () => {
    const cases: [Partial<Parameters<typeof createDispatchOptions>[0]>, string | undefined][] = [
      [
        {
          hasAnyGenerateStaticParams: true,
          hasGenerateStaticParams: false,
          route: createRoute({ isDynamic: true, params: ["slug"] }),
        },
        "route is not statically generated",
      ],
      [{ isStaticGenerationEdgeRuntime: true }, "route is not statically generated"],
      [
        {
          hasGenerateStaticParams: true,
          route: createRoute({ isDynamic: true, params: ["slug"] }),
        },
        undefined,
      ],
      [{}, undefined],
    ];
    for (const [overrides, expected] of cases) {
      const context: ExecutionContextLike = { waitUntil() {} };
      const state: RouteCacheabilityState = {
        captureDeadlineAt: Date.now() + 10_000,
        mode: "probe",
      };
      Reflect.set(context, CACHEABILITY_REQUEST_STATE, state);
      const { options } = createDispatchOptions({ isProduction: true, ...overrides });

      const response = await runWithExecutionContext(context, () => dispatchAppPage(options));
      await response.text();

      expect(state.patternDynamicReason).toBe(expected);
    }
  });

  // Next.js serves a path its build never certified per request, so a Workers
  // Cache path its manifest gives no state renders with real values from the
  // start. A certified path, and every path without a manifest, keeps
  // candidate mode.
  it("renders a path its Workers Cache manifest gives no state outside cache-candidate mode", async () => {
    const manifest = parseCacheabilityManifest(
      JSON.stringify({
        buildId: "build-a",
        routes: {
          [cacheabilityManifestRouteKey("app-page", "/posts/[slug]")]: {
            kind: "app-page",
            pattern: "/posts/[slug]",
            state: "runtime-check",
            staticPaths: { html: ["/posts/listed"] },
          },
        },
        version: 1,
      }),
      "build-a",
    );
    const cases: [RouteCacheabilityState["admission"], string, boolean][] = [
      [
        { manifest, policy: "manifest", representation: "html", routePathname: "/posts/hello" },
        "/posts/hello",
        false,
      ],
      [
        { manifest, policy: "manifest", representation: "html", routePathname: "/posts/listed" },
        "/posts/listed",
        true,
      ],
      [
        // A curl-style request maps to html at admission, as it does here.
        {
          manifest,
          policy: "manifest",
          representation: "app-route",
          routePathname: "/posts/listed",
        },
        "/posts/listed",
        true,
      ],
      [
        { policy: "runtime", representation: "html", routePathname: "/posts/hello" },
        "/posts/hello",
        true,
      ],
    ];
    for (const [admission, cleanPathname, expected] of cases) {
      const ssrOptions: { isCacheCandidate?: boolean }[] = [];
      const context: ExecutionContextLike = { waitUntil() {} };
      const state: RouteCacheabilityState = {
        admission,
        captureDeadlineAt: Date.now() + 10_000,
        mode: "admit",
      };
      Reflect.set(context, CACHEABILITY_REQUEST_STATE, state);
      const { options } = createDispatchOptions({
        cleanPathname,
        isProduction: true,
        loadSsrHandler: async () => ({
          async handleSsr(_rscStream, _navigationContext, _fontData, handleSsrOptions) {
            ssrOptions.push({ isCacheCandidate: handleSsrOptions?.isCacheCandidate });
            return createStream(["<html>page</html>"]);
          },
        }),
        revalidateSeconds: 60,
        searchParams: new URLSearchParams("q=1"),
      });

      const response = await runWithExecutionContext(context, () => dispatchAppPage(options));
      await response.text();
      expect(ssrOptions, JSON.stringify(admission)).toEqual([{ isCacheCandidate: expected }]);
    }
  });

  // Next.js buffers a MISS only for a route its prerender manifest lists
  // (`isSSG`). The prerender manifest decides when it was loaded; a Worker
  // deployed without one falls back to its cacheability manifest's
  // `static-candidate` state; with neither, the render keeps its route policy.
  it("classifies a route's static generation from the prerender manifest, then the cacheability manifest", () => {
    const manifest = createPostsCacheabilityManifest();
    const classify = (pathname: string | null, pattern = "/posts/[slug]") => {
      const context: ExecutionContextLike = { waitUntil() {} };
      if (pathname !== null) {
        const state: RouteCacheabilityState = {
          admission: {
            manifest,
            policy: "manifest",
            representation: "html",
            routePathname: pathname,
          },
          captureDeadlineAt: Date.now() + 10_000,
          mode: "admit",
        };
        Reflect.set(context, CACHEABILITY_REQUEST_STATE, state);
      }
      return runWithExecutionContext(context, () => resolveAppPageStaticGeneration(pattern));
    };

    try {
      // No manifest at all.
      expect(classify(null)).toBeUndefined();

      // The cacheability manifest alone.
      expect(classify("/posts/listed")).toBe("static");
      expect(classify("/posts/hello")).toBe("dynamic");

      // The prerender manifest, which outranks it, by route pattern.
      setPrerenderedAppRoutePatterns(["/about"]);
      expect(classify("/posts/listed")).toBe("dynamic");
      expect(classify(null, "/about")).toBe("static");
      expect(classify(null)).toBe("dynamic");
      setPrerenderedAppRoutePatterns(["/posts/[slug]"]);
      expect(classify("/posts/hello")).toBe("static");
    } finally {
      setPrerenderedAppRoutePatterns(null);
    }
  });

  // A Workers Cache path its manifest gives no state is never stored, so, like
  // Next.js, a navigation to it renders only below the layouts the client
  // already holds. A certified path, and every path without a manifest, keeps
  // its payload whole.
  it("skips mounted layouts for a path its Workers Cache manifest gives no state", async () => {
    const manifest = createPostsCacheabilityManifest();
    // The client holds the root layout and refetches from `posts` down.
    const rootHeldTree = encodeURIComponent(
      JSON.stringify(["", { children: ["posts", {}, null, "refetch"] }]),
    );
    const cases: [RouteCacheabilityState["admission"], string, string[] | null][] = [
      [
        {
          manifest,
          policy: "manifest",
          representation: "rsc-full",
          routePathname: "/posts/hello",
        },
        "/posts/hello",
        HELD_LAYOUTS,
      ],
      [
        {
          manifest,
          policy: "manifest",
          representation: "rsc-full",
          routePathname: "/posts/listed",
        },
        "/posts/listed",
        null,
      ],
      [
        { policy: "runtime", representation: "rsc-full", routePathname: "/posts/hello" },
        "/posts/hello",
        null,
      ],
    ];
    for (const [admission, cleanPathname, expected] of cases) {
      const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () =>
        React.createElement("main", null, "page"),
      );
      const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
      const context: ExecutionContextLike = { waitUntil() {} };
      const state: RouteCacheabilityState = {
        admission,
        captureDeadlineAt: Date.now() + 10_000,
        mode: "admit",
      };
      Reflect.set(context, CACHEABILITY_REQUEST_STATE, state);
      const { options } = createDispatchOptions({
        buildPageElement,
        cleanPathname,
        isProduction: true,
        isRscRequest: true,
        isrSet,
        request: new Request(`https://example.com${cleanPathname}`, {
          headers: { [NEXT_ROUTER_STATE_TREE_HEADER]: rootHeldTree },
        }),
        revalidateSeconds: 60,
        route: routeWithRootLayout(),
      });

      const response = await runWithExecutionContext(context, () => dispatchAppPage(options));
      await response.text();

      const mountedLayouts = buildPageElement.mock.calls[0]?.[4]?.mountedLayouts;
      expect(mountedLayouts ? [...mountedLayouts] : null, JSON.stringify(admission)).toEqual(
        expected,
      );
    }
  });

  // Next.js never stores a path its build didn't certify, so a Workers Cache
  // path its manifest gives no state never reads, serves or regenerates a core
  // ISR entry. A certified path, and every path without a manifest, keeps the
  // core cache.
  it("skips the core ISR cache for a path its Workers Cache manifest gives no state", async () => {
    const manifest = createPostsCacheabilityManifest();
    const cases: [RouteCacheabilityState["admission"], string, boolean][] = [
      [{ manifest, policy: "manifest", routePathname: "/posts/hello" }, "/posts/hello", false],
      [{ manifest, policy: "manifest", routePathname: "/posts/listed" }, "/posts/listed", true],
      [{ policy: "runtime", routePathname: "/posts/hello" }, "/posts/hello", true],
    ];
    for (const [admission, cleanPathname, readsCore] of cases) {
      for (const isRscRequest of [false, true]) {
        const label = JSON.stringify({ admission, isRscRequest });
        const isrGet = vi.fn<DispatchOptions["isrGet"]>(async () =>
          buildISRCacheEntry(
            buildCachedAppPageValue(
              isRscRequest ? "" : "<html>stale</html>",
              new TextEncoder().encode("stale-flight").buffer,
            ),
            true,
          ),
        );
        const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
        const scheduleBackgroundRegeneration = vi.fn();
        const context: ExecutionContextLike = { waitUntil() {} };
        const state: RouteCacheabilityState = {
          admission: admission && {
            ...admission,
            representation: isRscRequest ? "rsc-full" : "html",
          },
          captureDeadlineAt: Date.now() + 10_000,
          mode: "admit",
        };
        Reflect.set(context, CACHEABILITY_REQUEST_STATE, state);
        const { options } = createDispatchOptions({
          cleanPathname,
          isProduction: true,
          isRscRequest,
          isrGet,
          isrSet,
          revalidateSeconds: 60,
          scheduleBackgroundRegeneration,
        });

        const response = await runWithExecutionContext(context, () => dispatchAppPage(options));
        await response.text();

        if (readsCore) {
          expect(response.headers.get("x-vinext-cache"), label).toBe("STALE");
          expect(isrGet, label).toHaveBeenCalled();
          expect(scheduleBackgroundRegeneration, label).toHaveBeenCalledTimes(1);
        } else {
          expect(response.headers.get("x-vinext-cache"), label).not.toBe("STALE");
          expect(isrGet, label).not.toHaveBeenCalled();
          expect(scheduleBackgroundRegeneration, label).not.toHaveBeenCalled();
          expect(isrSet, label).not.toHaveBeenCalled();
        }
      }
    }
  });

  // A core entry another request stored under the query-free key must not
  // reach a path Next.js serves per request: each request renders with its
  // own query, and none stores its render.
  it("renders a path its Workers Cache manifest gives no state with each request's query", async () => {
    const manifest = createPostsCacheabilityManifest();
    const sharedFlight = new TextEncoder().encode("shared-flight").buffer;
    const cache = new Map<string, ISRCacheEntry>([
      [
        "html:/posts/hello",
        buildISRCacheEntry(
          buildCachedAppPageValue(
            "<html>shared</html>",
            sharedFlight,
            undefined,
            buildQueryInvariantRenderObservation(),
          ),
        ),
      ],
      [
        "rsc:/posts/hello",
        buildISRCacheEntry(
          buildCachedAppPageValue(
            "",
            sharedFlight,
            undefined,
            buildQueryInvariantRenderObservation(),
          ),
        ),
      ],
    ]);
    const isrGet = vi.fn<DispatchOptions["isrGet"]>(async (key) => cache.get(key) ?? null);
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async (key, data) => {
      cache.set(key, { isStale: false, value: { lastModified: Date.now(), value: data } });
    });
    for (const isRscRequest of [false, true]) {
      const renders: { isCacheCandidate?: boolean; q: string | null | undefined }[] = [];
      const pageQueries: (string | null)[] = [];
      for (const q of ["1", "2"]) {
        let navigationContext: ReturnType<DispatchOptions["getNavigationContext"]> = null;
        const waitUntilPromises: Promise<unknown>[] = [];
        const context: ExecutionContextLike = {
          waitUntil(promise) {
            waitUntilPromises.push(promise);
          },
        };
        const state: RouteCacheabilityState = {
          admission: {
            manifest,
            policy: "manifest",
            representation: isRscRequest ? "rsc-full" : "html",
            routePathname: "/posts/hello",
          },
          captureDeadlineAt: Date.now() + 10_000,
          mode: "admit",
        };
        Reflect.set(context, CACHEABILITY_REQUEST_STATE, state);
        const { options } = createDispatchOptions({
          async buildPageElement(_route, _params, _opts, searchParams) {
            pageQueries.push(searchParams.get("q"));
            return React.createElement("main", null, "page");
          },
          cleanPathname: "/posts/hello",
          getNavigationContext: () => navigationContext,
          isProduction: true,
          isRscRequest,
          isrGet,
          isrSet,
          loadSsrHandler: async () => ({
            async handleSsr(_rscStream, ssrNavigationContext, _fontData, handleSsrOptions) {
              renders.push({
                isCacheCandidate: handleSsrOptions?.isCacheCandidate,
                q: ssrNavigationContext?.searchParams.get("q"),
              });
              void handleSsrOptions?.sideStream?.cancel().catch(() => {});
              return createStream(["<html>page</html>"]);
            },
          }),
          revalidateSeconds: 60,
          searchParams: new URLSearchParams({ q }),
          setNavigationContext(nextNavigationContext) {
            navigationContext = nextNavigationContext;
          },
        });

        const response = await runWithExecutionContext(context, () => dispatchAppPage(options));
        expect(response.headers.get("x-vinext-cache")).not.toBe("HIT");
        await response.text();
        await Promise.all(waitUntilPromises);
      }

      expect(pageQueries, `isRscRequest: ${isRscRequest}`).toEqual(["1", "2"]);
      expect(renders).toEqual(
        isRscRequest
          ? []
          : [
              { isCacheCandidate: false, q: "1" },
              { isCacheCandidate: false, q: "2" },
            ],
      );
    }
    expect(isrGet).not.toHaveBeenCalled();
    expect(isrSet).not.toHaveBeenCalled();
  });

  it("writes HTML-captured RSC data under the plain key when interception context is absent", async () => {
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
    const waitUntilPromises: Promise<unknown>[] = [];
    const executionContext = {
      waitUntil(promise) {
        waitUntilPromises.push(promise);
      },
    } satisfies ExecutionContextLike;
    const { options } = createDispatchOptions({
      cleanPathname: "/photos/123",
      interceptionContext: null,
      isProduction: true,
      isrRscKey(pathname, mountedSlotsHeader, _renderMode, interceptionContext) {
        return `rsc:${pathname}:${mountedSlotsHeader ?? "none"}:${interceptionContext ?? "none"}`;
      },
      isrSet,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef) {
            captureOptions.capturedRscDataRef.value = Promise.resolve(
              new TextEncoder().encode("direct-flight").buffer,
            );
          }
          void captureOptions?.sideStream?.cancel().catch(() => {});
          return createStream(["<html>direct</html>"]);
        },
      }),
      revalidateSeconds: 60,
    });

    const response = await runWithExecutionContext(executionContext, () =>
      dispatchAppPage(options),
    );
    await response.text();
    await Promise.all(waitUntilPromises.splice(0));

    const writtenKeys = isrSet.mock.calls.map(([key]) => key);
    expect(writtenKeys).toHaveLength(2);
    expect(writtenKeys).toEqual(
      expect.arrayContaining(["html:/photos/123", "rsc:/photos/123:none:none"]),
    );
  });

  it("does not reuse queryless HTML when the page reads searchParams", async () => {
    let pageExecutions = 0;
    async function Page(props: Record<string, unknown>): Promise<React.ReactNode> {
      pageExecutions += 1;
      const query = isPromiseLike(props.searchParams) ? await props.searchParams : {};
      if (!isQueryRecord(query)) {
        throw new Error("Expected searchParams to resolve to a query record");
      }
      return React.createElement("h1", null, query.q ?? "empty");
    }

    const route = createRoute({ pattern: "/query-proof", routeSegments: ["query-proof"] });
    const cache = new Map<string, ISRCacheEntry>();
    const isrGet = vi.fn(async (key: string) => cache.get(key) ?? null);
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async (key, data) => {
      cache.set(key, {
        isStale: false,
        value: { lastModified: Date.now(), value: data },
      });
    });
    const waitUntilPromises: Promise<unknown>[] = [];
    const executionContext = {
      waitUntil(promise) {
        waitUntilPromises.push(promise);
      },
    } satisfies ExecutionContextLike;
    const buildPageElement: DispatchOptions["buildPageElement"] = (
      _route,
      params,
      _opts,
      searchParams,
      buildOptions,
    ) =>
      buildPageElements({
        metadataRoutes: [],
        params,
        pageRequest: {
          isRscRequest: false,
          mountedSlotsHeader: null,
          observeMetadataSearchParamsAccess:
            buildOptions?.observeMetadataSearchParamsAccess === true,
          observePageSearchParamsAccess: buildOptions?.observePageSearchParamsAccess === true,
          opts: undefined,
          request: new Request(`https://example.test/query-proof?${searchParams}`),
          searchParams,
        },
        route: {
          layouts: [],
          page: { default: Page },
          pattern: "/query-proof",
          routeSegments: ["query-proof"],
        },
        routePath: "/query-proof",
      }).then(toDispatchElementRecord);
    const loadSsrHandler: DispatchOptions["loadSsrHandler"] = async () => ({
      async handleSsr(rscStream, _navigationContext, _fontData, captureOptions) {
        void captureOptions?.sideStream?.cancel().catch(() => {});
        const renderedText = await new Response(rscStream).text();
        return createStream([`<html>${renderedText}</html>`]);
      },
    });

    async function request(searchParams: URLSearchParams): Promise<{
      response: Response;
      text: string;
    }> {
      const { options } = createDispatchOptions({
        buildPageElement,
        cleanPathname: "/query-proof",
        isProduction: true,
        isrGet,
        isrSet,
        loadSsrHandler,
        renderToReadableStream: renderPagePayloadToStream,
        revalidateSeconds: 60,
        route,
        searchParams,
      });
      const response = await runWithExecutionContext(executionContext, () =>
        dispatchAppPage(options),
      );
      const text = await response.text();
      await Promise.all(waitUntilPromises.splice(0));
      return { response, text };
    }

    const queryless = await request(new URLSearchParams());
    expect(queryless.response.headers.get("x-vinext-cache")).not.toBe("HIT");
    expect(queryless.text).toBe("<html>empty</html>");
    expect(cache.has("html:/query-proof")).toBe(false);
    expect(pageExecutions).toBe(1);

    const withQuery = await request(new URLSearchParams({ q: "hello" }));
    expect(withQuery.response.headers.get("x-vinext-cache")).not.toBe("HIT");
    expect(withQuery.text).toBe("<html>hello</html>");
    expect(pageExecutions).toBe(2);
  });

  it.each(["generateMetadata", "generateViewport"] as const)(
    "does not reuse queryless HTML when %s reads searchParams",
    async (headGenerator) => {
      const readSearchParams = async (props: {
        searchParams: Promise<Record<string, unknown>>;
      }) => {
        const query = await props.searchParams;
        return typeof query.q === "string" ? query.q : "empty";
      };
      const pageModule = {
        default: () => React.createElement("h1", null, "static body"),
        ...(headGenerator === "generateMetadata"
          ? {
              async generateMetadata(props: { searchParams: Promise<Record<string, unknown>> }) {
                return { title: await readSearchParams(props) };
              },
            }
          : {
              async generateViewport(props: { searchParams: Promise<Record<string, unknown>> }) {
                return { themeColor: await readSearchParams(props) };
              },
            }),
      };
      const route = createRoute({ pattern: "/head-proof", routeSegments: ["head-proof"] });
      const cache = new Map<string, ISRCacheEntry>();
      const isrGet = vi.fn(async (key: string) => cache.get(key) ?? null);
      const isrSet = vi.fn<DispatchOptions["isrSet"]>(async (key, data) => {
        cache.set(key, {
          isStale: false,
          value: { lastModified: Date.now(), value: data },
        });
      });
      const waitUntilPromises: Promise<unknown>[] = [];
      const executionContext = {
        waitUntil(promise) {
          waitUntilPromises.push(promise);
        },
      } satisfies ExecutionContextLike;
      const buildPageElement: DispatchOptions["buildPageElement"] = (
        _route,
        params,
        _opts,
        searchParams,
        buildOptions,
      ) =>
        buildPageElements({
          metadataRoutes: [],
          params,
          pageRequest: {
            isRscRequest: false,
            mountedSlotsHeader: null,
            observeMetadataSearchParamsAccess:
              buildOptions?.observeMetadataSearchParamsAccess === true,
            observePageSearchParamsAccess: buildOptions?.observePageSearchParamsAccess === true,
            opts: undefined,
            request: new Request(`https://example.test/head-proof?${searchParams}`),
            searchParams,
          },
          route: {
            layouts: [],
            page: pageModule,
            pattern: "/head-proof",
            routeSegments: ["head-proof"],
          },
          routePath: "/head-proof",
        }).then(toDispatchElementRecord);
      const loadSsrHandler: DispatchOptions["loadSsrHandler"] = async () => ({
        async handleSsr(rscStream, _navigationContext, _fontData, captureOptions) {
          void captureOptions?.sideStream?.cancel().catch(() => {});
          const renderedText = await new Response(rscStream).text();
          return createStream([`<html>${renderedText}</html>`]);
        },
      });

      async function request(searchParams: URLSearchParams): Promise<Response> {
        const { options } = createDispatchOptions({
          buildPageElement,
          cleanPathname: "/head-proof",
          isProduction: true,
          isrGet,
          isrSet,
          loadSsrHandler,
          renderToReadableStream: renderPagePayloadToStream,
          revalidateSeconds: 60,
          route,
          searchParams,
        });
        const response = await runWithExecutionContext(executionContext, () =>
          dispatchAppPage(options),
        );
        await response.text();
        await Promise.all(waitUntilPromises.splice(0));
        return response;
      }

      const queryless = await request(new URLSearchParams());
      expect(queryless.headers.get("x-vinext-cache")).not.toBe("HIT");
      expect(cache.has("html:/head-proof")).toBe(false);

      const withQuery = await request(new URLSearchParams({ q: "hello" }));
      expect(withQuery.headers.get("x-vinext-cache")).not.toBe("HIT");
    },
  );

  // Next.js stores a static page only from a render it completes first, so its
  // generated metadata is in <head> for every visitor, bots included. A miss a
  // browser waits on streams its metadata into <body>, so that document isn't
  // stored: a background render of the whole document stores the page, with
  // `revalidate = false` too, whose entry never regenerates (#3764).
  it.each([
    { name: "revalidate = 60", revalidateSeconds: 60 },
    { name: "revalidate = false", revalidateSeconds: null },
  ])(
    "stores a streamed miss's document from a whole-document render ($name)",
    async ({ revalidateSeconds }) => {
      const pageModule = {
        default: () => React.createElement("h1", null, "static body"),
        async generateMetadata() {
          return { title: "Generated title" };
        },
      };
      const route = createRoute({ pattern: "/meta-proof", routeSegments: ["meta-proof"] });
      const cache = new Map<string, ISRCacheEntry>();
      const isrGet = vi.fn(async (key: string) => cache.get(key) ?? null);
      const isrSet = vi.fn<DispatchOptions["isrSet"]>(async (key, data) => {
        cache.set(key, { isStale: false, value: { lastModified: Date.now(), value: data } });
      });
      const waitUntilPromises: Promise<unknown>[] = [];
      const executionContext = {
        waitUntil(promise) {
          waitUntilPromises.push(promise);
        },
      } satisfies ExecutionContextLike;
      const placements: string[] = [];
      const buildPageElement: DispatchOptions["buildPageElement"] = (
        _route,
        params,
        _opts,
        searchParams,
        buildOptions,
      ) =>
        buildPageElements({
          metadataRoutes: [],
          params,
          pageRequest: {
            isRscRequest: false,
            mountedSlotsHeader: null,
            observeMetadataSearchParamsAccess:
              buildOptions?.observeMetadataSearchParamsAccess === true,
            observePageSearchParamsAccess: buildOptions?.observePageSearchParamsAccess === true,
            opts: undefined,
            request: new Request("https://example.test/meta-proof"),
            searchParams,
            serveStreamingMetadata: buildOptions?.serveStreamingMetadata,
            placeStreamedMetadataInHead: buildOptions?.placeStreamedMetadataInHead,
            onHeadPrepared(head) {
              placements.push(head.metadataPlacement);
              buildOptions?.onHeadPrepared?.(head);
            },
          },
          route: {
            layouts: [],
            page: pageModule,
            pattern: "/meta-proof",
            routeSegments: ["meta-proof"],
          },
          routePath: "/meta-proof",
        }).then(toDispatchElementRecord);
      const loadSsrHandler: DispatchOptions["loadSsrHandler"] = async () => ({
        async handleSsr(rscStream, _navigationContext, _fontData, captureOptions) {
          void captureOptions?.sideStream?.cancel().catch(() => {});
          const renderedText = await new Response(rscStream).text();
          return createStream([`<html>${renderedText}</html>`]);
        },
      });
      const scheduled: Array<{ key: string; render: () => Promise<void> }> = [];

      async function request(userAgent: string): Promise<Response> {
        const { options } = createDispatchOptions({
          buildPageElement,
          cleanPathname: "/meta-proof",
          isProduction: true,
          isrGet,
          isrSet,
          loadSsrHandler,
          renderToReadableStream: renderPagePayloadToStream,
          request: new Request("https://example.test/meta-proof", {
            headers: { "user-agent": userAgent },
          }),
          revalidateSeconds,
          route,
          scheduleBackgroundRegeneration: (key, render) => {
            scheduled.push({ key, render });
          },
        });
        const response = await runWithExecutionContext(executionContext, () =>
          dispatchAppPage(options),
        );
        await response.text();
        await Promise.all(waitUntilPromises.splice(0));
        return response;
      }

      // A browser's miss streams its metadata, so its document isn't stored.
      await request("Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0 Safari/537.36");
      expect(placements).toEqual(["body"]);
      expect(cache.has("html:/meta-proof")).toBe(false);
      expect(scheduled.map(({ key }) => key)).toEqual(["html:/meta-proof"]);

      // The background render resolves the metadata into <head> and stores it.
      await runWithExecutionContext(executionContext, () => scheduled[0]!.render());
      await Promise.all(waitUntilPromises.splice(0));
      expect(placements).toEqual(["body", "head"]);
      expect(cache.has("html:/meta-proof")).toBe(true);
      expect(scheduled).toHaveLength(1);

      // An HTML-limited bot's miss is blocking, so it's stored as rendered.
      cache.clear();
      await request("facebookexternalhit/1.1");
      expect(placements).toEqual(["body", "head", "head"]);
      expect(cache.has("html:/meta-proof")).toBe(true);
      expect(scheduled).toHaveLength(1);
    },
  );

  it.each(["primary", "parallel"] as const)(
    "does not reuse queryless RSC when %s generateMetadata reads searchParams",
    async (metadataOwner) => {
      const metadataPage = {
        default: () => React.createElement("h1", null, `${metadataOwner} body`),
        async generateMetadata(props: { searchParams: Promise<Record<string, unknown>> }) {
          const query = await props.searchParams;
          return { title: typeof query.q === "string" ? query.q : "empty" };
        },
      };
      const route = createRoute({
        pattern: "/rsc-metadata-proof",
        routeSegments: ["rsc-metadata-proof"],
        ...(metadataOwner === "parallel"
          ? {
              slots: {
                sidebar: {
                  page: metadataPage,
                },
              },
            }
          : {}),
      });
      const cache = new Map<string, ISRCacheEntry>();
      const isrGet = vi.fn(async (key: string) => cache.get(key) ?? null);
      const isrSet = vi.fn<DispatchOptions["isrSet"]>(async (key, data) => {
        cache.set(key, {
          isStale: false,
          value: { lastModified: Date.now(), value: data },
        });
      });
      const waitUntilPromises: Promise<unknown>[] = [];
      const executionContext = {
        waitUntil(promise) {
          waitUntilPromises.push(promise);
        },
      } satisfies ExecutionContextLike;
      const buildPageElement: DispatchOptions["buildPageElement"] = (
        _route,
        params,
        _opts,
        searchParams,
        buildOptions,
      ) => {
        const buildRoute: AppPageBuildRoute = {
          layouts: [],
          page:
            metadataOwner === "primary"
              ? metadataPage
              : { default: () => React.createElement("h1", null, "primary body") },
          pattern: "/rsc-metadata-proof",
          routeSegments: ["rsc-metadata-proof"],
          ...(metadataOwner === "parallel"
            ? {
                slots: {
                  sidebar: {
                    layoutIndex: -1,
                    name: "sidebar",
                    page: metadataPage,
                  },
                },
              }
            : {}),
        };
        return buildPageElements({
          metadataRoutes: [],
          params,
          pageRequest: {
            isRscRequest: true,
            mountedSlotsHeader: null,
            observeMetadataSearchParamsAccess:
              buildOptions?.observeMetadataSearchParamsAccess === true,
            observePageSearchParamsAccess: buildOptions?.observePageSearchParamsAccess === true,
            opts: undefined,
            request: new Request(`https://example.test/rsc-metadata-proof?${searchParams}`),
            searchParams,
          },
          route: buildRoute,
          routePath: "/rsc-metadata-proof",
        }).then(toDispatchElementRecord);
      };

      async function request(searchParams: URLSearchParams): Promise<Response> {
        const { options } = createDispatchOptions({
          buildPageElement,
          cleanPathname: "/rsc-metadata-proof",
          isProduction: true,
          isRscRequest: true,
          isrGet,
          isrSet,
          renderToReadableStream: renderPagePayloadToStream,
          revalidateSeconds: 60,
          route,
          searchParams,
        });
        const response = await runWithExecutionContext(executionContext, () =>
          dispatchAppPage(options),
        );
        await response.text();
        await Promise.all(waitUntilPromises.splice(0));
        return response;
      }

      const queryless = await request(new URLSearchParams());
      expect(queryless.headers.get("x-vinext-cache")).not.toBe("HIT");
      expect(cache.has("rsc:/rsc-metadata-proof")).toBe(false);

      const withQuery = await request(new URLSearchParams({ q: "hello" }));
      expect(withQuery.headers.get("x-vinext-cache")).not.toBe("HIT");
    },
  );

  it("keeps metadata dynamic usage from the render", async () => {
    // generateMetadata() runs inside the render, so its searchParams read
    // reaches the render's own dynamic usage.
    let metadataStarted = false;
    const layoutModule = {
      default: ({ children }: { children?: React.ReactNode }) => children ?? null,
    };
    const pageModule = {
      default: () => React.createElement("h1", null, "metadata body"),
      async generateMetadata(props: { searchParams: Promise<Record<string, unknown>> }) {
        metadataStarted = true;
        await props.searchParams;
        return { title: "deferred metadata" };
      },
    };
    const route = createRoute({
      layouts: [layoutModule],
      layoutTreePositions: [0],
      pattern: "/deferred-metadata-proof",
      routeSegments: ["deferred-metadata-proof"],
    });
    const cache = new Map<string, ISRCacheEntry>();
    const isrGet = vi.fn(async (key: string) => cache.get(key) ?? null);
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async (key, data) => {
      cache.set(key, {
        isStale: false,
        value: { lastModified: Date.now(), value: data },
      });
    });
    const waitUntilPromises: Promise<unknown>[] = [];
    const executionContext = {
      waitUntil(promise) {
        waitUntilPromises.push(promise);
      },
    } satisfies ExecutionContextLike;
    const buildPageElement: DispatchOptions["buildPageElement"] = (
      _route,
      params,
      _opts,
      searchParams,
      buildOptions,
    ) =>
      buildPageElements({
        metadataRoutes: [],
        params,
        pageRequest: {
          isRscRequest: true,
          mountedSlotsHeader: null,
          observeMetadataSearchParamsAccess:
            buildOptions?.observeMetadataSearchParamsAccess === true,
          observePageSearchParamsAccess: buildOptions?.observePageSearchParamsAccess === true,
          opts: undefined,
          request: new Request("https://example.test/deferred-metadata-proof"),
          searchParams,
          serveStreamingMetadata: buildOptions?.serveStreamingMetadata,
        },
        route: {
          // The lightweight renderer below consumes only the page slot, so
          // keep the layout off the wire payload.
          layouts: [],
          page: pageModule,
          pattern: "/deferred-metadata-proof",
          routeSegments: ["deferred-metadata-proof"],
        },
        routePath: "/deferred-metadata-proof",
      }).then(toDispatchElementRecord);
    const { options } = createDispatchOptions({
      buildPageElement,
      cleanPathname: "/deferred-metadata-proof",
      isProduction: true,
      isRscRequest: true,
      isrGet,
      isrSet,
      renderToReadableStream: renderPagePayloadToStream,
      revalidateSeconds: 60,
      route,
    });

    const response = await runWithExecutionContext(executionContext, () =>
      runWithRequestContext(createRequestContext(), () => dispatchAppPage(options)),
    );
    await response.text();
    await Promise.all(waitUntilPromises);

    expect(metadataStarted).toBe(true);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(cache.has("rsc:/deferred-metadata-proof")).toBe(false);
  });

  it("does not reuse loading-boundary RSC when the page reads searchParams", async () => {
    async function Page(props: Record<string, unknown>): Promise<React.ReactNode> {
      // The read lands after the response's headers, as a page inside its
      // loading boundary reads it while the payload streams. Read before them,
      // the render is known dynamic and its header carries the stale-time
      // bound instead of a completion footer.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const query = isPromiseLike(props.searchParams) ? await props.searchParams : {};
      return React.createElement(
        "h1",
        null,
        isQueryRecord(query) && typeof query.q === "string" ? query.q : "empty",
      );
    }
    const route = createRoute({
      loading: { default: () => null },
      pattern: "/rsc-loading-proof",
      routeSegments: ["rsc-loading-proof"],
    });
    const cache = new Map<string, ISRCacheEntry>();
    const waitUntilPromises: Promise<unknown>[] = [];
    const executionContext = {
      waitUntil(promise) {
        waitUntilPromises.push(promise);
      },
    } satisfies ExecutionContextLike;
    const buildPageElement: DispatchOptions["buildPageElement"] = (
      _route,
      params,
      _opts,
      searchParams,
      buildOptions,
    ) =>
      buildPageElements({
        metadataRoutes: [],
        params,
        pageRequest: {
          isRscRequest: true,
          mountedSlotsHeader: null,
          observeMetadataSearchParamsAccess:
            buildOptions?.observeMetadataSearchParamsAccess === true,
          observePageSearchParamsAccess: buildOptions?.observePageSearchParamsAccess === true,
          opts: undefined,
          request: new Request(`https://example.test/rsc-loading-proof?${searchParams}`),
          searchParams,
        },
        route: {
          layouts: [],
          loading: { default: () => null },
          page: { default: Page },
          pattern: "/rsc-loading-proof",
          routeSegments: ["rsc-loading-proof"],
        },
        routePath: "/rsc-loading-proof",
      }).then(toDispatchElementRecord);

    async function request(q: string): Promise<string> {
      const { options } = createDispatchOptions({
        buildPageElement,
        cleanPathname: "/rsc-loading-proof",
        isProduction: true,
        isRscRequest: true,
        isrGet: async (key) => cache.get(key) ?? null,
        isrSet: async (key, value) => {
          cache.set(key, {
            isStale: false,
            value: { lastModified: Date.now(), value },
          });
        },
        params: {},
        renderToReadableStream: renderPagePayloadToStream,
        revalidateSeconds: 60,
        route,
        searchParams: new URLSearchParams({ q }),
      });
      const response = await runWithExecutionContext(executionContext, () =>
        dispatchAppPage(options),
      );
      const completed = extractRscCompletionMetadata(await response.arrayBuffer());
      await Promise.all(waitUntilPromises.splice(0));
      // A query-bearing RSC render may still read searchParams after its
      // headers are built, so it sends no provisional cache state.
      expect(response.headers.get("x-vinext-cache")).toBeNull();
      expect(response.headers.get("x-vinext-rsc-completion-metadata")).toBe("1");
      expect(completed.metadata).toEqual({
        dynamicStaleTimeSeconds: 0,
        serverStaleTimeSeconds: null,
      });
      return new TextDecoder().decode(completed.buffer);
    }

    await expect(request("first")).resolves.toBe("first");
    await expect(request("second")).resolves.toBe("second");
    expect(cache.has("rsc:/rsc-loading-proof")).toBe(false);
  });

  it("serves cached production HTML when searchParams is only mentioned but not accessed", async () => {
    const isrGet = vi.fn(async () =>
      buildISRCacheEntry(
        buildCachedAppPageValue(
          "<html>cached static page</html>",
          undefined,
          undefined,
          buildQueryInvariantRenderObservation(),
        ),
      ),
    );
    const { options } = createDispatchOptions({
      isProduction: true,
      isrGet,
      revalidateSeconds: 60,
      searchParams: new URLSearchParams("search=hello"),
    });

    const response = await dispatchAppPage(options);

    expect(isrGet).toHaveBeenCalled();
    expect(response.headers.get("x-vinext-cache")).toBe("HIT");
    await expect(response.text()).resolves.toBe("<html>cached static page</html>");
  });

  it("serves force-static pages from the cache when the request has a query", async () => {
    const isrGet = vi.fn(async () =>
      buildISRCacheEntry(buildCachedAppPageValue("<html>cached force static</html>")),
    );
    const { options } = createDispatchOptions({
      dynamicConfig: "force-static",
      isProduction: true,
      isrGet,
      revalidateSeconds: 60,
      searchParams: new URLSearchParams("search=hello"),
    });

    const response = await dispatchAppPage(options);

    expect(isrGet).toHaveBeenCalled();
    expect(response.headers.get("x-vinext-cache")).toBe("HIT");
    await expect(response.text()).resolves.toBe("<html>cached force static</html>");
  });

  it("renders prefetch dynamic shells with empty page searchParams", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/segment-cache/search-params/segment-cache-search-params.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache/search-params/segment-cache-search-params.test.ts
    const buildQueries: string[] = [];
    const setNavigationContext = vi.fn<DispatchOptions["setNavigationContext"]>();
    const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(
      async (_route, _params, _opts, searchParams) => {
        buildQueries.push(searchParams.toString());
        return searchParams.get("searchParam") ?? "empty";
      },
    );
    const { options } = createDispatchOptions({
      buildPageElement,
      isRscRequest: true,
      renderMode: APP_RSC_RENDER_MODE_PREFETCH_DYNAMIC_SHELL,
      renderToReadableStream(element) {
        if (typeof element !== "string") {
          throw new Error("Expected string dynamic shell test element");
        }
        return createStream([element]);
      },
      searchParams: new URLSearchParams("searchParam=a_PPR"),
      setNavigationContext,
    });

    const response = await dispatchAppPage(options);

    await expect(response.text()).resolves.toBe("empty");
    expect(buildQueries).toEqual([""]);
    const navigationContext = setNavigationContext.mock.calls.at(-1)?.[0];
    expect(navigationContext?.searchParams.toString()).toBe("");
  });

  it.each([
    { isDraftMode: false, isRscRequest: false },
    { isDraftMode: false, isRscRequest: true },
    { isDraftMode: true, isRscRequest: false },
    { isDraftMode: true, isRscRequest: true },
  ])(
    "passes empty request APIs to force-static page and head execution (RSC: $isRscRequest, draft: $isDraftMode)",
    async ({ isDraftMode, isRscRequest }) => {
      // Matches Next.js's force-static searchParams behavior:
      // packages/next/src/server/request/search-params.ts
      const metadataQueries: string[] = [];
      const viewportQueries: string[] = [];
      const pageHeaders: Array<string | null> = [];
      const pageDraftModes: boolean[] = [];
      async function readUser(searchParams: PromiseLike<Record<string, unknown>>): Promise<string> {
        const query = await searchParams;
        return typeof query.user === "string" ? query.user : "empty";
      }
      async function Page(props: Record<string, unknown>): Promise<React.ReactNode> {
        pageHeaders.push(getHeadersContext()?.headers.get("x-request-value") ?? null);
        pageDraftModes.push((await draftMode()).isEnabled);
        const searchParams = props.searchParams;
        if (!isPromiseLike(searchParams)) {
          throw new Error("Expected page searchParams to be thenable");
        }
        return React.createElement(
          "h1",
          null,
          await readUser(searchParams as PromiseLike<Record<string, unknown>>),
        );
      }
      const pageModule = {
        default: Page,
        async generateMetadata(props: { searchParams: Promise<Record<string, unknown>> }) {
          metadataQueries.push(await readUser(props.searchParams));
          return null;
        },
        async generateViewport(props: { searchParams: Promise<Record<string, unknown>> }) {
          viewportQueries.push(await readUser(props.searchParams));
          return null;
        },
      };
      const route = createRoute({
        pattern: "/force-static-query",
        routeSegments: ["force-static-query"],
      });
      const buildPageElement: DispatchOptions["buildPageElement"] = (
        _route,
        params,
        _opts,
        searchParams,
        buildOptions,
      ) =>
        buildPageElements({
          metadataRoutes: [],
          params,
          pageRequest: {
            isRscRequest,
            mountedSlotsHeader: null,
            observeMetadataSearchParamsAccess:
              buildOptions?.observeMetadataSearchParamsAccess === true,
            observePageSearchParamsAccess: buildOptions?.observePageSearchParamsAccess === true,
            opts: undefined,
            request: new Request("https://example.test/force-static-query?user=alice"),
            searchParams,
          },
          route: {
            layouts: [],
            page: pageModule,
            pattern: "/force-static-query",
            routeSegments: ["force-static-query"],
          },
          routePath: "/force-static-query",
        }).then(toDispatchElementRecord);
      const setNavigationContext = vi.fn<DispatchOptions["setNavigationContext"]>();
      const request = new Request("https://example.test/force-static-query?user=alice", {
        headers: {
          ...(isDraftMode ? { cookie: "__prerender_bypass=draft-secret" } : {}),
          "x-request-value": "present",
        },
      });
      const { options } = createDispatchOptions({
        buildPageElement,
        cleanPathname: "/force-static-query",
        dynamicConfig: "force-static",
        isRscRequest,
        loadSsrHandler: async () => ({
          async handleSsr(rscStream, _navigationContext, _fontData, captureOptions) {
            void captureOptions?.sideStream?.cancel().catch(() => {});
            return createStream([`<html>${await new Response(rscStream).text()}</html>`]);
          },
        }),
        request,
        renderToReadableStream: renderPagePayloadToStream,
        route,
        searchParams: new URLSearchParams("user=alice"),
        setNavigationContext,
      });

      const response = await dispatchAppPage(options);

      await expect(response.text()).resolves.toBe(isRscRequest ? "empty" : "<html>empty</html>");
      expect(metadataQueries).toEqual(["empty"]);
      expect(viewportQueries).toEqual(["empty"]);
      expect(pageHeaders).toEqual([null]);
      expect(pageDraftModes).toEqual([isDraftMode]);
      const navigationContext = setNavigationContext.mock.calls.at(-1)?.[0];
      expect(navigationContext?.searchParams.toString()).toBe("");
    },
  );

  it("preserves dynamic-error searchParams values but throws when they are accessed", async () => {
    // Ported from Next.js: test/e2e/app-dir/dynamic-data/dynamic-data.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/dynamic-data/dynamic-data.test.ts
    const receivedQueries: string[] = [];
    async function Page(props: Record<string, unknown>): Promise<React.ReactNode> {
      const searchParams = props.searchParams;
      if (!isPromiseLike(searchParams)) {
        throw new Error("Expected page searchParams to be thenable");
      }
      const query = await searchParams;
      if (!isQueryRecord(query)) {
        throw new Error("Expected searchParams to resolve to a query record");
      }
      receivedQueries.push(typeof query.user === "string" ? query.user : "empty");
      return React.createElement("h1", null, "unexpected");
    }
    const route = createRoute({ pattern: "/dynamic-error", routeSegments: ["dynamic-error"] });
    const buildPageElement: DispatchOptions["buildPageElement"] = (
      _route,
      params,
      _opts,
      searchParams,
      buildOptions,
    ) =>
      buildPageElements({
        metadataRoutes: [],
        params,
        pageRequest: {
          isRscRequest: true,
          mountedSlotsHeader: null,
          observeMetadataSearchParamsAccess:
            buildOptions?.observeMetadataSearchParamsAccess === true,
          observePageSearchParamsAccess: buildOptions?.observePageSearchParamsAccess === true,
          opts: undefined,
          request: new Request("https://example.test/dynamic-error?user=alice"),
          searchParams,
        },
        route: {
          layouts: [],
          page: { default: Page },
          pattern: "/dynamic-error",
          routeSegments: ["dynamic-error"],
        },
        routePath: "/dynamic-error",
      }).then(toDispatchElementRecord);
    const { options } = createDispatchOptions({
      buildPageElement,
      cleanPathname: "/dynamic-error",
      dynamicConfig: "error",
      isRscRequest: true,
      renderToReadableStream: renderPagePayloadToStream,
      route,
      searchParams: new URLSearchParams("user=alice"),
    });

    try {
      const response = await dispatchAppPage(options);

      await expect(response.text()).rejects.toThrow('Page with `dynamic = "error"`');
      expect(receivedQueries).toEqual([]);
    } finally {
      setHeadersContext(null);
    }
  });

  it("does not write query-invariant cache entries when loading-boundary render awaits searchParams", async () => {
    async function Page(props: Record<string, unknown>): Promise<React.ReactNode> {
      const query = isPromiseLike(props.searchParams) ? await props.searchParams : {};
      if (!isQueryRecord(query)) {
        throw new Error("Expected searchParams to resolve to a query record");
      }
      return React.createElement("h1", null, query.q ?? "");
    }

    const route = createRoute({
      loading: { default: () => null },
      pattern: "/loading-search",
      routeSegments: ["loading-search"],
    });
    const cache = new Map<string, ISRCacheEntry>();
    const isrGet = vi.fn(async (key: string) => cache.get(key) ?? null);
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async (key, data) => {
      cache.set(key, {
        isStale: false,
        value: {
          lastModified: Date.now(),
          value: data,
        },
      });
    });
    const waitUntilPromises: Promise<unknown>[] = [];
    const executionContext = {
      waitUntil(promise) {
        waitUntilPromises.push(promise);
      },
    } satisfies ExecutionContextLike;
    const buildPageElement: DispatchOptions["buildPageElement"] = (
      _route,
      params,
      _opts,
      searchParams,
      buildOptions?: Parameters<DispatchOptions["buildPageElement"]>[4],
    ) => {
      const buildRoute: AppPageBuildRoute = {
        layouts: [],
        loading: { default: () => null },
        page: { default: Page },
        pattern: "/loading-search",
        routeSegments: ["loading-search"],
      };
      return buildPageElements({
        metadataRoutes: [],
        params,
        pageRequest: {
          isRscRequest: false,
          mountedSlotsHeader: null,
          opts: undefined,
          request: new Request(`https://example.test/loading-search?${searchParams}`),
          searchParams,
          observeMetadataSearchParamsAccess: buildOptions?.observeMetadataSearchParamsAccess,
          observePageSearchParamsAccess: buildOptions?.observePageSearchParamsAccess,
        },
        route: buildRoute,
        routePath: "/loading-search",
      }).then(toDispatchElementRecord);
    };
    const loadSsrHandler: DispatchOptions["loadSsrHandler"] = async () => ({
      async handleSsr(rscStream, _navigationContext, _fontData, captureOptions) {
        void captureOptions?.sideStream?.cancel().catch(() => {});
        const renderedText = await new Response(rscStream).text();
        return createStream([`<html>${renderedText}</html>`]);
      },
    });

    async function requestWithQuery(q: string): Promise<Response> {
      waitUntilPromises.length = 0;
      const { options } = createDispatchOptions({
        buildPageElement,
        cleanPathname: "/loading-search",
        isProduction: true,
        isrGet,
        isrSet,
        loadSsrHandler,
        renderToReadableStream: renderPagePayloadToStream,
        revalidateSeconds: 60,
        route,
        searchParams: new URLSearchParams({ q }),
      });

      const response = await runWithExecutionContext(executionContext, () =>
        dispatchAppPage(options),
      );
      await Promise.all(waitUntilPromises.splice(0));
      return response;
    }

    const firstResponse = await requestWithQuery("first");
    expect(firstResponse.headers.get("x-vinext-cache")).not.toBe("HIT");
    expect(firstResponse.headers.get("cache-control")).toContain("no-store");
    await expect(firstResponse.text()).resolves.toBe("<html>first</html>");
    const firstCachedValue = cache.get("html:/loading-search")?.value.value;
    if (firstCachedValue) {
      expectCachedAppPageSearchParamsObservation(firstCachedValue, "<html>first</html>");
    } else {
      expect(isrSet).not.toHaveBeenCalled();
    }

    const secondResponse = await requestWithQuery("second");
    expect(secondResponse.headers.get("x-vinext-cache")).not.toBe("HIT");
    await expect(secondResponse.text()).resolves.toBe("<html>second</html>");
    expect(isrGet).toHaveBeenCalledTimes(2);
    const secondCachedValue = cache.get("html:/loading-search")?.value.value;
    if (secondCachedValue) {
      expectCachedAppPageSearchParamsObservation(secondCachedValue, "<html>second</html>");
    }
  });

  it("caches queryless loading-boundary HTML with a complete searchParams proof", async () => {
    const route = createRoute({
      loading: { default: () => null },
      pattern: "/loading-static",
      routeSegments: ["loading-static"],
    });
    const cache = new Map<string, ISRCacheEntry>();
    const waitUntilPromises: Promise<unknown>[] = [];
    const executionContext = {
      waitUntil(promise) {
        waitUntilPromises.push(promise);
      },
    } satisfies ExecutionContextLike;
    const buildPageElement: DispatchOptions["buildPageElement"] = (
      _route,
      params,
      _opts,
      searchParams,
    ) =>
      buildPageElements({
        metadataRoutes: [],
        params,
        pageRequest: {
          isRscRequest: false,
          mountedSlotsHeader: null,
          opts: undefined,
          request: new Request(`https://example.test/loading-static?${searchParams}`),
          searchParams,
        },
        route: {
          layouts: [],
          loading: { default: () => null },
          page: { default: () => React.createElement("h1", null, "static") },
          pattern: "/loading-static",
          routeSegments: ["loading-static"],
        },
        routePath: "/loading-static",
      }).then(toDispatchElementRecord);

    async function request(searchParams: URLSearchParams): Promise<Response> {
      const { options } = createDispatchOptions({
        buildPageElement,
        cleanPathname: "/loading-static",
        isProduction: true,
        isrGet: async (key) => cache.get(key) ?? null,
        isrSet: async (key, value) => {
          cache.set(key, {
            isStale: false,
            value: { lastModified: Date.now(), value },
          });
        },
        loadSsrHandler: async () => ({
          async handleSsr(rscStream, _navigationContext, _fontData, captureOptions) {
            void captureOptions?.sideStream?.cancel().catch(() => {});
            return createStream([`<html>${await new Response(rscStream).text()}</html>`]);
          },
        }),
        params: {},
        renderToReadableStream: renderPagePayloadToStream,
        revalidateSeconds: 60,
        route,
        searchParams,
      });
      const response = await runWithExecutionContext(executionContext, () =>
        dispatchAppPage(options),
      );
      await response.text();
      await Promise.all(waitUntilPromises.splice(0));
      return response;
    }

    const queryless = await request(new URLSearchParams());
    // Stored, the MISS carries its entry's policy, as Next.js 16.4.6 sends a
    // buffered SSG entry (build/templates/app-page-runtime.ts:2089-2109).
    expect(queryless.headers.get("cache-control")).toBe("s-maxage=60, stale-while-revalidate");
    const cached = cache.get("html:/loading-static")?.value.value;
    expect(isCachedAppPageValue(cached)).toBe(true);
    if (!isCachedAppPageValue(cached)) throw new Error("expected cached loading page");
    expect(cached.renderObservation?.completeness).toBe("complete");
    expect(
      cached.renderObservation?.requestApis.find((api) => api.kind === "searchParams")?.status,
    ).toBe("notObserved");

    const queried = await request(new URLSearchParams({ q: "hello" }));
    expect(queried.headers.get("x-vinext-cache")).toBe("HIT");
  });

  it("bypasses cached production HTML when draft mode is enabled", async () => {
    const isrGet = vi.fn(async () =>
      buildISRCacheEntry(buildCachedAppPageValue("<html>stale</html>")),
    );
    const { options } = createDispatchOptions({
      buildPageElement: vi.fn(async () => React.createElement("main", null, "draft page")),
      isProduction: true,
      isrGet,
      request: new Request("https://example.test/posts/hello", {
        headers: { Cookie: "__prerender_bypass=draft-secret" },
      }),
      revalidateSeconds: 60,
      renderToReadableStream() {
        return createStream(["flight"]);
      },
    });

    const response = await dispatchAppPage(options);

    expect(isrGet).not.toHaveBeenCalled();
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    await expect(response.text()).resolves.toBe("<html>page</html>");
  });

  it("bypasses cached production HTML when rendering action form state", async () => {
    const formState = ["action-result", "key-path", "reference-id", 1] as never;
    const isrGet = vi.fn(async () =>
      buildISRCacheEntry(buildCachedAppPageValue("<html>cached initial state</html>")),
    );
    const { options } = createDispatchOptions({
      formState,
      isProgressiveActionRender: true,
      isProduction: true,
      isrGet,
      revalidateSeconds: 60,
    });

    const response = await dispatchAppPage(options);

    expect(isrGet).not.toHaveBeenCalled();
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store, must-revalidate");
    await expect(response.text()).resolves.toBe("<html>page</html>");
  });

  it("bypasses cached production HTML when a progressive action returns no form state", async () => {
    const isrGet = vi.fn(async () =>
      buildISRCacheEntry(buildCachedAppPageValue("<html>cached initial state</html>")),
    );
    const { options } = createDispatchOptions({
      isProgressiveActionRender: true,
      isProduction: true,
      isrGet,
      revalidateSeconds: 60,
    });

    const response = await dispatchAppPage(options);

    expect(isrGet).not.toHaveBeenCalled();
    expect(options.isrSet).not.toHaveBeenCalled();
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store, must-revalidate");
    await expect(response.text()).resolves.toBe("<html>page</html>");
  });

  it("hands the head the page's render prepared to its not-found fallback", async () => {
    // Next.js's browser ends on the route's own head, which generateMetadata()
    // resolved once during the render, so the fallback reuses it.
    const preparedHead: AppPagePreparedRouteHead = {
      accessError: Promise.resolve(null),
      metadata: Promise.resolve({ title: "Prepared" }),
      metadataPlacement: "body",
      viewport: Promise.resolve({}),
    };
    const renderHttpAccessFallbackPage = vi.fn(
      async () => new Response("<html>not found</html>", { status: 404 }),
    );
    // A rewrite gave the render a query the request URL doesn't carry.
    const searchParams = new URLSearchParams("q=rewritten");
    const { options } = createDispatchOptions({
      async buildPageElement(_route, _params, _opts, _searchParams, buildOptions) {
        buildOptions?.onHeadPrepared?.(preparedHead);
        throw Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), {
          digest: "NEXT_HTTP_ERROR_FALLBACK;404",
        });
      },
      searchParams,
    });
    options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

    const response = await dispatchAppPage(options);

    expect(response.status).toBe(404);
    expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
      404,
      expect.objectContaining({
        routeHead: {
          observeSearchParams: true,
          prepared: preparedHead,
          searchParams,
          streamMetadata: true,
        },
      }),
      null,
    );
  });

  it("hands a force-static render's empty, unobserved query to its not-found fallback", async () => {
    // The render read no query, so a head resolved for its fallback reads none.
    const renderHttpAccessFallbackPage = vi.fn(
      async () => new Response("<html>not found</html>", { status: 404 }),
    );
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), {
          digest: "NEXT_HTTP_ERROR_FALLBACK;404",
        });
      },
      dynamicConfig: "force-static",
      searchParams: new URLSearchParams("q=ignored"),
    });
    options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

    await dispatchAppPage(options);

    expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
      404,
      expect.objectContaining({
        routeHead: expect.objectContaining({
          observeSearchParams: false,
          searchParams: new URLSearchParams(),
        }),
      }),
      null,
    );
  });

  it("never hands a PPR warm-up render's head to the final render's fallback", async () => {
    // The warm-up render is discarded, so a final render that throws before
    // its own head starts resolves the head afresh.
    vi.stubEnv("VINEXT_PRERENDER", "1");
    const warmupHead: AppPagePreparedRouteHead = {
      accessError: Promise.resolve(null),
      metadata: Promise.resolve({ title: "Warm-up" }),
      metadataPlacement: "head",
      viewport: Promise.resolve({}),
    };
    let builds = 0;
    const renderHttpAccessFallbackPage = vi.fn(
      async () => new Response("<html>not found</html>", { status: 404 }),
    );
    const { options } = createDispatchOptions({
      async buildPageElement(_route, _params, _opts, _searchParams, buildOptions) {
        builds += 1;
        if (builds === 1) {
          buildOptions?.onHeadPrepared?.(warmupHead);
          return React.createElement("main", null, "page");
        }
        throw Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), {
          digest: "NEXT_HTTP_ERROR_FALLBACK;404",
        });
      },
      pprFallbackShell: {
        fallbackParamNames: ["slug"],
        routePattern: "/posts/[slug]",
      },
      pprRuntime: appPagePprRuntime,
    });
    options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

    const response = await dispatchAppPage(options);

    expect(builds).toBe(2);
    expect(response.status).toBe(404);
    expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
      404,
      expect.objectContaining({ routeHead: expect.objectContaining({ prepared: null }) }),
      null,
    );
  });

  it("renders not-found HTML when a progressive action calls notFound()", async () => {
    // Next.js answers it with a not-found tree in place of the page
    // (createNotFoundLoaderTree), so the page's head never applies.
    const buildPageElement = vi.fn(async () => React.createElement("main", null, "page"));
    const renderHttpAccessFallbackPage = vi.fn(
      async () => new Response("<html>not found</html>", { status: 404 }),
    );
    const { options } = createDispatchOptions({
      actionError: { digest: "NEXT_HTTP_ERROR_FALLBACK;404" },
      actionFailed: true,
      buildPageElement,
      isProgressiveActionRender: true,
    });
    options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

    const response = await dispatchAppPage(options);

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("<html>not found</html>");
    expect(buildPageElement).not.toHaveBeenCalled();
    expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
      404,
      { matchedParams: { slug: "hello" }, route: options.route },
      null,
    );
  });

  it("does not bypass cached production HTML for arbitrary draft cookie values", async () => {
    const isrGet = vi.fn(async () =>
      buildISRCacheEntry(buildCachedAppPageValue("<html>cached</html>")),
    );
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("invalid draft cookie should still use the page cache");
      },
      isProduction: true,
      isrGet,
      request: new Request("https://example.test/posts/hello", {
        headers: { Cookie: "__prerender_bypass=wrong-secret" },
      }),
      revalidateSeconds: 60,
    });

    const response = await dispatchAppPage(options);

    expect(isrGet).toHaveBeenCalledOnce();
    expect(response.headers.get("x-vinext-cache")).toBe("HIT");
    await expect(response.text()).resolves.toBe("<html>cached</html>");
  });

  it("serves cached production HTML for indefinite revalidate=false pages", async () => {
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("revalidate=false cache hit should not render the page");
      },
      isProduction: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("<html>static cached</html>")),
      ),
      revalidateSeconds: Infinity,
    });

    const response = await dispatchAppPage(options);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("s-maxage=31536000, stale-while-revalidate");
    expect(response.headers.get("x-vinext-cache")).toBe("HIT");
    await expect(response.text()).resolves.toBe("<html>static cached</html>");
  });

  it("treats an empty generateStaticParams route as an on-demand static page", async () => {
    // Ported from Next.js build behavior: a defined empty prerenderedRoutes
    // array still marks the route as SSG with the default revalidate=false.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/index.ts
    const { options } = createDispatchOptions({
      generateStaticParams: async () => [],
      isProduction: true,
      route: createRoute({ isDynamic: true }),
    });

    const response = await dispatchAppPage(options);

    expect(response.status).toBe(200);
    // The route's dynamicRoutes entry makes it `isSSG`, so Next.js 16.4.6
    // buffers the MISS and sends its `revalidate = false` entry with the
    // one-year policy (build/templates/app-page-runtime.ts:614-619, 2089-2117).
    expect(response.headers.get("cache-control")).toBe("s-maxage=31536000, stale-while-revalidate");
    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    await expect(response.text()).resolves.toBe("<html>page</html>");
    expect(options.isrSet).toHaveBeenCalled();
  });

  it("returns method policy responses instead of rendering unsupported methods", async () => {
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("unsupported methods should not render the page");
      },
      request: new Request("https://example.test/posts/hello", { method: "POST" }),
    });

    const response = await dispatchAppPage(options);

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
  });

  it("returns not found for dynamicParams=false paths outside generated params", async () => {
    let renderState: unknown = null;
    const renderHttpAccessFallbackPage = vi.fn(async () => {
      renderState = {
        navigationParams: navigationContext.params,
        lang: await getRootParam("lang"),
      };
      const notFound = new Response('<html><h1 class="next-error-h1">404</h1></html>', {
        status: 404,
        headers: { Link: '</not-found.css>; rel="preload"; as="style"' },
      });
      markFrameworkLinkHeaders(notFound.headers, notFound.headers.get("link"));
      return notFound;
    });
    let navigationContext = {
      pathname: "/posts/hello",
      searchParams: new URLSearchParams(),
      params: { slug: "hello" } as Record<string, string | string[]>,
    };
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("unknown static params should not render the page");
      },
      async generateStaticParams() {
        return [{ slug: "known" }];
      },
      getNavigationContext: () => navigationContext,
      route: createRoute({ isDynamic: true, params: ["slug"] }),
      setNavigationContext(context) {
        navigationContext = context;
      },
    });
    options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

    const requestContext = createRequestContext({ rootParams: { lang: "fr" } });
    const response = await runWithRequestContext(requestContext, () =>
      dispatchAppPage({ ...options, dynamicParamsConfig: false }),
    );

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toContain('class="next-error-h1"');
    // Next.js rejects the params while routing: no route segment renders, and
    // nothing in the not-found render observes the rejected params.
    expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
      404,
      { matchedParams: {}, routeMiss: true },
      options.middlewareContext,
    );
    expect(renderState).toEqual({ navigationParams: {}, lang: undefined });
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(response.headers.get(VINEXT_ROUTE_MISS_HEADER)).toBe("1");
    // Config Link headers still go before the not-found render's own.
    expect(hasFrameworkLinkHeaders(response.headers)).toBe(true);
  });

  it.each([undefined, "force-static"] as const)(
    "leaves a dynamicParams=false miss to the fallback rewrites when routing resumes (dynamic = %s)",
    async (dynamicConfig) => {
      let navigationContext = {
        pathname: "/posts/hello",
        searchParams: new URLSearchParams(),
        params: { slug: "hello" } as Record<string, string | string[]>,
      };
      const { options } = createDispatchOptions({
        async buildPageElement() {
          throw new Error("unknown static params should not render the page");
        },
        async generateStaticParams() {
          return [{ slug: "known" }];
        },
        getNavigationContext: () => navigationContext,
        route: createRoute({ isDynamic: true, params: ["slug"] }),
        setNavigationContext(context) {
          navigationContext = context;
        },
      });
      const renderHttpAccessFallbackPage = vi.fn(async () => new Response("404", { status: 404 }));
      options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;
      const resumeRoutingAfterMiss = vi.fn(() => true);

      const cacheability: RouteCacheabilityState = {
        captureDeadlineAt: Date.now() + 10_000,
        mode: "admit",
      };
      const context: ExecutionContextLike = { waitUntil() {} };
      Reflect.set(context, CACHEABILITY_REQUEST_STATE, cacheability);

      const requestContext = createRequestContext({
        headersContext: {
          headers: new Headers(),
          cookies: new Map([["__prerender_bypass", "draft-secret"]]),
          draftModeSecret: "draft-secret",
        },
        rootParams: { lang: "fr" },
      });
      const { pendingDraftCookie, response } = await runWithExecutionContext(context, () =>
        runWithRequestContext(requestContext, async () => {
          // What middleware's draftMode().disable() leaves for the response.
          (await draftMode()).disable();
          const response = await dispatchAppPage({
            ...options,
            dynamicConfig,
            dynamicParamsConfig: false,
            resumeRoutingAfterMiss,
          });
          return { pendingDraftCookie: getDraftModeCookieHeader(), response };
        }),
      );

      expect(resumeRoutingAfterMiss).toHaveBeenCalledOnce();
      expect(response.status).toBe(404);
      // Routing discards the response, so nothing keeps the fallback rewrite's
      // response out of the shared cache.
      expect(response.headers.has(VINEXT_ROUTE_MISS_HEADER)).toBe(false);
      expect(cacheability.finalResponseVetoReason).toBeUndefined();
      // No 404 renders, and the fallback rewrite's render sees none of this
      // route's params.
      expect(renderHttpAccessFallbackPage).not.toHaveBeenCalled();
      expect(navigationContext.params).toEqual({});
      // The dispatch runs in its own copy of the request state, so the fallback
      // rewrite's response still sends middleware's draft-mode transition.
      expect(pendingDraftCookie).toContain("__prerender_bypass=;");
    },
  );

  it("keeps a dynamicParams=false miss out of a split stage's shared cache under a public config policy", async () => {
    setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
    try {
      const request = new Request("https://example.com/posts/hello", {
        headers: { Accept: "text/html" },
      });
      const { options } = createDispatchOptions({
        async generateStaticParams() {
          return [{ slug: "known" }];
        },
        isProduction: true,
        request,
        route: createRoute({ isDynamic: true, params: ["slug"] }),
      });
      options.renderHttpAccessFallbackPage = async () => new Response("not found", { status: 404 });

      const response = await withResponseStageCacheability(
        {
          buildId: "build-a",
          cache: "shared",
          context: { waitUntil() {} },
          policyHeaders: [["Cloudflare-CDN-Cache-Control", "public, s-maxage=3600"]],
          rawManifest: null,
          registerCacheAdapters() {},
          request,
          resolvedRoutePathname: "/posts/hello",
        },
        (context) =>
          runWithRequestContext(
            createRequestContext({
              executionContext: context,
              headersContext: headersContextFromRequest(request),
            }),
            () =>
              runWithExecutionContext(context, () =>
                dispatchAppPage({ ...options, dynamicParamsConfig: false }),
              ),
          ),
      );

      expect(response.status).toBe(404);
      expect(response.headers.get("cloudflare-cdn-cache-control")).toBeNull();
      expect(response.headers.get("cache-control")).toBe("no-store, must-revalidate");
      // The request stage reads the marker to reassert the never-cache policy.
      expect(response.headers.get(VINEXT_ROUTE_MISS_HEADER)).toBe("1");
    } finally {
      setCdnCacheAdapter(new DefaultCdnCacheAdapter());
    }
  });

  it.each(["force-static", "error"])(
    "renders a dynamic = %s route's miss with the unmatched route's request state",
    async (dynamicConfig) => {
      let observed: unknown = null;
      let navigationContext = {
        pathname: "/posts/hello",
        searchParams: new URLSearchParams("q=1"),
        params: { slug: "hello" } as Record<string, string | string[]>,
      };
      const { options } = createDispatchOptions({
        dynamicConfig,
        async generateStaticParams() {
          return [{ slug: "known" }];
        },
        getNavigationContext: () => navigationContext,
        revalidateSeconds: 60,
        route: createRoute({ isDynamic: true, params: ["slug"] }),
        setNavigationContext(context) {
          navigationContext = context;
        },
      });
      options.fetchCache = "force-cache";
      options.searchParams = new URLSearchParams("q=1");
      options.renderHttpAccessFallbackPage = async () => {
        const context = getRequestContext();
        observed = {
          cacheMode: context.currentFetchCacheMode,
          forceDynamic: context.currentForceDynamicFetchDefault,
          header: getHeadersContext()?.headers.get("x-request-value") ?? null,
          revalidate: context.currentFetchRevalidate,
          searchParams: navigationContext.searchParams.toString(),
          softTags: context.currentFetchSoftTags,
        };
        return new Response("not found", { status: 404 });
      };
      const requestContext = createRequestContext({
        headersContext: {
          cookies: new Map(),
          headers: new Headers({ "x-request-value": "available" }),
        },
      });

      const response = await runWithRequestContext(requestContext, () =>
        dispatchAppPage({ ...options, dynamicParamsConfig: false }),
      );

      expect(response.status).toBe(404);
      expect(observed).toEqual({
        cacheMode: null,
        forceDynamic: false,
        header: "available",
        revalidate: null,
        searchParams: "q=1",
        softTags: [],
      });
    },
  );

  it("keeps request context alive while rendering a generated-param not-found response", async () => {
    const observedHeaderValues: Array<string | null> = [];
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const clearRequestContext = vi.fn(() => setHeadersContext(null));
    const renderHttpAccessFallbackPage = vi.fn(async () => {
      observedHeaderValues.push(getHeadersContext()?.headers.get("x-static-miss") ?? null);
      return new Response(
        new ReadableStream({
          async pull(controller) {
            await streamGate;
            observedHeaderValues.push(getHeadersContext()?.headers.get("x-static-miss") ?? null);
            controller.enqueue(new TextEncoder().encode("not found"));
            controller.close();
          },
        }),
        { status: 404 },
      );
    });
    const { options } = createDispatchOptions({
      clearRequestContext,
      async generateStaticParams() {
        return [{ slug: "known" }];
      },
      isRscRequest: true,
      route: createRoute({ isDynamic: true, params: ["slug"] }),
    });
    options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;
    const requestContext = createRequestContext({
      headersContext: {
        cookies: new Map(),
        headers: new Headers({ "x-static-miss": "available" }),
      },
    });

    const response = await runWithRequestContext(requestContext, () =>
      dispatchAppPage({
        ...options,
        dynamicParamsConfig: false,
      }),
    );

    expect(response.status).toBe(404);
    expect(observedHeaderValues).toEqual(["available"]);
    releaseStream();
    await expect(response.text()).resolves.toBe("not found");
    expect(observedHeaderValues).toEqual(["available", "available"]);
    expect(clearRequestContext).not.toHaveBeenCalled();
  });

  it("rejects generated scalar params with different casing", async () => {
    const clearRequestContext = vi.fn();
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("case-mismatched static params should not render the page");
      },
      clearRequestContext,
      async generateStaticParams() {
        return [{ region: "SE" }, { region: "DE" }];
      },
      params: { region: "se" },
      route: createRoute({ isDynamic: true, params: ["region"] }),
    });

    const response = await dispatchAppPage({
      ...options,
      dynamicParamsConfig: false,
    });

    expect(response.status).toBe(404);
    expect(clearRequestContext).toHaveBeenCalledTimes(1);
  });

  it("rejects generated catch-all params with different casing", async () => {
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("case-mismatched static params should not render the page");
      },
      async generateStaticParams() {
        return [{ slug: ["Docs", "Getting-Started"] }];
      },
      params: { slug: ["docs", "getting-started"] },
      route: createRoute({ isDynamic: true, params: ["slug"] }),
    });

    const response = await dispatchAppPage({
      ...options,
      dynamicParamsConfig: false,
    });

    expect(response.status).toBe(404);
  });

  it('skips generated-param enforcement for production dynamic = "force-dynamic" routes', async () => {
    const buildPageElement = vi.fn(async () => React.createElement("main", null, "page"));
    const { options } = createDispatchOptions({
      buildPageElement,
      dynamicConfig: "force-dynamic",
      dynamicParamsConfig: false,
      async generateStaticParams() {
        return [{ region: "SE" }, { region: "DE" }];
      },
      isProduction: true,
      params: { region: "FR" },
      route: createRoute({ isDynamic: true, params: ["region"] }),
    });

    const response = await dispatchAppPage(options);

    expect(response.status).toBe(200);
    expect(buildPageElement).toHaveBeenCalled();
  });

  it('renders dynamic = "error" routes without generateStaticParams', async () => {
    const buildPageElement = vi.fn(async () => React.createElement("main", null, "page"));
    const { options } = createDispatchOptions({
      buildPageElement,
      dynamicConfig: "error",
      route: createRoute({ isDynamic: true, params: ["slug"] }),
    });

    const response = await dispatchAppPage(options);

    expect(response.status).toBe(200);
    expect(buildPageElement).toHaveBeenCalled();
  });

  for (const dynamicParamsConfig of [undefined, true] as const) {
    it(`renders unknown generated params under dynamic = "error" when dynamicParams is ${
      dynamicParamsConfig === undefined ? "implicit" : "true"
    }`, async () => {
      const buildPageElement = vi.fn(async () => React.createElement("main", null, "page"));
      const { options } = createDispatchOptions({
        buildPageElement,
        dynamicConfig: "error",
        dynamicParamsConfig,
        async generateStaticParams() {
          return [{ slug: "known" }];
        },
        route: createRoute({ isDynamic: true, params: ["slug"] }),
      });

      const response = await dispatchAppPage(options);

      expect(response.status).toBe(200);
      expect(buildPageElement).toHaveBeenCalled();
    });
  }

  it('returns not found for unknown generated params under dynamic = "error" when dynamicParams is false', async () => {
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("unknown static params should not render the page");
      },
      dynamicConfig: "error",
      dynamicParamsConfig: false,
      async generateStaticParams() {
        return [{ slug: "known" }];
      },
      route: createRoute({ isDynamic: true, params: ["slug"] }),
    });

    const response = await dispatchAppPage(options);

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("This page could not be found");
  });

  // Next.js enforces `dynamicParams = false` only where it prerenders the
  // route's paths: where the last dynamic segment has a generator, or the
  // generators give every param.
  // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/static-paths/app.ts
  describe("dynamicParams = false where Next.js prerenders the route", () => {
    // app/club/[slug]/pics/[id]/page.tsx
    const clubRoute = () =>
      createRoute({
        isDynamic: true,
        params: ["slug", "id"],
        pattern: "/club/[slug]/pics/[id]",
        routeSegments: ["club", "[slug]", "pics", "[id]"],
      });
    const dispatchClub = (
      id: string,
      overrides: CreateDispatchOptionsOverrides = {},
      generateStaticParams: DispatchOptions["generateStaticParams"] = null,
    ) => {
      const { options } = createDispatchOptions({
        cleanPathname: `/club/acme/pics/${id}`,
        dynamicParamsConfig: false,
        params: { id, slug: "acme" },
        route: clubRoute(),
        ...overrides,
      });
      // The route's own layouts' and page's generators, in order.
      return dispatchAppPage({ ...options, generateStaticParams });
    };
    const ownerGenerator = (rows: Record<string, string>[]) => ({
      chained: true as const,
      generateStaticParams: async () => rows,
      parentParamNames: [],
    });

    it("renders any params when the last dynamic segment has no generator", async () => {
      for (const isProduction of [true, false]) {
        expect((await dispatchClub("2", { isProduction })).status).toBe(200);
        // The owner's generator gives only `slug`.
        const response = await dispatchClub("2", { isProduction }, [
          ownerGenerator([{ slug: "acme" }]),
        ]);
        expect(response.status).toBe(200);
      }
    });

    it("rejects a miss when an ancestor's generator gives every param", async () => {
      const generators = [ownerGenerator([{ id: "1", slug: "acme" }])];
      for (const isProduction of [true, false]) {
        expect((await dispatchClub("1", { isProduction }, generators)).status).toBe(200);
        expect((await dispatchClub("2", { isProduction }, generators)).status).toBe(404);
      }
    });

    // Next.js prerenders such a route, so vinext stores a production miss
    // once its check shows every parent's rows have every param, and serves
    // the entry without running a generator.
    it("stores a route whose generators give every param and serves it without running them", async () => {
      const cache = new Map<string, ISRCacheEntry>();
      const isrGet = vi.fn<DispatchOptions["isrGet"]>(async (key) => cache.get(key) ?? null);
      const isrSet = vi.fn<DispatchOptions["isrSet"]>(async (key, data) => {
        cache.set(key, { isStale: false, value: { lastModified: Date.now(), value: data } });
      });
      const generateStaticParams = vi.fn(async () => [
        { id: "1", slug: "acme" },
        { id: "3", slug: "beta" },
      ]);
      const generators = [{ chained: true as const, generateStaticParams, parentParamNames: [] }];
      const dispatch = async (overrides: CreateDispatchOptionsOverrides = {}) => {
        const waitUntilPromises: Promise<unknown>[] = [];
        const context: ExecutionContextLike = {
          waitUntil(promise) {
            waitUntilPromises.push(promise);
          },
        };
        const response = await runWithExecutionContext(context, () =>
          dispatchClub(
            "1",
            { hasAnyGenerateStaticParams: true, isProduction: true, isrGet, isrSet, ...overrides },
            generators,
          ),
        );
        await response.text();
        await Promise.all(waitUntilPromises);
        return response;
      };

      const miss = await dispatch();
      expect(miss.headers.get("x-vinext-cache")).toBe("MISS");
      expect(isrSet).toHaveBeenCalledWith(
        "html:/club/acme/pics/1",
        expect.objectContaining({ kind: "APP_PAGE" }),
        expect.anything(),
      );
      expect(generateStaticParams).toHaveBeenCalledTimes(1);

      const hit = await dispatch();
      expect(hit.headers.get("x-vinext-cache")).toBe("HIT");
      expect(generateStaticParams).toHaveBeenCalledTimes(1);

      // A POST renders without the cache, as Next.js renders it.
      isrGet.mockClear();
      isrSet.mockClear();
      const post = await dispatch({
        request: new Request("https://example.test/club/acme/pics/1", { method: "POST" }),
      });
      expect(post.status).toBe(200);
      expect(isrGet).not.toHaveBeenCalled();
      expect(isrSet).not.toHaveBeenCalled();
    });

    it("never stores a route whose generators give a row without a param", async () => {
      const isrGet = vi.fn<DispatchOptions["isrGet"]>(async () => null);
      const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
      const waitUntilPromises: Promise<unknown>[] = [];
      const context: ExecutionContextLike = {
        waitUntil(promise) {
          waitUntilPromises.push(promise);
        },
      };
      const response = await runWithExecutionContext(context, () =>
        dispatchClub(
          "1",
          { hasAnyGenerateStaticParams: true, isProduction: true, isrGet, isrSet },
          [ownerGenerator([{ id: "1", slug: "acme" }, { slug: "other" }])],
        ),
      );
      await response.text();
      await Promise.all(waitUntilPromises);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(isrSet).not.toHaveBeenCalled();
    });

    it("never stores a route where another parent's rows lack a param", async () => {
      const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
      const ids = vi.fn(async ({ params }: { params: Record<string, unknown> }) =>
        params.slug === "acme" ? [{ id: "1" }] : [],
      );
      const waitUntilPromises: Promise<unknown>[] = [];
      const context: ExecutionContextLike = {
        waitUntil(promise) {
          waitUntilPromises.push(promise);
        },
      };
      const response = await runWithExecutionContext(context, () =>
        dispatchClub(
          "1",
          {
            hasAnyGenerateStaticParams: true,
            isProduction: true,
            isrGet: async () => null,
            isrSet,
          },
          [
            ownerGenerator([{ slug: "acme" }, { slug: "other" }]),
            { chained: true, generateStaticParams: ids, parentParamNames: ["slug"] },
          ],
        ),
      );
      await response.text();
      await Promise.all(waitUntilPromises);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(ids.mock.calls.map(([{ params }]) => params.slug)).toEqual(["acme", "other"]);
      expect(isrSet).not.toHaveBeenCalled();
    });

    // A stored payload stays whole for every client that reads it.
    it("renders every layout for a navigation it stores", async () => {
      const mountedLayoutsFor = async (rows: Record<string, string>[]) => {
        const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () =>
          React.createElement("main", null, "page"),
        );
        const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
        const waitUntilPromises: Promise<unknown>[] = [];
        const context: ExecutionContextLike = {
          waitUntil(promise) {
            waitUntilPromises.push(promise);
          },
        };
        const response = await runWithExecutionContext(context, () =>
          dispatchClub(
            "1",
            {
              buildPageElement,
              hasAnyGenerateStaticParams: true,
              isProduction: true,
              isRscRequest: true,
              isrGet: async () => null,
              isrSet,
              request: new Request("https://example.test/club/acme/pics/1", {
                headers: {
                  [NEXT_ROUTER_STATE_TREE_HEADER]: encodeURIComponent(
                    JSON.stringify(["", { children: ["club", {}, null, "refetch"] }]),
                  ),
                },
              }),
              route: { ...clubRoute(), layouts: [{}], layoutTreePositions: [0] },
            },
            [ownerGenerator(rows)],
          ),
        );
        await response.text();
        await Promise.all(waitUntilPromises);
        const mountedLayouts = buildPageElement.mock.calls[0]?.[4]?.mountedLayouts;
        return { mountedLayouts: mountedLayouts ? [...mountedLayouts] : null, isrSet };
      };

      const stored = await mountedLayoutsFor([{ id: "1", slug: "acme" }]);
      expect(stored.mountedLayouts).toBeNull();
      expect(stored.isrSet).toHaveBeenCalledWith(
        "rsc:/club/acme/pics/1",
        expect.anything(),
        expect.anything(),
      );
      const mixed = await mountedLayoutsFor([{ id: "1", slug: "acme" }, { slug: "other" }]);
      expect(mixed.mountedLayouts).toEqual(["layout:/"]);
      expect(mixed.isrSet).not.toHaveBeenCalled();
    });

    it("reports the route's generators to the deploy probe", async () => {
      for (const [rows, expected] of [
        [[{ id: "1", slug: "acme" }], undefined],
        [[{ id: "1", slug: "acme" }, { slug: "other" }], "route is not statically generated"],
      ] as const) {
        const context: ExecutionContextLike = { waitUntil() {} };
        const state: RouteCacheabilityState = {
          captureDeadlineAt: Date.now() + 10_000,
          mode: "probe",
        };
        Reflect.set(context, CACHEABILITY_REQUEST_STATE, state);
        const response = await runWithExecutionContext(context, () =>
          dispatchClub("1", { hasAnyGenerateStaticParams: true, isProduction: true }, [
            ownerGenerator([...rows]),
          ]),
        );
        await response.text();
        expect(state.patternDynamicReason).toBe(expected);
      }
    });

    it("renders any params when one generated row lacks a param", async () => {
      const response = await dispatchClub("2", {}, [
        ownerGenerator([{ id: "1", slug: "acme" }, { slug: "other" }]),
      ]);
      expect(response.status).toBe(200);
    });

    it("rejects a miss of an ungenerated last segment with cacheComponents", async () => {
      const response = await dispatchClub("2", {
        isProduction: false,
        pprRuntime: appPagePprRuntime,
      });
      expect(response.status).toBe(404);
    });

    for (const dynamicConfig of ["force-static", "error"]) {
      it(`rejects a miss of an ungenerated last segment with dynamic = "${dynamicConfig}" in production`, async () => {
        const generators = [ownerGenerator([{ slug: "acme" }])];
        expect(
          (await dispatchClub("2", { dynamicConfig, isProduction: true }, generators)).status,
        ).toBe(404);
        // `next dev` builds no paths for it.
        expect(
          (await dispatchClub("2", { dynamicConfig, isProduction: false }, generators)).status,
        ).toBe(200);
      });
    }

    it("renders any params of a production revalidate = 0 route", async () => {
      const generators = [ownerGenerator([{ id: "1", slug: "acme" }])];
      for (const dynamicConfig of [undefined, "force-static"]) {
        const dispatch = (isProduction: boolean) =>
          dispatchClub(
            "2",
            { dynamicConfig, hasGenerateStaticParams: true, isProduction, revalidateSeconds: 0 },
            generators,
          );
        expect((await dispatch(true)).status).toBe(200);
        // `next dev` still checks the generated params.
        expect((await dispatch(false)).status).toBe(404);
      }
    });

    it("renders any params of an edge-runtime page", async () => {
      const generators = [ownerGenerator([{ id: "1", slug: "acme" }])];
      for (const isProduction of [true, false]) {
        const response = await dispatchClub(
          "2",
          { hasGenerateStaticParams: true, isProduction, isStaticGenerationEdgeRuntime: true },
          generators,
        );
        expect(response.status).toBe(200);
      }
    });
  });

  it("serves intercepted RSC source-route payloads with middleware response state", async () => {
    const sourceRoute = createRoute({
      params: [],
      pattern: "/feed",
      routeSegments: ["feed"],
      slots: {
        "modal@app/feed/@modal": {
          page: { default: "modal-page" },
          slotParamNames: ["id"],
          slotPatternParts: ["photos", ":id"],
        },
        "sidebar@app/feed/@sidebar": {
          page: { default: "sidebar-page" },
          slotParamNames: ["catchAll"],
          slotPatternParts: [":catchAll+"],
        },
      },
    });
    const currentRoute = createRoute({
      isDynamic: true,
      params: ["id"],
      pattern: "/photos/[id]",
    });
    const middlewareHeaders = new Headers({ "x-from-middleware": "yes" });
    const setNavigationContext = vi.fn();
    let capturedInterceptOpts: Parameters<DispatchOptions["buildPageElement"]>[2];
    const { options } = createDispatchOptions({
      cleanPathname: "/photos/123",
      isProduction: true,
      async buildPageElement(route, params, opts) {
        capturedInterceptOpts = opts;
        return `${route.pattern}:${JSON.stringify(params)}:${opts?.interceptSlotKey ?? "direct"}`;
      },
      isRscRequest: true,
      middlewareContext: {
        headers: middlewareHeaders,
        status: 202,
      },
      renderToReadableStream(element) {
        if (typeof element !== "string") {
          throw new Error("expected intercepted payload to be rendered from a string element");
        }
        return createStream([element]);
      },
      route: currentRoute,
      searchParams: new URLSearchParams("from=feed"),
      setNavigationContext,
    });

    const response = await dispatchAppPage({
      ...options,
      findIntercept() {
        return {
          interceptBranchSegments: ["(.)photos", "[id]"],
          interceptionGraphId: "graph-interception:/feed->/photos/:id",
          matchedParams: { id: "123" },
          notFound: { default: "modal-not-found" },
          notFoundTreePosition: 2,
          page: { default: "modal-page" },
          slotKey: "modal@app/feed/@modal",
          sourceRouteIndex: 1,
        };
      },
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1 ? sourceRoute : undefined;
      },
    });

    expect(response.status).toBe(202);
    expect(response.headers.get("content-type")).toBe("text/x-component");
    expect(response.headers.get("x-from-middleware")).toBe("yes");
    // As in Next.js, the interception is its own route, /feed/(.)photos/[id],
    // which is dynamic without generateStaticParams, so it's never cacheable.
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    // The client's useParams() reads the target's params from this header.
    expect(response.headers.get("x-vinext-params")).toBe(
      encodeURIComponent(JSON.stringify({ id: "123", catchAll: ["photos", "123"] })),
    );
    await expect(response.text()).resolves.toBe("/feed:{}:modal@app/feed/@modal");
    expect(capturedInterceptOpts).toMatchObject({
      interceptGraphId: "graph-interception:/feed->/photos/:id",
      interceptBranchSegments: ["(.)photos", "[id]"],
      interceptNotFound: { default: "modal-not-found" },
      interceptNotFoundTreePosition: 2,
    });
    expect(setNavigationContext).toHaveBeenLastCalledWith({
      params: { id: "123", catchAll: ["photos", "123"] },
      pathname: "/photos/123",
      searchParams: new URLSearchParams("from=feed"),
    });
  });

  it("sends the never-cache header on intercepted RSC of an interception that can't be static", async () => {
    // app/feed/@modal/(.)photos/[id]/page.tsx generates its params, so the
    // interception is static unless app/feed/layout.tsx sets
    // dynamic = "force-dynamic". app/feed/page.tsx isn't part of it. Dev
    // shows the classification: production never caches an interception
    // that can read the request.
    const dispatchWithFeedLayout = async (layout: TestRoute["layouts"][number]) => {
      const sourceRoute = createRoute({
        layouts: [layout],
        page: { default: () => null, dynamic: "force-dynamic" },
        params: [],
        pattern: "/feed",
        routeSegments: ["feed"],
      });
      const currentRoute = createRoute({
        isDynamic: true,
        params: ["id"],
        pattern: "/photos/[id]",
        routeSegments: ["photos", "[id]"],
      });
      const { options } = createDispatchOptions({
        async buildPageElement(route) {
          return route.pattern;
        },
        cleanPathname: "/photos/123",
        findIntercept: () => ({
          matchedParams: { id: "123" },
          page: { default: "modal-page", generateStaticParams: async () => [{ id: "123" }] },
          slotKey: "modal@app/feed/@modal",
          sourceRouteIndex: 1,
        }),
        getSourceRoute(sourceRouteIndex) {
          return sourceRouteIndex === 1 ? sourceRoute : undefined;
        },
        isProduction: false,
        isRscRequest: true,
        renderToReadableStream(element) {
          return createStream([typeof element === "string" ? element : "unexpected-element"]);
        },
        route: currentRoute,
      });
      const response = await dispatchAppPage(options);
      await expect(response.text()).resolves.toBe("/feed");
      return { options, response };
    };

    const staticResponse = await dispatchWithFeedLayout({ default: () => null });
    expect(staticResponse.response.headers.get("cache-control")).toBeNull();

    const { options, response } = await dispatchWithFeedLayout({
      default: () => null,
      dynamic: "force-dynamic",
    });
    expect(response.headers.get("cache-control")).toBe("no-store, must-revalidate");
    const productionResponse = await dispatchAppPage({ ...options, isProduction: true });
    expect(productionResponse.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    await productionResponse.text();
  });

  // A source without the slot renders the whole intercepting route: the
  // owner's default in its children and the other slots' defaults, whatever
  // the owner's own pathname matches there. Their segment config is the
  // interception's, and its response is never stored.
  it("classifies a whole intercepting route by the segments it renders", async () => {
    const dispatchWithOwnerDefault = async (ownerDefault: TestRoute["layouts"][number]) => {
      const isrSet = vi.fn(async () => {});
      const ensureRouteLoaded = vi.fn();
      const ownerRoute = createRoute({
        isDynamic: true,
        layouts: [{ default: () => null }],
        layoutTreePositions: [2],
        page: { default: () => null, dynamic: "force-dynamic" },
        params: ["slug"],
        pattern: "/club/[slug]",
        routeSegments: ["club", "[slug]"],
        slots: {
          "modal@app/club/[slug]/@modal": {
            default: { default: () => null },
            layoutIndex: 0,
            ownerTreePosition: 2,
          },
          "sidebar@app/club/[slug]/@sidebar": {
            default: { default: () => null },
            layoutIndex: 0,
            ownerTreePosition: 2,
            page: { default: () => null, dynamic: "force-dynamic" },
          },
        },
      });
      const { options } = createDispatchOptions({
        async buildPageElement(route) {
          return route.pattern;
        },
        cleanPathname: "/club/static/pics/1",
        ensureRouteLoaded,
        findIntercept: () => ({
          interceptBranchSegments: ["(.)pics", "[id]"],
          matchedParams: { id: "1", slug: "static" },
          ownerDefault,
          page: {
            default: "pic-modal",
            generateStaticParams: async () => [{ slug: "static", id: "1" }],
          },
          rendersWholeInterceptingRoute: true,
          slotKey: "modal@app/club/[slug]/@modal",
          sourceMatchedParams: { slug: "static" },
          sourceRouteIndex: 1,
        }),
        getSourceRoute(sourceRouteIndex) {
          return sourceRouteIndex === 1 ? ownerRoute : undefined;
        },
        interceptionContext: "/club/static",
        isProduction: false,
        isRscRequest: true,
        isrSet,
        renderToReadableStream(element) {
          return createStream([typeof element === "string" ? element : "unexpected-element"]);
        },
        route: createRoute({
          isDynamic: true,
          params: ["slug", "id"],
          pattern: "/club/[slug]/pics/[id]",
          routeSegments: ["club", "[slug]", "pics", "[id]"],
        }),
      });
      const response = await dispatchAppPage(options);
      await expect(response.text()).resolves.toBe("/club/[slug]");
      expect(isrSet).not.toHaveBeenCalled();
      // It loads only the modules it renders.
      expect(ensureRouteLoaded).toHaveBeenCalledWith(
        ownerRoute,
        expect.objectContaining({ rendersWholeInterceptingRoute: true }),
      );
      return { options, response };
    };

    // The owner's page and its sidebar page aren't part of it.
    const staticResponse = await dispatchWithOwnerDefault({ default: () => null });
    expect(staticResponse.response.headers.get("cache-control")).toBeNull();

    const { options, response } = await dispatchWithOwnerDefault({
      default: () => null,
      dynamic: "force-dynamic",
    });
    expect(response.headers.get("cache-control")).toBe("no-store, must-revalidate");
    const productionResponse = await dispatchAppPage({ ...options, isProduction: true });
    expect(productionResponse.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    await productionResponse.text();
  });

  // Next.js's interception rewrite renders the intercepting route under the
  // values it captures from the source, root params included.
  it("gives a whole intercepting route its source's root params", async () => {
    let rendered: unknown = null;
    const ownerRoute = createRoute({
      isDynamic: true,
      layouts: [{ default: () => null }],
      layoutTreePositions: [3],
      page: { default: () => null },
      params: ["lang", "slug"],
      pattern: "/[lang]/club/[slug]",
      rootParamNames: ["lang"],
      routeSegments: ["[lang]", "club", "[slug]"],
      slots: {
        "modal@app/[lang]/club/[slug]/@modal": {
          default: { default: () => null },
          layoutIndex: 0,
          ownerTreePosition: 3,
        },
      },
    });
    const { options } = createDispatchOptions({
      async buildPageElement(route, params) {
        rendered = { lang: await getRootParam("lang"), params, pattern: route.pattern };
        return route.pattern;
      },
      cleanPathname: "/fr/club/static/pics/1",
      findIntercept: () => ({
        interceptBranchSegments: ["(.)pics", "[id]"],
        matchedParams: { id: "1", lang: "en", slug: "static" },
        page: { default: "pic-modal" },
        rendersWholeInterceptingRoute: true,
        slotKey: "modal@app/[lang]/club/[slug]/@modal",
        sourceMatchedParams: { lang: "en", slug: "static" },
        sourceRouteIndex: 1,
      }),
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1 ? ownerRoute : undefined;
      },
      interceptionContext: "/en/club/static",
      isRscRequest: true,
      params: { id: "1", lang: "fr", slug: "static" },
      renderToReadableStream(element) {
        return createStream([typeof element === "string" ? element : "unexpected-element"]);
      },
      route: createRoute({
        isDynamic: true,
        params: ["lang", "slug", "id"],
        pattern: "/[lang]/club/[slug]/pics/[id]",
        rootParamNames: ["lang"],
        routeSegments: ["[lang]", "club", "[slug]", "pics", "[id]"],
      }),
      rootParams: { lang: "fr" },
    });
    const response = await runWithRequestContext(
      createRequestContext({ rootParams: { lang: "fr" } }),
      () => dispatchAppPage(options),
    );
    await expect(response.text()).resolves.toBe("/[lang]/club/[slug]");
    expect(rendered).toEqual({
      lang: "en",
      params: { lang: "en", slug: "static" },
      pattern: "/[lang]/club/[slug]",
    });
  });

  // A catch-all owner (`app/club/[...path]` beside `@modal/(.)pics/[id]`)
  // also matches the target, so the whole intercepting route renders through
  // the matched route's own render, under the config of what it renders.
  it("classifies a whole intercepting route of the matched route by the segments it renders", async () => {
    const dispatchWithOwnerDefault = async (
      ownerDefault: TestRoute["layouts"][number],
      isProduction: boolean,
    ) => {
      const isrSet = vi.fn(async () => {});
      const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () => ({
        "page:/club/[...path]": "page",
      }));
      const route = createRoute({
        isDynamic: true,
        layouts: [{ default: () => null }],
        layoutTreePositions: [1],
        page: { default: () => null },
        params: ["path"],
        pattern: "/club/[...path]",
        routeSegments: ["club", "[...path]"],
        slots: {
          "modal@app/club/@modal": {
            default: { default: () => null },
            layoutIndex: 0,
            ownerTreePosition: 1,
          },
        },
      });
      const { options } = createDispatchOptions({
        buildPageElement,
        cleanPathname: "/club/pics/1",
        findIntercept: () => ({
          interceptBranchSegments: ["(.)pics", "[id]"],
          matchedParams: { id: "1" },
          ownerDefault,
          page: { default: "pic-modal", generateStaticParams: async () => [{ id: "1" }] },
          rendersWholeInterceptingRoute: true,
          slotKey: "modal@app/club/@modal",
          sourceMatchedParams: {},
          sourceRouteIndex: 0,
        }),
        getSourceRoute: () => route,
        interceptionContext: "/club",
        isProduction,
        isRscRequest: true,
        isrSet,
        params: { path: ["pics", "1"] },
        route,
      });
      const response = await dispatchAppPage(options);
      await response.text();
      expect(buildPageElement.mock.calls[0]?.[2]).toMatchObject({
        rendersWholeInterceptingRoute: true,
      });
      return { cacheControl: response.headers.get("cache-control"), isrSet };
    };

    // Dev answers every App page response with `no-store` (vercel/next.js#97505,
    // our DEV_DOCUMENT_CACHE_CONTROL), so the classification shows only in
    // production. A static intercept is stored under its interception
    // context's key, as Next.js 16.4.6 stores the rewritten interception
    // route under its own `ssgCacheKey` and varies the response on Next-Url
    // (build/templates/app-page-runtime.ts:719-739, 808-812). Its MISS waits
    // for that entry and carries its `revalidate = false` policy (2089-2117).
    await expect(dispatchWithOwnerDefault({ default: () => null }, true)).resolves.toMatchObject({
      cacheControl: "s-maxage=31536000, stale-while-revalidate",
    });
    await expect(
      dispatchWithOwnerDefault({ default: () => null, dynamic: "force-dynamic" }, true),
    ).resolves.toMatchObject({
      cacheControl: "private, no-cache, no-store, max-age=0, must-revalidate",
    });
    const production = await dispatchWithOwnerDefault({ default: () => null, revalidate: 0 }, true);
    expect(production.cacheControl).toBe("private, no-cache, no-store, max-age=0, must-revalidate");
    expect(production.isrSet).not.toHaveBeenCalled();
  });

  // A whole intercepting route renders as its own tree: down to the slot
  // owner's folder, with the owner's `default` as its page and the other
  // slots' defaults. So none of a route group's files below the owner catches
  // its errors or wraps its fallbacks, and neither the owner's page nor another
  // slot's page heads them, even once an earlier render of the owner's own
  // page loaded them. Here `club/[...path]/@modal` sits beside
  // `club/[...path]/(group)/page.tsx`.
  const dispatchWholeRouteOverGroup = async (
    buildError: Error,
    {
      hasOwnerNotFound = false,
      renderFallback,
    }: {
      hasOwnerNotFound?: boolean;
      renderFallback?: DispatchOptions["renderHttpAccessFallbackPage"];
    } = {},
  ) => {
    const ownerLayout = { default: () => null };
    const groupLayout = { default: () => null };
    const ownerNotFound = { default: () => null };
    const groupNotFound = { default: () => null };
    const ownerPage = { default: () => null, generateMetadata: vi.fn(() => ({ title: "Page" })) };
    const sidePage = { default: () => null, generateMetadata: vi.fn(() => ({ title: "Side" })) };
    const sideDefault = {
      default: () => null,
      generateMetadata: vi.fn(() => ({ title: "Side default" })),
    };
    const ownerDefault = {
      default: () => null,
      generateMetadata: vi.fn(() => ({ description: "Club", title: "Club default" })),
    };
    const interceptPage = {
      default: () => null,
      generateMetadata: vi.fn(() => ({ title: "Pic" })),
    };
    const route = createRoute({
      errors: [null, { default: () => null }],
      isDynamic: true,
      layouts: [ownerLayout, groupLayout],
      layoutTreePositions: [2, 3],
      notFound: groupNotFound,
      notFoundTreePosition: 3,
      notFounds: [hasOwnerNotFound ? ownerNotFound : null, groupNotFound],
      page: ownerPage,
      params: ["path"],
      pattern: "/club/[...path]",
      routeSegments: ["club", "[...path]", "(group)"],
      segmentNotFounds: hasOwnerNotFound ? [ownerNotFound, groupNotFound] : [groupNotFound],
      segmentNotFoundTreePositions: hasOwnerNotFound ? [2, 3] : [3],
      slots: {
        "modal@app/club/[...path]/@modal": {
          default: { default: () => null },
          layoutIndex: 0,
          ownerTreePosition: 2,
        },
        "side@app/club/[...path]/@side": {
          default: sideDefault,
          layoutIndex: 0,
          ownerTreePosition: 2,
          page: sidePage,
        },
      },
    });
    const renderErrorBoundaryPage = vi.fn<DispatchOptions["renderErrorBoundaryPage"]>(
      async () => new Response("<html>error</html>", { status: 500 }),
    );
    const renderHttpAccessFallbackPage = vi.fn<DispatchOptions["renderHttpAccessFallbackPage"]>(
      renderFallback ?? (async () => new Response("<html>not found</html>", { status: 404 })),
    );
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw buildError;
      },
      cleanPathname: "/club/a/pics/1",
      findIntercept: () => ({
        interceptBranchSegments: ["(.)pics", "[id]"],
        matchedParams: { id: "1" },
        ownerDefault,
        page: interceptPage,
        rendersWholeInterceptingRoute: true,
        slotKey: "modal@app/club/[...path]/@modal",
        sourceMatchedParams: { path: ["a"] },
        sourceRouteIndex: 0,
      }),
      getSourceRoute: () => route,
      interceptionContext: "/club/a",
      isRscRequest: true,
      params: { path: ["a", "pics", "1"] },
      route,
    });
    options.renderErrorBoundaryPage = renderErrorBoundaryPage;
    options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;
    const response = await dispatchAppPage(options);
    return {
      interceptPage,
      ownerDefault,
      ownerLayout,
      ownerNotFound,
      ownerPage,
      renderErrorBoundaryPage,
      renderHttpAccessFallbackPage,
      response,
      sideDefault,
      sidePage,
    };
  };
  const createNotFoundSignal = () =>
    Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), {
      digest: "NEXT_HTTP_ERROR_FALLBACK;404",
    });

  it.each([
    { name: "the owner's not-found", hasOwnerNotFound: true },
    { name: "the built-in not-found", hasOwnerNotFound: false },
  ])(
    "renders a whole intercepting route's notFound() in $name, not a deeper group's",
    async ({ hasOwnerNotFound }) => {
      const { ownerLayout, ownerNotFound, renderHttpAccessFallbackPage, response } =
        await dispatchWholeRouteOverGroup(createNotFoundSignal(), { hasOwnerNotFound });

      expect(response.status).toBe(404);
      expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
        404,
        expect.objectContaining({
          boundaryModule: hasOwnerNotFound ? ownerNotFound : DEFAULT_NOT_FOUND_MODULE,
          headLayouts: [ownerLayout],
          layouts: [ownerLayout],
          route: expect.objectContaining({
            layouts: [ownerLayout],
            notFound: hasOwnerNotFound ? ownerNotFound : null,
          }),
        }),
        null,
      );
    },
  );

  it("renders a whole intercepting route's error page without a deeper group's files", async () => {
    const buildError = new Error("intercepting page failed");
    const { ownerLayout, renderErrorBoundaryPage, response } =
      await dispatchWholeRouteOverGroup(buildError);

    expect(response.status).toBe(500);
    expect(renderErrorBoundaryPage).toHaveBeenCalledWith(
      buildError,
      undefined,
      { path: ["a"] },
      expect.objectContaining({
        errors: [null],
        layouts: [ownerLayout],
        routeSegments: ["club", "[...path]"],
      }),
      false,
    );
  });

  // The render threw before its head started, so the fallback resolves the
  // head as the whole intercepting route's render does: the owner's default
  // and then the intercepting page head it, not the owner's page, a slot's
  // page or another slot's default.
  it("heads a whole intercepting route's fallback without the pages it doesn't render", async () => {
    let payload: unknown = null;
    const {
      interceptPage,
      ownerDefault,
      ownerPage,
      renderHttpAccessFallbackPage,
      response,
      sideDefault,
      sidePage,
    } = await dispatchWholeRouteOverGroup(createNotFoundSignal(), {
      async renderFallback(statusCode, opts) {
        return renderAppPageHttpAccessFallback({
          boundaryModule: opts.boundaryModule ?? null,
          buildFontLinkHeader: () => "",
          clearRequestContext() {},
          createRscOnErrorHandler: () => () => null,
          getFontLinks: () => [],
          getFontPreloads: () => [],
          getFontStyles: () => [],
          getNavigationContext: () => null,
          headLayoutModules: opts.headLayouts ?? null,
          intercept: opts.intercept ?? null,
          isRscRequest: true,
          layoutModules: opts.layouts ?? null,
          loadSsrHandler: async () => ({ handleSsr: async (stream) => stream }),
          makeThenableParams: (params) => params,
          matchedParams: opts.matchedParams,
          metadataRoutes: [],
          middlewareContext: { headers: null, status: null },
          renderToReadableStream: (element) => {
            payload = element;
            return createStream(["flight"]);
          },
          request: new Request("https://example.test/club/a/pics/1"),
          requestUrl: "https://example.test/club/a/pics/1",
          resolveChildSegments: () => [],
          rootLayouts: [],
          route: opts.route,
          routeHead: opts.routeHead ?? null,
          statusCode,
        } as Parameters<typeof renderAppPageHttpAccessFallback>[0]);
      },
    });

    expect(response.status).toBe(404);
    await response.text();
    expect(ownerDefault.generateMetadata).toHaveBeenCalled();
    expect(interceptPage.generateMetadata).toHaveBeenCalled();
    expect(ownerPage.generateMetadata).not.toHaveBeenCalled();
    expect(sidePage.generateMetadata).not.toHaveBeenCalled();
    expect(sideDefault.generateMetadata).not.toHaveBeenCalled();
    // The intercepting page comes after the owner's default, so its title wins.
    const findMetadata = (node: unknown): Record<string, unknown> | null => {
      if (Array.isArray(node)) {
        for (const child of node) {
          const metadata = findMetadata(child);
          if (metadata) return metadata;
        }
        return null;
      }
      if (React.isValidElement<Record<string, unknown>>(node)) {
        return isUnknownRecord(node.props.metadata)
          ? node.props.metadata
          : findMetadata(Object.values(node.props));
      }
      return isUnknownRecord(node) ? findMetadata(Object.values(node)) : null;
    };
    expect(findMetadata(payload)).toMatchObject({ description: "Club", title: "Pic" });
    expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
      404,
      expect.objectContaining({
        route: expect.objectContaining({
          page: ownerDefault,
          slots: expect.objectContaining({
            "side@app/club/[...path]/@side": expect.objectContaining({
              default: sideDefault,
              page: null,
            }),
          }),
        }),
        routeHead: expect.objectContaining({ prepared: null }),
      }),
      null,
    );
  });

  // A matched page without a default export answers 500 before it renders,
  // and so do the owner `default` a whole intercepting route renders in its
  // place and its intercepting page, from another route or from the matched
  // route itself.
  it("answers a whole intercepting route's owner default or page without a default export as a page without one", async () => {
    const ownerRoute = createRoute({
      isDynamic: true,
      layouts: [{ default: () => null }],
      layoutTreePositions: [1],
      page: { default: () => null },
      params: ["path"],
      pattern: "/club/[...path]",
      routeSegments: ["club", "[...path]"],
      slots: {
        "modal@app/club/@modal": {
          default: { default: () => null },
          layoutIndex: 0,
          ownerTreePosition: 1,
        },
      },
    });
    const dispatchWithOwnerDefault = async (
      fromMatchedRoute: boolean,
      ownerDefault: Record<string, unknown> | null = { revalidate: 60 },
      page: Record<string, unknown> = {
        default: "pic-modal",
        generateStaticParams: async () => [{ id: "1" }],
      },
    ) => {
      const isrSet = vi.fn(async () => {});
      const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () => ({
        "page:/club/[...path]": "page",
      }));
      const route = fromMatchedRoute
        ? ownerRoute
        : createRoute({
            isDynamic: true,
            params: ["id"],
            pattern: "/club/pics/[id]",
            routeSegments: ["club", "pics", "[id]"],
          });
      const { options } = createDispatchOptions({
        buildPageElement,
        cleanPathname: "/club/pics/1",
        findIntercept: () => ({
          interceptBranchSegments: ["(.)pics", "[id]"],
          matchedParams: { id: "1" },
          ownerDefault,
          page,
          rendersWholeInterceptingRoute: true,
          slotKey: "modal@app/club/@modal",
          sourceMatchedParams: { path: ["a"] },
          sourceRouteIndex: 1,
        }),
        getSourceRoute: (sourceRouteIndex) => (sourceRouteIndex === 1 ? ownerRoute : undefined),
        interceptionContext: "/club/a",
        isProduction: true,
        isRscRequest: true,
        isrSet,
        params: fromMatchedRoute ? { path: ["pics", "1"] } : { id: "1" },
        route,
      });
      const response = await dispatchAppPage(options);
      // An owner without a `default` file renders nothing in its children.
      if (ownerDefault === null && page.default) {
        expect(response.status).toBe(200);
        expect(buildPageElement).toHaveBeenCalledOnce();
        return;
      }
      expect(response.status).toBe(500);
      await expect(response.text()).resolves.toBe("Page has no default export");
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(buildPageElement).not.toHaveBeenCalled();
      expect(isrSet).not.toHaveBeenCalled();
    };

    await dispatchWithOwnerDefault(false);
    await dispatchWithOwnerDefault(true);
    await dispatchWithOwnerDefault(false, null);
    await dispatchWithOwnerDefault(true, null);
    const pageWithoutDefault = { generateStaticParams: async () => [{ id: "1" }] };
    await dispatchWithOwnerDefault(false, { default: () => null }, pageWithoutDefault);
    await dispatchWithOwnerDefault(true, { default: () => null }, pageWithoutDefault);
    await dispatchWithOwnerDefault(false, null, pageWithoutDefault);
  });

  // Next.js's interception rewrite takes the source's captures for every
  // interception, so a source render's root params are the source's.
  it("gives a slot interception's source render the source's root params", async () => {
    let rendered: unknown = null;
    const sourceRoute = createRoute({
      layouts: [{ default: () => null }],
      layoutTreePositions: [1],
      params: ["lang"],
      pattern: "/[lang]/feed",
      rootParamNames: ["lang"],
      routeSegments: ["[lang]", "feed"],
      slots: {
        "modal@app/[lang]/feed/@modal": { layoutIndex: 0, ownerTreePosition: 2 },
      },
    });
    const { options } = createDispatchOptions({
      async buildPageElement(route, params) {
        rendered = { lang: await getRootParam("lang"), params, pattern: route.pattern };
        return route.pattern;
      },
      cleanPathname: "/fr/photos/1",
      findIntercept: () => ({
        matchedParams: { id: "1", lang: "fr" },
        page: { default: "photo-modal" },
        slotKey: "modal@app/[lang]/feed/@modal",
        sourceMatchedParams: { lang: "en" },
        sourceRouteIndex: 1,
      }),
      getSourceRoute: (sourceRouteIndex) => (sourceRouteIndex === 1 ? sourceRoute : undefined),
      interceptionContext: "/en/feed",
      isRscRequest: true,
      params: { id: "1", lang: "fr" },
      renderToReadableStream(element) {
        return createStream([typeof element === "string" ? element : "unexpected-element"]);
      },
      rootParams: { lang: "fr" },
      route: createRoute({
        isDynamic: true,
        params: ["lang", "id"],
        pattern: "/[lang]/photos/[id]",
        rootParamNames: ["lang"],
        routeSegments: ["[lang]", "photos", "[id]"],
      }),
    });
    const response = await runWithRequestContext(
      createRequestContext({ rootParams: { lang: "fr" } }),
      () => dispatchAppPage(options),
    );
    await expect(response.text()).resolves.toBe("/[lang]/feed");
    expect(rendered).toEqual({ lang: "en", params: { lang: "en" }, pattern: "/[lang]/feed" });
  });

  it("gives a same-route interception's source render the source's root params", async () => {
    // app/[lang]/shots/[id]/@modal/(.)photos/[pid] intercepts from the route
    // itself, under another root param.
    const renders: unknown[] = [];
    const route = createRoute({
      isDynamic: true,
      layouts: [{ default: () => null }],
      layoutTreePositions: [1],
      params: ["lang", "id"],
      pattern: "/[lang]/shots/[id]",
      rootParamNames: ["lang"],
      routeSegments: ["[lang]", "shots", "[id]"],
    });
    const { options } = createDispatchOptions({
      async buildPageElement(_route, params) {
        renders.push({ lang: await getRootParam("lang"), params });
        return React.createElement("main", null, "page");
      },
      cleanPathname: "/fr/shots/2",
      findIntercept: () => ({
        matchedParams: { id: "2", lang: "fr" },
        page: { default: "modal-page" },
        slotKey: "modal@app/[lang]/shots/[id]/@modal",
        sourceMatchedParams: { id: "1", lang: "en" },
        sourceRouteIndex: 0,
      }),
      getSourceRoute: (sourceRouteIndex) => (sourceRouteIndex === 0 ? route : undefined),
      interceptionContext: "/en/shots/1",
      isRscRequest: true,
      params: { id: "2", lang: "fr" },
      rootParams: { lang: "fr" },
      route,
    });
    const response = await runWithRequestContext(
      createRequestContext({ rootParams: { lang: "fr" } }),
      () => dispatchAppPage(options),
    );
    await response.text();
    expect(renders).toEqual([{ lang: "en", params: { id: "1", lang: "en" } }]);
  });

  it("renders a same-route interception source's error page under the source's params", async () => {
    const route = createRoute({
      isDynamic: true,
      layouts: [{ default: () => null }],
      layoutTreePositions: [1],
      params: ["lang", "id"],
      pattern: "/[lang]/shots/[id]",
      rootParamNames: ["lang"],
      routeSegments: ["[lang]", "shots", "[id]"],
    });
    const errorPages: unknown[] = [];
    const { options } = createDispatchOptions({
      async buildPageElement() {
        throw new Error("page failed");
      },
      cleanPathname: "/fr/shots/2",
      findIntercept: () => ({
        matchedParams: { id: "2", lang: "fr" },
        page: { default: "modal-page" },
        slotKey: "modal@app/[lang]/shots/[id]/@modal",
        sourceMatchedParams: { id: "1", lang: "en" },
        sourceRouteIndex: 0,
      }),
      getSourceRoute: (sourceRouteIndex) => (sourceRouteIndex === 0 ? route : undefined),
      interceptionContext: "/en/shots/1",
      isRscRequest: true,
      params: { id: "2", lang: "fr" },
      rootParams: { lang: "fr" },
      route,
    });
    options.renderErrorBoundaryPage = async (_error, _origin, params) => {
      errorPages.push({ lang: await getRootParam("lang"), params });
      return new Response("error page");
    };
    const response = await runWithRequestContext(
      createRequestContext({ rootParams: { lang: "fr" } }),
      () => dispatchAppPage(options),
    );
    await expect(response.text()).resolves.toBe("error page");
    // Its layouts and `next/root-params` agree on the source's values.
    expect(errorPages).toEqual([{ lang: "en", params: { id: "1", lang: "en" } }]);
  });

  // Next.js visits children before the other slots, and the last value wins,
  // so where only the parallel branches set a value, another slot's default
  // overrides the owner's.
  it("reads the other slots' defaults after a whole intercepting route's owner default", () => {
    const config = resolveAppPageInterceptSegmentConfig(
      {
        layouts: [{ default: () => null }],
        layoutTreePositions: [2],
        routeSegments: ["club", "[slug]"],
        slots: {
          "modal@app/club/[slug]/@modal": { layoutIndex: 0, ownerTreePosition: 2 },
          "sidebar@app/club/[slug]/@sidebar": {
            default: { default: () => null, dynamic: "error", fetchCache: "auto" },
            layoutIndex: 0,
            ownerTreePosition: 2,
          },
        },
      },
      {
        interceptBranchSegments: ["(.)pics", "[id]"],
        interceptOwnerDefault: {
          default: () => null,
          dynamic: "force-static",
          fetchCache: "default-cache",
        },
        interceptPage: { default: () => null },
        interceptSlotKey: "modal@app/club/[slug]/@modal",
        rendersWholeInterceptingRoute: true,
      },
    );
    expect(config.dynamicConfig).toBe("error");
    expect(config.fetchCacheMode).toBe("auto");
  });

  // club/[slug]/@modal/(.)pics beside club/[slug]/@side, from club/[slug],
  // where @side shows its page. Next.js classifies the interception from its
  // own tree, where @side renders its default.
  it("classifies an interception with the other slots' defaults", () => {
    const config = resolveAppPageInterceptSegmentConfig(
      {
        layouts: [{ default: () => null }],
        layoutTreePositions: [2],
        routeSegments: ["club", "[slug]"],
        slots: {
          "modal@app/club/[slug]/@modal": { layoutIndex: 0, name: "modal", ownerTreePosition: 2 },
          "side@app/club/[slug]/@side": {
            default: { default: () => null, generateStaticParams: async () => [] },
            layoutIndex: 0,
            name: "side",
            ownerTreePosition: 2,
            page: { default: () => null, runtime: "edge" },
          },
        },
      },
      {
        interceptBranchSegments: ["(.)pics"],
        interceptPage: { default: () => null },
        interceptSlotKey: "modal@app/club/[slug]/@modal",
      },
    );
    expect(config.hasAnyGenerateStaticParams).toBe(true);
    expect(config.hasGenerateStaticParams).toBe(true);
    expect(config.isStaticGenerationEdgeRuntime).toBe(false);
    expect(config.isStaticEligible).toBe(true);
  });

  // club/(children)/page.tsx beside club/@modal: like Next.js's, the whole
  // intercepting route's tree stops at club, whose default takes its children,
  // so neither the group's layout nor the defaults of the slots it owns render,
  // and their config doesn't apply.
  it.each<{ name: string; layout: Record<string, unknown>; sideDefault: Record<string, unknown> }>([
    {
      name: "a dynamic layout",
      layout: { dynamic: "force-dynamic", revalidate: 0 },
      sideDefault: {},
    },
    { name: "a force-static layout", layout: { dynamic: "force-static" }, sideDefault: {} },
    {
      name: "an edge layout with static params",
      layout: { generateStaticParams: () => [], runtime: "edge" },
      sideDefault: {},
    },
    {
      name: "a dynamic slot default",
      layout: {},
      sideDefault: { dynamic: "force-dynamic", revalidate: 0 },
    },
  ])(
    "ignores $name of a route group below a whole intercepting route's owner",
    ({ layout, sideDefault }) => {
      const config = resolveAppPageInterceptSegmentConfig(
        {
          layouts: [
            { default: () => null },
            { default: () => null },
            { default: () => null, ...layout },
          ],
          layoutTreePositions: [0, 1, 2],
          routeSegments: ["club", "(children)"],
          slots: {
            "modal@app/club/@modal": { layoutIndex: 1, ownerTreePosition: 1 },
            "side@app/club/(children)/@side": {
              default: { default: () => null, ...sideDefault },
              layoutIndex: 2,
              ownerTreePosition: 2,
            },
          },
        },
        {
          interceptBranchSegments: ["(.)pics"],
          interceptOwnerDefault: { default: () => null },
          interceptPage: { default: () => null },
          interceptSlotKey: "modal@app/club/@modal",
          rendersWholeInterceptingRoute: true,
        },
      );
      expect(config.dynamicConfig).toBeUndefined();
      expect(config.revalidateSeconds).toBeNull();
      expect(config.isEdgeRuntime).toBe(false);
      expect(config.isStaticGenerationEdgeRuntime).toBe(false);
      expect(config.hasAnyGenerateStaticParams).toBe(false);
      expect(config.isStaticEligible).toBe(true);
    },
  );

  it("keeps a source's layouts below the slot's owner out of a slot interception", async () => {
    // app/@modal/(.)photos/[id] intercepts from app/feed/page.tsx, whose
    // app/feed/layout.tsx sits below the root layout that owns @modal.
    const sourceRoute = createRoute({
      layouts: [{ default: () => null }, { default: () => null, dynamic: "force-dynamic" }],
      layoutTreePositions: [0, 1],
      params: [],
      pattern: "/feed",
      routeSegments: ["feed"],
      slots: {
        "modal@app/@modal": { layoutIndex: 0, ownerTreePosition: 0, page: { default: () => null } },
      },
    });
    const { options } = createDispatchOptions({
      async buildPageElement(route) {
        return route.pattern;
      },
      cleanPathname: "/photos/123",
      findIntercept: () => ({
        interceptBranchSegments: ["photos", "[id]"],
        matchedParams: { id: "123" },
        page: { default: "modal-page", generateStaticParams: async () => [{ id: "123" }] },
        slotKey: "modal@app/@modal",
        sourceRouteIndex: 1,
      }),
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1 ? sourceRoute : undefined;
      },
      isProduction: false,
      isRscRequest: true,
      renderToReadableStream(element) {
        return createStream([typeof element === "string" ? element : "unexpected-element"]);
      },
      route: createRoute({ params: ["id"], pattern: "/photos/[id]" }),
    });

    const response = await dispatchAppPage(options);

    await expect(response.text()).resolves.toBe("/feed");
    expect(response.headers.get("cache-control")).toBeNull();
    expect(setCurrentForceDynamicFetchDefault).toHaveBeenLastCalledWith(false);
  });

  describe("an interception's dynamicParams", () => {
    // app/club/[slug]/@modal/(.)pics/[id] beside app/club/[slug]/pics/[id],
    // intercepting from app/club/[slug]/page.tsx. Next.js checks the params
    // against the intercepting route's own segments, never the target page's.
    function createClubSource(overrides: Partial<TestRoute> = {}) {
      return createRoute({
        isDynamic: true,
        layouts: [{ default: () => null }],
        layoutTreePositions: [2],
        params: ["slug"],
        pattern: "/club/[slug]",
        routeSegments: ["club", "[slug]"],
        slots: {
          "modal@app/club/[slug]/@modal": { layoutIndex: 0, name: "modal", ownerTreePosition: 2 },
        },
        ...overrides,
      });
    }

    function createClubOptions(
      sourceRoute: TestRoute,
      interceptPage: Record<string, unknown>,
      overrides: Partial<CreateDispatchOptionsOverrides> = {},
      intercept: Record<string, unknown> = {},
    ) {
      const renderHttpAccessFallbackPage = vi.fn(
        async () => new Response("not found", { status: 404 }),
      );
      const { options } = createDispatchOptions({
        async buildPageElement(route) {
          return route.pattern;
        },
        cleanPathname: "/club/acme/pics/2",
        findIntercept: () => ({
          interceptBranchSegments: ["(.)pics", "[id]"],
          matchedParams: { id: "2", slug: "acme" },
          page: { default: "modal-page", ...interceptPage },
          slotKey: "modal@app/club/[slug]/@modal",
          sourceRouteIndex: 1,
          ...intercept,
        }),
        getSourceRoute: (sourceRouteIndex) => (sourceRouteIndex === 1 ? sourceRoute : undefined),
        interceptionContext: "/club/acme",
        isProduction: false,
        isRscRequest: true,
        params: { id: "2", slug: "acme" },
        renderToReadableStream(element) {
          return createStream([typeof element === "string" ? element : "unexpected-element"]);
        },
        route: createRoute({
          isDynamic: true,
          params: ["slug", "id"],
          pattern: "/club/[slug]/pics/[id]",
          routeSegments: ["club", "[slug]", "pics", "[id]"],
        }),
        ...overrides,
      });
      options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;
      return { options, renderHttpAccessFallbackPage };
    }

    it("intercepts a param only the target page rejects", async () => {
      const { options, renderHttpAccessFallbackPage } = createClubOptions(createClubSource(), {});
      const response = await dispatchAppPage({
        ...options,
        dynamicParamsConfig: false,
        generateStaticParams: async () => [{ id: "1", slug: "acme" }],
      });

      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe("/club/[slug]");
      expect(renderHttpAccessFallbackPage).not.toHaveBeenCalled();
    });

    it("rejects a param the intercepting page doesn't generate", async () => {
      const { options, renderHttpAccessFallbackPage } = createClubOptions(createClubSource(), {
        dynamicParams: false,
        generateStaticParams: async () => [{ id: "1", slug: "acme" }],
      });
      const response = await dispatchAppPage(options);

      expect(response.status).toBe(404);
      expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
        404,
        { matchedParams: {}, routeMiss: true },
        options.middlewareContext,
      );
    });

    it("loads the source route to read its owner layout's generators", async () => {
      // The owner layout allows only `other`; it loads with the source route.
      const sourceRoute = createClubSource({ layouts: [] });
      const ownerLayout: Record<string, unknown> = {
        default: () => null,
        dynamicParams: false,
        generateStaticParams: async () => [{ slug: "other" }],
      };
      const ensureRouteLoaded = vi.fn((route: TestRoute) => {
        if (route === sourceRoute) route.layouts = [ownerLayout];
        return route;
      });
      const { options, renderHttpAccessFallbackPage } = createClubOptions(
        sourceRoute,
        { generateStaticParams: async () => [{ id: "2" }] },
        { ensureRouteLoaded },
      );
      const response = await dispatchAppPage(options);

      expect(response.status).toBe(404);
      expect(renderHttpAccessFallbackPage).toHaveBeenCalledTimes(1);
      expect(ensureRouteLoaded).toHaveBeenCalledWith(
        sourceRoute,
        expect.objectContaining({ rendersInterceptionSource: true }),
      );
    });

    it("enforces an owner's dynamicParams only where the intercepting page generates params", async () => {
      const sourceRoute = createClubSource({
        layouts: [
          {
            default: () => null,
            dynamicParams: false,
            generateStaticParams: async () => [{ slug: "other" }],
          } as Record<string, unknown>,
        ],
      });
      const allowed = createClubOptions(sourceRoute, {});
      expect((await dispatchAppPage(allowed.options)).status).toBe(200);

      const rejected = createClubOptions(sourceRoute, {
        generateStaticParams: async () => [{ id: "2" }],
      });
      expect((await dispatchAppPage(rejected.options)).status).toBe(404);
    });

    it("intercepts when the intercepting page sets dynamicParams = false without a generator", async () => {
      // Next.js builds no paths for that route, so it renders any params.
      for (const ownerLayouts of [
        [],
        [{ default: () => null, generateStaticParams: async () => [{ slug: "acme" }] }],
      ]) {
        const { options, renderHttpAccessFallbackPage } = createClubOptions(
          createClubSource({ layouts: ownerLayouts as TestRoute["layouts"] }),
          { dynamicParams: false },
        );
        const response = await dispatchAppPage(options);

        expect(response.status).toBe(200);
        await expect(response.text()).resolves.toBe("/club/[slug]");
        expect(renderHttpAccessFallbackPage).not.toHaveBeenCalled();
      }
    });

    it("rejects an interception miss when the owner's generator gives every param", async () => {
      const generateStaticParams = vi.fn(async () => [{ id: "1", slug: "acme" }]);
      const sourceRoute = createClubSource({
        layouts: [{ default: () => null, generateStaticParams } as Record<string, unknown>],
      });
      const page = { dynamicParams: false };
      const hit = createClubOptions(
        sourceRoute,
        page,
        { cleanPathname: "/club/acme/pics/1" },
        {
          matchedParams: { id: "1", slug: "acme" },
        },
      );
      expect((await dispatchAppPage(hit.options)).status).toBe(200);

      const miss = createClubOptions(sourceRoute, page);
      expect((await dispatchAppPage(miss.options)).status).toBe(404);

      // Set only on the owner's layout, above the last dynamic segment, it
      // still applies.
      const ownerOnlyRoute = createClubSource({
        layouts: [
          { default: () => null, dynamicParams: false, generateStaticParams } as Record<
            string,
            unknown
          >,
        ],
      });
      const ownerOnly = createClubOptions(ownerOnlyRoute, {});
      expect((await dispatchAppPage(ownerOnly.options)).status).toBe(404);
    });

    it("intercepts any params when the intercepting route sets revalidate = 0 in production", async () => {
      const sourceRoute = createClubSource({
        layouts: [{ default: () => null, dynamicParams: false } as Record<string, unknown>],
      });
      const page = { generateStaticParams: async () => [{ id: "1" }], revalidate: 0 };
      const production = createClubOptions(sourceRoute, page, { isProduction: true });
      expect((await dispatchAppPage(production.options)).status).toBe(200);
      const dev = createClubOptions(sourceRoute, page, { isProduction: false });
      expect((await dispatchAppPage(dev.options)).status).toBe(404);
    });

    it("intercepts any params on an edge-runtime intercepting page", async () => {
      // A Node.js page would 404 `2`. (Next.js wants the generator in a layout
      // of the intercepting route, beside an edge page.)
      const sourceRoute = createClubSource({
        layouts: [{ default: () => null, dynamicParams: false } as Record<string, unknown>],
      });
      for (const isProduction of [true, false]) {
        const { options, renderHttpAccessFallbackPage } = createClubOptions(
          sourceRoute,
          { generateStaticParams: async () => [{ id: "1" }], runtime: "edge" },
          { isProduction },
        );
        const response = await dispatchAppPage(options);

        expect(response.status).toBe(200);
        expect(renderHttpAccessFallbackPage).not.toHaveBeenCalled();
      }
    });

    it("ignores the generators of a page another slot shows", async () => {
      const sourceRoute = createClubSource({
        slots: {
          "modal@app/club/[slug]/@modal": { layoutIndex: 0, name: "modal", ownerTreePosition: 2 },
          "side@app/club/[slug]/@side": {
            layoutIndex: 0,
            name: "side",
            ownerTreePosition: 2,
            page: {
              default: () => null,
              dynamicParams: false,
              generateStaticParams: async () => [{ slug: "other" }],
            } as Record<string, unknown>,
          },
        },
      });
      const { options, renderHttpAccessFallbackPage } = createClubOptions(sourceRoute, {});
      expect((await dispatchAppPage(options)).status).toBe(200);
      expect(renderHttpAccessFallbackPage).not.toHaveBeenCalled();
    });

    it("checks the defaults of the other slots and the owner", async () => {
      // The interception's own tree renders them, whatever the source shows.
      const staticOnly = (slug: string): Record<string, unknown> => ({
        default: () => null,
        dynamicParams: false,
        generateStaticParams: async () => [{ slug }],
      });
      const createSideSource = (sideDefault: Record<string, unknown>) =>
        createClubSource({
          slots: {
            "modal@app/club/[slug]/@modal": { layoutIndex: 0, name: "modal", ownerTreePosition: 2 },
            "side@app/club/[slug]/@side": {
              default: sideDefault,
              layoutIndex: 0,
              name: "side",
              ownerTreePosition: 2,
              page: { default: () => null },
            },
          },
        });
      const interceptPage = { generateStaticParams: async () => [{ id: "2" }] };

      for (const slug of ["acme", "other"]) {
        const side = createClubOptions(createSideSource(staticOnly(slug)), interceptPage);
        expect((await dispatchAppPage(side.options)).status).toBe(slug === "acme" ? 200 : 404);

        const owner = createClubOptions(
          createClubSource(),
          interceptPage,
          {},
          { ownerDefault: staticOnly(slug) },
        );
        expect((await dispatchAppPage(owner.options)).status).toBe(slug === "acme" ? 200 : 404);
      }

      // Above an intercepting page without generators, they don't enforce.
      const side = createClubOptions(createSideSource(staticOnly("other")), {});
      expect((await dispatchAppPage(side.options)).status).toBe(200);
    });

    it("chains the defaults' generators into the intercepting page's", async () => {
      const sourceRoute = createClubSource({
        slots: {
          "modal@app/club/[slug]/@modal": { layoutIndex: 0, name: "modal", ownerTreePosition: 2 },
          "side@app/club/[slug]/@side": {
            default: {
              default: () => null,
              generateStaticParams: async () => [{ slug: "acme" }, { slug: "other" }],
            } as Record<string, unknown>,
            layoutIndex: 0,
            name: "side",
            ownerTreePosition: 2,
          },
        },
      });
      for (const id of ["1", "2"]) {
        const { options } = createClubOptions(
          sourceRoute,
          {
            dynamicParams: false,
            generateStaticParams: async ({ params }: { params: { slug?: string } }) => [
              { id: params.slug === "acme" ? "1" : "2" },
            ],
          },
          {},
          { matchedParams: { id, slug: "acme" } },
        );
        expect((await dispatchAppPage(options)).status).toBe(id === "1" ? 200 : 404);
      }
    });

    it("runs the owner's default before the slot's layout", async () => {
      // app/club/[slug]/default.tsx and app/club/[slug]/@modal/layout.tsx
      const sourceRoute = createClubSource({
        slots: {
          "modal@app/club/[slug]/@modal": {
            layout: {
              default: () => null,
              generateStaticParams: async ({ params }: { params: { slug?: string } }) => [
                { id: params.slug === "acme" ? "1" : "2" },
              ],
            } as Record<string, unknown>,
            layoutIndex: 0,
            name: "modal",
            ownerTreePosition: 2,
          },
        },
      });
      for (const id of ["1", "2"]) {
        const { options } = createClubOptions(
          sourceRoute,
          { dynamicParams: false, generateStaticParams: async () => [{}] },
          {},
          {
            matchedParams: { id, slug: "acme" },
            ownerDefault: {
              default: () => null,
              generateStaticParams: async () => [{ slug: "acme" }],
            },
          },
        );
        expect((await dispatchAppPage(options)).status).toBe(id === "1" ? 200 : 404);
      }
    });

    it("reads the defaults beside a slot before its first segment", async () => {
      // app/club/[slug]/@modal/(.)[id] beside app/club/[slug]/@side/default.tsx
      const sourceRoute = createClubSource({
        slots: {
          "modal@app/club/[slug]/@modal": { layoutIndex: 0, name: "modal", ownerTreePosition: 2 },
          "side@app/club/[slug]/@side": {
            default: {
              default: () => null,
              dynamicParams: false,
              generateStaticParams: async () => [{ slug: "other" }],
            } as Record<string, unknown>,
            layoutIndex: 0,
            name: "side",
            ownerTreePosition: 2,
          },
        },
      });
      const { options } = createClubOptions(
        sourceRoute,
        {},
        { cleanPathname: "/club/acme/2" },
        { interceptBranchSegments: ["(.)[id]"] },
      );
      expect((await dispatchAppPage(options)).status).toBe(200);
    });

    it("checks an intercepting page below the last dynamic segment", async () => {
      // app/club/[slug]/@modal/(.)pics/[id]/details
      for (const id of ["1", "2"]) {
        const { options } = createClubOptions(
          createClubSource(),
          {
            dynamicParams: false,
            generateStaticParams: async () => [{ id, slug: "acme" }],
          },
          { cleanPathname: "/club/acme/pics/2/details" },
          { interceptBranchSegments: ["(.)pics", "[id]", "details"] },
        );
        expect((await dispatchAppPage(options)).status).toBe(id === "2" ? 200 : 404);
      }
    });

    it("checks an intercepting layout inside a route group", async () => {
      // app/club/[slug]/@modal/(.)pics/[id]/(view)/layout.tsx
      for (const id of ["1", "2"]) {
        const { options } = createClubOptions(
          createClubSource(),
          {},
          {},
          {
            interceptBranchSegments: ["(.)pics", "[id]", "(view)"],
            interceptLayouts: [
              {
                default: () => null,
                dynamicParams: false,
                generateStaticParams: async () => [{ id, slug: "acme" }],
              },
            ],
            interceptLayoutSegments: [["(.)pics", "[id]", "(view)"]],
          },
        );
        expect((await dispatchAppPage(options)).status).toBe(id === "2" ? 200 : 404);
      }
    });

    it("starts the interception's first generator without params", async () => {
      const generateStaticParams = vi.fn(
        async ({ params }: { params: Record<string, unknown> }) => [
          { id: params.slug === undefined ? "2" : "1", slug: "acme" },
        ],
      );
      const { options } = createClubOptions(createClubSource(), {
        dynamicParams: false,
        generateStaticParams,
      });

      expect((await dispatchAppPage(options)).status).toBe(200);
      expect(generateStaticParams).toHaveBeenCalledWith(expect.objectContaining({ params: {} }));
    });

    // A production force-dynamic route never checks its params. The
    // interception's tree holds @side's default, never the page it shows.
    it.each([
      { name: "ignores a page another slot shows", side: "page", status: 404 },
      { name: "reads the default another slot renders", side: "default", status: 200 },
      { name: "reads the owner's default", side: "owner", status: 200 },
    ])("$name for a force-dynamic check", async ({ side, status }) => {
      const forceDynamic = { default: () => null, dynamic: "force-dynamic" };
      const sourceRoute = createClubSource({
        slots: {
          "modal@app/club/[slug]/@modal": { layoutIndex: 0, name: "modal", ownerTreePosition: 2 },
          "side@app/club/[slug]/@side": {
            default: side === "default" ? forceDynamic : { default: () => null },
            layoutIndex: 0,
            name: "side",
            ownerTreePosition: 2,
            page: side === "page" ? forceDynamic : null,
          },
        },
      });
      const { options } = createClubOptions(
        sourceRoute,
        { dynamicParams: false, generateStaticParams: async () => [{ id: "1", slug: "acme" }] },
        { isProduction: true },
        side === "owner" ? { ownerDefault: forceDynamic } : {},
      );

      expect((await dispatchAppPage(options)).status).toBe(status);
    });

    // Next.js starts the generators without a fetchCache and sets each
    // generator segment's own before it runs, for it and those after it.
    it("runs each interception generator with its own segment's fetchCache", async () => {
      const modes: unknown[] = [];
      const lastMode = () => vi.mocked(setCurrentFetchCacheMode).mock.calls.at(-1)?.[0];
      const sourceRoute = createClubSource({
        layouts: [
          {
            default: () => null,
            async generateStaticParams() {
              modes.push(lastMode());
              return [{ slug: "acme" }];
            },
          } as Record<string, unknown>,
        ],
        slots: {
          "modal@app/club/[slug]/@modal": {
            layout: {
              default: () => null,
              fetchCache: "force-cache",
              async generateStaticParams() {
                modes.push(lastMode());
                return [];
              },
            } as Record<string, unknown>,
            layoutIndex: 0,
            name: "modal",
            ownerTreePosition: 2,
          },
          "side@app/club/[slug]/@side": {
            default: { default: () => null, fetchCache: "only-no-store" } as Record<
              string,
              unknown
            >,
            layoutIndex: 0,
            name: "side",
            ownerTreePosition: 2,
          },
        },
      });
      const { options } = createClubOptions(
        sourceRoute,
        {
          dynamicParams: false,
          async generateStaticParams() {
            modes.push(lastMode());
            return [{ id: "2" }];
          },
        },
        {},
        { ownerDefault: { default: () => null, fetchCache: "default-no-store" } },
      );

      expect((await dispatchAppPage(options)).status).toBe(200);
      expect(modes).toEqual([null, "force-cache", "force-cache"]);
    });

    it("gives each interception generator its parent params as root params", async () => {
      // app/club/[slug]/layout.tsx is the root layout, and the request renders
      // under other root params than the interception's generators see.
      const seen: unknown[] = [];
      const sourceRoute = createClubSource({
        layouts: [
          {
            default: () => null,
            async generateStaticParams() {
              // No parent generator provides `slug`, so reading it throws,
              // naming the intercepting page's own route as Next.js does.
              try {
                seen.push(await getRootParam("slug"));
              } catch (error) {
                seen.push(String(error));
              }
              return [{ slug: "acme" }];
            },
          } as Record<string, unknown>,
        ],
        rootParamNames: ["slug"],
      });
      // The intercept carries no `sourcePageSegments`, as the matcher's older
      // shape doesn't: the route comes from the interception's own segments.
      const { options } = createClubOptions(sourceRoute, {
        dynamicParams: false,
        async generateStaticParams() {
          const slug = await getRootParam("slug");
          seen.push(slug);
          return [{ id: slug === "acme" ? "2" : "1" }];
        },
      });
      const response = await runWithRequestContext(
        createRequestContext({ rootParams: { slug: "other" } }),
        () => dispatchAppPage({ ...options, rootParams: { slug: "other" } }),
      );

      expect(response.status).toBe(200);
      expect(seen).toEqual([
        expect.stringContaining(
          "Route /club/[slug]/(.)pics/[id] used `import('next/root-params').slug()` inside `generateStaticParams`, but the `slug` parameter was not provided by a parent `generateStaticParams`.",
        ),
        "acme",
      ]);
    });

    it("checks an interception of the matched route against its own generators", async () => {
      // app/shots/[id] beside app/shots/@modal/(.)[id], from /shots/1 to /shots/2.
      const route = createRoute({
        isDynamic: true,
        layouts: [{ default: () => null }],
        layoutTreePositions: [1],
        params: ["id"],
        pattern: "/shots/[id]",
        routeSegments: ["shots", "[id]"],
        slots: {
          "modal@app/shots/@modal": { layoutIndex: 0, name: "modal", ownerTreePosition: 1 },
        },
      });
      const renderInterception = (interceptPage: Record<string, unknown>) => {
        const { options } = createDispatchOptions({
          async buildPageElement(renderedRoute) {
            return renderedRoute.pattern;
          },
          cleanPathname: "/shots/2",
          findIntercept: () => ({
            interceptBranchSegments: ["(.)[id]"],
            matchedParams: { id: "2" },
            page: { default: "modal-page", ...interceptPage },
            slotKey: "modal@app/shots/@modal",
            sourceRouteIndex: 0,
          }),
          getSourceRoute: (sourceRouteIndex) => (sourceRouteIndex === 0 ? route : undefined),
          interceptionContext: "/shots/1",
          isProduction: false,
          isRscRequest: true,
          params: { id: "2" },
          renderToReadableStream(element) {
            return createStream([typeof element === "string" ? element : "unexpected-element"]);
          },
          route,
        });
        options.renderHttpAccessFallbackPage = async () =>
          new Response("not found", { status: 404 });
        return dispatchAppPage({
          ...options,
          dynamicParamsConfig: false,
          generateStaticParams: async () => [{ id: "1" }],
        });
      };

      expect((await renderInterception({})).status).toBe(200);
      expect(
        (
          await renderInterception({
            dynamicParams: false,
            generateStaticParams: async () => [{ id: "1" }],
          })
        ).status,
      ).toBe(404);
    });
  });

  it.each([
    {
      name: "a static loader tree",
      cacheControl: null,
      intercept: {},
      slots: {},
    },
    {
      name: "a retained default slot, without its unrendered layouts",
      cacheControl: null,
      intercept: {},
      slots: {
        side: {
          configLayouts: [{ default: () => null, dynamic: "force-dynamic" }],
          configLayoutTreePositions: [1],
          default: { default: () => null },
          layout: { default: () => null, dynamic: "force-dynamic" },
          page: null,
        },
      },
    },
    {
      name: "the intercepted slot's own layout",
      intercept: {},
      slots: { layout: { default: () => null, dynamic: "force-dynamic" } },
    },
    {
      name: "a retained slot's nested layout",
      intercept: {},
      slots: {
        side: {
          configLayouts: [{ default: () => null, dynamic: "force-dynamic" }],
          configLayoutTreePositions: [1],
          routeSegments: ["feed"],
        },
      },
    },
    {
      name: "a retained slot's default, not the edge runtime of the page it shows",
      cacheControl: null,
      intercept: {
        page: { default: "modal-page", generateStaticParams: async () => [], runtime: "nodejs" },
      },
      slots: { side: { page: { default: () => null, runtime: "edge" } } },
    },
    {
      name: "a retained slot default's edge runtime",
      intercept: {
        page: { default: "modal-page", generateStaticParams: async () => [], runtime: "nodejs" },
      },
      slots: { side: { default: { default: () => null, runtime: "edge" } } },
    },
    {
      name: "a generator above the interception's last dynamic segment",
      intercept: {
        interceptBranchSegments: ["photos", "[id]"],
        page: { default: "modal-page" },
      },
      ownerLayout: { default: () => null, generateStaticParams: async () => [] },
      slots: {},
    },
  ])("takes an interception's cacheability from $name", async (testCase) => {
    const { intercept, slots } = testCase;
    const ownerLayout = "ownerLayout" in testCase ? testCase.ownerLayout : undefined;
    // app/[team]/@modal/(.)photos/[id] beside app/[team]/@side, intercepting
    // from app/[team]/page.tsx. Dev shows the classification: production
    // never caches an interception that can read the request.
    const sourceRoute = createRoute({
      isDynamic: true,
      layouts: [{ default: () => null }, ownerLayout ?? { default: () => null }],
      layoutTreePositions: [0, 1],
      params: ["team"],
      pattern: "/[team]",
      routeSegments: ["[team]"],
      slots: {
        "modal@app/[team]/@modal": {
          layout: null,
          layoutIndex: 1,
          name: "modal",
          ownerTreePosition: 1,
          ...("layout" in slots ? { layout: slots.layout } : {}),
        },
        "side@app/[team]/@side": {
          layoutIndex: 1,
          name: "side",
          ownerTreePosition: 1,
          page: { default: () => null },
          ...("side" in slots ? slots.side : {}),
        },
      },
    });
    const { options } = createDispatchOptions({
      async buildPageElement(route) {
        return route.pattern;
      },
      cleanPathname: "/acme/photos/123",
      findIntercept: () => ({
        interceptBranchSegments: ["photos", "123"],
        matchedParams: { id: "123", team: "acme" },
        page: { default: "modal-page", generateStaticParams: async () => [] },
        slotKey: "modal@app/[team]/@modal",
        sourceRouteIndex: 1,
        ...intercept,
      }),
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1 ? sourceRoute : undefined;
      },
      isProduction: false,
      isRscRequest: true,
      renderToReadableStream(element) {
        return createStream([typeof element === "string" ? element : "unexpected-element"]);
      },
      route: createRoute({ params: ["team", "id"], pattern: "/[team]/photos/[id]" }),
    });

    const response = await dispatchAppPage(options);

    await expect(response.text()).resolves.toBe("/[team]");
    expect(response.headers.get("cache-control")).toBe(
      "cacheControl" in testCase ? testCase.cacheControl : "no-store, must-revalidate",
    );
  });

  it("renders a same-route interception's layout fallback under the source's params", async () => {
    // app/shots/[id]/@modal/(.)photos/[pid] intercepts from /shots/1 itself.
    const route = createRoute({
      isDynamic: true,
      layouts: [{ default: () => null }, { default: () => null }],
      layoutTreePositions: [0, 2],
      params: ["id"],
      pattern: "/shots/[id]",
      routeSegments: ["shots", "[id]"],
      segmentNotFounds: [{ default: () => null }],
      segmentNotFoundTreePositions: [0],
    });
    const buildPageElement = vi.fn(async () => {
      const digest = "NEXT_HTTP_ERROR_FALLBACK;404";
      throw tagAppPageLayoutError(Object.assign(new Error(digest), { digest }), 1);
    });
    const renderHttpAccessFallbackPage = vi.fn(
      async () => new Response("<html>not found</html>", { status: 404 }),
    );
    const { options } = createDispatchOptions({
      buildPageElement,
      cleanPathname: "/shots/2",
      findIntercept: () => ({
        matchedParams: { id: "2" },
        page: { default: "modal-page" },
        slotKey: "modal@app/shots/[id]/@modal",
        sourceMatchedParams: { id: "1" },
        sourceRouteIndex: 0,
      }),
      getSourceRoute: (sourceRouteIndex) => (sourceRouteIndex === 0 ? route : undefined),
      interceptionContext: "/shots/1",
      isRscRequest: true,
      params: { id: "2" },
      route,
    });
    options.renderHttpAccessFallbackPage = renderHttpAccessFallbackPage;

    const response = await dispatchAppPage(options);

    expect(response.status).toBe(404);
    expect(buildPageElement).toHaveBeenCalledWith(
      route,
      { id: "1" },
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(renderHttpAccessFallbackPage).toHaveBeenCalledWith(
      404,
      expect.objectContaining({ matchedParams: { id: "1" } }),
      null,
    );
  });

  it("classifies a sibling interception by its own dynamic segment", async () => {
    // app/shots/(.)[id]/page.tsx intercepts from the static app/shots/page.tsx.
    // The route graph strips the marker, so its branch is `[id]`.
    const dispatchSibling = async (page: Record<string, unknown>) => {
      const { options } = createDispatchOptions({
        async buildPageElement(route) {
          return route.pattern;
        },
        cleanPathname: "/shots/123",
        findIntercept: () => ({
          interceptBranchSegments: ["[id]"],
          matchedParams: { id: "123" },
          page,
          slotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
          sourcePageSegments: ["shots", "(.)[id]"],
          sourceRouteIndex: 1,
        }),
        getSourceRoute(sourceRouteIndex) {
          return sourceRouteIndex === 1
            ? createRoute({
                layouts: [{ default: () => null }],
                layoutTreePositions: [0],
                params: [],
                pattern: "/shots",
                routeSegments: ["shots"],
              })
            : undefined;
        },
        isProduction: false,
        isRscRequest: true,
        renderToReadableStream(element) {
          return createStream([typeof element === "string" ? element : "unexpected-element"]);
        },
        route: createRoute({
          isDynamic: true,
          params: ["id"],
          pattern: "/shots/[id]",
          routeSegments: ["shots", "[id]"],
        }),
      });
      const response = await dispatchAppPage(options);
      await expect(response.text()).resolves.toBe("/shots");
      return response.headers.get("cache-control");
    };

    await expect(dispatchSibling({ default: "modal-page" })).resolves.toBe(
      "no-store, must-revalidate",
    );
    await expect(
      dispatchSibling({ default: "modal-page", generateStaticParams: async () => [] }),
    ).resolves.toBeNull();
  });

  // A sibling interception's page renders in the matched page's place, so
  // without a default export it answers as a matched page without one.
  it("answers a sibling interception's page without a default export as a page without one", async () => {
    const isrSet = vi.fn(async () => {});
    const buildPageElement = vi.fn(async (route: TestRoute) => route.pattern);
    const { options } = createDispatchOptions({
      buildPageElement,
      cleanPathname: "/shots/123",
      findIntercept: () => ({
        interceptBranchSegments: ["[id]"],
        matchedParams: { id: "123" },
        page: { generateStaticParams: async () => [{ id: "123" }] },
        slotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
        sourcePageSegments: ["shots", "(.)[id]"],
        sourceRouteIndex: 1,
      }),
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1
          ? createRoute({
              layouts: [{ default: () => null }],
              layoutTreePositions: [0],
              params: [],
              pattern: "/shots",
              routeSegments: ["shots"],
            })
          : undefined;
      },
      isProduction: true,
      isRscRequest: true,
      isrSet,
      route: createRoute({
        isDynamic: true,
        params: ["id"],
        pattern: "/shots/[id]",
        routeSegments: ["shots", "[id]"],
      }),
    });
    const response = await dispatchAppPage(options);

    expect(response.status).toBe(500);
    await expect(response.text()).resolves.toBe("Page has no default export");
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(buildPageElement).not.toHaveBeenCalled();
    expect(isrSet).not.toHaveBeenCalled();
  });

  it("renders an interception from its own matched route under the interception's config", async () => {
    // app/shots/[id]/page.tsx beside app/shots/@modal/(.)[id]/page.tsx, from
    // /shots/1 to /shots/2: the interception's source is the matched route.
    const dispatchCurrentRouteIntercept = async (
      dynamicConfig: string | undefined,
      interceptPage: Record<string, unknown>,
      sidebarPage?: Record<string, unknown>,
      isEdgeRuntime = false,
    ) => {
      const route = createRoute({
        isDynamic: true,
        layouts: [{ default: () => null }, { default: () => null }],
        layoutTreePositions: [0, 1],
        params: ["id"],
        pattern: "/shots/[id]",
        routeSegments: ["shots", "[id]"],
        slots: {
          "modal@app/shots/@modal": { layoutIndex: 1, name: "modal", ownerTreePosition: 1 },
          ...(sidebarPage && {
            "sidebar@app/shots/@sidebar": {
              layoutIndex: 1,
              name: "sidebar",
              ownerTreePosition: 1,
              page: { default: () => null, ...sidebarPage },
            },
          }),
        },
      });
      const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () => ({
        "page:/shots/[id]": "page",
      }));
      let renderedPayload: unknown;
      const { options } = createDispatchOptions({
        buildPageElement,
        renderToReadableStream(element) {
          renderedPayload = element;
          return createStream(["flight"]);
        },
        cleanPathname: "/shots/2",
        dynamicConfig,
        findIntercept: () => ({
          interceptBranchSegments: ["[id]"],
          matchedParams: { id: "2" },
          page: { default: "modal-page", ...interceptPage },
          slotKey: "modal@app/shots/@modal",
          sourceRouteIndex: 0,
        }),
        getSourceRoute: () => route,
        isRscRequest: true,
        route,
        searchParams: new URLSearchParams("q=1"),
      });
      const response = await dispatchAppPage({
        ...options,
        dynamicStaleTimeSeconds: 300,
        isEdgeRuntime,
      });
      await response.text();
      const [, , interceptOpts, searchParams, renderOptions] = buildPageElement.mock.calls[0];
      return {
        dynamicStaleTime: (renderedPayload as Record<string, unknown>)[
          AppElementsWire.keys.dynamicStaleTime
        ],
        edgeRuntime: response.headers.get("x-edge-runtime"),
        interceptSlotKey: interceptOpts?.interceptSlotKey,
        isForceStatic: renderOptions?.isForceStatic,
        search: searchParams.toString(),
      };
    };

    // The matched page's force-static isn't part of the interception.
    await expect(dispatchCurrentRouteIntercept("force-static", {})).resolves.toEqual({
      // The configured staleTimes.dynamic, not the matched page's 300.
      dynamicStaleTime: 0,
      edgeRuntime: null,
      interceptSlotKey: "modal@app/shots/@modal",
      isForceStatic: false,
      search: "q=1",
    });
    expect(setCurrentForceDynamicFetchDefault).toHaveBeenLastCalledWith(false);
    // The intercepting page's own config is.
    await expect(
      dispatchCurrentRouteIntercept(undefined, { dynamic: "force-static" }),
    ).resolves.toEqual({
      dynamicStaleTime: undefined,
      edgeRuntime: null,
      interceptSlotKey: "modal@app/shots/@modal",
      isForceStatic: true,
      search: "",
    });
    // The dynamicParams check sets its own defaults apart from the request, so
    // these check that the dispatch set the interception's.
    vi.mocked(setCurrentForceDynamicFetchDefault).mockClear();
    await dispatchCurrentRouteIntercept(undefined, { dynamic: "force-dynamic" });
    expect(setCurrentForceDynamicFetchDefault).toHaveBeenCalledWith(true);
    vi.mocked(setCurrentFetchRevalidate).mockClear();
    await dispatchCurrentRouteIntercept(undefined, { revalidate: 7 });
    expect(setCurrentFetchRevalidate).toHaveBeenCalledWith(7);
    await expect(
      dispatchCurrentRouteIntercept(undefined, { unstable_dynamicStaleTime: 15 }),
    ).resolves.toMatchObject({ dynamicStaleTime: 15 });
    // As does a slot rendered beside it.
    await expect(
      dispatchCurrentRouteIntercept(
        undefined,
        { unstable_dynamicStaleTime: 15 },
        { unstable_dynamicStaleTime: 10 },
      ),
    ).resolves.toMatchObject({ dynamicStaleTime: 10 });
    // Its runtime is the interception's, not the matched page's.
    await expect(
      dispatchCurrentRouteIntercept(undefined, {}, undefined, true),
    ).resolves.toMatchObject({ edgeRuntime: null });
    await expect(
      dispatchCurrentRouteIntercept(undefined, { runtime: "edge" }),
    ).resolves.toMatchObject({ edgeRuntime: "1" });
  });

  // The fallbacks of an interception's render, its error page and its
  // not-found, forbidden and unauthorized pages, run under the interception's
  // runtime too, not the matched page's.
  it.each([
    { name: "an interception", wholeRoute: false },
    { name: "a whole intercepting route", wholeRoute: true },
  ])("renders the fallbacks of $name under the interception's runtime", async ({ wholeRoute }) => {
    const dispatchFailingIntercept = async (
      thrown: unknown,
      isMatchedEdgeRuntime: boolean,
      interceptPage: Record<string, unknown>,
      routeOverrides: Partial<TestRoute> = {},
    ) => {
      const route = createRoute({
        isDynamic: true,
        layouts: [{ default: () => null }, { default: () => null }],
        layoutTreePositions: [0, 1],
        params: ["id"],
        pattern: "/shots/[id]",
        routeSegments: ["shots", "[id]"],
        slots: {
          "modal@app/shots/@modal": {
            default: { default: () => null },
            layoutIndex: 1,
            name: "modal",
            ownerTreePosition: 1,
          },
        },
        ...routeOverrides,
      });
      const renderErrorBoundaryPage = vi.fn<DispatchOptions["renderErrorBoundaryPage"]>(
        async () => new Response("error", { status: 500 }),
      );
      const renderHttpAccessFallbackPage = vi.fn<DispatchOptions["renderHttpAccessFallbackPage"]>(
        async () => new Response("not found", { status: 404 }),
      );
      const { options } = createDispatchOptions({
        async buildPageElement() {
          throw thrown;
        },
        cleanPathname: "/shots/2",
        findIntercept: () => ({
          interceptBranchSegments: ["[id]"],
          matchedParams: { id: "2" },
          ...(wholeRoute && {
            ownerDefault: { default: () => null },
            rendersWholeInterceptingRoute: true,
          }),
          page: { default: "modal-page", ...interceptPage },
          slotKey: "modal@app/shots/@modal",
          sourceRouteIndex: 0,
        }),
        getSourceRoute: () => route,
        isRscRequest: true,
        route,
      });
      await dispatchAppPage({
        ...options,
        isEdgeRuntime: isMatchedEdgeRuntime,
        renderErrorBoundaryPage,
        renderHttpAccessFallbackPage,
      });
      return {
        errorRuntime: renderErrorBoundaryPage.mock.calls[0]?.[4],
        fallbackRuntime: renderHttpAccessFallbackPage.mock.calls[0]?.[1].isEdgeRuntime,
      };
    };
    const segmentNotFound = { default: () => null };
    for (const [thrown, routeOverrides] of [
      // A page's error, and its notFound() without and with segment data.
      [new Error("modal failed"), {}],
      [createNotFoundSignal(), {}],
      [
        createNotFoundSignal(),
        { segmentNotFounds: [segmentNotFound], segmentNotFoundTreePositions: [0] },
      ],
      // A layout's notFound().
      [tagAppPageLayoutError(createNotFoundSignal(), 1), {}],
    ] as const) {
      const isError = !(thrown as { digest?: string }).digest;
      const runtimeOf = (result: { errorRuntime: unknown; fallbackRuntime: unknown }) =>
        isError ? result.errorRuntime : result.fallbackRuntime;
      expect(runtimeOf(await dispatchFailingIntercept(thrown, true, {}, routeOverrides))).toBe(
        false,
      );
      expect(
        runtimeOf(
          await dispatchFailingIntercept(thrown, false, { runtime: "edge" }, routeOverrides),
        ),
      ).toBe(true);
    }
  });

  // app/shots/[id]/page.tsx is force-static with revalidate = 3600;
  // app/shots/@modal/(.)[id]/page.tsx generates its params, with or without a
  // revalidate of its own.
  it.each([
    { expectedRevalidate: 30, name: "its own revalidate", revalidate: 30 },
    // As the first render does, from Next.js's static `revalidate = false`.
    { expectedRevalidate: Infinity, name: "no revalidate", revalidate: undefined },
  ])(
    "regenerates a stale interception of its own matched route with $name under the interception's config",
    async ({ expectedRevalidate, revalidate }) => {
      const route = createRoute({
        isDynamic: true,
        layouts: [{ default: () => null }, { default: () => null }],
        layoutTreePositions: [0, 1],
        params: ["id"],
        pattern: "/shots/[id]",
        routeSegments: ["shots", "[id]"],
        slots: {
          "modal@app/shots/@modal": { layoutIndex: 1, name: "modal", ownerTreePosition: 1 },
        },
      });
      const fetchDefaults: { mode: unknown; revalidate: unknown }[] = [];
      const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () => {
        const context = getRequestContext();
        fetchDefaults.push({
          mode: context.currentFetchCacheMode,
          revalidate: context.currentFetchRevalidate,
        });
        return React.createElement("main", null, "page");
      });
      let scheduledRender: unknown = null;
      const findIntercept = vi.fn(() => ({
        interceptBranchSegments: ["[id]"],
        matchedParams: { id: "2" },
        page: { default: "modal-page", generateStaticParams: async () => [], revalidate },
        slotKey: "modal@app/shots/@modal",
        sourceRouteIndex: 0,
      }));
      const { options } = createDispatchOptions({
        buildPageElement,
        cleanPathname: "/shots/2",
        findIntercept,
        getSourceRoute: () => route,
        interceptionContext: "/shots/1",
        isProduction: true,
        isRscRequest: true,
        isrGet: vi.fn(async () =>
          buildISRCacheEntry(
            buildCachedAppPageValue(
              "",
              new TextEncoder().encode("stale-flight").buffer,
              undefined,
              buildQueryInvariantRenderObservation(),
            ),
            true,
          ),
        ),
        loadSsrHandler: async () => ({
          async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
            if (captureOptions?.capturedRscDataRef) {
              captureOptions.capturedRscDataRef.value = Promise.resolve(
                new TextEncoder().encode("fresh-flight").buffer,
              );
            }
            void captureOptions?.sideStream?.cancel().catch(() => {});
            return createStream(["<html>fresh</html>"]);
          },
        }),
        renderToReadableStream: () => createStream(["fresh-flight"]),
        resolveRouteDynamicConfig: () => "force-static",
        resolveRouteFetchCacheMode: () => "force-cache",
        resolveRouteRevalidateSeconds: () => 3600,
        route,
        scheduleBackgroundRegeneration(_key, renderFn) {
          scheduledRender = renderFn;
        },
      });

      const response = await dispatchAppPage(options);
      await response.text();
      if (typeof scheduledRender !== "function") {
        throw new Error("expected the stale entry to schedule regeneration");
      }
      expect(setCurrentFetchRevalidate).toHaveBeenLastCalledWith(expectedRevalidate);
      buildPageElement.mockClear();

      await scheduledRender();

      const [, , interceptOpts, , renderOptions] = buildPageElement.mock.calls[0];
      expect(interceptOpts?.interceptSlotKey).toBe("modal@app/shots/@modal");
      expect(renderOptions?.isForceStatic).toBe(false);
      // The regeneration's fetch defaults, not the direct page's.
      expect(fetchDefaults.at(-1)).toEqual({ mode: null, revalidate: expectedRevalidate });
      // The request, its cache read and its regeneration share one lookup.
      expect(findIntercept).toHaveBeenCalledTimes(1);
    },
  );

  it("fresh-renders mounted-slot intercepted RSC requests without persistent cache reuse", async () => {
    const sourceRoute = createRoute({ params: [], pattern: "/feed", routeSegments: ["feed"] });
    const currentRoute = createRoute({
      params: ["id"],
      pattern: "/photos/[id]",
      routeSegments: ["photos", "[id]"],
    });
    const staleRscData = new TextEncoder().encode("stale-flight").buffer;
    const buildPageElement = vi.fn(
      async (
        route: TestRoute,
        params: Record<string, string | string[]>,
        opts: Parameters<DispatchOptions["buildPageElement"]>[2],
        searchParams: URLSearchParams,
      ) =>
        JSON.stringify({
          params,
          route: route.pattern,
          search: searchParams.toString(),
          slot: opts?.interceptSlotKey ?? "direct",
        }),
    );
    let scheduledRender: unknown = null;
    const scheduleBackgroundRegeneration: DispatchOptions["scheduleBackgroundRegeneration"] = (
      _key,
      renderFn,
    ) => {
      scheduledRender = renderFn;
    };
    const { options } = createDispatchOptions({
      buildPageElement,
      cleanPathname: "/photos/123",
      findIntercept: () => ({
        matchedParams: { id: "123" },
        page: { default: "modal-page", fetchCache: "force-cache", revalidate: 30 },
        slotId: "slot:modal:/feed",
        slotKey: "modal@app/feed/@modal",
        sourceRouteIndex: 1,
      }),
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1 ? sourceRoute : undefined;
      },
      interceptionContext: "/feed",
      isProduction: true,
      isRscRequest: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(
          buildCachedAppPageValue(
            "",
            staleRscData,
            undefined,
            buildQueryInvariantRenderObservation(),
          ),
          true,
        ),
      ),
      isrRscKey(pathname, mountedSlotsHeader, _renderMode, interceptionContext) {
        return `rsc:${pathname}:${mountedSlotsHeader ?? "none"}:${interceptionContext ?? "none"}`;
      },
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef) {
            captureOptions.capturedRscDataRef.value = Promise.resolve(
              new TextEncoder().encode("fresh-intercepted-flight").buffer,
            );
          }
          void captureOptions?.sideStream?.cancel().catch(() => {});
          return createStream(["<html>fresh</html>"]);
        },
      }),
      mountedSlotsHeader: "slot:modal:/feed",
      revalidateSeconds: 60,
      route: currentRoute,
      scheduleBackgroundRegeneration,
      searchParams: new URLSearchParams("tab=popular"),
    });

    const response = await dispatchAppPage(options);

    expect(response.headers.get("x-vinext-cache")).toBeNull();
    await expect(response.text()).resolves.toBe("flight");
    expect(scheduledRender).toBeNull();

    const [routeArg, paramsArg, optsArg, searchParamsArg] = buildPageElement.mock.calls[0];
    expect(setCurrentFetchCacheMode).toHaveBeenLastCalledWith("force-cache");
    expect(setCurrentFetchRevalidate).toHaveBeenLastCalledWith(30);
    expect(routeArg).toBe(sourceRoute);
    expect(paramsArg).toEqual({});
    expect(searchParamsArg.toString()).toBe("tab=popular");
    expect(optsArg).toMatchObject({
      interceptionContext: "/feed",
      interceptParams: { id: "123" },
      interceptSlotId: "slot:modal:/feed",
      interceptSlotKey: "modal@app/feed/@modal",
      interceptSourceMatchedUrl: "/feed",
    });
    expect(options.isrGet).not.toHaveBeenCalled();
    expect(options.isrSet).not.toHaveBeenCalled();
  });

  it("fails regenerating a stale intercepted entry whose interception turned revalidate = 0", async () => {
    // app/feed/@modal/(.)photos/[id]/page.tsx now sets revalidate = 0, while
    // the matched /photos/[id] route keeps revalidate = 60. The source's own
    // page isn't part of the interception.
    const sourceRoute = createRoute({ params: [], pattern: "/feed", routeSegments: ["feed"] });
    const currentRoute = createRoute({
      params: ["id"],
      pattern: "/photos/[id]",
      routeSegments: ["photos", "[id]"],
    });
    let scheduledRender: unknown = null;
    const findIntercept = vi.fn(() => ({
      matchedParams: { id: "123" },
      page: { default: "modal-page", revalidate: 0 },
      slotKey: "modal@app/feed/@modal",
      sourceRouteIndex: 1,
    }));
    const { options } = createDispatchOptions({
      async buildPageElement(route) {
        return route.pattern;
      },
      cleanPathname: "/photos/123",
      findIntercept,
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1 ? sourceRoute : undefined;
      },
      interceptionContext: "/feed",
      isProduction: true,
      isRscRequest: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(
          buildCachedAppPageValue(
            "",
            new TextEncoder().encode("stale-flight").buffer,
            undefined,
            buildQueryInvariantRenderObservation(),
          ),
          true,
        ),
      ),
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef) {
            captureOptions.capturedRscDataRef.value = Promise.resolve(
              new TextEncoder().encode("fresh-flight").buffer,
            );
          }
          void captureOptions?.sideStream?.cancel().catch(() => {});
          return createStream(["<html>fresh</html>"]);
        },
      }),
      renderToReadableStream: () => createStream(["fresh-flight"]),
      resolveRouteRevalidateSeconds: (route) => (route === sourceRoute ? 3600 : null),
      revalidateSeconds: 60,
      route: currentRoute,
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
    });

    const response = await dispatchAppPage(options);
    await response.text();
    if (typeof scheduledRender !== "function") {
      throw new Error("expected the stale entry to schedule regeneration");
    }

    await expect(scheduledRender()).rejects.toThrow(
      "Page changed from static to dynamic at runtime /photos/123",
    );
    expect(options.isrSet).not.toHaveBeenCalled();
    expect(findIntercept).toHaveBeenCalledTimes(1);
  });

  // Next.js's ResponseCache doesn't resolve the previous entry for an
  // on-demand revalidation, so the render runs in the foreground and is stored.
  it.each([
    { isStale: false, name: "fresh" },
    { isStale: true, name: "stale" },
  ])(
    "regenerates a $name entry in the foreground for an on-demand revalidation",
    async ({ isStale }) => {
      const readPolicy: boolean[] = [];
      const isrGet = vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("<html>stored</html>"), isStale),
      );
      let releaseWrite!: () => void;
      const writeReleased = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      const isrSet = vi.fn<DispatchOptions["isrSet"]>(() => writeReleased);
      const scheduleBackgroundRegeneration = vi.fn();
      const { options } = createDispatchOptions({
        async buildPageElement() {
          readPolicy.push(_isOnDemandRevalidate());
          return React.createElement("div", null, "fresh");
        },
        isProduction: true,
        isrGet,
        isrSet,
        revalidateSeconds: 60,
        scheduleBackgroundRegeneration,
      });

      await runWithRequestContext(
        createRequestContext({ isOnDemandRevalidate: true }),
        async () => {
          let dispatched = false;
          const pending = dispatchAppPage(options).then((response) => {
            dispatched = true;
            return response;
          });
          // Like Next.js, it answers only once the regenerated entry is stored.
          await vi.waitFor(() => expect(isrSet).toHaveBeenCalled());
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(dispatched).toBe(false);
          releaseWrite();
          const response = await pending;
          expect(response.headers.get("x-vinext-cache")).not.toBe(isStale ? "STALE" : "HIT");
          expect(await response.text()).not.toContain("stored");
        },
      );

      // It reads the entries only to re-store them should the render fail, as
      // Next.js's handleGet reads the previous entry before it revalidates.
      expect(isrGet).toHaveBeenCalledTimes(2);
      expect(scheduleBackgroundRegeneration).not.toHaveBeenCalled();
      expect(readPolicy).toEqual([true]);
    },
  );

  // Next.js batches ResponseCache work by its key and isOnDemandRevalidate, so
  // concurrent on-demand revalidations of one page share a render and a write.
  it("shares one render between concurrent on-demand revalidations", async () => {
    let renders = 0;
    let releaseRender!: () => void;
    const renderReleased = new Promise<void>((resolve) => {
      releaseRender = resolve;
    });
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
    const { options } = createDispatchOptions({
      async buildPageElement() {
        renders++;
        await renderReleased;
        return React.createElement("div", null, "fresh");
      },
      isProduction: true,
      isrGet: vi.fn(async () => null),
      isrSet,
      revalidateSeconds: 60,
    });
    const revalidate = () =>
      runWithRequestContext(createRequestContext({ isOnDemandRevalidate: true }), () =>
        dispatchAppPage(options),
      );

    const pending = [revalidate(), revalidate()];
    await vi.waitFor(() => expect(renders).toBe(1));
    releaseRender();
    const responses = await Promise.all(pending);

    expect(renders).toBe(1);
    expect(
      isrSet.mock.calls.filter(([key]) => key === options.isrHtmlKey(options.cleanPathname)),
    ).toHaveLength(1);
    // Each caller reads its own copy of the one response.
    const bodies = await Promise.all(responses.map((response) => response.text()));
    expect(bodies[0]).not.toBe("");
    expect(bodies[1]).toBe(bodies[0]);
  });

  // As in Next.js, an on-demand revalidation whose render reports an error, even
  // one a Suspense boundary caught, fails, so `res.revalidate()` throws, and the
  // previous entry is re-stored with a short revalidate. Only a PPR render that
  // turned dynamic is excused, as the build excuses it.
  it.each([
    { name: "a Flight error", reports: "flight", failed: true },
    { name: "an SSR error", reports: "ssr", failed: true },
    // These fail before the render schedules its writes: an error the error
    // boundary recovers from the shell, or one the page throws as it builds.
    { name: "a shell error", reports: "shell", failed: true },
    { name: "a page build error", reports: "build", failed: true },
    // Without PPR, Next.js fails a revalidation that turned dynamic anyway.
    {
      name: "a page build error after turning dynamic",
      reports: "build",
      failed: true,
      dynamic: true,
    },
    {
      name: "a page build error that no boundary renders",
      reports: "build",
      failed: true,
      throws: true,
    },
    // A stream that fails once the render has returned rejects as it is read.
    {
      name: "a stream error",
      reports: "stream",
      failed: true,
      isRscRequest: true,
      throws: true,
    },
    // Next.js rethrows the bail-out instead of rendering an error boundary.
    { name: "a useSearchParams() outside Suspense", reports: "bailout", failed: true },
    // Next.js re-stores whatever it read, so an expired entry is revived.
    {
      name: "a Flight error over an expired entry",
      reports: "flight",
      failed: true,
      expired: true,
    },
    { name: "an RSC request's Flight error", reports: "flight", failed: true, isRscRequest: true },
    // A variant's payload is never the page's document, which it leaves alone.
    {
      name: "a prefetch shell's Flight error",
      reports: "flight",
      failed: true,
      isRscRequest: true,
      renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
      restored: ["rsc"],
    },
    // The entries are read before the render, so a write since is newer.
    {
      name: "a Flight error after another render's write",
      reports: "flight",
      failed: true,
      overwritten: true,
      restored: [],
    },
    // Without PPR, Next.js fails a revalidation that turned dynamic anyway.
    {
      name: "a Flight error after turning dynamic",
      reports: "flight",
      failed: true,
      dynamic: true,
    },
    // One that turns dynamic before its writes skips them, yet still fails.
    {
      name: "a Flight error after turning dynamic first",
      reports: "flight",
      failed: true,
      dynamic: "first",
    },
    // With PPR, a dynamic hole Next.js postpones is excused.
    {
      name: "a PPR route's Flight error after turning dynamic",
      reports: "flight",
      failed: false,
      dynamic: true,
      ppr: true,
    },
    // A PPR route's RSC render never writes the page's document.
    {
      name: "a PPR route's RSC Flight error",
      reports: "flight",
      failed: true,
      isRscRequest: true,
      ppr: true,
      restored: ["rsc"],
    },
    { name: "no error", reports: false, failed: false },
    // A render that is never stored isn't checked, whenever its error comes.
    { name: "a never-stored render's error", reports: "early", failed: false, scriptNonce: "n" },
  ] as const)("answers an on-demand revalidation with $name accordingly", async (testCase) => {
    const { reports, failed } = testCase;
    const isRscRequest = "isRscRequest" in testCase && testCase.isRscRequest;
    const dynamic = "dynamic" in testCase && testCase.dynamic;
    const scriptNonce = "scriptNonce" in testCase ? testCase.scriptNonce : undefined;
    const renderMode = "renderMode" in testCase ? testCase.renderMode : undefined;
    const restored: readonly string[] = ("restored" in testCase && testCase.restored) || [
      "html",
      "rsc",
    ];
    const previous: ISRCacheEntry = {
      ...("expired" in testCase ? { isExpired: true } : {}),
      isStale: "expired" in testCase,
      value: {
        cacheControl: { revalidate: 3600 },
        lastModified: Date.now(),
        value: buildCachedAppPageValue(
          "<html>stored</html>",
          new TextEncoder().encode("stored-flight").buffer,
          200,
          buildQueryInvariantRenderObservation(),
        ),
      },
    };
    const newer: ISRCacheEntry = {
      ...previous,
      value: { ...previous.value, lastModified: previous.value.lastModified + 1 },
    };
    let rendered = false;
    const shellError = new Error("layout failure");
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
    const { options } = createDispatchOptions({
      ...("ppr" in testCase ? { pprRuntime: appPagePprRuntime } : {}),
      async buildPageElement() {
        if (reports === "build") {
          if (dynamic) markDynamicUsage();
          throw shellError;
        }
        return React.createElement("div", null, "fresh");
      },
      isProduction: true,
      isRscRequest,
      isrGet: vi.fn(async () => ("overwritten" in testCase && rendered ? newer : previous)),
      isrSet,
      renderMode,
      // Its document closes once it has read the whole Flight stream, as
      // handleSsr's does.
      loadSsrHandler: async () => ({
        async handleSsr(rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef && captureOptions.sideStream) {
            captureOptions.capturedRscDataRef.value = new Response(
              captureOptions.sideStream,
            ).arrayBuffer();
          }
          const flight = new Response(rscStream).arrayBuffer();
          if (reports === "shell" || reports === "bailout") {
            await flight;
            throw reports === "shell" ? shellError : new BailoutToCSRError("useSearchParams()");
          }
          return new ReadableStream<Uint8Array>({
            async start(controller) {
              await flight;
              // A client component's server-only error, inside Suspense.
              if (reports === "ssr") captureOptions?.onSsrError?.(new Error("client failure"));
              controller.enqueue(new TextEncoder().encode("<html>page</html>"));
              controller.close();
            },
          });
        },
      }),
      renderToReadableStream(_element, renderOptions) {
        rendered = true;
        if (reports === "early") {
          renderOptions?.onError?.(new Error("shell failure"), undefined, undefined);
        }
        if (reports === "shell") renderOptions?.onError?.(shellError, undefined, undefined);
        if (dynamic === "first") markDynamicUsage();
        return new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("flight"));
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (dynamic === true) markDynamicUsage();
            if (reports === "stream") {
              controller.error(shellError);
              return;
            }
            if (reports === "flight") {
              renderOptions?.onError?.(new Error("suspended failure"), undefined, undefined);
            }
            controller.close();
          },
        });
      },
      revalidateSeconds: 60,
    });
    options.scriptNonce = scriptNonce;
    options.renderErrorBoundaryPage = vi.fn(async () =>
      "throws" in testCase ? null : new Response("error", { status: 500 }),
    );

    const dispatched = runWithRequestContext(
      createRequestContext({ isOnDemandRevalidate: true }),
      () => dispatchAppPage(options),
    );
    if ("throws" in testCase) {
      await expect(dispatched).rejects.toBe(shellError);
      expect(
        [...isrSet.mock.calls]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, , policy]) => [key.split(":")[0], policy.cacheControl]),
      ).toEqual(restored.map((kind) => [kind, { revalidate: 30 }]));
      return;
    }
    const response = await dispatched;
    const responseBody = await response.text();

    if (!failed) {
      expect(response.status).toBe(200);
      expect(isrSet).toHaveBeenCalledTimes(dynamic || scriptNonce ? 0 : 2);
      return;
    }
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    // Next.js removes the cache state from the 500.
    expect(response.headers.has("x-vinext-cache")).toBe(false);
    expect(response.headers.has("x-nextjs-cache")).toBe(false);
    expect(response.headers.has("ETag")).toBe(false);
    // Like Next.js 16.4.6 (vercel/next.js#99037), a document keeps what the
    // render recovered, its error boundary included, and a Flight response is
    // empty so the router falls back to a document load.
    if (isRscRequest) {
      expect(responseBody).toBe("");
    } else if (reports === "build") {
      expect(responseBody).toBe("error");
    } else {
      expect(responseBody).not.toBe("");
    }
    // The previous entry's document and payload both.
    expect(
      [...isrSet.mock.calls]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, data, policy]) => [
          key.split(":")[0],
          data === previous.value.value,
          policy.cacheControl,
        ]),
    ).toEqual(restored.map((kind) => [kind, true, { revalidate: 30 }]));
  });

  it("bypasses shared caches for an unverified interception context", async () => {
    const isrGet = vi.fn(async () =>
      buildISRCacheEntry(
        buildCachedAppPageValue(
          "",
          new TextEncoder().encode("cached-flight").buffer,
          undefined,
          buildQueryInvariantRenderObservation(),
        ),
      ),
    );
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
    const waitUntilPromises: Promise<unknown>[] = [];
    const executionContext = {
      waitUntil(promise) {
        waitUntilPromises.push(promise);
      },
    } satisfies ExecutionContextLike;
    const { options } = createDispatchOptions({
      bypassInterceptionContextCache: true,
      interceptionContext: "/attacker-selected",
      isProduction: true,
      isRscRequest: true,
      isrGet,
      isrSet,
      renderToReadableStream: () => createStream(["fresh-flight"]),
      revalidateSeconds: 60,
    });

    const response = await runWithExecutionContext(executionContext, () =>
      dispatchAppPage(options),
    );

    expect(response.headers.get("cache-control")).toBe("no-store, must-revalidate");
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    await expect(response.text()).resolves.toBe("fresh-flight");
    await Promise.all(waitUntilPromises.splice(0));
    expect(isrGet).not.toHaveBeenCalled();
    expect(isrSet).not.toHaveBeenCalled();
  });

  it("uses a verified interception id in the persistent RSC cache key", async () => {
    const interceptionId = "interception:slot:modal:/feed:/feed->/photos/:id";
    const isrRscKey = vi.fn(
      (
        pathname: string,
        _mountedSlotsHeader?: string | null,
        _renderMode?: DispatchOptions["renderMode"],
        _interceptionContext?: string | null,
        selector?: string | null,
      ) => `rsc:${pathname}:${selector ?? "none"}`,
    );
    const isrGet = vi.fn(async () =>
      buildISRCacheEntry(
        buildCachedAppPageValue(
          "",
          new TextEncoder().encode("stale-flight").buffer,
          undefined,
          buildQueryInvariantRenderObservation(),
        ),
      ),
    );
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
    const request = new Request("https://example.test/photos/123", {
      headers: {
        [VINEXT_INTERCEPTION_ID_HEADER]: interceptionId,
      },
    });
    const { options } = createDispatchOptions({
      cleanPathname: "/photos/123",
      isProduction: true,
      isRscRequest: true,
      isrGet,
      isrRscKey,
      isrSet,
      request,
      revalidateSeconds: 60,
    });

    const response = await dispatchAppPage(options);
    await expect(response.text()).resolves.toBe("stale-flight");

    expect(response.headers.get("cache-control")).not.toContain("no-store");
    expect(response.headers.get("x-vinext-cache")).toBe("HIT");
    expect(isrRscKey).toHaveBeenCalledWith("/photos/123", null, undefined, null, interceptionId);
    expect(isrGet).toHaveBeenCalledWith(`rsc:/photos/123:${interceptionId}`);
    expect(isrSet).not.toHaveBeenCalled();
  });

  it("activates an interception's force-dynamic config for its fetch defaults", async () => {
    // The owner's layout is force-dynamic and the current route is not, so the
    // interception's fetch defaults come from the owner's layout.
    const sourceRoute = createRoute({
      params: [],
      pattern: "/feed",
      routeSegments: ["feed"],
      layouts: [{ default: () => null, dynamic: "force-dynamic" }],
    });
    const currentRoute = createRoute({
      params: ["id"],
      pattern: "/photos/[id]",
      routeSegments: ["photos", "[id]"],
    });

    const { options } = createDispatchOptions({
      async buildPageElement(route, params, opts) {
        return `${route.pattern}:${JSON.stringify(params)}:${opts?.interceptSlotKey ?? "direct"}`;
      },
      isRscRequest: true,
      route: currentRoute,
    });

    const response = await dispatchAppPage({
      ...options,
      findIntercept() {
        return {
          matchedParams: { id: "123" },
          page: { default: "modal-page" },
          slotKey: "modal@app/feed/@modal",
          sourceRouteIndex: 1,
        };
      },
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1 ? sourceRoute : undefined;
      },
    });

    expect(response.status).toBe(200);
    expect(setCurrentForceDynamicFetchDefault).toHaveBeenLastCalledWith(true);
  });

  it("does not leak the current route's force-dynamic config into an interception", async () => {
    const sourceRoute = createRoute({
      params: [],
      pattern: "/feed",
      routeSegments: ["feed"],
    });
    const currentRoute = createRoute({
      params: ["id"],
      pattern: "/photos/[id]",
      routeSegments: ["photos", "[id]"],
      layouts: [{ default: () => null, dynamic: "force-dynamic" }],
    });

    const { options } = createDispatchOptions({
      async buildPageElement(route, params, opts) {
        return `${route.pattern}:${JSON.stringify(params)}:${opts?.interceptSlotKey ?? "direct"}`;
      },
      dynamicConfig: "force-dynamic",
      isRscRequest: true,
      route: currentRoute,
      resolveRouteDynamicConfig: (route) => (route === currentRoute ? "force-dynamic" : undefined),
    });

    const response = await dispatchAppPage({
      ...options,
      findIntercept() {
        return {
          matchedParams: { id: "123" },
          page: { default: "modal-page" },
          slotKey: "modal@app/feed/@modal",
          sourceRouteIndex: 1,
        };
      },
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1 ? sourceRoute : undefined;
      },
    });

    expect(response.status).toBe(200);
    expect(setCurrentForceDynamicFetchDefault).toHaveBeenLastCalledWith(false);
  });

  // Ported from Next.js: test/e2e/app-dir/ensure-static-navigation and
  // test/e2e/app-dir/ensure-static-navigation-runtime
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/ensure-static-navigation/ensure-static-navigation.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/ensure-static-navigation-runtime/ensure-static-navigation-runtime.test.ts
  describe('ensureStatic = "navigation"', () => {
    const staticRoute = () =>
      createRoute({
        isDynamic: true,
        page: { default: () => null, ensureStatic: "navigation" },
        params: ["slug"],
        pattern: "/default/static-params/:slug",
        routeSegments: ["default", "static-params", "[slug]"],
      });

    it("renders a param it didn't generate in full, with no fallback shell to resume", async () => {
      const tryServe = vi.fn<(typeof appPagePprRuntime)["tryServe"]>(async () => null);
      const produceConcreteShell = vi.fn();
      const { options } = createDispatchOptions({
        cleanPathname: "/default/static-params/not-prerendered-1",
        generateStaticParams: async () => [{ slug: "prerendered-1" }],
        hasAnyGenerateStaticParams: true,
        hasGenerateStaticParams: true,
        isProduction: true,
        params: { slug: "not-prerendered-1" },
        pprRuntime: { ...appPagePprRuntime, produceConcreteShell, tryServe },
        route: staticRoute(),
      });

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      await response.text();
      expect(tryServe).not.toHaveBeenCalled();
      expect(produceConcreteShell).not.toHaveBeenCalled();
    });

    it.each([
      [
        "no generateStaticParams",
        undefined,
        'Page "/default/static-params/[slug]": `ensureStatic = "navigation"` requires an exported `generateStaticParams()` function.',
      ],
      [
        "an empty generateStaticParams",
        async () => [],
        "When using Cache Components, all `generateStaticParams` functions must return at least one result.",
      ],
      [
        "an incomplete generateStaticParams",
        async () => [{}],
        'Routes using `ensureStatic = "navigation"` must return every dynamic route parameter. Missing: "slug".',
      ],
    ])("rejects a dev request to a page with %s", async (_label, generateStaticParams, message) => {
      const { options } = createDispatchOptions({
        cleanPathname: "/default/static-params/123",
        generateStaticParams,
        hasAnyGenerateStaticParams: generateStaticParams !== undefined,
        hasGenerateStaticParams: generateStaticParams !== undefined,
        isProduction: false,
        params: { slug: "123" },
        pprRuntime: appPagePprRuntime,
        route: staticRoute(),
      });

      await expect(
        runWithRequestContext(createRequestContext(), () => dispatchAppPage(options)),
      ).rejects.toThrow(message);
    });
  });

  describe("intercepted RSC of a known-dynamic interception or current route", () => {
    const sourceRoute = createRoute({ params: [], pattern: "/feed", routeSegments: ["feed"] });
    const currentRoute = createRoute({
      params: ["id"],
      pattern: "/photos/[id]",
      routeSegments: ["photos", "[id]"],
    });
    const knownDynamicConfigs = [
      { dynamicConfig: "force-dynamic", revalidateSeconds: 0 },
      { dynamicConfig: undefined, revalidateSeconds: 0 },
    ];

    function dispatchIntercept(
      overrides: CreateDispatchOptionsOverrides,
      interceptPageConfig: Record<string, unknown> = {},
    ) {
      const { options } = createDispatchOptions({
        async buildPageElement(route) {
          return route.pattern;
        },
        cleanPathname: "/photos/123",
        // The page generates its params, so only its config can make the
        // interception dynamic.
        findIntercept: () => ({
          matchedParams: { id: "123" },
          page: {
            default: "modal-page",
            generateStaticParams: async () => [{ id: "123" }],
            ...interceptPageConfig,
          },
          slotKey: "modal@app/feed/@modal",
          sourceRouteIndex: 1,
        }),
        getSourceRoute(sourceRouteIndex) {
          return sourceRouteIndex === 1 ? sourceRoute : undefined;
        },
        isProduction: true,
        isRscRequest: true,
        renderToReadableStream(element) {
          return createStream([typeof element === "string" ? element : "unexpected-element"]);
        },
        route: currentRoute,
        ...overrides,
      });
      return dispatchAppPage(options);
    }

    for (const config of knownDynamicConfigs) {
      const label = config.dynamicConfig ?? "revalidate = 0";

      // A standard build already classifies such an interception as
      // non-static. A cacheComponents build keeps every route static-eligible,
      // so only the interception's own dynamic config marks the response.
      it(`sends the never-cache header for a ${label} interception in a cacheComponents build`, async () => {
        const response = await dispatchIntercept(
          { pprRuntime: appPagePprRuntime },
          { dynamic: config.dynamicConfig, revalidate: config.revalidateSeconds },
        );

        await expect(response.text()).resolves.toBe("/feed");
        expect(response.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
      });

      for (const pprRuntime of [undefined, appPagePprRuntime]) {
        const build = pprRuntime ? "a cacheComponents build" : "a standard build";

        it(`keeps a ${label} current route's header off a static interception in ${build}`, async () => {
          const response = await dispatchIntercept({
            dynamicConfig: config.dynamicConfig,
            pprRuntime,
            resolveRouteDynamicConfig: (route) =>
              route === currentRoute ? config.dynamicConfig : undefined,
            resolveRouteRevalidateSeconds: (route) =>
              route === currentRoute ? config.revalidateSeconds : null,
            resolveRouteStaticEligible: (route) => route !== currentRoute,
            revalidateSeconds: config.revalidateSeconds,
          });

          await expect(response.text()).resolves.toBe("/feed");
          expect(response.headers.get("cache-control")).toBe(
            "private, no-cache, no-store, max-age=0, must-revalidate",
          );
        });
      }
    }

    it("never caches a static interception's payload unless middleware sets a policy", async () => {
      const response = await dispatchIntercept({});
      await expect(response.text()).resolves.toBe("/feed");
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );

      const middlewareCacheControl = "public, max-age=5";
      const withMiddlewarePolicy = await dispatchIntercept({
        middlewareContext: {
          headers: new Headers({ "cache-control": middlewareCacheControl }),
          status: null,
        },
      });
      expect(withMiddlewarePolicy.headers.get("cache-control")).toBe(middlewareCacheControl);
    });

    it("sends no policy for an interception that can't read the request, or in dev", async () => {
      for (const [overrides, interceptPageConfig] of [
        [{}, { dynamic: "force-static" }],
        [{}, { dynamic: "error" }],
        [{ isProduction: false }, {}],
      ] satisfies [CreateDispatchOptionsOverrides, Record<string, unknown>][]) {
        const response = await dispatchIntercept(overrides, interceptPageConfig);
        await expect(response.text()).resolves.toBe("/feed");
        expect(response.headers.get("cache-control")).toBeNull();
      }
    });
  });

  it("passes empty searchParams to a force-static interception", async () => {
    const sourceRoute = createRoute({
      params: [],
      pattern: "/feed",
      routeSegments: ["feed"],
    });
    const currentRoute = createRoute({
      params: ["id"],
      pattern: "/photos/[id]",
      routeSegments: ["photos", "[id]"],
    });
    const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(
      async (_route, _params, _opts, searchParams) => searchParams.get("tab") ?? "empty",
    );
    const setNavigationContext = vi.fn<DispatchOptions["setNavigationContext"]>();
    const { options } = createDispatchOptions({
      buildPageElement,
      cleanPathname: "/photos/123",
      // The owner's layout is read once its route is loaded.
      ensureRouteLoaded(route) {
        if (route === sourceRoute) {
          sourceRoute.layouts = [{ default: () => null, dynamic: "force-static" }];
        }
      },
      interceptionContext: "/feed",
      isRscRequest: true,
      renderToReadableStream(element) {
        return createStream([typeof element === "string" ? element : "unexpected-element"]);
      },
      route: currentRoute,
      searchParams: new URLSearchParams("tab=popular"),
      setNavigationContext,
    });

    const response = await dispatchAppPage({
      ...options,
      findIntercept() {
        return {
          matchedParams: { id: "123" },
          page: { default: "modal-page" },
          slotKey: "modal@app/feed/@modal",
          sourceRouteIndex: 1,
        };
      },
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1 ? sourceRoute : undefined;
      },
    });

    await expect(response.text()).resolves.toBe("empty");
    expect(buildPageElement.mock.calls[0]?.[3].toString()).toBe("");
    // Client pages read an empty query in the browser too.
    expect(buildPageElement.mock.calls[0]?.[4]?.isForceStatic).toBe(true);
    expect(setNavigationContext).toHaveBeenLastCalledWith(
      expect.objectContaining({ searchParams: expect.any(URLSearchParams) }),
    );
    const navigationContext = setNavigationContext.mock.calls.at(-1)?.[0];
    expect(navigationContext?.searchParams.toString()).toBe("");
  });

  it("observes searchParams access for a dynamic-error interception", async () => {
    const sourceRoute = createRoute({ params: [], pattern: "/feed", routeSegments: ["feed"] });
    const currentRoute = createRoute({
      params: ["id"],
      pattern: "/photos/[id]",
      routeSegments: ["photos", "[id]"],
    });
    const buildOptions: Array<{
      observeMetadataSearchParamsAccess?: boolean;
      observePageSearchParamsAccess?: boolean;
    }> = [];
    const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(
      async (_route, _params, _opts, searchParams, options) => {
        buildOptions.push(options ?? {});
        return searchParams.get("tab") ?? "empty";
      },
    );
    const { options } = createDispatchOptions({
      buildPageElement,
      cleanPathname: "/photos/123",
      ensureRouteLoaded(route) {
        if (route === sourceRoute) {
          sourceRoute.layouts = [{ default: () => null, dynamic: "error" }];
        }
      },
      interceptionContext: "/feed",
      isRscRequest: true,
      renderToReadableStream(element) {
        return createStream([typeof element === "string" ? element : "unexpected-element"]);
      },
      route: currentRoute,
      searchParams: new URLSearchParams("tab=popular"),
    });

    const response = await dispatchAppPage({
      ...options,
      findIntercept() {
        return {
          matchedParams: { id: "123" },
          page: { default: "modal-page" },
          slotKey: "modal@app/feed/@modal",
          sourceRouteIndex: 1,
        };
      },
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1 ? sourceRoute : undefined;
      },
    });

    await expect(response.text()).resolves.toBe("popular");
    expect(buildOptions).toEqual([
      {
        isForceStatic: false,
        isUncacheableRender: true,
        routeTreeOnlyPrefetchShell: true,
        observeMetadataSearchParamsAccess: true,
        observePageSearchParamsAccess: true,
        onHeadPrepared: expect.any(Function),
        placeStreamedMetadataInHead: false,
        serveStreamingMetadata: true,
      },
    ]);
  });

  it.each([
    { dynamicConfig: "force-static", isForceStatic: true },
    { dynamicConfig: undefined, isForceStatic: false },
  ])(
    "tells the page builder whether the route is force-static ($dynamicConfig)",
    async ({ dynamicConfig, isForceStatic }) => {
      // Client pages carry it to the browser, which keeps force-static
      // searchParams empty as SSR renders them.
      const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () => "page");
      const { options } = createDispatchOptions({
        buildPageElement,
        dynamicConfig,
        isRscRequest: true,
        renderToReadableStream(element) {
          return createStream([typeof element === "string" ? element : "unexpected-element"]);
        },
        searchParams: new URLSearchParams("tab=popular"),
      });

      await expect((await dispatchAppPage(options)).text()).resolves.toBe("page");
      expect(buildPageElement.mock.calls.map((call) => call[4]?.isForceStatic)).toEqual([
        isForceStatic,
      ]);
    },
  );

  it("preserves request headers for an ordinary intercept source route", async () => {
    const sourceRoute = createRoute({ params: [], pattern: "/feed", routeSegments: ["feed"] });
    const currentRoute = createRoute({
      params: ["id"],
      pattern: "/photos/[id]",
      routeSegments: ["photos", "[id]"],
    });
    const requestHeadersContext = {
      headers: new Headers({ "x-request-value": "preserved" }),
      cookies: new Map(),
    };
    setHeadersContext(requestHeadersContext);
    try {
      const { options } = createDispatchOptions({
        async buildPageElement() {
          return getHeadersContext()?.headers.get("x-request-value") ?? "missing";
        },
        cleanPathname: "/photos/123",
        interceptionContext: "/feed",
        isRscRequest: true,
        renderToReadableStream(element) {
          return createStream([typeof element === "string" ? element : "unexpected-element"]);
        },
        route: currentRoute,
        searchParams: new URLSearchParams("tab=popular"),
      });

      const response = await dispatchAppPage({
        ...options,
        findIntercept() {
          return {
            matchedParams: { id: "123" },
            page: { default: "modal-page" },
            slotKey: "modal@app/feed/@modal",
            sourceRouteIndex: 1,
          };
        },
        getSourceRoute(sourceRouteIndex) {
          return sourceRouteIndex === 1 ? sourceRoute : undefined;
        },
      });

      await expect(response.text()).resolves.toBe("preserved");
    } finally {
      setHeadersContext(null);
    }
  });

  // A stale entry regenerates in the shape it was stored: a loading shell
  // without a loading boundary is the route tree only without PPR, and keeps
  // its layouts with Cache Components in production.
  it.each([
    { name: "without PPR", pprRuntime: undefined, expected: true },
    { name: "with Cache Components", pprRuntime: appPagePprRuntime, expected: false },
  ])(
    "regenerates a stale entry with the foreground's shell shape $name",
    async ({ pprRuntime, expected }) => {
      let scheduledRender: (() => Promise<void>) | null = null;
      const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () =>
        React.createElement("main", null, "fresh"),
      );
      const { options } = createDispatchOptions({
        buildPageElement,
        isProduction: true,
        isrGet: vi.fn(async () =>
          buildISRCacheEntry(buildCachedAppPageValue("<html>stale</html>"), true),
        ),
        loadSsrHandler: async () => ({
          async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
            if (captureOptions?.capturedRscDataRef) {
              captureOptions.capturedRscDataRef.value = Promise.resolve(
                new TextEncoder().encode("fresh-flight").buffer,
              );
            }
            void captureOptions?.sideStream?.cancel().catch(() => {});
            return createStream(["<html>fresh</html>"]);
          },
        }),
        pprRuntime,
        revalidateSeconds: 60,
        scheduleBackgroundRegeneration(_key, renderFn) {
          scheduledRender = renderFn;
        },
      });

      const response = await dispatchAppPage(options);
      await response.text();
      expect(response.headers.get("x-vinext-cache")).toBe("STALE");
      expect(scheduledRender).not.toBeNull();
      await scheduledRender!();

      expect(buildPageElement).toHaveBeenCalledTimes(1);
      expect(buildPageElement.mock.calls[0]?.[4]?.routeTreeOnlyPrefetchShell).toBe(expected);
    },
  );

  it("regenerates stale HTML cache entries with waitForAllReady so suspense fallbacks never leak into the cache", async () => {
    // Stale-while-revalidate regeneration must await React's `allReady` before
    // transforming/buffering the HTML stream — same guarantee as the prerender
    // path. Without `waitForAllReady: true`, Suspense fallback content could be
    // written to the regenerated cache entry instead of the resolved content.
    const route = createRoute({ pattern: "/posts/[slug]", routeSegments: ["posts", "[slug]"] });
    let scheduledRender: unknown = null;
    const scheduleBackgroundRegeneration: DispatchOptions["scheduleBackgroundRegeneration"] = (
      _key,
      renderFn,
    ) => {
      scheduledRender = renderFn;
    };
    let capturedWaitForAllReady: boolean | undefined;
    let capturedFallbackToErrorDocument: boolean | undefined;
    let capturedServeStreamingMetadata: boolean | undefined;
    let afterRan = false;
    const isrSet = vi.fn(async () => {});
    const createRscOnErrorHandler = vi.fn(() => () => null);
    const { options } = createDispatchOptions({
      buildPageElement: async (_route, _params, _opts, _searchParams, buildOptions) => {
        capturedServeStreamingMetadata = buildOptions?.serveStreamingMetadata;
        after(() => {
          afterRan = true;
        });
        return React.createElement("main", null, "fresh");
      },
      cleanPathname: "/posts/hello",
      createRscOnErrorHandler,
      isProduction: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("<html>stale</html>"), true),
      ),
      isrSet,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          capturedWaitForAllReady = captureOptions?.waitForAllReady;
          capturedFallbackToErrorDocument = captureOptions?.fallbackToErrorDocumentOnShellError;
          if (captureOptions?.capturedRscDataRef) {
            captureOptions.capturedRscDataRef.value = Promise.resolve(
              new TextEncoder().encode("fresh-flight").buffer,
            );
          }
          void captureOptions?.sideStream?.cancel().catch(() => {});
          return createStream(["<html>fresh</html>"]);
        },
      }),
      renderToReadableStream() {
        return createStream(["flight"]);
      },
      revalidateSeconds: 60,
      route,
      scheduleBackgroundRegeneration,
    });

    const response = await dispatchAppPage(options);

    expect(response.headers.get("x-vinext-cache")).toBe("STALE");
    await expect(response.text()).resolves.toBe("<html>stale</html>");
    expect(typeof scheduledRender).toBe("function");
    if (typeof scheduledRender !== "function") {
      throw new Error("expected stale HTML response to schedule regeneration");
    }

    await scheduledRender();

    expect(capturedWaitForAllReady).toBe(true);
    // A request without a user agent streams metadata.
    expect(capturedServeStreamingMetadata).toBe(true);
    expect(capturedFallbackToErrorDocument).toBeUndefined();
    expect(createRscOnErrorHandler).toHaveBeenCalledWith("/posts/hello", "/posts/[slug]", {
      revalidateReason: "stale",
    });
    expect(createRscOnErrorHandler).toHaveBeenCalledWith("/posts/hello", "/posts/[slug]", {
      renderSource: "server-rendering",
      revalidateReason: "stale",
    });
    expect(isrSet).toHaveBeenCalled();
    expect(afterRan).toBe(true);
  });

  // As in `next build`, a regeneration whose render reported an error throws
  // it, so the stale entry stays.
  it("never stores a stale regeneration whose render reported an error", async () => {
    const route = createRoute({ pattern: "/posts/[slug]", routeSegments: ["posts", "[slug]"] });
    let scheduledRender: unknown = null;
    const isrSet = vi.fn(async () => {});
    const { options } = createDispatchOptions({
      cleanPathname: "/posts/hello",
      isProduction: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("<html>stale</html>"), true),
      ),
      isrSet,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef) {
            captureOptions.capturedRscDataRef.value = Promise.resolve(
              new TextEncoder().encode("fresh-flight").buffer,
            );
          }
          void captureOptions?.sideStream?.cancel().catch(() => {});
          return createStream(["<html>fresh</html>"]);
        },
      }),
      renderToReadableStream(_element, renderOptions) {
        // A Suspense boundary's error, which the page still renders around.
        renderOptions?.onError?.(new Error("suspended failure"), undefined, undefined);
        return createStream(["flight"]);
      },
      revalidateSeconds: 60,
      route,
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
    });

    const response = await dispatchAppPage(options);

    expect(response.headers.get("x-vinext-cache")).toBe("STALE");
    await expect(response.text()).resolves.toBe("<html>stale</html>");
    if (typeof scheduledRender !== "function") {
      throw new Error("expected stale HTML response to schedule regeneration");
    }
    await expect(scheduledRender()).rejects.toThrow("suspended failure");
    expect(isrSet).not.toHaveBeenCalled();
  });

  // Under PPR, Next.js renders a non-prefetch RSC request dynamically unless its
  // path was generated at build time, whose RSC request is answered from the
  // page's entry and regenerates its document too. The dynamic request of a
  // path not generated at build time is never answered from a stored entry: a
  // stale one only schedules its regeneration in the background
  // (`isDynamicRSCRequest` and the `isStale` branch, app-page-runtime.ts in
  // 16.4.6), so the response is a fresh render, sent uncacheable and never
  // stored (its `ssgCacheKey` is null). The page renders once in the
  // foreground and once in the regeneration, which alone writes the entry.
  // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/templates/app-page-runtime.ts
  it.each([
    {
      cacheState: "STALE",
      label: "a path generated at build time",
      renderedConcreteUrlPaths: new Set(["/posts/hello"]),
      foregroundStored: [],
      scheduledKeys: ["html:/posts/hello"],
      // The document first: Next.js writes both parts as one entry
      // (server/response-cache/index.ts, v16.4.6).
      stored: ["html:/posts/hello", "rsc:/posts/hello"],
    },
    {
      cacheState: null,
      label: "a path not generated at build time",
      renderedConcreteUrlPaths: new Set(["/posts/other"]),
      // Under Cache Components a dynamic RSC request doesn't use the route's
      // fallback shell, so it neither reads nor schedules one
      // (app-page-runtime.ts:1296-1303 in 16.4.6, `!isDynamicRSCRequest`).
      foregroundStored: [],
      scheduledKeys: ["rsc:/posts/hello"],
      stored: ["rsc:/posts/hello"],
    },
  ])(
    "regenerates the document from a stale PPR RSC request only for $label",
    async ({ cacheState, foregroundStored, renderedConcreteUrlPaths, scheduledKeys, stored }) => {
      const scheduled: Array<{ key: string; renderFn: () => Promise<void> }> = [];
      const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
      const { options } = createDispatchOptions({
        cleanPathname: "/posts/hello",
        isProduction: true,
        isRscRequest: true,
        isrGet: vi.fn(async () =>
          buildISRCacheEntry(
            buildCachedAppPageValue("", new TextEncoder().encode("stale-flight").buffer),
            true,
          ),
        ),
        isrSet,
        loadSsrHandler: async () => ({
          async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
            if (captureOptions?.capturedRscDataRef) {
              captureOptions.capturedRscDataRef.value = Promise.resolve(
                new TextEncoder().encode("fresh-flight").buffer,
              );
            }
            void captureOptions?.sideStream?.cancel().catch(() => {});
            return createStream(["<html>fresh</html>"]);
          },
        }),
        pprRuntime: appPagePprRuntime,
        renderedConcreteUrlPaths,
        request: new Request("https://example.test/posts/hello", { headers: { RSC: "1" } }),
        revalidateSeconds: 60,
        route: createRoute({ pattern: "/posts/[slug]", routeSegments: ["posts", "[slug]"] }),
        scheduleBackgroundRegeneration(key, renderFn) {
          scheduled.push({ key, renderFn });
        },
      });

      const response = await dispatchAppPage(options);
      await response.arrayBuffer();

      expect(response.headers.get("x-vinext-cache")).toBe(cacheState);
      if (cacheState === null) {
        expect(response.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
      }
      expect(scheduled.map(({ key }) => key)).toEqual(scheduledKeys);
      // Let any write the response scheduled land before reading the calls.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(isrSet.mock.calls.map(([key]) => key)).toEqual(foregroundStored);
      await scheduled[0].renderFn();
      expect(isrSet.mock.calls.map(([key]) => key)).toEqual([...foregroundStored, ...stored]);
    },
  );

  // Next.js gives a dynamic RSC request no response cache key, so with no
  // entry at all it renders without writing one, and sends the render
  // uncacheable. A path generated at build time answers its RSC requests from
  // its entry, so its render is stored.
  // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/build/templates/app-page-runtime.ts
  it.each([
    {
      label: "a dynamic RSC request",
      headers: { RSC: "1" },
      renderedConcreteUrlPaths: new Set(["/posts/other"]),
      stored: [],
    },
    {
      label: "a path generated at build time",
      headers: { RSC: "1" },
      renderedConcreteUrlPaths: new Set(["/posts/hello"]),
      stored: ["rsc:/posts/hello"],
    },
  ])(
    "stores the PPR RSC render of a page with no entry only for $label",
    async ({ headers, renderedConcreteUrlPaths, stored }) => {
      const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
      const { options } = createDispatchOptions({
        cleanPathname: "/posts/hello",
        isProduction: true,
        isRscRequest: true,
        isrGet: vi.fn(async () => null),
        isrSet,
        pprRuntime: appPagePprRuntime,
        renderedConcreteUrlPaths,
        request: new Request("https://example.test/posts/hello", { headers }),
        revalidateSeconds: 60,
        route: createRoute({ pattern: "/posts/[slug]", routeSegments: ["posts", "[slug]"] }),
        scheduleBackgroundRegeneration() {},
      });

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      await response.arrayBuffer();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(isrSet.mock.calls.map(([key]) => key).filter((key) => key.startsWith("rsc:"))).toEqual(
        stored,
      );
      if (stored.length === 0) {
        expect(response.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        expect(response.headers.get("x-vinext-cache")).toBeNull();
      }
    },
  );

  it("exposes the request's root params to a stale HTML regeneration", async () => {
    // Background regeneration runs in its own request context. Without the
    // request's root params, `next/root-params` getters resolve to undefined
    // and the regenerated entry is rendered for the wrong root segment.
    const route = createRoute({ pattern: "/[lang]/posts", routeSegments: ["[lang]", "posts"] });
    let scheduledRender: unknown = null;
    let renderedLang: unknown = "unset";
    const isrSet = vi.fn(async () => {});
    const { options } = createDispatchOptions({
      buildPageElement: async () => {
        renderedLang = await getRootParam("lang");
        return React.createElement("main", null, "fresh");
      },
      cleanPathname: "/en/posts",
      isProduction: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("<html>stale</html>"), true),
      ),
      isrSet,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef) {
            captureOptions.capturedRscDataRef.value = Promise.resolve(
              new TextEncoder().encode("fresh-flight").buffer,
            );
          }
          void captureOptions?.sideStream?.cancel().catch(() => {});
          return createStream(["<html>fresh</html>"]);
        },
      }),
      renderToReadableStream() {
        return createStream(["flight"]);
      },
      revalidateSeconds: 60,
      rootParams: { lang: "en" },
      route,
      scheduleBackgroundRegeneration: (_key, renderFn) => {
        scheduledRender = renderFn;
      },
    });

    const response = await dispatchAppPage(options);

    expect(response.headers.get("x-vinext-cache")).toBe("STALE");
    await response.text();
    if (typeof scheduledRender !== "function") {
      throw new Error("expected stale HTML response to schedule regeneration");
    }

    await scheduledRender();

    expect(renderedLang).toBe("en");
    expect(isrSet).toHaveBeenCalled();
  });

  it("regenerates stale HTML-captured RSC data under the plain key without interception context", async () => {
    let scheduledRender: unknown = null;
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
    const { options } = createDispatchOptions({
      cleanPathname: "/photos/123",
      interceptionContext: null,
      isProduction: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("<html>stale direct</html>"), true),
      ),
      isrRscKey(pathname, mountedSlotsHeader, _renderMode, interceptionContext) {
        return `rsc:${pathname}:${mountedSlotsHeader ?? "none"}:${interceptionContext ?? "none"}`;
      },
      isrSet,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef) {
            captureOptions.capturedRscDataRef.value = Promise.resolve(
              new TextEncoder().encode("regenerated-direct-flight").buffer,
            );
          }
          void captureOptions?.sideStream?.cancel().catch(() => {});
          return createStream(["<html>regenerated direct</html>"]);
        },
      }),
      revalidateSeconds: 60,
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
    });

    const response = await dispatchAppPage(options);
    await expect(response.text()).resolves.toBe("<html>stale direct</html>");
    expect(typeof scheduledRender).toBe("function");
    if (typeof scheduledRender !== "function") {
      throw new Error("expected stale HTML response to schedule regeneration");
    }

    await scheduledRender();

    const writtenKeys = isrSet.mock.calls.map(([key]) => key);
    expect(writtenKeys).toHaveLength(2);
    expect(writtenKeys).toEqual(
      expect.arrayContaining(["html:/photos/123", "rsc:/photos/123:none:none"]),
    );
  });

  it.each([
    {
      digest: "NEXT_HTTP_ERROR_FALLBACK;404",
      headers: undefined,
      htmlHeaders: { link: "</font.woff2>; rel=preload" },
      html: "<html>not found</html>",
      status: 404,
    },
    {
      digest: "NEXT_REDIRECT;replace;/target;307;",
      headers: { location: "/target" },
      htmlHeaders: { location: "/target" },
      html: "",
      status: 307,
    },
  ])(
    "stores a stale regeneration whose shell ended in a $status",
    async ({ digest, headers, htmlHeaders, html, status }) => {
      let scheduledRender: unknown = null;
      const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
      const { options } = createDispatchOptions({
        isProduction: true,
        isrGet: vi.fn(async () =>
          buildISRCacheEntry(buildCachedAppPageValue("<html>stale</html>"), true),
        ),
        isrSet,
        loadSsrHandler: async () => ({
          async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
            if (captureOptions?.capturedRscDataRef && captureOptions.sideStream) {
              captureOptions.capturedRscDataRef.value = new Response(
                captureOptions.sideStream,
              ).arrayBuffer();
            }
            throw Object.assign(new Error(digest), { digest });
          },
        }),
        renderToReadableStream: () => createStream(["page-flight-with-digest"]),
        revalidateSeconds: 60,
        scheduleBackgroundRegeneration(_key, renderFn) {
          scheduledRender = renderFn;
        },
      });
      options.renderHttpAccessFallbackPage = vi.fn(async (statusCode: number) => {
        const link = "</font.woff2>; rel=preload";
        const fallback = new Response("<html>not found</html>", {
          headers: { link },
          status: statusCode,
        });
        markFrameworkLinkHeaders(fallback.headers, link);
        return fallback;
      });

      const response = await dispatchAppPage(options);
      await expect(response.text()).resolves.toBe("<html>stale</html>");
      if (typeof scheduledRender !== "function") {
        throw new Error("expected stale HTML response to schedule regeneration");
      }
      await scheduledRender();

      expect(
        isrSet.mock.calls.map(([key, value]) => ({
          headers: value.headers,
          html: value.html,
          key,
          rsc: value.rscData ? new TextDecoder().decode(value.rscData) : undefined,
          status: value.status,
        })),
        // The document first: Next.js writes both parts as one entry
        // (server/response-cache/index.ts, v16.4.6).
      ).toEqual([
        { headers: htmlHeaders, html, key: "html:/posts/hello", rsc: undefined, status },
        { headers, html: "", key: "rsc:/posts/hello", rsc: "page-flight-with-digest", status },
      ]);
      if (status === 404) {
        // The stored document must not carry the request's query.
        expect(options.renderHttpAccessFallbackPage).toHaveBeenCalledWith(
          404,
          expect.objectContaining({ isCacheCandidate: true }),
          null,
        );
      }
    },
  );

  it("stores only the renderer's Link from a stale 404 regeneration when middleware also sets one", async () => {
    let scheduledRender: unknown = null;
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
    const frameworkLink = "</font.woff2>; rel=preload";
    const { options } = createDispatchOptions({
      isProduction: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("<html>stale</html>"), true),
      ),
      isrSet,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef && captureOptions.sideStream) {
            captureOptions.capturedRscDataRef.value = new Response(
              captureOptions.sideStream,
            ).arrayBuffer();
          }
          const digest = "NEXT_HTTP_ERROR_FALLBACK;404";
          throw Object.assign(new Error(digest), { digest });
        },
      }),
      middlewareContext: { headers: new Headers({ link: "</mw.css>; rel=preload" }), status: null },
      renderToReadableStream: () => createStream(["page-flight-with-digest"]),
      revalidateSeconds: 60,
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
    });
    options.renderHttpAccessFallbackPage = vi.fn(async (statusCode: number) => {
      const fallback = new Response("<html>not found</html>", {
        headers: { link: frameworkLink },
        status: statusCode,
      });
      markFrameworkLinkHeaders(fallback.headers, frameworkLink);
      return fallback;
    });

    const response = await dispatchAppPage(options);
    await response.text();
    if (typeof scheduledRender !== "function") {
      throw new Error("expected stale HTML response to schedule regeneration");
    }
    await scheduledRender();

    // The document first: Next.js writes both parts as one entry
    // (server/response-cache/index.ts, v16.4.6).
    expect(isrSet.mock.calls.map(([key, value]) => [key, value.headers])).toEqual([
      ["html:/posts/hello", { link: frameworkLink }],
      ["rsc:/posts/hello", undefined],
    ]);
  });

  it("does not store a regeneration whose page reads a dynamic API after its shell rejected", async () => {
    // A root layout's `<Suspense><Session /></Suspense>` reads cookies() after
    // the page's redirect() rejected the shell.
    let scheduledRender: unknown = null;
    let requestContextCleared = false;
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
    const { options } = createDispatchOptions({
      clearRequestContext() {
        requestContextCleared = true;
      },
      isProduction: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("<html>stale</html>"), true),
      ),
      isrSet,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef && captureOptions.sideStream) {
            captureOptions.capturedRscDataRef.value = new Response(
              captureOptions.sideStream,
            ).arrayBuffer();
          }
          const digest = "NEXT_REDIRECT;replace;/target;307;";
          throw Object.assign(new Error(digest), { digest });
        },
      }),
      renderToReadableStream: () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("page-flight-with-digest"));
            setTimeout(() => {
              // Without a request context, cookies() rejects instead.
              if (!requestContextCleared) markDynamicUsage();
              controller.close();
            }, 5);
          },
        }),
      revalidateSeconds: 60,
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
    });

    const response = await dispatchAppPage(options);
    await response.text();
    requestContextCleared = false;
    if (typeof scheduledRender !== "function") {
      throw new Error("expected stale HTML response to schedule regeneration");
    }

    await expect(scheduledRender()).rejects.toThrow(
      "Page changed from static to dynamic at runtime /posts/hello",
    );
    expect(isrSet.mock.calls.map(([, value]) => value.status)).not.toContain(307);
  });

  it("stores generateMetadata()'s special error that rejects a regeneration's shell with its status", async () => {
    // As in Next.js, a regeneration that an html-limited bot triggers blocks
    // on metadata, so the error rejects its shell, and it stores the 404.
    const metadataNotFoundDigest = "NEXT_HTTP_ERROR_FALLBACK;404";
    let scheduledRender: unknown = null;
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
    const { options } = createDispatchOptions({
      isProduction: true,
      request: new Request("https://example.test/posts/hello", {
        headers: { "user-agent": "Mozilla/5.0 (compatible; Twitterbot/1.0)" },
      }),
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("<html>stale</html>"), true),
      ),
      isrSet,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef && captureOptions.sideStream) {
            captureOptions.capturedRscDataRef.value = new Response(
              captureOptions.sideStream,
            ).arrayBuffer();
          }
          // SSR's copy of the error is decoded from its Flight digest,
          // without the server-side metadata marker.
          throw Object.assign(new Error(metadataNotFoundDigest), {
            digest: metadataNotFoundDigest,
          });
        },
      }),
      renderToReadableStream(_element, { onError }) {
        onError(
          Object.assign(new Error(metadataNotFoundDigest), {
            digest: metadataNotFoundDigest,
            [Symbol.for("vinext.appPage.metadataError")]: true,
          }),
          undefined,
          undefined,
        );
        return createStream(["page-flight-with-digest"]);
      },
      revalidateSeconds: 60,
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
    });

    const response = await dispatchAppPage(options);
    await response.text();
    if (typeof scheduledRender !== "function") {
      throw new Error("expected stale HTML response to schedule regeneration");
    }

    await scheduledRender();
    expect(isrSet.mock.calls.map(([key, value]) => [key, value.status])).toContainEqual([
      expect.stringContaining("html:"),
      404,
    ]);
  });

  // An RSC regeneration writes only the RSC entry. Storing the bot's 404 there
  // would leave it beside the previous document, so it keeps the entry.
  it("keeps the entry when generateMetadata()'s special error rejects an RSC regeneration's shell", async () => {
    const metadataNotFoundDigest = "NEXT_HTTP_ERROR_FALLBACK;404";
    let scheduledRender: unknown = null;
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
    const { options } = createDispatchOptions({
      isProduction: true,
      isRscRequest: true,
      request: new Request("https://example.test/posts/hello", {
        headers: { "user-agent": "Mozilla/5.0 (compatible; Twitterbot/1.0)" },
      }),
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(
          buildCachedAppPageValue(
            "",
            new TextEncoder().encode("stale-flight").buffer,
            undefined,
            buildQueryInvariantRenderObservation(),
          ),
          true,
        ),
      ),
      isrSet,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef && captureOptions.sideStream) {
            captureOptions.capturedRscDataRef.value = new Response(
              captureOptions.sideStream,
            ).arrayBuffer();
          }
          throw Object.assign(new Error(metadataNotFoundDigest), {
            digest: metadataNotFoundDigest,
          });
        },
      }),
      renderToReadableStream(_element, { onError }) {
        onError(
          Object.assign(new Error(metadataNotFoundDigest), {
            digest: metadataNotFoundDigest,
            [Symbol.for("vinext.appPage.metadataError")]: true,
          }),
          undefined,
          undefined,
        );
        return createStream(["page-flight-with-digest"]);
      },
      revalidateSeconds: 60,
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
    });

    const response = await dispatchAppPage(options);
    await response.text();
    if (typeof scheduledRender !== "function") {
      throw new Error("expected the stale entry to schedule regeneration");
    }
    // The regeneration fails, as one whose shell another error rejected does.
    await expect(scheduledRender()).rejects.toMatchObject({ digest: metadataNotFoundDigest });
    expect(isrSet).not.toHaveBeenCalled();
  });

  // As in Next.js, a regeneration streams metadata as the request that
  // triggered it does, so generateMetadata()'s special error rejects its
  // shell only for an html-limited bot.
  it.each([
    { serveStreamingMetadata: true, userAgent: "Mozilla/5.0" },
    { serveStreamingMetadata: false, userAgent: "Mozilla/5.0 (compatible; Twitterbot/1.0)" },
  ])(
    "builds a regeneration that $userAgent triggers with serveStreamingMetadata $serveStreamingMetadata",
    async ({ serveStreamingMetadata, userAgent }) => {
      let scheduledRender: unknown = null;
      const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () =>
        React.createElement("main", null, "page"),
      );
      const { options } = createDispatchOptions({
        buildPageElement,
        isProduction: true,
        isrGet: vi.fn(async () =>
          buildISRCacheEntry(buildCachedAppPageValue("<html>stale</html>"), true),
        ),
        loadSsrHandler: async () => ({
          async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
            if (captureOptions?.capturedRscDataRef && captureOptions.sideStream) {
              captureOptions.capturedRscDataRef.value = new Response(
                captureOptions.sideStream,
              ).arrayBuffer();
            }
            return createStream(["<html>fresh</html>"]);
          },
        }),
        request: new Request("https://example.test/posts/hello", {
          headers: { "user-agent": userAgent },
        }),
        revalidateSeconds: 60,
        scheduleBackgroundRegeneration(_key, renderFn) {
          scheduledRender = renderFn;
        },
      });

      const response = await dispatchAppPage(options);
      await response.text();
      if (typeof scheduledRender !== "function") {
        throw new Error("expected stale HTML response to schedule regeneration");
      }
      buildPageElement.mockClear();
      await scheduledRender();

      // Its document is rendered whole, so the metadata waits in <head>.
      expect(buildPageElement.mock.calls[0]?.[4]).toMatchObject({
        placeStreamedMetadataInHead: true,
        serveStreamingMetadata,
      });
    },
  );

  it("mirrors self.__next_f in a regenerated document that streams a caught special error", async () => {
    let scheduledRender: unknown = null;
    const mirrorPredicates: Array<unknown> = [];
    const notFoundDigest = "NEXT_HTTP_ERROR_FALLBACK;404";
    const { options } = createDispatchOptions({
      isProduction: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("<html>stale</html>"), true),
      ),
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          mirrorPredicates.push(captureOptions?.mirrorNextFlight);
          if (captureOptions?.capturedRscDataRef && captureOptions.sideStream) {
            captureOptions.capturedRscDataRef.value = new Response(
              captureOptions.sideStream,
            ).arrayBuffer();
          }
          return createStream(["<html>fresh</html>"]);
        },
      }),
      renderToReadableStream(_element, { onError }) {
        // A loading.tsx caught the page's notFound(), so the shell rendered.
        onError(
          Object.assign(new Error(notFoundDigest), { digest: notFoundDigest }),
          undefined,
          undefined,
        );
        return createStream(["page-flight-with-digest"]);
      },
      revalidateSeconds: 60,
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
    });

    const response = await dispatchAppPage(options);
    await response.text();
    if (typeof scheduledRender !== "function") {
      throw new Error("expected the stale entry to schedule regeneration");
    }
    await scheduledRender();

    expect(mirrorPredicates).toHaveLength(1);
    const mirror = mirrorPredicates[0];
    expect(typeof mirror).toBe("function");
    expect((mirror as () => boolean)()).toBe(true);
  });

  // Only a render vinext already completes before writing, such as a
  // background regeneration, waits for streamed metadata in <head>. A request
  // render streams it, even when the page may be stored.
  it.each([
    { name: "a cache candidate", overrides: {} },
    { name: "a force-dynamic page", overrides: { dynamicConfig: "force-dynamic" } },
    { name: "a dev render", overrides: { isProduction: false } },
  ] as const)("streams the metadata of $name rendered for a request", async ({ overrides }) => {
    const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () =>
      React.createElement("main", null, "page"),
    );
    const { options } = createDispatchOptions({
      buildPageElement,
      isProduction: true,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef && captureOptions.sideStream) {
            captureOptions.capturedRscDataRef.value = new Response(
              captureOptions.sideStream,
            ).arrayBuffer();
          }
          return createStream(["<html>page</html>"]);
        },
      }),
      revalidateSeconds: 60,
      ...overrides,
    });

    const response = await dispatchAppPage(options);
    await response.text();

    expect(buildPageElement.mock.calls[0]?.[4]).toMatchObject({ serveStreamingMetadata: true });
    expect(buildPageElement.mock.calls[0]?.[4]?.placeStreamedMetadataInHead).not.toBe(true);
  });

  // An adapter asks for this when no client waits on the render, such as its
  // regeneration or a deployment warm-up.
  it.each([
    { name: "a document", isRscRequest: false, waitForAllReady: true },
    { name: "an RSC payload", isRscRequest: true, waitForAllReady: undefined },
  ])(
    "renders $name whole, with its streamed metadata in <head>, when asked",
    async ({ isRscRequest, waitForAllReady }) => {
      const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(async () =>
        React.createElement("main", null, "page"),
      );
      const ssrOptions: unknown[] = [];
      const { options } = createDispatchOptions({
        buildPageElement,
        isProduction: true,
        isRscRequest,
        loadSsrHandler: async () => ({
          async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
            ssrOptions.push(captureOptions);
            if (captureOptions?.capturedRscDataRef && captureOptions.sideStream) {
              captureOptions.capturedRscDataRef.value = new Response(
                captureOptions.sideStream,
              ).arrayBuffer();
            }
            return createStream(["<html>page</html>"]);
          },
        }),
        renderWholeDocument: true,
        revalidateSeconds: 60,
      });

      const response = await dispatchAppPage(options);
      await response.text();

      expect(buildPageElement.mock.calls[0]?.[4]).toMatchObject({
        placeStreamedMetadataInHead: true,
        serveStreamingMetadata: true,
      });
      // An RSC payload streams either way; only a document waits for SSR. The
      // RSC miss still renders the document stored beside it, as Next.js
      // 16.4.6's response cache entry for an SSG page holds both
      // (build/templates/app-page-runtime.ts, `CachedRouteKind.APP_PAGE` with
      // `html` and `rscData`), and that render doesn't wait for all ready.
      if (isRscRequest) {
        expect(ssrOptions).toEqual([expect.objectContaining({ isCacheCandidate: true })]);
        expect(ssrOptions[0]).not.toMatchObject({ waitForAllReady: true });
      } else {
        expect(ssrOptions[0]).toMatchObject({ waitForAllReady });
      }
    },
  );

  it("regenerates a stale whole intercepting route under its source's root params", async () => {
    const ownerRoute = createRoute({
      isDynamic: true,
      layouts: [{ default: () => null }],
      layoutTreePositions: [3],
      page: { default: () => null },
      params: ["lang", "slug"],
      pattern: "/[lang]/club/[slug]",
      rootParamNames: ["lang"],
      routeSegments: ["[lang]", "club", "[slug]"],
      slots: {
        "modal@app/[lang]/club/[slug]/@modal": {
          default: { default: () => null },
          layoutIndex: 0,
          ownerTreePosition: 3,
        },
      },
    });
    let scheduledRender: unknown = null;
    const renderedLangs: unknown[] = [];
    const { options } = createDispatchOptions({
      async buildPageElement(route) {
        renderedLangs.push(await getRootParam("lang"));
        return route.pattern;
      },
      cleanPathname: "/fr/club/static/pics/1",
      findIntercept: () => ({
        interceptBranchSegments: ["(.)pics", "[id]"],
        matchedParams: { id: "1", lang: "en", slug: "static" },
        page: {
          default: "pic-modal",
          generateStaticParams: async () => [{ id: "1", lang: "en", slug: "static" }],
        },
        rendersWholeInterceptingRoute: true,
        slotKey: "modal@app/[lang]/club/[slug]/@modal",
        sourceMatchedParams: { lang: "en", slug: "static" },
        sourceRouteIndex: 1,
      }),
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1 ? ownerRoute : undefined;
      },
      hasGenerateStaticParams: true,
      interceptionContext: "/en/club/static",
      isProduction: true,
      isRscRequest: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(
          buildCachedAppPageValue(
            "",
            new TextEncoder().encode("stale-flight").buffer,
            undefined,
            buildQueryInvariantRenderObservation(),
          ),
          true,
        ),
      ),
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef && captureOptions.sideStream) {
            captureOptions.capturedRscDataRef.value = new Response(
              captureOptions.sideStream,
            ).arrayBuffer();
          }
          return createStream(["<html>modal</html>"]);
        },
      }),
      params: { id: "1", lang: "fr", slug: "static" },
      revalidateSeconds: 60,
      rootParams: { lang: "fr" },
      route: createRoute({
        isDynamic: true,
        params: ["lang", "slug", "id"],
        pattern: "/[lang]/club/[slug]/pics/[id]",
        rootParamNames: ["lang"],
        routeSegments: ["[lang]", "club", "[slug]", "pics", "[id]"],
      }),
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
    });

    const response = await dispatchAppPage(options);
    await response.text();
    if (typeof scheduledRender !== "function") {
      throw new Error("expected the stale entry to schedule regeneration");
    }
    await scheduledRender();

    expect(renderedLangs).toEqual(["en"]);
  });

  it("stores an intercepted RSC regeneration whose shell ended in a 404", async () => {
    const sourceRoute = createRoute({ params: [], pattern: "/feed", routeSegments: ["feed"] });
    const currentRoute = createRoute({
      params: ["id"],
      pattern: "/photos/[id]",
      routeSegments: ["photos", "[id]"],
    });
    let scheduledRender: unknown = null;
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
    const { options } = createDispatchOptions({
      async buildPageElement(route) {
        return route.pattern;
      },
      cleanPathname: "/photos/123",
      findIntercept: () => ({
        matchedParams: { id: "123" },
        page: { default: "modal-page" },
        slotKey: "modal@app/feed/@modal",
        sourceRouteIndex: 1,
      }),
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1 ? sourceRoute : undefined;
      },
      interceptionContext: "/feed",
      isProduction: true,
      isRscRequest: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(
          buildCachedAppPageValue(
            "",
            new TextEncoder().encode("stale-flight").buffer,
            undefined,
            buildQueryInvariantRenderObservation(),
          ),
          true,
        ),
      ),
      isrSet,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef && captureOptions.sideStream) {
            captureOptions.capturedRscDataRef.value = new Response(
              captureOptions.sideStream,
            ).arrayBuffer();
          }
          const digest = "NEXT_HTTP_ERROR_FALLBACK;404";
          throw Object.assign(new Error(digest), { digest });
        },
      }),
      renderToReadableStream: () => createStream(["modal-flight-with-digest"]),
      resolveRouteRevalidateSeconds: (route) => (route === sourceRoute ? 60 : null),
      revalidateSeconds: 60,
      route: currentRoute,
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
    });

    const response = await dispatchAppPage(options);
    await response.text();
    if (typeof scheduledRender !== "function") {
      throw new Error("expected the stale entry to schedule regeneration");
    }
    await scheduledRender();

    expect(
      isrSet.mock.calls.map(([, value]) => ({
        rsc: value.rscData ? new TextDecoder().decode(value.rscData) : undefined,
        status: value.status,
      })),
    ).toEqual([{ rsc: "modal-flight-with-digest", status: 404 }]);
  });

  it.each(["page", "metadata"] as const)(
    "keeps the previous entry when a stale regeneration reads searchParams in %s",
    async (reader) => {
      async function Page(props: Record<string, unknown>): Promise<React.ReactNode> {
        if (reader !== "page") return React.createElement("main", null, "static body");
        const query = isPromiseLike(props.searchParams) ? await props.searchParams : {};
        return React.createElement(
          "main",
          null,
          isQueryRecord(query) ? (query.q ?? "empty") : "invalid",
        );
      }
      const pageModule = {
        default: Page,
        ...(reader === "metadata"
          ? {
              async generateMetadata(props: {
                searchParams: Promise<Record<string, string | string[]>>;
              }) {
                const query = await props.searchParams;
                return { title: typeof query.q === "string" ? query.q : "empty" };
              },
            }
          : {}),
      };
      const route = createRoute({ pattern: "/regen-proof", routeSegments: ["regen-proof"] });
      let scheduledRender: unknown = null;
      const written: CachedAppPageValue[] = [];
      const staleValue = buildCachedAppPageValue(
        "<html>stale</html>",
        undefined,
        undefined,
        buildQueryInvariantRenderObservation(),
      );
      const staleEntry = buildISRCacheEntry(staleValue, true);
      staleEntry.value.cacheControl = { revalidate: 60 };
      const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(
        (_route, params, _opts, searchParams, buildOptions) =>
          buildPageElements({
            metadataRoutes: [],
            params,
            pageRequest: {
              isRscRequest: false,
              mountedSlotsHeader: null,
              opts: undefined,
              request: new Request("https://example.test/regen-proof"),
              searchParams,
              observeMetadataSearchParamsAccess: buildOptions?.observeMetadataSearchParamsAccess,
              observePageSearchParamsAccess: buildOptions?.observePageSearchParamsAccess,
            },
            route: {
              layouts: [],
              page: pageModule,
              pattern: "/regen-proof",
              routeSegments: ["regen-proof"],
            },
            routePath: "/regen-proof",
          }).then(toDispatchElementRecord),
      );
      const { options } = createDispatchOptions({
        buildPageElement,
        cleanPathname: "/regen-proof",
        isProduction: true,
        isrGet: vi.fn(async () => staleEntry),
        isrSet: vi.fn(async (_key, value) => {
          written.push(value);
        }),
        loadSsrHandler: async () => ({
          async handleSsr(rscStream, _navigationContext, _fontData, captureOptions) {
            if (captureOptions?.capturedRscDataRef) {
              captureOptions.capturedRscDataRef.value = Promise.resolve(
                new TextEncoder().encode("fresh-flight").buffer,
              );
            }
            void captureOptions?.sideStream?.cancel().catch(() => {});
            return createStream([`<html>${await new Response(rscStream).text()}</html>`]);
          },
        }),
        renderToReadableStream: renderPagePayloadToStream,
        revalidateSeconds: 60,
        route,
        scheduleBackgroundRegeneration(_key, renderFn) {
          scheduledRender = renderFn;
        },
      });

      const response = await dispatchAppPage(options);
      await response.text();
      expect(typeof scheduledRender).toBe("function");
      if (typeof scheduledRender !== "function") {
        throw new Error("expected stale response to schedule regeneration");
      }

      // Reading searchParams makes the regeneration dynamic, so it fails and
      // core re-stores only the previous entry.
      await expect(scheduledRender()).rejects.toThrow(
        "Page changed from static to dynamic at runtime /regen-proof",
      );
      expect(written).toEqual([staleValue]);
    },
  );

  it("doesn't fail a PPR regeneration that reads headers()", async () => {
    async function Page(): Promise<React.ReactNode> {
      const requestHeaders = await headers();
      return React.createElement("main", null, requestHeaders.get("x-test") ?? "none");
    }
    const route = createRoute({ pattern: "/regen-ppr", routeSegments: ["regen-ppr"] });
    let scheduledRender: unknown = null;
    const staleValue = buildCachedAppPageValue(
      "<html>stale</html>",
      undefined,
      undefined,
      buildQueryInvariantRenderObservation(),
    );
    const buildPageElement = vi.fn<DispatchOptions["buildPageElement"]>(
      (_route, params, _opts, searchParams) =>
        buildPageElements({
          metadataRoutes: [],
          params,
          pageRequest: {
            isRscRequest: false,
            mountedSlotsHeader: null,
            opts: undefined,
            request: new Request("https://example.test/regen-ppr"),
            searchParams,
          },
          route: {
            layouts: [],
            page: { default: Page },
            pattern: "/regen-ppr",
            routeSegments: ["regen-ppr"],
          },
          routePath: "/regen-ppr",
        }).then(toDispatchElementRecord),
    );
    const { options } = createDispatchOptions({
      buildPageElement,
      cleanPathname: "/regen-ppr",
      isProduction: true,
      isrGet: vi.fn(async () => {
        const entry = buildISRCacheEntry(staleValue, true);
        entry.value.cacheControl = { revalidate: 60 };
        return entry;
      }),
      loadSsrHandler: async () => ({
        async handleSsr(rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef) {
            captureOptions.capturedRscDataRef.value = Promise.resolve(
              new TextEncoder().encode("fresh-flight").buffer,
            );
          }
          void captureOptions?.sideStream?.cancel().catch(() => {});
          return createStream([`<html>${await new Response(rscStream).text()}</html>`]);
        },
      }),
      pprRuntime: appPagePprRuntime,
      renderToReadableStream: renderPagePayloadToStream,
      revalidateSeconds: 60,
      route,
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
    });

    const response = await dispatchAppPage(options);
    await response.text();
    if (typeof scheduledRender !== "function") {
      throw new Error("expected stale response to schedule regeneration");
    }
    await expect(scheduledRender()).resolves.toBeUndefined();
  });

  it("stores a force-static regeneration that reads headers() and searchParams", async () => {
    async function Page(props: Record<string, unknown>): Promise<React.ReactNode> {
      const requestHeaders = await headers();
      const query = isPromiseLike(props.searchParams) ? await props.searchParams : {};
      return React.createElement(
        "main",
        null,
        `${requestHeaders.get("x-test") ?? "none"}:${isQueryRecord(query) ? String(query.q ?? "empty") : "invalid"}`,
      );
    }
    const route = createRoute({ pattern: "/regen-static", routeSegments: ["regen-static"] });
    let scheduledRender: unknown = null;
    const writtenKeys: string[] = [];
    const { options } = createDispatchOptions({
      buildPageElement: (_route, params, _opts, searchParams, buildOptions) =>
        buildPageElements({
          metadataRoutes: [],
          params,
          pageRequest: {
            isRscRequest: false,
            mountedSlotsHeader: null,
            opts: undefined,
            request: new Request("https://example.test/regen-static"),
            searchParams,
            observeMetadataSearchParamsAccess: buildOptions?.observeMetadataSearchParamsAccess,
            observePageSearchParamsAccess: buildOptions?.observePageSearchParamsAccess,
          },
          route: {
            layouts: [],
            page: { default: Page },
            pattern: "/regen-static",
            routeSegments: ["regen-static"],
          },
          routePath: "/regen-static",
        }).then(toDispatchElementRecord),
      cleanPathname: "/regen-static",
      dynamicConfig: "force-static",
      isProduction: true,
      isrGet: vi.fn(async () => {
        const entry = buildISRCacheEntry(
          buildCachedAppPageValue(
            "<html>stale</html>",
            undefined,
            undefined,
            buildQueryInvariantRenderObservation(),
          ),
          true,
        );
        entry.value.cacheControl = { revalidate: 60 };
        return entry;
      }),
      isrSet: vi.fn(async (key) => {
        writtenKeys.push(key);
      }),
      loadSsrHandler: async () => ({
        async handleSsr(rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef) {
            captureOptions.capturedRscDataRef.value = Promise.resolve(
              new TextEncoder().encode("fresh-flight").buffer,
            );
          }
          void captureOptions?.sideStream?.cancel().catch(() => {});
          return createStream([`<html>${await new Response(rscStream).text()}</html>`]);
        },
      }),
      renderToReadableStream: renderPagePayloadToStream,
      revalidateSeconds: 60,
      route,
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
    });

    const response = await dispatchAppPage(options);
    await response.text();
    if (typeof scheduledRender !== "function") {
      throw new Error("expected stale response to schedule regeneration");
    }

    // force-static makes those reads static, so they are no dynamic signal.
    await scheduledRender();
    expect(writtenKeys.sort()).toEqual(["html:/regen-static", "rsc:/regen-static"]);
  });

  it("does not report a stale RSC failure again after Flight recreates the error", async () => {
    const route = createRoute({ pattern: "/posts/[slug]", routeSegments: ["posts", "[slug]"] });
    let scheduledRender: unknown = null;
    let scheduledErrorContext:
      | Parameters<DispatchOptions["scheduleBackgroundRegeneration"]>[2]
      | undefined;
    const scheduleBackgroundRegeneration: DispatchOptions["scheduleBackgroundRegeneration"] = (
      _key,
      renderFn,
      errorContext,
    ) => {
      scheduledRender = renderFn;
      scheduledErrorContext = errorContext;
    };
    const isrSet = vi.fn(async () => {});
    const originalRscError = new Error("RSC regeneration failed");
    const decodedRscError = Object.assign(new Error("decoded RSC regeneration failure"), {
      digest: "rsc-regeneration-digest",
    });
    const reportRscError = vi.fn(() => "rsc-regeneration-digest");
    const reportSsrError = vi.fn(() => "ssr-digest");
    const createRscOnErrorHandler = vi.fn((_pathname, _routePath, overrides) =>
      overrides?.renderSource === "server-rendering" ? reportSsrError : reportRscError,
    );
    const { options } = createDispatchOptions({
      buildPageElement: async () => React.createElement("main", null, "fresh"),
      cleanPathname: "/posts/hello",
      createRscOnErrorHandler,
      isProduction: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("<html>stale</html>"), true),
      ),
      isrSet,
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          captureOptions?.onSsrError?.(decodedRscError);
          throw decodedRscError;
        },
      }),
      renderToReadableStream(_element, { onError }) {
        onError(originalRscError, undefined, undefined);
        return createStream(["flight"]);
      },
      revalidateSeconds: 60,
      route,
      scheduleBackgroundRegeneration,
    });

    const response = await dispatchAppPage(options);

    expect(response.headers.get("x-vinext-cache")).toBe("STALE");
    await expect(response.text()).resolves.toBe("<html>stale</html>");
    expect(typeof scheduledRender).toBe("function");
    if (typeof scheduledRender !== "function") {
      throw new Error("expected stale HTML response to schedule regeneration");
    }

    await expect(scheduledRender()).rejects.toBe(decodedRscError);
    expect(isrSet).not.toHaveBeenCalled();
    expect(reportRscError).toHaveBeenCalledOnce();
    expect(reportRscError).toHaveBeenCalledWith(originalRscError, undefined, undefined);
    expect(reportSsrError).not.toHaveBeenCalled();
    expect(scheduledErrorContext?.shouldReport?.(decodedRscError)).toBe(false);
    expect(scheduledErrorContext?.shouldReport?.(new Error("different failure"))).toBe(true);
  });

  it("resolves the revalidation target route's dynamic config for force-dynamic fetch defaults", async () => {
    // When regenerating a stale cache entry for a target route that is force-dynamic,
    // the dispatch must resolve the target route's dynamic config so that fetch
    // defaults come from the target route, not the current route.
    const targetRoute = createRoute({
      pattern: "/feed",
      routeSegments: ["feed"],
      layouts: [{ default: () => null, dynamic: "force-dynamic" }],
    });
    const currentRoute = createRoute({
      params: ["id"],
      pattern: "/photos/[id]",
      routeSegments: ["photos", "[id]"],
    });

    let scheduledRender: unknown = null;
    const scheduleBackgroundRegeneration: DispatchOptions["scheduleBackgroundRegeneration"] = (
      _key,
      renderFn,
    ) => {
      scheduledRender = renderFn;
    };

    const buildPageElement = vi.fn(
      async (
        route: TestRoute,
        params: Record<string, string | string[]>,
        opts: Parameters<DispatchOptions["buildPageElement"]>[2],
        searchParams: URLSearchParams,
      ) =>
        JSON.stringify({
          params,
          route: route.pattern,
          search: searchParams.toString(),
          slot: opts?.interceptSlotKey ?? "direct",
        }),
    );

    const { options } = createDispatchOptions({
      buildPageElement,
      cleanPathname: "/photos/123",
      findIntercept() {
        return {
          matchedParams: { id: "123" },
          page: { default: "modal-page" },
          slotKey: "modal@app/feed/@modal",
          sourceRouteIndex: 1,
        };
      },
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1 ? targetRoute : undefined;
      },
      interceptionContext: "/feed",
      isProduction: true,
      isRscRequest: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(
          buildCachedAppPageValue(
            "",
            new TextEncoder().encode("stale-flight").buffer,
            undefined,
            buildQueryInvariantRenderObservation(),
          ),
          true,
        ),
      ),
      isrRscKey(pathname, mountedSlotsHeader, _renderMode, interceptionContext) {
        return `rsc:${pathname}:${mountedSlotsHeader ?? "none"}:${interceptionContext ?? "none"}`;
      },
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef) {
            captureOptions.capturedRscDataRef.value = Promise.resolve(
              new TextEncoder().encode("fresh-flight").buffer,
            );
          }
          void captureOptions?.sideStream?.cancel().catch(() => {});
          return createStream(["<html>fresh</html>"]);
        },
      }),
      mountedSlotsHeader: "slot:modal:/feed",
      revalidateSeconds: 60,
      route: currentRoute,
      scheduleBackgroundRegeneration,
      searchParams: new URLSearchParams("tab=popular"),
    });

    const response = await dispatchAppPage(options);

    expect(response.headers.get("x-vinext-cache")).toBeNull();
    await expect(response.text()).resolves.toBe("flight");
    expect(scheduledRender).toBeNull();
    expect(setCurrentForceDynamicFetchDefault).toHaveBeenLastCalledWith(true);
    const [routeArg] = buildPageElement.mock.calls[0];
    expect(routeArg).toBe(targetRoute);
  });

  it("does not leak the current route's force-dynamic config into the revalidation target route", async () => {
    // When regenerating a stale cache entry for a target route that is NOT force-dynamic,
    // the dispatch must resolve the target route's dynamic config so that fetch
    // defaults do NOT leak from the current route into the target route.
    const targetRoute = createRoute({
      pattern: "/feed",
      routeSegments: ["feed"],
    });
    const currentRoute = createRoute({
      params: ["id"],
      pattern: "/photos/[id]",
      routeSegments: ["photos", "[id]"],
      layouts: [{ default: () => null, dynamic: "force-dynamic" }],
    });

    const resolveRouteDynamicConfig = vi.fn((route: TestRoute) =>
      route === currentRoute ? "force-dynamic" : undefined,
    );

    const buildPageElement = vi.fn(
      async (
        route: TestRoute,
        params: Record<string, string | string[]>,
        opts: Parameters<DispatchOptions["buildPageElement"]>[2],
        searchParams: URLSearchParams,
      ) =>
        JSON.stringify({
          params,
          route: route.pattern,
          search: searchParams.toString(),
          slot: opts?.interceptSlotKey ?? "direct",
        }),
    );

    const { options } = createDispatchOptions({
      buildPageElement,
      cleanPathname: "/photos/123",
      dynamicConfig: "force-dynamic",
      findIntercept() {
        return {
          matchedParams: { id: "123" },
          page: { default: "modal-page" },
          slotKey: "modal@app/feed/@modal",
          sourceRouteIndex: 1,
        };
      },
      getSourceRoute(sourceRouteIndex) {
        return sourceRouteIndex === 1 ? targetRoute : undefined;
      },
      interceptionContext: "/feed",
      isProduction: true,
      isRscRequest: true,
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(
          buildCachedAppPageValue(
            "",
            new TextEncoder().encode("stale-flight").buffer,
            undefined,
            buildQueryInvariantRenderObservation(),
          ),
          true,
        ),
      ),
      isrRscKey(pathname, mountedSlotsHeader, _renderMode, interceptionContext) {
        return `rsc:${pathname}:${mountedSlotsHeader ?? "none"}:${interceptionContext ?? "none"}`;
      },
      loadSsrHandler: async () => ({
        async handleSsr(_rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef) {
            captureOptions.capturedRscDataRef.value = Promise.resolve(
              new TextEncoder().encode("fresh-flight").buffer,
            );
          }
          void captureOptions?.sideStream?.cancel().catch(() => {});
          return createStream(["<html>fresh</html>"]);
        },
      }),
      mountedSlotsHeader: "slot:modal:/feed",
      revalidateSeconds: 60,
      resolveRouteDynamicConfig,
      route: currentRoute,
      searchParams: new URLSearchParams("tab=popular"),
    });

    // A force-dynamic current route skips the cache read entirely, so there is no
    // revalidation path. The intercept path is still exercised, and it must resolve
    // the interception's dynamic config instead of inheriting the current route's.
    const response = await dispatchAppPage(options);
    expect(response.status).toBe(200);
    expect(setCurrentForceDynamicFetchDefault).toHaveBeenLastCalledWith(false);
  });

  it("serves exact cache HIT instead of fallback shell", async () => {
    const buildPageElement = createParamTextPageElement();
    const isrGet = vi.fn(async (key: string) => {
      if (key === "html:/en/blog/known-post") {
        return buildISRCacheEntry(
          buildCachedAppPageValue("<html><head></head><body>exact HIT</body></html>"),
          false,
        );
      }
      return null;
    });
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      cleanPathname: "/en/blog/known-post",
      isrGet,
      params: { locale: "en", slug: "known-post" },
    });

    const response = await dispatchAppPage(options);

    expect(response.headers.get("x-vinext-cache")).toBe("HIT");
    await expect(response.text()).resolves.toBe("<html><head></head><body>exact HIT</body></html>");
    expect(buildPageElement).not.toHaveBeenCalled();
  });

  it("static params validation rejects unknown params before shell probing", async () => {
    const generateStaticParams = vi.fn(async () => [{ locale: "en", slug: "hello-world" }]);
    const buildPageElement = createParamTextPageElement();
    const isrGet = vi.fn(async () => null);
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      cleanPathname: "/en/blog/unknown-post",
      generateStaticParams,
      isrGet,
      params: { locale: "en", slug: "unknown-post" },
    });

    const response = await dispatchAppPage({
      ...options,
      dynamicParamsConfig: false,
    });

    expect(response.status).toBe(404);
    expect(isrGet).not.toHaveBeenCalledWith("shell:/en/blog/[slug]");
    expect(buildPageElement).not.toHaveBeenCalled();
  });

  it("serves fallback shell HTML for an unknown child param after the exact cache misses", async () => {
    const buildPageElement = createParamTextPageElement();
    const isrGet = createPprBlogFallbackShellGetter(false);
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      isrGet,
    });

    const response = await dispatchAppPage(options);

    // Like Next.js, which reads a path's entries once (app-page-runtime.ts),
    // each shell is read once, even after generateStaticParams decides. The
    // page read is the read of the path's own shell, stored under its key.
    expect(isrGet.mock.calls.map(([key]) => key)).toEqual([
      "html:/en/blog/new-post",
      "shell:/en/blog/[slug]",
    ]);
    expect(response.headers.get("x-vinext-cache")).toBe("HIT");
    await expect(response.text()).resolves.toContain("Locale: en");
    expect(buildPageElement).not.toHaveBeenCalled();
  });

  // Ported from Next.js (build/templates/app-page-runtime.ts,
  // `shouldForceDynamicPPRRender`; issue cloudflare/vinext#3320): a shell's
  // head is already closed, so an HTML-limited bot renders the page with
  // blocking metadata instead of resuming the shell.
  it("renders an HTML-limited bot's request instead of serving a fallback shell", async () => {
    const buildPageElement = createParamTextPageElement();
    const isrGet = createPprBlogFallbackShellGetter(false);
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      isrGet,
      request: new Request("http://localhost/en/blog/new-post", {
        headers: { "user-agent": "Twitterbot/1.0" },
      }),
    });

    await dispatchAppPage(options);

    expect(isrGet).not.toHaveBeenCalledWith("shell:/en/blog/[slug]");
    expect(buildPageElement).toHaveBeenCalled();
  });

  it("decides from a stored fallback shell's generated params without asking generateStaticParams", async () => {
    const generateStaticParams = vi.fn(async () => [{ locale: "en", slug: "hello" }]);
    const buildPageElement = createParamTextPageElement();
    const isrGet = vi.fn(async (key: string) =>
      key === "shell:/en/blog/[slug]"
        ? buildRecordedFallbackShellEntry("<html><head></head><body>Locale: en</body></html>", [
            { locale: "en", slug: "hello" },
          ])
        : null,
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      generateStaticParams,
      isrGet,
    });

    const response = await dispatchAppPage(options);

    await expect(response.text()).resolves.toContain("Locale: en");
    expect(buildPageElement).not.toHaveBeenCalled();
    expect(generateStaticParams).not.toHaveBeenCalled();
  });

  it("renders a path a stored fallback shell records as generated, and leaves the fresh shell alone", async () => {
    const generateStaticParams = vi.fn(async () => [{ locale: "en", slug: "hello" }]);
    const scheduledKeys: string[] = [];
    const isrGet = vi.fn(async (key: string) =>
      key === "shell:/en/blog/[slug]"
        ? buildRecordedFallbackShellEntry("<html><head></head><body>Locale: en</body></html>", [
            { locale: "en", slug: "hello" },
          ])
        : null,
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement("fresh"),
      cleanPathname: "/en/blog/hello",
      generateStaticParams,
      isrGet,
      loadSsrHandler: createFreshBodySsrHandler("generated page"),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello"),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...options,
        scheduleFallbackShellRegeneration(key) {
          scheduledKeys.push(key);
        },
      }),
    );

    await expect(response.text()).resolves.toContain("generated page");
    expect(response.headers.get("x-nextjs-postponed")).toBeNull();
    // The shell the request read is fresh, so nothing reads or produces it again.
    expect(scheduledKeys).not.toContain("shell:/en/blog/[slug]");
    expect(isrGet.mock.calls.filter(([key]) => key === "shell:/en/blog/[slug]")).toHaveLength(1);
    expect(generateStaticParams).not.toHaveBeenCalled();
  });

  it("regenerates a stale fallback shell that records the request's path as generated", async () => {
    const jobs = new Map<string, () => Promise<void>>();
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const { options } = createPprBlogDispatchOptions({
      cleanPathname: "/en/blog/hello",
      generateStaticParams: createChainedBlogStaticParams(async () => [
        { locale: "en", slug: "hello" },
      ]),
      isrGet: vi.fn(async (key: string) =>
        key === "shell:/en/blog/[slug]"
          ? buildRecordedFallbackShellEntry(
              "<html><head></head><body>Locale: en</body></html>",
              [{ locale: "en", slug: "hello" }],
              true,
            )
          : null,
      ),
      loadSsrHandler: createFreshBodySsrHandler("generated page"),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello"),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...options,
        isrSetFallbackShell,
        scheduleFallbackShellRegeneration(key, job) {
          // Like the background scheduler, the first job for a key runs.
          if (!jobs.has(key)) jobs.set(key, job);
        },
      }),
    );
    await expect(response.text()).resolves.toContain("generated page");
    await jobs.get("shell:/en/blog/[slug]")!();

    // The path doesn't serve the shell, so it regenerates it.
    expect(isrSetFallbackShell.mock.calls.map(([key]) => key)).toContain("shell:/en/blog/[slug]");
  });

  it("asks generateStaticParams again when a fallback shell's record has expired", async () => {
    const generateStaticParams = vi.fn(async () => [{ locale: "en", slug: "hello" }]);
    const isrGet = vi.fn(async (key: string) =>
      key === "shell:/en/blog/[slug]"
        ? {
            ...buildRecordedFallbackShellEntry(
              "<html><head></head><body>Locale: en</body></html>",
              [{ locale: "en", slug: "hello" }],
              true,
            ),
            isExpired: true,
          }
        : null,
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement("fresh"),
      cleanPathname: "/en/blog/hello",
      generateStaticParams,
      isrGet,
      loadSsrHandler: createFreshBodySsrHandler("generated page"),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello"),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({ ...options, scheduleFallbackShellRegeneration() {} }),
    );

    await expect(response.text()).resolves.toContain("generated page");
    expect(generateStaticParams).toHaveBeenCalled();
  });

  it("serves a more specific shell its less specific shell's generated params show the request may use", async () => {
    const generateStaticParams = vi.fn(async () => [{ locale: "en", slug: "hello" }]);
    const isrGet = vi.fn(async (key: string) =>
      key === "shell:/[locale]/blog/[slug]"
        ? buildRecordedFallbackShellEntry("<html><head></head><body>Any locale</body></html>", [
            { locale: "en", slug: "hello" },
          ])
        : null,
    );
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const { options } = createPprBlogDispatchOptions({
      generateStaticParams,
      isrGet,
      loadSsrHandler: createFreshBodySsrHandler("en shell"),
      pprFallbackCacheShells: [
        ...pprBlogFallbackShells,
        {
          fallbackParamNames: ["locale", "slug"],
          params: { locale: "[locale]", slug: "[slug]" },
          pathname: "/[locale]/blog/[slug]",
        },
      ],
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({ ...options, isrSetFallbackShell }),
    );

    // The `en` shell isn't stored yet, so the request renders it first.
    await expect(response.text()).resolves.toContain("en shell");
    expect(isrSetFallbackShell.mock.calls.map(([key]) => key)).toEqual(["shell:/en/blog/[slug]"]);
    expect(generateStaticParams).not.toHaveBeenCalled();
  });

  it("records a produced fallback shell's generated params", async () => {
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const { options } = createPprBlogDispatchOptions({
      generateStaticParams: createChainedBlogStaticParams(async () => [
        { locale: "en", slug: "hello" },
        { locale: "de", slug: "hallo" },
      ]),
      isrGet: vi.fn(async () => null),
      loadSsrHandler: createFreshBodySsrHandler("shell"),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({ ...options, isrSetFallbackShell }),
    );
    await response.text();

    const [key, value] = isrSetFallbackShell.mock.calls[0]!;
    expect(key).toBe("shell:/en/blog/[slug]");
    // Only the params agreeing with the `en` the shell keeps.
    expect(parseAppPprShellState(value.postponed)?.generated).toEqual([
      { locale: "en", slug: "hello" },
    ]);
  });

  it("stores a fallback shell that can't be prerendered empty, with its generated params", async () => {
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    let ssrCalls = 0;
    const { options } = createPprBlogDispatchOptions({
      generateStaticParams: createChainedBlogStaticParams(async () => [
        { locale: "en", slug: "hello" },
      ]),
      isrGet: vi.fn(async () => null),
      loadSsrHandler: async () => ({
        async handleSsr() {
          ssrCalls++;
          if (ssrCalls === 1) markDynamicUsage();
          return createStream([`<html><head></head><body>render ${ssrCalls}</body></html>`]);
        },
      }),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({ ...options, isrSetFallbackShell }),
    );

    await expect(response.text()).resolves.toContain("render 2");
    const [key, value] = isrSetFallbackShell.mock.calls[0]!;
    expect(key).toBe("shell:/en/blog/[slug]");
    expect(value.html).toBe(markAppPprDynamicFallbackShellHtml(""));
    expect(parseAppPprShellState(value.postponed)).toMatchObject({
      prelude: false,
      generated: [{ locale: "en", slug: "hello" }],
    });
  });

  it("regenerates a stale record that the request's params weren't generated once they are", async () => {
    const jobs = new Map<string, () => Promise<void>>();
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const { options } = createPprBlogDispatchOptions({
      cleanPathname: "/fr/blog/x",
      generateStaticParams: createChainedBlogStaticParams(async () => [
        { locale: "fr", slug: "x" },
      ]),
      isrGet: vi.fn(async (key: string) =>
        key === "shell:/fr/blog/[slug]"
          ? buildRecordedFallbackShellEntry(markAppPprDynamicFallbackShellHtml(""), [], true)
          : null,
      ),
      loadSsrHandler: createFreshBodySsrHandler("page"),
      params: { locale: "fr", slug: "x" },
      pprFallbackCacheShells: [
        {
          fallbackParamNames: ["slug"],
          params: { locale: "fr", slug: "[slug]" },
          pathname: "/fr/blog/[slug]",
        },
      ],
      request: new Request("https://example.test/fr/blog/x"),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...options,
        isrSetFallbackShell,
        scheduleFallbackShellRegeneration(key, job) {
          if (!jobs.has(key)) jobs.set(key, job);
        },
      }),
    );
    await expect(response.text()).resolves.toContain("page");
    await jobs.get("shell:/fr/blog/[slug]")!();

    const [key, value] = isrSetFallbackShell.mock.calls[0]!;
    expect(key).toBe("shell:/fr/blog/[slug]");
    expect(parseAppPprShellState(value.postponed)?.generated).toEqual([
      { locale: "fr", slug: "x" },
    ]);
  });

  // Next.js 16.4.6 looks a path's fallback shell up once, through the response
  // cache (build/templates/app-page-runtime.ts:1352-1380), so a shell another
  // request stores while this one asks generateStaticParams isn't read again:
  // the request renders blocking.
  it("doesn't read a missing shell again after asking generateStaticParams", async () => {
    let shellReads = 0;
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement(),
      // Another request stores the shell while this one asks generateStaticParams.
      isrGet: vi.fn(async (key: string) =>
        key === "shell:/en/blog/[slug]" && shellReads++ > 0
          ? buildISRCacheEntry(
              buildCachedAppPageValue("<html><head></head><body>Locale: en</body></html>"),
            )
          : null,
      ),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({ ...options, isrSetFallbackShell }),
    );

    await expect(response.text()).resolves.not.toContain("Locale: en");
    expect(shellReads).toBe(1);
  });

  it("records that a fallback shell's kept params weren't generated, then decides from it", async () => {
    const generateStaticParams = vi.fn(async () => [{ locale: "en", slug: "hello" }]);
    const frShells = [
      {
        fallbackParamNames: ["slug"],
        params: { locale: "fr", slug: "[slug]" },
        pathname: "/fr/blog/[slug]",
      },
    ];
    const jobs = new Map<string, () => Promise<void>>();
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const createOptions = (isrGet: DispatchOptions["isrGet"]) =>
      createPprBlogDispatchOptions({
        cleanPathname: "/fr/blog/x",
        generateStaticParams: createChainedBlogStaticParams(generateStaticParams),
        isrGet,
        loadSsrHandler: createFreshBodySsrHandler("blocking"),
        params: { locale: "fr", slug: "x" },
        pprFallbackCacheShells: frShells,
        request: new Request("https://example.test/fr/blog/x"),
      }).options;

    const first = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...createOptions(vi.fn(async () => null)),
        isrSetFallbackShell,
        scheduleFallbackShellRegeneration(key, job) {
          jobs.set(key, job);
        },
      }),
    );
    await expect(first.text()).resolves.toContain("blocking");
    await jobs.get("shell:/fr/blog/[slug]")!();
    const marker = isrSetFallbackShell.mock.calls.find(
      ([key]) => key === "shell:/fr/blog/[slug]",
    )![1];
    expect(parseAppPprShellState(marker.postponed)?.generated).toEqual([]);

    generateStaticParams.mockClear();
    const second = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...createOptions(
          vi.fn(async (key: string) =>
            key === "shell:/fr/blog/[slug]" ? buildISRCacheEntry(marker) : null,
          ),
        ),
        scheduleFallbackShellRegeneration() {},
      }),
    );
    await expect(second.text()).resolves.toContain("blocking");
    expect(second.headers.get("x-nextjs-postponed")).toBeNull();
    expect(generateStaticParams).not.toHaveBeenCalled();
  });

  const localeShell = (locale: string) => ({
    fallbackParamNames: ["slug"],
    params: { locale, slug: "[slug]" },
    pathname: `/${locale}/blog/[slug]`,
  });
  const routeShell = {
    fallbackParamNames: ["locale", "slug"],
    params: { locale: "[locale]", slug: "[slug]" },
    pathname: "/[locale]/blog/[slug]",
  };
  it.each([
    { path: "/en/blog/new-post", shells: [localeShell("en")], produced: ["/en/blog/[slug]"] },
    { path: "/fr/blog/new-post", shells: [localeShell("fr")], produced: ["/fr/blog/[slug]"] },
    // A generated path produces its missing shells at once.
    {
      path: "/en/blog/hello",
      shells: [localeShell("en"), routeShell],
      produced: ["/[locale]/blog/[slug]", "/en/blog/[slug]"],
    },
  ])(
    "asks each generateStaticParams once per parent for a request without a stored shell ($path)",
    async ({ path, shells, produced }) => {
      const [, locale, , slug] = path.split("/");
      const generateLocales = vi.fn(async () => [{ locale: "en" }]);
      const generateSlugs = vi.fn(async () => [{ slug: "hello" }]);
      const jobs: (() => Promise<void>)[] = [];
      const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
        async () => {},
      );
      const { options } = createPprBlogDispatchOptions({
        cleanPathname: path,
        generateStaticParams: resolveAppPageGenerateStaticParamsSources({
          layouts: [{ generateStaticParams: generateLocales }],
          layoutTreePositions: [1],
          page: { generateStaticParams: generateSlugs },
          routeSegments: ["[locale]", "blog", "[slug]"],
        }),
        isrGet: vi.fn(async () => null),
        loadSsrHandler: createFreshBodySsrHandler("page"),
        params: { locale, slug },
        pprFallbackCacheShells: shells,
        request: new Request(`https://example.test${path}`),
      });

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({
          ...options,
          isrSetFallbackShell,
          scheduleFallbackShellRegeneration(_key, job) {
            jobs.push(job);
          },
        }),
      );
      await response.text();
      await Promise.all(jobs.map((job) => job()));

      expect(isrSetFallbackShell.mock.calls.map(([key]) => key).sort()).toEqual(
        produced.map((pathname) => `shell:${pathname}`),
      );
      expect(generateLocales).toHaveBeenCalledTimes(1);
      expect(generateSlugs.mock.calls).toEqual([[{ params: { locale: "en" } }]]);
    },
  );

  it("doesn't store a fallback shell when generateStaticParams fails while producing it", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const jobs: (() => Promise<void>)[] = [];
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const { options } = createPprBlogDispatchOptions({
      cleanPathname: "/en/blog/hello",
      generateStaticParams: createChainedBlogStaticParams(
        async (): Promise<Record<string, unknown>[]> => {
          throw new Error("generator unavailable");
        },
      ),
      // The route's shell records the path as generated, so the request
      // produces the missing `en` shell, which asks the generators.
      isrGet: vi.fn(async (key: string) =>
        key === "shell:/[locale]/blog/[slug]"
          ? buildRecordedFallbackShellEntry(markAppPprDynamicFallbackShellHtml(""), [
              { locale: "en", slug: "hello" },
            ])
          : null,
      ),
      loadSsrHandler: createFreshBodySsrHandler("page"),
      params: { locale: "en", slug: "hello" },
      pprFallbackCacheShells: [localeShell("en"), routeShell],
      request: new Request("https://example.test/en/blog/hello"),
    });

    try {
      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({
          ...options,
          isrSetFallbackShell,
          scheduleFallbackShellRegeneration(_key, job) {
            jobs.push(job);
          },
        }),
      );
      await expect(response.text()).resolves.toContain("page");
      await Promise.all(jobs.map((job) => job()));

      // A later request produces it once the generators recover.
      expect(isrSetFallbackShell.mock.calls.map(([key]) => key)).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("serves a path's own shell before its fallback shell", async () => {
    const resumes: unknown[] = [];
    const isrGet = vi.fn(async (key: string) =>
      key === "html:/en/blog/new-post" ? buildOwnShellEntry("Own shell", false) : null,
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement(),
      isrGet,
      loadSsrHandler: createResumeRecordingSsrHandler(resumes),
    });

    await (
      await runWithRequestContext(createRequestContext(), () => dispatchAppPage(options))
    ).text();

    // The page read is the read of the shell, stored under the page's key,
    // and the request resumes it instead of serving it as its page.
    expect(isrGet.mock.calls.map(([key]) => key)).toEqual(["html:/en/blog/new-post"]);
    expect((resumes[0] as AppPagePprShellResume).prelude).toContain("Own shell");
  });

  it.each([{ status: 404 }, { status: 403 }, { status: 401 }])(
    "sends a resumed error shell with the $status it was stored with",
    async ({ status }) => {
      const resumes: unknown[] = [];
      const errorShell = buildOwnShellEntry("Not found shell", false);
      const errorShellValue = errorShell.value.value as CachedAppPageValue;
      errorShellValue.status = status;
      const { options } = createPprBlogDispatchOptions({
        buildPageElement: createParamTextPageElement(),
        isrGet: vi.fn(async (key: string) =>
          key === "html:/en/blog/new-post" ? errorShell : null,
        ),
        loadSsrHandler: createResumeRecordingSsrHandler(resumes),
      });

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      await response.text();

      // Like Next.js sending a cached entry's status, not one its holes find
      // again: the holes here render without any error.
      expect((resumes[0] as AppPagePprShellResume).status).toBe(status);
      expect(response.status).toBe(status);
    },
  );

  it("sends a resumed shell stored without a status as a 200", async () => {
    const resumes: unknown[] = [];
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement(),
      isrGet: vi.fn(async (key: string) =>
        key === "html:/en/blog/new-post" ? buildOwnShellEntry("Own shell", false) : null,
      ),
      loadSsrHandler: createResumeRecordingSsrHandler(resumes),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage(options),
    );
    await response.text();

    expect(resumes[0]).not.toHaveProperty("status");
    expect(response.status).toBe(200);
  });

  // Next.js's `isDynamicRSCRequest`: a listed Cache Components route's RSC
  // request for a path without a prerendered payload streams and is never
  // stored, so a CDN adapter doesn't admit it as the route's static page.
  it.each([
    { name: "a path the build didn't prerender whole", rendered: [], admitted: false },
    { name: "a path the build prerendered", rendered: ["/en/blog/hello"], admitted: true },
  ])(
    "tells a CDN adapter whether a listed route's RSC request for $name is static",
    async ({ rendered, admitted }) => {
      const captured: boolean[] = [];
      class RecordingCdnCacheAdapter extends DefaultCdnCacheAdapter {
        captureStaticGeneration(isStatic: boolean) {
          captured.push(isStatic);
        }
      }
      setCdnCacheAdapter(new RecordingCdnCacheAdapter());
      setPrerenderedAppRoutePatterns(["/:locale/blog/:slug"]);
      try {
        const { options } = createPprBlogDispatchOptions({
          buildPageElement: createParamTextPageElement(),
          cleanPathname: "/en/blog/hello",
          isRscRequest: true,
          isrGet: vi.fn(async () => null),
          params: { locale: "en", slug: "hello" },
          renderedConcreteUrlPaths: new Set<string>(rendered),
          request: new Request("https://example.test/en/blog/hello", { headers: { RSC: "1" } }),
        });

        await (
          await runWithRequestContext(createRequestContext(), () => dispatchAppPage(options))
        ).text();

        expect(captured.at(-1)).toBe(admitted);
      } finally {
        setPrerenderedAppRoutePatterns(null);
        setCdnCacheAdapter(new DefaultCdnCacheAdapter());
      }
    },
  );

  it("reads a path's own shell apart from its page when the page read doesn't read shells", async () => {
    const resumes: unknown[] = [];
    const isrGet = vi.fn(async (_key: string) => null);
    const isrGetFallbackShell = vi.fn(async (key: string) =>
      key === "html:/en/blog/new-post" ? buildOwnShellEntry("Own shell", false) : null,
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement(),
      isrGet,
      loadSsrHandler: createResumeRecordingSsrHandler(resumes),
    });

    await (
      await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({ ...options, isrGetFallbackShell, isrGetReadsFallbackShells: false }),
      )
    ).text();

    // An edge's page read, as Workers Cache's, can't find the data cache's shell.
    expect(isrGet.mock.calls.map(([key]) => key)).toEqual(["html:/en/blog/new-post"]);
    expect(isrGetFallbackShell.mock.calls.map(([key]) => key)).toEqual(["html:/en/blog/new-post"]);
    expect((resumes[0] as AppPagePprShellResume).prelude).toContain("Own shell");
  });

  it("regenerates a stale own shell as a shell, not as its page", async () => {
    const pageRegenerations: string[] = [];
    const shellRegenerations: string[] = [];
    const resumes: unknown[] = [];
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement(),
      isrGet: vi.fn(async (key: string) =>
        key === "html:/en/blog/new-post" ? buildOwnShellEntry("Stale shell", true) : null,
      ),
      loadSsrHandler: createResumeRecordingSsrHandler(resumes),
      scheduleBackgroundRegeneration(key) {
        pageRegenerations.push(key);
      },
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...options,
        scheduleFallbackShellRegeneration(key) {
          shellRegenerations.push(key);
        },
      }),
    );
    await response.text();

    expect(response.headers.get("x-vinext-cache")).not.toBe("STALE");
    expect((resumes[0] as AppPagePprShellResume).prelude).toContain("Stale shell");
    expect(pageRegenerations).toEqual([]);
    expect(shellRegenerations).toEqual(["html:/en/blog/new-post"]);
  });

  it("leaves a page stored under its path's shell key to the page", async () => {
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const scheduledKeys: string[] = [];
    // A page stored without proof that it left the query unread, so a
    // request with one renders.
    const page = buildISRCacheEntry(
      buildCachedAppPageValue("<html><head></head><body>Stored page</body></html>"),
      false,
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement(),
      isrGet: vi.fn(async (key: string) => (key === "html:/en/blog/new-post" ? page : null)),
      loadSsrHandler: async () => ({
        async handleSsr() {
          markDynamicUsage();
          return createStream(["<html><head></head><body>fresh</body></html>"]);
        },
      }),
      request: new Request("https://example.test/en/blog/new-post?q=1"),
      searchParams: new URLSearchParams("q=1"),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...options,
        isrSetFallbackShell,
        scheduleFallbackShellRegeneration(key) {
          scheduledKeys.push(key);
        },
      }),
    );

    await expect(response.text()).resolves.toContain("fresh");
    expect(scheduledKeys).not.toContain("html:/en/blog/new-post");
    expect(isrSetFallbackShell.mock.calls.map(([key]) => key)).not.toContain(
      "html:/en/blog/new-post",
    );
  });

  it("renders a page whole, past its own shell, when it recomputes a data entry", async () => {
    const buildPageElement = createParamTextPageElement();
    const resumes: unknown[] = [];
    const isrGet = vi.fn(async (key: string) =>
      key === "html:/en/blog/new-post" ? buildOwnShellEntry("Own shell", false) : null,
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      isrGet,
      loadSsrHandler: createResumeRecordingSsrHandler(resumes),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({ ...options, regeneratesDataEntry: true }),
    );
    await response.text();

    // A cached function or fetch in the part the shell holds runs only when
    // that part renders. The page read finds the shell, which isn't resumed.
    expect(isrGet.mock.calls.filter(([key]) => key === "html:/en/blog/new-post")).toHaveLength(1);
    expect(resumes.length).toBeGreaterThan(0);
    expect(resumes.every((resume) => resume === undefined)).toBe(true);
    expect(buildPageElement).toHaveBeenCalled();
  });

  it("asks generateStaticParams, without a shell, when it recomputes a data entry", async () => {
    const scheduledKeys: string[] = [];
    const generateStaticParams = vi.fn(async () => [{ locale: "en", slug: "hello" }]);
    const isrGet = vi.fn(async (_key: string) => null);
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement(),
      generateStaticParams,
      isrGet,
    });

    await (
      await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({
          ...options,
          regeneratesDataEntry: true,
          scheduleFallbackShellRegeneration(key) {
            scheduledKeys.push(key);
          },
        }),
      )
    ).text();

    // A cached fetch the generator reads regenerates as the request without
    // stored shells would.
    expect(generateStaticParams).toHaveBeenCalledOnce();
    expect(isrGet.mock.calls.map(([key]) => key).filter((key) => key.startsWith("shell:"))).toEqual(
      [],
    );
    expect(scheduledKeys).toEqual([]);
  });

  it("asks generateStaticParams once, recomputing a data entry, when its dynamicParams check did", async () => {
    const generateStaticParams = vi.fn(async () => [{ locale: "en", slug: "new-post" }]);
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement(),
      generateStaticParams,
      isrGet: vi.fn(async () => null),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({ ...options, dynamicParamsConfig: false, regeneratesDataEntry: true }),
    );

    expect(response.status).toBe(200);
    await response.text();
    // A cached fetch the generator reads is recomputed once, by the check.
    expect(generateStaticParams).toHaveBeenCalledOnce();
  });

  // Like Next.js, which reads a path's entry once and renders a missing one
  // (app-page-runtime.ts), the shell a request read isn't read again: neither
  // after generateStaticParams nor to produce it after the render.
  it("reads each shell once when it asks generateStaticParams, and produces the missing own shell from that read", async () => {
    const jobs: Array<{ key: string; job: () => Promise<void> }> = [];
    const buildPageElement = createParamTextPageElement();
    const isrGet = vi.fn(async (_key: string) => null);
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      generateStaticParams: vi.fn(async () => [{ locale: "en", slug: "hello" }]),
      isrGet,
      loadSsrHandler: async () => ({
        async handleSsr() {
          markDynamicUsage();
          return createStream(["<!DOCTYPE html><html><head></head><body>fresh</body></html>"]);
        },
      }),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...options,
        isrSetFallbackShell,
        scheduleFallbackShellRegeneration(key, job) {
          jobs.push({ key, job });
        },
      }),
    );
    await response.text();
    const readsBeforeJobs = isrGet.mock.calls.map(([key]) => key);
    for (const { job } of jobs) await job().catch(() => {});

    // The page read is the read of the own shell, stored under the page's key.
    expect(readsBeforeJobs.filter((key) => key === "html:/en/blog/new-post")).toHaveLength(1);
    // Like Next.js, which reads a path's fallback key once (app-page-runtime.ts),
    // a fallback shell found missing renders blocking after
    // generateStaticParams without being read again.
    expect(readsBeforeJobs.filter((key) => key.startsWith("shell:"))).toEqual(
      pprBlogFallbackShells.map(({ pathname }) => `shell:${pathname}`),
    );
    expect(isrSetFallbackShell.mock.calls.map(([key]) => key)).toContain("shell:/en/blog/[slug]");
    // Producing the missing own shell trusts the request's read, and reads
    // the page's keys once more only to keep a page another request stored
    // there meanwhile.
    expect(isrGet.mock.calls.filter(([key]) => key === "html:/en/blog/new-post")).toHaveLength(2);
    expect(isrSetFallbackShell.mock.calls.map(([key]) => key)).toEqual(
      expect.arrayContaining(["html:/en/blog/new-post", "rsc:/en/blog/new-post"]),
    );
  });

  it("leaves a stored own shell alone after a render that didn't resume it", async () => {
    const scheduledKeys: string[] = [];
    // An empty shell, which no request resumes, stored under the page's key.
    const isrGet = vi.fn(async (key: string) =>
      key === "html:/en/blog/hello"
        ? buildISRCacheEntry(buildCachedAppPageValue(markAppPprDynamicFallbackShellHtml("")))
        : null,
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement(),
      cleanPathname: "/en/blog/hello",
      isrGet,
      loadSsrHandler: async () => ({
        async handleSsr() {
          markDynamicUsage();
          return createStream(["<!DOCTYPE html><html><head></head><body>fresh</body></html>"]);
        },
      }),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello"),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...options,
        scheduleFallbackShellRegeneration(key) {
          scheduledKeys.push(key);
        },
      }),
    );
    await response.text();

    expect(scheduledKeys).not.toContain("html:/en/blog/hello");
    // The page read was the request's only read of the shell.
    expect(isrGet.mock.calls.filter(([key]) => key === "html:/en/blog/hello")).toHaveLength(1);
  });

  it("regenerates a stale shell from a fresh render instead of resuming it", async () => {
    let regenerate: (() => Promise<void>) | null = null;
    const resumes: unknown[] = [];
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement(),
      cleanPathname: "/en/blog/hello",
      isrGet: vi.fn(async (key: string) =>
        key === "html:/en/blog/hello"
          ? buildISRCacheEntry(
              {
                ...buildCachedAppPageValue(
                  markAppPprDynamicFallbackShellHtml(
                    "<!DOCTYPE html><html><head></head><body>stale",
                  ),
                ),
                postponed: formatAppPprShellState({
                  prelude: true,
                  postponed: {},
                  resumeDataCache: null,
                  generated: null,
                }),
              },
              true,
            )
          : null,
      ),
      loadSsrHandler: async () => ({
        async handleSsr(_rsc, _navigation, _fonts, ssrOptions) {
          resumes.push(ssrOptions?.pprShellResume);
          markDynamicUsage();
          return createStream(["<!DOCTYPE html><html><head></head><body>fresh</body></html>"]);
        },
      }),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello"),
      scheduleBackgroundRegeneration(_key, renderFn) {
        regenerate = renderFn;
      },
    });

    await (
      await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({ ...options, isrSetFallbackShell }),
      )
    ).text();
    if (!regenerate) throw new Error("expected the stale shell to regenerate");
    await runWithRequestContext(createRequestContext(), () => regenerate!());

    // The request resumed the stale shell; its regeneration rendered afresh.
    expect(resumes).toHaveLength(2);
    expect(resumes[0]).toBeDefined();
    expect(resumes[1]).toBeUndefined();
    expect(isrSetFallbackShell.mock.calls.map(([key]) => key)).toEqual([
      "html:/en/blog/hello",
      "rsc:/en/blog/hello",
    ]);
    expect(isrSetFallbackShell.mock.calls[0]![1].html).not.toContain("stale");
    // Its part beside the page's RSC payload holds no document, only the
    // values the shell was built with, which it read none of.
    expect(isrSetFallbackShell.mock.calls[1]![1]).toMatchObject({
      html: markAppPprDynamicFallbackShellHtml(""),
      postponed: undefined,
    });
  });

  // A Workers Cache dispatch of a static-candidate path dropped the query, so
  // a resumed shell can't SSR it, and leaves it to the browser.
  it("resumes a shell with the browser's query unless a Workers Cache dispatch dropped it", async () => {
    const manifestFor = (route: object) =>
      parseCacheabilityManifest(
        JSON.stringify({
          buildId: "build-a",
          routes: {
            [cacheabilityManifestRouteKey("app-page", "/:locale/blog/:slug")]: {
              kind: "app-page",
              pattern: "/:locale/blog/:slug",
              ...route,
            },
          },
          version: 1,
        }),
        "build-a",
      );
    const staticCandidate: RouteCacheabilityState["admission"] = {
      manifest: manifestFor({
        state: "runtime-check",
        staticPaths: { html: ["/en/blog/hello"] },
      }),
      policy: "manifest",
      representation: "html",
      routePathname: "/en/blog/hello",
    };
    const cases: [RouteCacheabilityState["admission"], boolean, string | null][] = [
      [
        { policy: "runtime", representation: "html", routePathname: "/en/blog/hello" },
        true,
        "?q=cats",
      ],
      [staticCandidate, true, null],
      // A next.config cache policy, or a single-stage render, keeps the query.
      [staticCandidate, false, "?q=cats"],
      [
        {
          manifest: manifestFor({ allowUnknown: true, state: "runtime-check" }),
          policy: "manifest",
          representation: "html",
          routePathname: "/en/blog/hello",
        },
        true,
        "?q=cats",
      ],
    ];
    for (const [admission, dropsStaticCandidateQuery, browserSearch] of cases) {
      const resumes: (AppPagePprShellResume | undefined)[] = [];
      const context: ExecutionContextLike = { waitUntil() {} };
      const state: RouteCacheabilityState = {
        admission,
        captureDeadlineAt: Date.now() + 10_000,
        dropsStaticCandidateQuery,
        mode: "admit",
      };
      Reflect.set(context, CACHEABILITY_REQUEST_STATE, state);
      const { options } = createPprBlogDispatchOptions({
        buildPageElement: createParamTextPageElement(),
        cleanPathname: "/en/blog/hello",
        isrGet: vi.fn(async (key: string) =>
          key === "html:/en/blog/hello"
            ? buildISRCacheEntry({
                ...buildCachedAppPageValue(
                  markAppPprDynamicFallbackShellHtml(
                    "<!DOCTYPE html><html><head></head><body>shell",
                  ),
                ),
                postponed: formatAppPprShellState({
                  prelude: true,
                  postponed: {},
                  resumeDataCache: null,
                  generated: null,
                }),
              })
            : null,
        ),
        loadSsrHandler: async () => ({
          async handleSsr(_rsc, _navigation, _fonts, ssrOptions) {
            resumes.push(ssrOptions?.pprShellResume);
            return createStream(["</body></html>"]);
          },
        }),
        params: { locale: "en", slug: "hello" },
        request: new Request("https://example.test/en/blog/hello?q=cats"),
        searchParams: new URLSearchParams("q=cats"),
      });

      const response = await runWithExecutionContext(context, () =>
        runWithRequestContext(createRequestContext(), () => dispatchAppPage(options)),
      );
      await response.text();
      expect(
        resumes.map((resume) => resume?.browserSearch),
        `${JSON.stringify(admission)} drops: ${dropsStaticCandidateQuery}`,
      ).toEqual([browserSearch]);
    }
  });

  it("regenerates a stale shell an RSC request reads, though it has no resume data cache", async () => {
    const scheduledKeys: string[] = [];
    const isrGet = vi.fn(async (key: string) =>
      key === "rsc:/en/blog/hello"
        ? buildISRCacheEntry(buildCachedAppPageValue(markAppPprDynamicFallbackShellHtml("")), true)
        : null,
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement("fresh"),
      cleanPathname: "/en/blog/hello",
      isRscRequest: true,
      isrGet,
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello", { headers: { RSC: "1" } }),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...options,
        scheduleFallbackShellRegeneration(key) {
          scheduledKeys.push(key);
        },
      }),
    );
    await response.text();

    expect(scheduledKeys).toEqual(["html:/en/blog/hello"]);
    // The page read found the shell's part beside the page's RSC payload.
    expect(isrGet.mock.calls.map(([key]) => key)).toEqual(["rsc:/en/blog/hello"]);
  });

  it("renders an RSC request with its own shell's resume data cache, and regenerates a stale shell", async () => {
    const seeds: unknown[] = [];
    const scheduledKeys: string[] = [];
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: vi.fn<DispatchOptions["buildPageElement"]>(async () => {
        seeds.push(_getResumeDataCacheSeed()?.cache.get("use-cache-key"));
        return React.createElement("main", null, "page");
      }),
      cleanPathname: "/en/blog/hello",
      isRscRequest: true,
      isrGet: vi.fn(async (key: string) =>
        key === "rsc:/en/blog/hello"
          ? buildISRCacheEntry(
              {
                ...buildCachedAppPageValue(markAppPprDynamicFallbackShellHtml("")),
                postponed: formatAppPprShellState({
                  prelude: false,
                  postponed: null,
                  resumeDataCache: JSON.stringify({
                    cache: { "use-cache-key": { body: "c2hlbGw=", tags: [] } },
                    fetch: {},
                  }),
                  generated: null,
                }),
              },
              true,
            )
          : null,
      ),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello", { headers: { RSC: "1" } }),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...options,
        scheduleFallbackShellRegeneration(key) {
          scheduledKeys.push(key);
        },
      }),
    );
    await response.text();

    // Like Next.js, the payload reads the values the shell's HTML was built with.
    expect(seeds).toEqual([{ body: "c2hlbGw=", tags: [] }]);
    expect(response.headers.get("x-nextjs-postponed")).toBeNull();
    expect(scheduledKeys).toEqual(["html:/en/blog/hello"]);
  });

  it.each([
    { name: "has no part beside the page's RSC payload", rscRead: "missing" },
    { name: "can't read the page's RSC key", rscRead: "error" },
    { name: "finds the part beside the page's RSC payload expired", rscRead: "expired" },
  ])("renders an RSC request with its own shell's values when it $name", async ({ rscRead }) => {
    const seeds: unknown[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const isrGet = vi.fn(async (key: string): Promise<ISRCacheEntry | null> => {
      if (key === "rsc:/en/blog/hello") {
        if (rscRead === "error") throw new Error("read failed");
        return rscRead === "expired"
          ? {
              ...buildISRCacheEntry(
                buildCachedAppPageValue(markAppPprDynamicFallbackShellHtml("")),
                true,
              ),
              isExpired: true,
            }
          : null;
      }
      return key === "html:/en/blog/hello"
        ? buildISRCacheEntry({
            ...buildCachedAppPageValue(markAppPprDynamicFallbackShellHtml("<!DOCTYPE html>")),
            postponed: formatAppPprShellState({
              prelude: true,
              postponed: { resumableState: {} },
              resumeDataCache: JSON.stringify({
                cache: { "use-cache-key": { body: "c2hlbGw=", tags: [] } },
                fetch: {},
              }),
              generated: null,
            }),
          })
        : null;
    });
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: vi.fn<DispatchOptions["buildPageElement"]>(async () => {
        seeds.push(_getResumeDataCacheSeed()?.cache.get("use-cache-key"));
        return React.createElement("main", null, "page");
      }),
      cleanPathname: "/en/blog/hello",
      isRscRequest: true,
      isrGet,
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello", { headers: { RSC: "1" } }),
    });

    try {
      await (
        await runWithRequestContext(createRequestContext(), () => dispatchAppPage(options))
      ).text();
    } finally {
      errorSpy.mockRestore();
    }

    // A shell stored before its RSC part existed is still read, from its document.
    expect(seeds).toEqual([{ body: "c2hlbGw=", tags: [] }]);
    expect(isrGet.mock.calls.map(([key]) => key)).toEqual([
      "rsc:/en/blog/hello",
      "html:/en/blog/hello",
    ]);
  });

  it("stores a static page's RSC payload over its own shell's RSC part", async () => {
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement("fresh"),
      cleanPathname: "/en/blog/hello",
      isRscRequest: true,
      isrGet: vi.fn(async (key: string) =>
        key === "rsc:/en/blog/hello"
          ? buildISRCacheEntry(buildCachedAppPageValue(markAppPprDynamicFallbackShellHtml("")))
          : key === "html:/en/blog/hello"
            ? buildISRCacheEntry(
                buildCachedAppPageValue("<html><head></head><body>Stored page</body></html>"),
              )
            : null,
      ),
      params: { locale: "en", slug: "hello" },
      // The build generated the path, so its RSC request is answered from and
      // stored to its entry; any other path's would be a dynamic RSC request,
      // never stored (`isDynamicRSCRequest`, build/templates/
      // app-page-runtime.ts:563-580, 719-739 in Next.js 16.4.6).
      renderedConcreteUrlPaths: new Set(["/en/blog/hello"]),
      renderToReadableStream() {
        return createStream(["payload"]);
      },
      request: new Request("https://example.test/en/blog/hello", { headers: { RSC: "1" } }),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage(options),
    );
    await response.text();

    // A part left beside a page another request stored, as when that page's
    // write races the shell's, is replaced by the page's next RSC render.
    await vi.waitFor(() =>
      expect(vi.mocked(options.isrSet).mock.calls.map(([key]) => key)).toContain(
        "rsc:/en/blog/hello",
      ),
    );
  });

  it("stores no RSC part for a path's own shell whose document wasn't stored", async () => {
    const jobs = new Map<string, () => Promise<void>>();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async (key) => {
        if (key === "html:/en/blog/hello") throw new Error("write failed");
      },
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement("fresh"),
      cleanPathname: "/en/blog/hello",
      isrGet: vi.fn(async () => null),
      loadSsrHandler: async () => ({
        async handleSsr() {
          markDynamicUsage();
          return createStream(["<html><head></head><body>page</body></html>"]);
        },
      }),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello"),
    });

    try {
      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({
          ...options,
          isrSetFallbackShell,
          scheduleFallbackShellRegeneration(key, job) {
            if (!jobs.has(key)) jobs.set(key, job);
          },
        }),
      );
      await response.text();
      await vi.waitFor(() => expect([...jobs.keys()]).toContain("html:/en/blog/hello"));
      await runWithRequestContext(createRequestContext(), () => jobs.get("html:/en/blog/hello")!());
    } finally {
      errorSpy.mockRestore();
    }

    // An RSC request would trust the part, and never produce the document.
    expect(isrSetFallbackShell.mock.calls.map(([key]) => key)).toEqual(["html:/en/blog/hello"]);
  });

  it("stores the values a path's own shell was built with beside the page's RSC payload", async () => {
    const jobs = new Map<string, () => Promise<void>>();
    let ssrCalls = 0;
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: vi.fn<DispatchOptions["buildPageElement"]>(async () => {
        // Only the shell's prerender collects the value.
        collectUseCacheResumeDataCacheEntry("use-cache-key", {
          body: "c2hlbGw=",
          cacheControl: undefined,
          tags: [],
        });
        return React.createElement("main", null, "page");
      }),
      cleanPathname: "/en/blog/hello",
      isrGet: vi.fn(async () => null),
      loadSsrHandler: async () => ({
        async handleSsr() {
          // The request renders dynamically; the shell's prerender doesn't.
          ssrCalls++;
          if (ssrCalls === 1) markDynamicUsage();
          return createStream(["<!DOCTYPE html><html><head></head><body>page</body></html>"]);
        },
      }),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello"),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...options,
        isrSetFallbackShell,
        scheduleFallbackShellRegeneration(key, job) {
          if (!jobs.has(key)) jobs.set(key, job);
        },
      }),
    );
    await response.text();
    await vi.waitFor(() => expect([...jobs.keys()]).toContain("html:/en/blog/hello"));
    await runWithRequestContext(createRequestContext(), () => jobs.get("html:/en/blog/hello")!());

    const parts = new Map(isrSetFallbackShell.mock.calls.map(([key, value]) => [key, value]));
    const documentState = parseAppPprShellState(parts.get("html:/en/blog/hello")?.postponed);
    const rscPart = parts.get("rsc:/en/blog/hello");
    expect(documentState?.resumeDataCache).toContain("use-cache-key");
    expect(rscPart?.html).toBe(markAppPprDynamicFallbackShellHtml(""));
    expect(parseAppPprShellState(rscPart?.postponed)?.resumeDataCache).toBe(
      documentState?.resumeDataCache,
    );
    // Both parts go stale, and are invalidated, together.
    const policies = new Map(
      isrSetFallbackShell.mock.calls.map(([key, , policy]) => [key, policy]),
    );
    expect(policies.get("rsc:/en/blog/hello")).toEqual(policies.get("html:/en/blog/hello"));
  });

  it("produces a missing own shell, reading the page's keys again only to write it", async () => {
    const jobs = new Map<string, () => Promise<void>>();
    const isrGet = vi.fn<DispatchOptions["isrGet"]>(async () => null);
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement("fresh"),
      cleanPathname: "/en/blog/hello",
      isrGet,
      loadSsrHandler: async () => ({
        async handleSsr() {
          markDynamicUsage();
          return createStream(["<html><head></head><body>page</body></html>"]);
        },
      }),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello"),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...options,
        isrSetFallbackShell,
        scheduleFallbackShellRegeneration(key, job) {
          if (!jobs.has(key)) jobs.set(key, job);
        },
      }),
    );
    await response.text();
    await vi.waitFor(() => expect([...jobs.keys()]).toContain("html:/en/blog/hello"));
    await runWithRequestContext(createRequestContext(), () => jobs.get("html:/en/blog/hello")!());

    // The request's page read, then a check of both of the page's keys that
    // no page was stored meanwhile.
    expect(isrGet.mock.calls.filter(([key]) => key === "html:/en/blog/hello")).toHaveLength(2);
    expect(isrGet.mock.calls.filter(([key]) => key === "rsc:/en/blog/hello")).toHaveLength(1);
    expect(isrSetFallbackShell.mock.calls.map(([key]) => key)).toEqual(
      expect.arrayContaining(["html:/en/blog/hello", "rsc:/en/blog/hello"]),
    );
  });

  it.each([
    {
      name: "a page another request stored",
      meanwhile: "page",
      pageKey: "html:/en/blog/hello",
      written: [],
    },
    {
      name: "an RSC payload another request stored",
      meanwhile: "page",
      pageKey: "rsc:/en/blog/hello",
      written: ["html:/en/blog/hello"],
    },
    {
      name: "what a failed read may hold",
      meanwhile: "read-error",
      pageKey: "html:/en/blog/hello",
      written: [],
    },
    {
      name: "what a failed RSC read may hold",
      meanwhile: "read-error",
      pageKey: "rsc:/en/blog/hello",
      written: ["html:/en/blog/hello"],
    },
  ])("keeps $name while its path's shell rendered", async ({ meanwhile, pageKey, written }) => {
    const jobs = new Map<string, () => Promise<void>>();
    let stored: ISRCacheEntry | null = null;
    let readError: Error | null = null;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement("fresh"),
      cleanPathname: "/en/blog/hello",
      isrGet: vi.fn(async (key: string) => {
        if (key !== pageKey) return null;
        if (readError) throw readError;
        return stored;
      }),
      loadSsrHandler: async () => ({
        async handleSsr() {
          markDynamicUsage();
          return createStream(["<html><head></head><body>page</body></html>"]);
        },
      }),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello"),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...options,
        isrSetFallbackShell,
        scheduleFallbackShellRegeneration(key, job) {
          if (!jobs.has(key)) jobs.set(key, job);
        },
      }),
    );
    await response.text();
    await vi.waitFor(() => expect([...jobs.keys()]).toContain("html:/en/blog/hello"));
    // After this request read the key, another stores a page there, or the
    // key can't be read.
    if (meanwhile === "page") {
      stored = buildISRCacheEntry(
        buildCachedAppPageValue("<html><head></head><body>Stored page</body></html>"),
        false,
      );
    } else {
      readError = new Error("read failed");
    }
    try {
      await runWithRequestContext(createRequestContext(), () => jobs.get("html:/en/blog/hello")!());
    } finally {
      errorSpy.mockRestore();
    }

    // A page under the document key means the path has no shell. Under the
    // RSC key alone, it keeps only the shell's RSC part out.
    expect(
      isrSetFallbackShell.mock.calls
        .map(([key]) => key)
        .filter((key) => key.endsWith(":/en/blog/hello")),
    ).toEqual(written);
  });

  it("stores a path's own shell under its document key alone when no page read finds shells", async () => {
    const jobs = new Map<string, () => Promise<void>>();
    const isrGetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrGetFallbackShell"]>>(
      async () => null,
    );
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement("fresh"),
      cleanPathname: "/en/blog/hello",
      isrGet: vi.fn(async () => null),
      loadSsrHandler: async () => ({
        async handleSsr() {
          markDynamicUsage();
          return createStream(["<html><head></head><body>page</body></html>"]);
        },
      }),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello"),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...options,
        isrGetFallbackShell,
        isrGetReadsFallbackShells: false,
        isrPageReadsFindOwnShells: false,
        isrSetFallbackShell,
        scheduleFallbackShellRegeneration(key, job) {
          if (!jobs.has(key)) jobs.set(key, job);
        },
      }),
    );
    await response.text();
    await vi.waitFor(() => expect([...jobs.keys()]).toContain("html:/en/blog/hello"));
    await runWithRequestContext(createRequestContext(), () => jobs.get("html:/en/blog/hello")!());

    // An edge's page read, as Workers Cache's, can't find a shell, so nothing
    // is stored beside the page's RSC payload, where no read would find it.
    const readKeys = isrGetFallbackShell.mock.calls.map(([key]) => key);
    expect(readKeys).toContain("html:/en/blog/hello");
    expect(readKeys).not.toContain("rsc:/en/blog/hello");
    expect(isrSetFallbackShell.mock.calls.map(([key]) => key)).toContain("html:/en/blog/hello");
    expect(isrSetFallbackShell.mock.calls.map(([key]) => key)).not.toContain("rsc:/en/blog/hello");
  });

  it("stores a path's own shell under both of its page's parts when an edge's page read finds it", async () => {
    const jobs = new Map<string, () => Promise<void>>();
    const isrGetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrGetFallbackShell"]>>(
      async () => null,
    );
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement("fresh"),
      cleanPathname: "/en/blog/hello",
      isrGet: vi.fn(async () => null),
      loadSsrHandler: async () => ({
        async handleSsr() {
          markDynamicUsage();
          return createStream(["<html><head></head><body>page</body></html>"]);
        },
      }),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello"),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({
        ...options,
        isrGetFallbackShell,
        isrGetReadsFallbackShells: false,
        isrSetFallbackShell,
        scheduleFallbackShellRegeneration(key, job) {
          if (!jobs.has(key)) jobs.set(key, job);
        },
      }),
    );
    await response.text();
    await vi.waitFor(() => expect([...jobs.keys()]).toContain("html:/en/blog/hello"));
    await runWithRequestContext(createRequestContext(), () => jobs.get("html:/en/blog/hello")!());

    // As Response Store's gateway does, the edge hands the render what its
    // read of the page's part found, so each read and write names its part:
    // the request's read, then the check of both keys before writing, which
    // carries the request's read as its write guard (AppPageShellWriteGuard).
    expect(
      isrGetFallbackShell.mock.calls.filter(([key]) => key.endsWith(":/en/blog/hello")),
    ).toEqual([
      ["html:/en/blog/hello", "document"],
      ["html:/en/blog/hello", "document", { cacheRead: expect.any(Object) }],
      ["rsc:/en/blog/hello", "rsc", { cacheRead: expect.any(Object) }],
    ]);
    // A fallback shell names no page part.
    expect(
      isrGetFallbackShell.mock.calls.filter(([key]) => key.startsWith("shell:")),
    ).not.toContainEqual([expect.any(String), expect.any(String)]);
    expect(isrSetFallbackShell.mock.calls.map(([key, , , part]) => [key, part])).toEqual([
      ["html:/en/blog/hello", "document"],
      ["rsc:/en/blog/hello", "rsc"],
    ]);
  });

  it("reads only the RSC part an edge's page read found for an RSC request", async () => {
    const scheduledKeys: string[] = [];
    const isrGetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrGetFallbackShell"]>>(
      async (key) =>
        key === "rsc:/en/blog/hello"
          ? buildISRCacheEntry(buildCachedAppPageValue(markAppPprDynamicFallbackShellHtml("")))
          : null,
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement("fresh"),
      cleanPathname: "/en/blog/hello",
      isRscRequest: true,
      isrGet: vi.fn(async () => null),
      params: { locale: "en", slug: "hello" },
      renderToReadableStream() {
        markDynamicUsage();
        return createStream(["payload"]);
      },
      request: new Request("https://example.test/en/blog/hello", { headers: { RSC: "1" } }),
    });

    await (
      await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({
          ...options,
          isrGetFallbackShell,
          isrGetReadsFallbackShells: false,
          scheduleFallbackShellRegeneration(key) {
            scheduledKeys.push(key);
          },
        }),
      )
    ).text();

    // A shell that read no cached data seeds nothing, and isn't produced again.
    expect(isrGetFallbackShell.mock.calls).toEqual([["rsc:/en/blog/hello", "rsc"]]);
    expect(scheduledKeys).not.toContain("html:/en/blog/hello");
  });

  it("renders an RSC request with its own shell's values from the part an edge's page read found", async () => {
    const seeds: unknown[] = [];
    const isrGetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrGetFallbackShell"]>>(
      async (key) =>
        key === "rsc:/en/blog/hello"
          ? buildISRCacheEntry({
              ...buildCachedAppPageValue(markAppPprDynamicFallbackShellHtml("")),
              postponed: formatAppPprShellState({
                prelude: false,
                postponed: null,
                resumeDataCache: JSON.stringify({
                  cache: { "use-cache-key": { body: "c2hlbGw=", tags: [] } },
                  fetch: {},
                }),
                generated: null,
              }),
            })
          : null,
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: vi.fn<DispatchOptions["buildPageElement"]>(async () => {
        seeds.push(_getResumeDataCacheSeed()?.cache.get("use-cache-key"));
        return React.createElement("main", null, "page");
      }),
      cleanPathname: "/en/blog/hello",
      isRscRequest: true,
      isrGet: vi.fn(async () => null),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello", { headers: { RSC: "1" } }),
    });

    await (
      await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({ ...options, isrGetFallbackShell, isrGetReadsFallbackShells: false }),
      )
    ).text();

    expect(seeds).toEqual([{ body: "c2hlbGw=", tags: [] }]);
    // The shell's document entry isn't read.
    expect(isrGetFallbackShell.mock.calls).toEqual([["rsc:/en/blog/hello", "rsc"]]);
  });

  it.each([
    { dynamic: true, scheduled: ["shell:/en/blog/[slug]", "html:/en/blog/hello"] },
    { dynamic: false, scheduled: ["shell:/en/blog/[slug]"] },
    // Middleware's Cache-Control replaces the page's, but not its dynamism.
    {
      dynamic: true,
      middlewareCacheControl: "public, max-age=60",
      scheduled: ["shell:/en/blog/[slug]", "html:/en/blog/hello"],
    },
    {
      dynamic: false,
      middlewareCacheControl: "private, no-cache, no-store, max-age=0, must-revalidate",
      scheduled: ["shell:/en/blog/[slug]"],
    },
    // A response middleware gave another status isn't the page's.
    { dynamic: true, middlewareStatus: 404, scheduled: ["shell:/en/blog/[slug]"] },
  ])(
    "produces a path's own shell after it renders dynamically (dynamic: $dynamic, middleware cache-control: $middlewareCacheControl, status: $middlewareStatus)",
    async ({ dynamic, middlewareCacheControl, middlewareStatus, scheduled }) => {
      const scheduledKeys: string[] = [];
      const { options } = createPprBlogDispatchOptions({
        buildPageElement: createParamTextPageElement("fresh"),
        cleanPathname: "/en/blog/hello",
        isProduction: true,
        isrGet: vi.fn(async () => null),
        middlewareContext: {
          headers: middlewareCacheControl
            ? new Headers({ "cache-control": middlewareCacheControl })
            : null,
          status: middlewareStatus ?? null,
        },
        loadSsrHandler: async () => ({
          async handleSsr() {
            if (dynamic) markDynamicUsage();
            return createStream(["<html><head></head><body>page</body></html>"]);
          },
        }),
        params: { locale: "en", slug: "hello" },
        request: new Request("https://example.test/en/blog/hello"),
      });

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({
          ...options,
          scheduleFallbackShellRegeneration(key) {
            scheduledKeys.push(key);
          },
        }),
      );
      await response.text();

      expect(scheduledKeys).toEqual(scheduled);
    },
  );

  it.each([{ regeneratesDataEntry: false }, { regeneratesDataEntry: true }])(
    "produces a path's own shell after a render that reads dynamic data in a boundary (regeneratesDataEntry: $regeneratesDataEntry)",
    async ({ regeneratesDataEntry }) => {
      const jobs = new Map<string, () => Promise<void>>();
      const { options } = createPprBlogDispatchOptions({
        buildPageElement: createParamTextPageElement("fresh"),
        cleanPathname: "/en/blog/hello",
        isProduction: true,
        isrGet: vi.fn(async () => null),
        loadSsrHandler: async () => ({
          async handleSsr() {
            const encoder = new TextEncoder();
            let sent = false;
            // The page streams its shell first, and reads cookies in a boundary
            // that resolves after it.
            return new ReadableStream<Uint8Array>({
              pull(controller) {
                if (!sent) {
                  sent = true;
                  controller.enqueue(encoder.encode("<html><head></head><body>shell"));
                  return;
                }
                markDynamicUsage();
                controller.enqueue(encoder.encode("hole</body></html>"));
                controller.close();
              },
            });
          },
        }),
        params: { locale: "en", slug: "hello" },
        request: new Request("https://example.test/en/blog/hello"),
      });

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({
          ...options,
          regeneratesDataEntry,
          scheduleFallbackShellRegeneration(key, job) {
            if (!jobs.has(key)) jobs.set(key, job);
          },
        }),
      );
      await response.text();
      if (regeneratesDataEntry) {
        // A shell it produced would hold the data entry as stored.
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect([...jobs.keys()]).toEqual([]);
      } else {
        await vi.waitFor(() => expect([...jobs.keys()]).toContain("html:/en/blog/hello"));
      }
    },
  );

  it("renders an on-demand revalidation blocking instead of resuming its fallback shell", async () => {
    const buildPageElement = createParamTextPageElement();
    const isrGet = createPprBlogFallbackShellGetter(false);
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      isrGet,
      loadSsrHandler: createFreshBodySsrHandler("fresh"),
    });

    const response = await runWithRequestContext(
      createRequestContext({ isOnDemandRevalidate: true }),
      () => dispatchAppPage(options),
    );

    expect(isrGet).not.toHaveBeenCalledWith("shell:/en/blog/[slug]");
    expect(buildPageElement).toHaveBeenCalled();
    await expect(response.text()).resolves.toContain("fresh");
  });

  it("reads a fallback shell with an encoded kept param under its decoded build key", async () => {
    const buildPageElement = createParamTextPageElement();
    const isrGet = vi.fn(async (key: string) =>
      key === "shell:/café/blog/[slug]"
        ? buildISRCacheEntry(
            buildCachedAppPageValue("<html><head></head><body>Locale: café</body></html>"),
            false,
          )
        : null,
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      cleanPathname: "/caf%C3%A9/blog/new-post",
      generateStaticParams: async () => [{ locale: "café", slug: "hello" }],
      isrGet,
      params: { locale: "caf%C3%A9", slug: "new-post" },
      pprFallbackCacheShells: [
        {
          fallbackParamNames: ["slug"],
          params: { locale: "café", slug: "[slug]" },
          pathname: "/caf%C3%A9/blog/[slug]",
        },
      ],
    });

    const response = await dispatchAppPage(options);

    expect(isrGet.mock.calls.map(([key]) => key)).toContain("shell:/café/blog/[slug]");
    await expect(response.text()).resolves.toContain("Locale: café");
    expect(buildPageElement).not.toHaveBeenCalled();
  });

  it("renders and stores a missing fallback shell, then resumes it", async () => {
    const buildPageElement = createParamTextPageElement();
    const isrGet = vi.fn(async () => null);
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      isrGet,
      loadSsrHandler: async () => ({
        async handleSsr() {
          return createStream(["<!DOCTYPE html><html><head></head><body>shell</body></html>"]);
        },
      }),
    });

    const withRequest = vi.fn(options.withRequest!);

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({ ...options, isrSetFallbackShell, withRequest }),
    );

    expect(response.status).toBe(200);
    // The shell renders its own request, not the concrete one.
    expect(withRequest).toHaveBeenCalledTimes(1);
    const shellRequest = withRequest.mock.calls[0]![0];
    expect(shellRequest).toMatchObject({
      cachePathname: "/en/blog/[slug]",
      cleanPathname: "/en/blog/[slug]",
      interceptionPathname: "/en/blog/[slug]",
      isRscRequest: false,
      params: { locale: "en", slug: "%5Bslug%5D" },
    });
    expect(new URL(shellRequest.request!.url).pathname).toBe("/en/blog/[slug]");
    // The shell renders with the generated locale and the slug left as its placeholder.
    expect(buildPageElement.mock.calls[0]?.[1]).toEqual({ locale: "en", slug: "%5Bslug%5D" });
    expect(isrSetFallbackShell).toHaveBeenCalledTimes(1);
    const [key, value, metadata] = isrSetFallbackShell.mock.calls[0]!;
    expect(key).toBe("shell:/en/blog/[slug]");
    expect(value).toMatchObject({ kind: "APP_PAGE" });
    expect(value.html).toContain("shell");
    expect(metadata?.tags).toContain("_N_T_/en/blog/[slug]");
    // The request resumes the shell, so its concrete page isn't stored.
    expect(options.isrSet).not.toHaveBeenCalled();
    expect(response.headers.get("x-nextjs-postponed")).toBe("1");
  });

  it("renders normally when generateStaticParams throws while choosing a fallback shell", async () => {
    const isrGetFallbackShell = vi.fn(async (_key: string) => null);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { options } = createPprBlogDispatchOptions({
      generateStaticParams: async () => {
        throw new Error("params unavailable");
      },
      loadSsrHandler: createFreshBodySsrHandler("concrete"),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({ ...options, isrGetFallbackShell, isrGetReadsFallbackShells: false }),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("concrete");
    // Neither shell is stored, so generateStaticParams is asked and no shell produced.
    expect(isrGetFallbackShell.mock.calls.map(([key]) => key)).toEqual([
      "html:/en/blog/new-post",
      "shell:/en/blog/[slug]",
    ]);
    expect(consoleError).toHaveBeenCalledWith(
      "[vinext] ISR fallback shell params error:",
      expect.any(Error),
    );
    consoleError.mockRestore();
  });

  it("renders normally when a missing fallback shell can't be produced", async () => {
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    let ssrCalls = 0;
    const { options } = createPprBlogDispatchOptions({
      isrGet: vi.fn(async () => null),
      loadSsrHandler: async () => ({
        async handleSsr() {
          ssrCalls++;
          // The shell's render is the first SSR pass.
          if (ssrCalls === 1) throw new Error("shell unavailable");
          return createStream(["<html><head></head><body>concrete</body></html>"]);
        },
      }),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({ ...options, isrSetFallbackShell }),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("concrete");
    expect(isrSetFallbackShell).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("renders a missing fallback shell once for concurrent requests", async () => {
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      async () => {},
    );
    const handleSsr = vi.fn(async () =>
      createStream(["<!DOCTYPE html><html><head></head><body>shell</body></html>"]),
    );
    const dispatchFor = (slug: string) => {
      const { options } = createPprBlogDispatchOptions({
        buildPageElement: createParamTextPageElement(),
        cleanPathname: `/en/blog/${slug}`,
        isrGet: vi.fn(async () => null),
        loadSsrHandler: async () => ({ handleSsr }),
        params: { locale: "en", slug },
        request: new Request(`https://example.test/en/blog/${slug}`),
      });
      return runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({ ...options, isrSetFallbackShell }),
      );
    };

    const responses = await Promise.all([dispatchFor("first"), dispatchFor("second")]);

    expect(responses.map((response) => response.headers.get("x-nextjs-postponed"))).toEqual([
      "1",
      "1",
    ]);
    // One shell render, then each request resumes it.
    expect(isrSetFallbackShell).toHaveBeenCalledTimes(1);
    expect(handleSsr).toHaveBeenCalledTimes(3);
  });

  it("shares a cold shell's production until its write settles", async () => {
    let settleWrite!: () => void;
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      () =>
        new Promise<void>((resolve) => {
          settleWrite = resolve;
        }),
    );
    const executionContext = { waitUntil: vi.fn(), passThroughOnException() {} };
    const dispatchFor = (slug: string) => {
      const { options } = createPprBlogDispatchOptions({
        buildPageElement: createParamTextPageElement(),
        cleanPathname: `/en/blog/${slug}`,
        isrGet: vi.fn(async () => null),
        loadSsrHandler: async () => ({
          async handleSsr() {
            return createStream(["<!DOCTYPE html><html><head></head><body>shell</body></html>"]);
          },
        }),
        params: { locale: "en", slug },
        request: new Request(`https://example.test/en/blog/${slug}`),
      });
      return runWithExecutionContext(executionContext, () =>
        runWithRequestContext(createRequestContext(), () =>
          dispatchAppPage({ ...options, isrSetFallbackShell }),
        ),
      );
    };

    const first = dispatchFor("first");
    await vi.waitFor(() => expect(isrSetFallbackShell).toHaveBeenCalled());
    const second = dispatchFor("second");
    await new Promise((resolve) => setTimeout(resolve, 10));
    settleWrite();
    await Promise.all([first, second]);

    expect(isrSetFallbackShell).toHaveBeenCalledTimes(1);
    expect(executionContext.waitUntil).toHaveBeenCalled();
  });

  it.each([
    { stored: false, produced: 1 },
    { stored: true, produced: 0 },
  ])(
    "produces a generated path's shell in the background unless it's stored (stored: $stored)",
    async ({ stored, produced }) => {
      const backgroundRenders: (() => Promise<void>)[] = [];
      const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
        async () => {},
      );
      const { options } = createPprBlogDispatchOptions({
        buildPageElement: createParamTextPageElement("fresh"),
        cleanPathname: "/en/blog/hello",
        isrGet: vi.fn(async () => null),
        loadSsrHandler: createFreshBodySsrHandler("fresh render"),
        params: { locale: "en", slug: "hello" },
        request: new Request("https://example.test/en/blog/hello"),
      });

      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({
          ...options,
          isrGetFallbackShell: stored
            ? createPprBlogFallbackShellGetter(false)
            : vi.fn(async () => null),
          isrSetFallbackShell,
          scheduleFallbackShellRegeneration(key, renderFn) {
            expect(key).toBe("shell:/en/blog/[slug]");
            backgroundRenders.push(renderFn);
          },
        }),
      );
      // The generated path itself renders blocking.
      expect(response.headers.get("x-vinext-cache")).toBe("MISS");
      await expect(response.text()).resolves.toContain("fresh render");

      // The request already read the stored shell, so it schedules nothing for
      // it (produceMissingFallbackShells reuses the request's reads).
      expect(backgroundRenders).toHaveLength(produced);
      for (const render of backgroundRenders) {
        await runWithRequestContext(createRequestContext(), () => render());
      }
      expect(isrSetFallbackShell).toHaveBeenCalledTimes(produced);
    },
  );

  it("produces a generated path's missing shell when it regenerates", async () => {
    let scheduledRender: (() => Promise<void>) | null = null;
    const scheduleFallbackShellRegeneration = vi.fn();
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement("fresh"),
      cleanPathname: "/en/blog/hello",
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("<html><body>stale</body></html>"), true),
      ),
      loadSsrHandler: async () => ({
        async handleSsr(rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef) {
            captureOptions.capturedRscDataRef.value = Promise.resolve(
              new TextEncoder().encode("fresh-flight").buffer,
            );
          }
          void captureOptions?.sideStream?.cancel().catch(() => {});
          return createStream([`<html>${await new Response(rscStream).text()}</html>`]);
        },
      }),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello"),
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage({ ...options, scheduleFallbackShellRegeneration }),
    );
    await response.text();
    expect(scheduleFallbackShellRegeneration).not.toHaveBeenCalled();

    if (!scheduledRender) throw new Error("expected the stale page to regenerate");
    await runWithRequestContext(createRequestContext(), () => scheduledRender!());
    expect(scheduleFallbackShellRegeneration).toHaveBeenCalledWith(
      "shell:/en/blog/[slug]",
      expect.any(Function),
      expect.anything(),
    );
  });

  it("regenerates a page even when finding its shells fails", async () => {
    let scheduledRender: (() => Promise<void>) | null = null;
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement("fresh"),
      cleanPathname: "/en/blog/hello",
      generateStaticParams: async () => {
        throw new Error("generateStaticParams failed");
      },
      isrGet: vi.fn(async () =>
        buildISRCacheEntry(buildCachedAppPageValue("<html><body>stale</body></html>"), true),
      ),
      isrSet,
      loadSsrHandler: async () => ({
        async handleSsr(rscStream, _navigationContext, _fontData, captureOptions) {
          if (captureOptions?.capturedRscDataRef) {
            captureOptions.capturedRscDataRef.value = Promise.resolve(
              new TextEncoder().encode("fresh-flight").buffer,
            );
          }
          void captureOptions?.sideStream?.cancel().catch(() => {});
          return createStream([`<html>${await new Response(rscStream).text()}</html>`]);
        },
      }),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello"),
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
    });

    try {
      const response = await runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage(options),
      );
      await response.text();

      if (!scheduledRender) throw new Error("expected the stale page to regenerate");
      await runWithRequestContext(createRequestContext(), () => scheduledRender!());
      expect(isrSet).toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith(
        "[vinext] ISR fallback shell discovery error:",
        expect.any(Error),
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it("keeps generateStaticParams' dynamic usage out of the page it checks", async () => {
    const { options } = createPprBlogDispatchOptions({
      buildPageElement: createParamTextPageElement("fresh"),
      cleanPathname: "/en/blog/hello",
      generateStaticParams: async () => {
        markDynamicUsage();
        return [{ locale: "en", slug: "hello" }];
      },
      isrGet: vi.fn(async () => null),
      loadSsrHandler: createFreshBodySsrHandler("fresh render"),
      params: { locale: "en", slug: "hello" },
      request: new Request("https://example.test/en/blog/hello"),
    });

    const response = await runWithRequestContext(createRequestContext(), () =>
      dispatchAppPage(options),
    );

    // The generated path renders blocking as a cache candidate.
    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    await expect(response.text()).resolves.toContain("fresh render");
  });

  it("serves fallback shell HTML for an unknown child param when the request has search params", async () => {
    const buildPageElement = createParamTextPageElement("fresh");
    const isrGet = createPprBlogFallbackShellGetter(false);
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      isrGet,
      request: new Request("https://example.test/en/blog/new-post?preview=1"),
      searchParams: new URLSearchParams("preview=1"),
    });

    const response = await dispatchAppPage(options);

    // Like Next.js, every query string shares the shell, which leaves the
    // query to its holes. The page read is the read of the path's own shell,
    // stored under its key, which isn't read again.
    expect(isrGet.mock.calls.map(([key]) => key)).toEqual([
      "html:/en/blog/new-post",
      "shell:/en/blog/[slug]",
    ]);
    expect(response.headers.get("x-vinext-cache")).toBe("HIT");
    await expect(response.text()).resolves.toContain("Locale: en");
    expect(buildPageElement).not.toHaveBeenCalled();
  });

  it("shares a stale shell's regeneration with a request that finds the shell missing", async () => {
    let settleWrite!: () => void;
    const isrSetFallbackShell = vi.fn<NonNullable<DispatchOptions["isrSetFallbackShell"]>>(
      () =>
        new Promise<void>((resolve) => {
          settleWrite = resolve;
        }),
    );
    let regenerate: (() => Promise<void>) | null = null;
    const dispatchFor = (slug: string, isrGet: DispatchOptions["isrGet"]) => {
      const { options } = createPprBlogDispatchOptions({
        buildPageElement: createParamTextPageElement(),
        cleanPathname: `/en/blog/${slug}`,
        isrGet,
        loadSsrHandler: async () => ({
          async handleSsr() {
            return createStream(["<!DOCTYPE html><html><head></head><body>shell</body></html>"]);
          },
        }),
        params: { locale: "en", slug },
        request: new Request(`https://example.test/en/blog/${slug}`),
        scheduleBackgroundRegeneration(_key, renderFn) {
          regenerate = renderFn;
        },
      });
      return runWithRequestContext(createRequestContext(), () =>
        dispatchAppPage({ ...options, isrSetFallbackShell }),
      );
    };

    await (await dispatchFor("first", createPprBlogFallbackShellGetter(true))).text();
    if (!regenerate) throw new Error("expected the stale shell to regenerate");
    // An invalidation drops the stale shell while its regeneration renders.
    const regeneration = runWithRequestContext(createRequestContext(), () => regenerate!());
    await vi.waitFor(() => expect(isrSetFallbackShell).toHaveBeenCalledTimes(1));
    const missing = dispatchFor(
      "second",
      vi.fn(async () => null),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    settleWrite();
    await Promise.all([regeneration, missing]);

    expect(isrSetFallbackShell).toHaveBeenCalledTimes(1);
  });

  it("serves stale static PPR fallback-shell HTML and regenerates the shell", async () => {
    const buildPageElement = createParamTextPageElement();
    const isrGet = createPprBlogFallbackShellGetter(true);
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      isrGet,
    });

    const response = await dispatchAppPage(options);

    expect(isrGet.mock.calls.map(([key]) => key)).toEqual([
      "html:/en/blog/new-post",
      "shell:/en/blog/[slug]",
    ]);
    expect(response.headers.get("x-vinext-cache")).toBe("STALE");
    await expect(response.text()).resolves.toContain("Locale: en");
    expect(buildPageElement).not.toHaveBeenCalled();
    expect(options.scheduleBackgroundRegeneration).toHaveBeenCalledWith(
      "shell:/en/blog/[slug]",
      expect.any(Function),
      expect.objectContaining({ routePath: "/:locale/blog/:slug" }),
    );
  });

  it("falls through to a fresh render when the cached fallback shell requires resume", async () => {
    const buildPageElement = createParamTextPageElement("fresh");
    const isrGet = vi.fn(async (key: string) => {
      if (key === "shell:/en/blog/[slug]") {
        return buildISRCacheEntry(
          buildCachedAppPageValue(
            markAppPprDynamicFallbackShellHtml(
              "<html><head></head><body>fallback only</body></html>",
            ),
          ),
        );
      }
      return null;
    });
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      isrGet,
      loadSsrHandler: createFreshBodySsrHandler("fresh new-post content"),
    });

    const response = await dispatchAppPage(options);

    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    await expect(response.text()).resolves.toContain("fresh new-post content");
    expect(buildPageElement).toHaveBeenCalled();
  });

  it("does not serve the fallback shell for a known pregenerated route whose exact cache is absent", async () => {
    const buildPageElement = createParamTextPageElement("fresh");
    const isrGet = createPprBlogFallbackShellGetter(false);
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      cleanPathname: "/en/blog/known-post",
      isrGet,
      loadSsrHandler: createFreshBodySsrHandler(
        `fresh:${JSON.stringify({ locale: "en", slug: "known-post" })}`,
      ),
      params: { locale: "en", slug: "known-post" },
      renderedConcreteUrlPaths: new Set(["/en/blog/known-post"]),
    });

    const response = await dispatchAppPage(options);

    expect(isrGet.mock.calls.map(([key]) => key)).toEqual(["html:/en/blog/known-post"]);
    expect(isrGet).not.toHaveBeenCalledWith("shell:/en/blog/[slug]");
    expect(buildPageElement).toHaveBeenCalled();
    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
  });

  it("does not serve the fallback shell for an encoded known pregenerated route whose exact cache is absent", async () => {
    const buildPageElement = createParamTextPageElement("fresh");
    const isrGet = createPprBlogFallbackShellGetter(false);
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      cleanPathname: "/en/blog/hello world",
      isrGet,
      loadSsrHandler: createFreshBodySsrHandler(
        `fresh:${JSON.stringify({ locale: "en", slug: "hello world" })}`,
      ),
      params: { locale: "en", slug: "hello world" },
      renderedConcreteUrlPaths: new Set(["/en/blog/hello world"]),
    });

    const response = await dispatchAppPage(options);

    expect(isrGet.mock.calls.map(([key]) => key)).toEqual(["html:/en/blog/hello world"]);
    expect(isrGet).not.toHaveBeenCalledWith("shell:/en/blog/[slug]");
    expect(buildPageElement).toHaveBeenCalled();
    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
  });

  it("does not serve the fallback shell when concrete paths come from the Worker global registry", async () => {
    const { getRenderedConcreteUrlPathsForRoute, initPregeneratedPathsFromGlobals } =
      await import("../packages/vinext/src/server/pregenerated-concrete-paths.js");

    globalThis.__VINEXT_PREGENERATED_CONCRETE_PATHS = [
      ["/:locale/blog/:slug", ["/en/blog/worker-known"]],
    ];
    initPregeneratedPathsFromGlobals();
    delete globalThis.__VINEXT_PREGENERATED_CONCRETE_PATHS;
    const concretePaths = getRenderedConcreteUrlPathsForRoute("/:locale/blog/:slug");

    const buildPageElement = createParamTextPageElement("fresh");
    const isrGet = createPprBlogFallbackShellGetter(false);
    const { options } = createPprBlogDispatchOptions({
      buildPageElement,
      cleanPathname: "/en/blog/worker-known",
      isrGet,
      loadSsrHandler: createFreshBodySsrHandler(
        `fresh:${JSON.stringify({ locale: "en", slug: "worker-known" })}`,
      ),
      params: { locale: "en", slug: "worker-known" },
      renderedConcreteUrlPaths: concretePaths,
    });

    const response = await dispatchAppPage(options);

    expect(isrGet.mock.calls.map(([key]) => key)).toEqual(["html:/en/blog/worker-known"]);
    expect(isrGet).not.toHaveBeenCalledWith("shell:/en/blog/[slug]");
    expect(buildPageElement).toHaveBeenCalled();
    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
  });

  describe("static eligibility (Next.js route classification)", () => {
    function createDynamicSegmentRoute(): TestRoute {
      return createRoute({ isDynamic: true, params: ["slug"] });
    }

    async function dispatchAndDrain(options: DispatchOptions) {
      const waitUntilPromises: Promise<unknown>[] = [];
      const response = await runWithExecutionContext(
        {
          waitUntil(promise) {
            waitUntilPromises.push(promise);
          },
        },
        () => dispatchAppPage(options),
      );
      const body = await response.text();
      await Promise.all(waitUntilPromises.splice(0));
      return { body, response };
    }

    // Next.js classifies a dynamic-segment route without generateStaticParams
    // as dynamic (ƒ): it renders per request and is never full-page cached,
    // even with a revalidate export.
    // https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/build/index.ts#L2358-L2408
    for (const isRscRequest of [false, true]) {
      it(`never caches a dynamic-segment route without generateStaticParams (${isRscRequest ? "RSC" : "HTML"})`, async () => {
        const isrGet = vi.fn<DispatchOptions["isrGet"]>(async () => null);
        const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
        const { options } = createDispatchOptions({
          isProduction: true,
          isRscRequest,
          isrGet,
          isrSet,
          revalidateSeconds: 60,
          route: createDynamicSegmentRoute(),
        });

        const { response } = await dispatchAndDrain(options);

        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        expect(response.headers.get("x-vinext-cache")).toBeNull();
        expect(isrGet).not.toHaveBeenCalled();
        expect(isrSet).not.toHaveBeenCalled();
      });
    }

    it("caches a dynamic-segment route whose generateStaticParams sits at its last dynamic segment", async () => {
      const isrGet = vi.fn<DispatchOptions["isrGet"]>(async () => null);
      const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
      const { options } = createDispatchOptions({
        hasGenerateStaticParams: true,
        isProduction: true,
        isrGet,
        isrSet,
        revalidateSeconds: 60,
        route: createDynamicSegmentRoute(),
      });

      const { response } = await dispatchAndDrain(options);

      expect(response.headers.get("x-vinext-cache")).toBe("MISS");
      expect(isrGet).toHaveBeenCalledWith("html:/posts/hello");
      expect(isrSet.mock.calls.map(([key]) => key)).toContain("html:/posts/hello");
      expect(isrSet.mock.calls[0]![2].cacheControl.revalidate).toBe(60);
    });

    it("keeps the revalidate = false default from a parent generateStaticParams in a cacheComponents build", async () => {
      const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
      const { options } = createDispatchOptions({
        hasAnyGenerateStaticParams: true,
        hasGenerateStaticParams: false,
        isProduction: true,
        isrSet,
        pprRuntime: appPagePprRuntime,
        route: createDynamicSegmentRoute(),
      });

      await dispatchAndDrain(options);

      const htmlWrite = isrSet.mock.calls.find(([key]) => key === "html:/posts/hello");
      expect(htmlWrite?.[2].cacheControl.revalidate).toBe(Infinity);
    });

    for (const dynamicConfig of ["force-static", "error"]) {
      it(`caches a dynamic-segment route with dynamic = "${dynamicConfig}"`, async () => {
        const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
        const { options } = createDispatchOptions({
          dynamicConfig,
          isProduction: true,
          isrSet,
          route: createDynamicSegmentRoute(),
        });

        await dispatchAndDrain(options);

        expect(isrSet.mock.calls.map(([key]) => key)).toContain("html:/posts/hello");
      });
    }

    // Next.js disables static generation for edge-runtime pages whatever their
    // segments or config.
    // https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/build/index.ts#L2333-L2340
    for (const [name, overrides] of [
      ["without dynamic segments", {}],
      ["with revalidate = 60", { revalidateSeconds: 60 }],
      [
        "with generateStaticParams",
        { hasGenerateStaticParams: true, route: createDynamicSegmentRoute() },
      ],
      ["with force-static", { dynamicConfig: "force-static" }],
    ] satisfies [string, CreateDispatchOptionsOverrides][]) {
      it(`never caches an edge-runtime page ${name}`, async () => {
        const isrGet = vi.fn<DispatchOptions["isrGet"]>(async () => null);
        const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
        const { options } = createDispatchOptions({
          isProduction: true,
          isStaticGenerationEdgeRuntime: true,
          isrGet,
          isrSet,
          ...overrides,
        });

        const { response } = await dispatchAndDrain(options);

        expect(response.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        expect(isrGet).not.toHaveBeenCalled();
        expect(isrSet).not.toHaveBeenCalled();
      });
    }

    // Next.js builds no paths for an edge-runtime page, so its
    // `dynamicParams = false` rejects nothing.
    // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/utils.ts
    it("renders an ungenerated param of an edge-runtime page, uncached", async () => {
      const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
      for (const isProduction of [true, false]) {
        const { options } = createDispatchOptions({
          async generateStaticParams() {
            return [{ slug: "known" }];
          },
          hasGenerateStaticParams: true,
          isProduction,
          isStaticGenerationEdgeRuntime: true,
          isrSet,
          route: createDynamicSegmentRoute(),
        });

        const { response } = await dispatchAndDrain({ ...options, dynamicParamsConfig: false });

        expect(response.status).toBe(200);
        if (isProduction) {
          expect(response.headers.get("cache-control")).toBe(
            "private, no-cache, no-store, max-age=0, must-revalidate",
          );
        }
      }
      expect(isrSet).not.toHaveBeenCalled();
    });

    it("never caches a static generated-param miss", async () => {
      const dispatch = async (
        overrides: CreateDispatchOptionsOverrides = {},
        middlewareHeaders?: Headers,
      ) => {
        const { options } = createDispatchOptions({
          async generateStaticParams() {
            return [{ slug: "known" }];
          },
          hasGenerateStaticParams: true,
          isProduction: true,
          route: createDynamicSegmentRoute(),
          ...overrides,
        });
        options.renderHttpAccessFallbackPage = async () =>
          new Response("not found", { headers: middlewareHeaders, status: 404 });
        if (middlewareHeaders) options.middlewareContext.headers = middlewareHeaders;
        return dispatchAppPage({ ...options, dynamicParamsConfig: false });
      };

      // Next.js serves the miss as an unmatched route's 404, whose never-cache
      // policy replaces middleware's and applies to force-static and
      // dynamic = "error" routes too.
      for (const overrides of [
        {},
        { dynamicConfig: "force-static" },
        { dynamicConfig: "error" },
        { isProduction: false },
      ]) {
        const response = await dispatch(overrides);
        expect(response.status).toBe(404);
        expect(response.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
      }
      const withMiddlewarePolicy = await dispatch(
        {},
        new Headers({ "cache-control": "public, max-age=5" }),
      );
      expect(withMiddlewarePolicy.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
    });

    it("never caches the missing default export response of a non-static page", async () => {
      const dispatch = async (overrides: CreateDispatchOptionsOverrides) => {
        const { options: dispatchOptions } = createDispatchOptions({
          isProduction: true,
          ...overrides,
        });
        return dispatchAppPage({ ...dispatchOptions, hasPageDefaultExport: false });
      };

      for (const response of [
        await dispatch({ isStaticGenerationEdgeRuntime: true }),
        await dispatch({ route: createDynamicSegmentRoute() }),
      ]) {
        expect(response.status).toBe(500);
        expect(response.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
      }

      // A static page's response isn't known dynamic, but it is never stored,
      // so it is never cached either.
      const staticResponse = await dispatch({});
      expect(staticResponse.status).toBe(500);
      expect(staticResponse.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );

      // Development and the build's prerender build the page instead, whose
      // builder fails with Next.js's error naming the file, as Next.js checks
      // only there (create-component-tree.tsx:428-461).
      const devBuild = vi.fn(async () => React.createElement("main", null, "page"));
      await dispatch({ buildPageElement: devBuild, isProduction: false });
      expect(devBuild).toHaveBeenCalled();
      vi.stubEnv("VINEXT_PRERENDER", "1");
      const prerenderBuild = vi.fn(async () => React.createElement("main", null, "page"));
      await dispatch({ buildPageElement: prerenderBuild });
      expect(prerenderBuild).toHaveBeenCalled();
    });

    it("renders non-GET requests to a dynamic-segment route without generateStaticParams", async () => {
      const buildPageElement = vi.fn(async () => React.createElement("main", null, "page"));
      const { options } = createDispatchOptions({
        buildPageElement,
        request: new Request("https://example.test/posts/hello", { method: "POST" }),
        route: createDynamicSegmentRoute(),
      });

      const response = await dispatchAppPage(options);

      expect(response.status).toBe(200);
      expect(buildPageElement).toHaveBeenCalled();
    });

    it("renders non-GET requests to a dynamic-segment route in a cacheComponents build", async () => {
      const buildPageElement = vi.fn(async () => React.createElement("main", null, "page"));
      const { options } = createDispatchOptions({
        buildPageElement,
        pprRuntime: appPagePprRuntime,
        request: new Request("https://example.test/posts/hello", { method: "POST" }),
        route: createDynamicSegmentRoute(),
      });

      const response = await dispatchAppPage(options);

      expect(response.status).toBe(200);
      expect(buildPageElement).toHaveBeenCalled();
    });

    it("reports a dynamic-segment route without generateStaticParams as uncacheable to adapter admission", async () => {
      const context: ExecutionContextLike = { waitUntil() {} };
      const state: RouteCacheabilityState = {
        captureDeadlineAt: Date.now() + 10_000,
        mode: "admit",
      };
      Reflect.set(context, CACHEABILITY_REQUEST_STATE, state);
      const { options } = createDispatchOptions({
        isProduction: true,
        revalidateSeconds: 60,
        route: createDynamicSegmentRoute(),
      });

      const response = await runWithExecutionContext(context, () => dispatchAppPage(options));
      await response.text();

      await expect(state.completion).resolves.toEqual({
        cacheable: false,
        reason: "route is not statically generated",
      });
    });

    // Next.js defaults every static or SSG route to `revalidate = false`, so a
    // static page with no revalidate source is served until it's revalidated.
    // https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/build/index.ts
    for (const isRscRequest of [false, true]) {
      it(`stores a static route with no revalidate source indefinitely (${isRscRequest ? "RSC" : "HTML"})`, async () => {
        const isrSet = vi.fn<DispatchOptions["isrSet"]>(async () => {});
        const { options } = createDispatchOptions({
          isProduction: true,
          isRscRequest,
          isrSet,
          route: createRoute({ pattern: "/about", routeSegments: ["about"] }),
          cleanPathname: "/about",
        });

        const { response } = await dispatchAndDrain(options);

        expect(response.headers.get("x-vinext-cache")).toBe("MISS");
        const key = isRscRequest ? "rsc:/about" : "html:/about";
        const write = isrSet.mock.calls.find(([writtenKey]) => writtenKey === key);
        expect(write?.[2].cacheControl.revalidate).toBe(Infinity);
      });
    }

    it("reports a static route with no revalidate source as cacheable to adapter admission", async () => {
      const context: ExecutionContextLike = { waitUntil() {} };
      const state: RouteCacheabilityState = {
        captureDeadlineAt: Date.now() + 10_000,
        mode: "admit",
      };
      Reflect.set(context, CACHEABILITY_REQUEST_STATE, state);
      const { options } = createDispatchOptions({ isProduction: true });

      const response = await runWithExecutionContext(context, () => dispatchAppPage(options));
      await response.text();

      await expect(state.completion).resolves.toMatchObject({
        cacheable: true,
        cacheControl: "s-maxage=31536000, stale-while-revalidate",
      });
    });
  });
});

// The plan's canary and classification tests at the dispatch level. SSR runs
// through the production handleSsr, candidate useSearchParams() gate included.
// A stand-in Flight render serializes the whole page payload, awaiting every
// thenable as Flight does, so a query that reached either output shows in the
// stored bytes. The stand-in Flight client hands SSR the payload it rendered.
describe("query-free App page ISR entries", () => {
  const ROUTE_ID = "route:/posts/[slug]";
  let productionHandleSsr: typeof import("../packages/vinext/src/server/app-ssr-entry.js").handleSsr;

  beforeAll(async () => {
    // handleSsr reads plugin-rsc's build-time `import.meta.viteRsc`, which
    // only the RSC plugin's transform provides. Vitest's import.meta is a
    // plain object, so give it an empty bootstrap for this block.
    Object.defineProperty(Object.prototype, "viteRsc", {
      configurable: true,
      value: { loadBootstrapScriptContent: async () => "" },
    });
    ({ handleSsr: productionHandleSsr } =
      await import("../packages/vinext/src/server/app-ssr-entry.js"));
  });

  afterAll(() => {
    Reflect.deleteProperty(Object.prototype, "viteRsc");
  });

  function SearchValue(): React.ReactNode {
    return React.createElement("p", null, `search:${useSearchParams().toString()}`);
  }

  // A static page whose client component reads useSearchParams() inside Suspense.
  function suspenseSearchPage(): React.ReactElement {
    return React.createElement(
      "main",
      null,
      React.createElement(
        React.Suspense,
        { fallback: React.createElement("p", null, "search-fallback") },
        React.createElement(SearchValue),
      ),
    );
  }

  function suspenseSearchPayload(): Readonly<Record<string, React.ReactNode>> {
    return toDispatchElementRecord({
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: [],
        rootLayoutTreePath: null,
        routeId: ROUTE_ID,
      }),
      [ROUTE_ID]: suspenseSearchPage(),
    });
  }

  // Flight awaits a promise and sends its value, so a thenable's resolved
  // value and its own enumerable properties are both serialized.
  async function serializeFlightValue(value: unknown, seen: WeakSet<object>): Promise<unknown> {
    if (typeof value === "function") return `fn:${value.name}`;
    if (typeof value === "symbol" || typeof value === "bigint") return String(value);
    if (value === null || typeof value !== "object") return value;
    if (seen.has(value)) return "[seen]";
    seen.add(value);
    if (React.isValidElement(value)) {
      return {
        props: await serializeFlightValue(value.props, seen),
        type: await serializeFlightValue(value.type, seen),
      };
    }
    if (Array.isArray(value)) {
      return Promise.all(value.map((item) => serializeFlightValue(item, seen)));
    }
    const record = Object.fromEntries(
      await Promise.all(
        Object.keys(value).map(async (key) => [
          key,
          await serializeFlightValue(Reflect.get(value, key), seen),
        ]),
      ),
    );
    if (isPromiseLike(value)) {
      return { resolved: await serializeFlightValue(await value, seen), thenable: record };
    }
    return record;
  }

  function serializePayloadToStream(payload: unknown): ReadableStream<Uint8Array> {
    ssrFlight.payload = payload;
    return new ReadableStream({
      async start(controller) {
        const json = JSON.stringify(await serializeFlightValue(payload, new WeakSet()));
        controller.enqueue(new TextEncoder().encode(json));
        controller.close();
      },
    });
  }

  function createProductionSsrHandler(
    renders: (boolean | undefined)[],
  ): DispatchOptions["loadSsrHandler"] {
    return async () => ({
      handleSsr(rscStream, navigationContext, fontData, ssrOptions) {
        renders.push(ssrOptions?.isCacheCandidate);
        return productionHandleSsr(
          rscStream,
          navigationContext as NavigationContext,
          { ...fontData, preloads: [...fontData.preloads] },
          ssrOptions,
        );
      },
    });
  }

  function createCache() {
    const cache = new Map<string, ISRCacheEntry>();
    const isrGet = vi.fn<DispatchOptions["isrGet"]>(async (key) => cache.get(key) ?? null);
    const isrSet = vi.fn<DispatchOptions["isrSet"]>(async (key, data, policy) => {
      cache.set(key, {
        isStale: false,
        value: { cacheControl: policy.cacheControl, lastModified: Date.now(), value: data },
      });
    });
    return { cache, isrGet, isrSet };
  }

  // Dispatches one production request and waits for its cache writes.
  async function dispatchQuery(
    search: string,
    overrides: CreateDispatchOptionsOverrides,
    executionContext: ExecutionContextLike = { waitUntil() {} },
    onResponse?: () => void,
  ) {
    const waitUntilPromises: Promise<unknown>[] = [];
    Reflect.set(executionContext, "waitUntil", (promise: Promise<unknown>) => {
      waitUntilPromises.push(promise);
    });
    let navigationContext: ReturnType<DispatchOptions["getNavigationContext"]> = null;
    const { options } = createDispatchOptions({
      buildPageElement: async () => suspenseSearchPayload(),
      // A scanned /posts/[slug] route is dynamic, so it's a cache candidate
      // only through generateStaticParams.
      generateStaticParams: async () => [{ slug: "hello" }],
      getNavigationContext: () => navigationContext,
      isProduction: true,
      renderToReadableStream: serializePayloadToStream,
      // The request targets the pathname being dispatched, so a literal-route
      // override gets a matching request.
      request: new Request(
        `https://example.test${overrides.cleanPathname ?? "/posts/hello"}${search}`,
      ),
      route: createRoute({ isDynamic: true, params: ["slug"] }),
      searchParams: new URLSearchParams(search),
      setNavigationContext(next) {
        navigationContext = next;
      },
      ...overrides,
    });
    const response = await runWithRequestContext(
      createRequestContext({
        executionContext,
        headersContext: headersContextFromRequest(options.request),
      }),
      () => runWithExecutionContext(executionContext, () => dispatchAppPage(options)),
    );
    onResponse?.();
    const body = await response.text();
    await Promise.all(waitUntilPromises.splice(0));
    return { body, response };
  }

  function expectEntryFreeOf(entry: ISRCacheEntry | undefined, canary: string): void {
    const value = entry?.value.value;
    if (!isCachedAppPageValue(value)) throw new Error("Expected an APP_PAGE cache entry");
    const rscText = value.rscData ? new TextDecoder().decode(value.rscData) : "";
    expect(value.html + rscText).not.toBe("");
    expect(value.html).not.toContain(canary);
    expect(rscText).not.toContain(canary);
    expect(JSON.stringify(value.headers ?? {})).not.toContain(canary);
  }

  // A client component's notFound() rejects the shell during SSR itself.
  // generateMetadata() threw the same digest in the RSC render, but runs only
  // there, so the shell's 404 is the page's and is stored, as in Next.js.
  it("stores a client component's SSR notFound() when generateMetadata() also threw a 404", async () => {
    const { cache, isrGet, isrSet } = createCache();
    const digest = "NEXT_HTTP_ERROR_FALLBACK;404";
    function ClientNotFound(): React.ReactNode {
      notFound();
    }

    const { response } = await dispatchQuery("", {
      buildPageElement: async () =>
        toDispatchElementRecord({
          ...AppElementsWire.createMetadataEntries({
            interceptionContext: null,
            layoutIds: [],
            rootLayoutTreePath: null,
            routeId: ROUTE_ID,
          }),
          [ROUTE_ID]: React.createElement("main", null, React.createElement(ClientNotFound)),
        }),
      isrGet,
      isrSet,
      loadSsrHandler: createProductionSsrHandler([]),
      renderToReadableStream(payload, { onError }) {
        onError(
          Object.assign(new Error(digest), {
            digest,
            [Symbol.for("vinext.appPage.metadataError")]: true,
          }),
          undefined,
          undefined,
        );
        return serializePayloadToStream(payload);
      },
    });

    expect(response.status).toBe(404);
    const stored = cache.get("html:/posts/hello")?.value.value as CachedAppPageValue | undefined;
    expect(stored?.status).toBe(404);
  });

  // Ported from Next.js app-static.test.ts:4622-4700 and the plan's canary
  // test: useSearchParams() inside Suspense keeps the page cached with the
  // fallback, and the stored entry never carries the query. A cacheComponents
  // build prerenders the same page as fully static, so it shares the rule,
  // and also stores a dynamic route without generateStaticParams.
  it.each([
    { build: "a standard build", generateStaticParams: undefined, pprRuntime: undefined },
    {
      build: "a cacheComponents build",
      generateStaticParams: undefined,
      pprRuntime: appPagePprRuntime,
    },
    {
      build: "a cacheComponents build without generateStaticParams",
      generateStaticParams: null,
      pprRuntime: appPagePprRuntime,
    },
  ])(
    "keeps a canary query out of a static Suspense useSearchParams() page's HTML and RSC entries in $build",
    async ({ generateStaticParams, pprRuntime }) => {
      const canary = crypto.randomUUID();
      const { cache, isrGet, isrSet } = createCache();
      const renders: (boolean | undefined)[] = [];
      const overrides = {
        // Without generateStaticParams, the route's own lifetime makes it storable.
        ...(generateStaticParams === null ? { generateStaticParams, revalidateSeconds: 60 } : {}),
        isrGet,
        isrSet,
        loadSsrHandler: createProductionSsrHandler(renders),
        pprRuntime,
      };

      const miss = await dispatchQuery(`?canary=${canary}`, overrides);

      expect(renders).toEqual([true]);
      expect(miss.response.headers.get("x-vinext-cache")).toBe("MISS");
      expect(miss.body).toContain("<p>search-fallback</p>");
      expect(miss.body).not.toContain(canary);
      expect([...cache.keys()].sort()).toEqual(["html:/posts/hello", "rsc:/posts/hello"]);
      expectEntryFreeOf(cache.get("html:/posts/hello"), canary);
      expectEntryFreeOf(cache.get("rsc:/posts/hello"), canary);

      const stored = cache.get("html:/posts/hello")!.value.value as CachedAppPageValue;
      const storedRsc = new TextDecoder().decode(
        (cache.get("rsc:/posts/hello")!.value.value as CachedAppPageValue).rscData,
      );
      for (const search of ["", "?other=1"]) {
        const html = await dispatchQuery(search, overrides);
        expect(html.response.headers.get("x-vinext-cache"), search).toBe("HIT");
        expect(html.body, search).toBe(stored.html);
        const rsc = await dispatchQuery(search, { ...overrides, isRscRequest: true });
        expect(rsc.response.headers.get("x-vinext-cache"), search).toBe("HIT");
        expect(rsc.body, search).toBe(storedRsc);
      }
      expect(renders).toEqual([true]);
      expect(isrSet).toHaveBeenCalledTimes(2);
    },
  );

  // A client page that reads searchParams, built by the production element
  // builder from the query the dispatcher hands it. An RSC-only render never
  // runs SSR, so the builder is the only route for the query into the payload.
  const ClientSearchPage = Object.assign(
    function ClientSearchPage(props: Record<string, unknown>) {
      const searchParams = props.searchParams as Promise<Record<string, string>>;
      return React.createElement("p", null, `search:${JSON.stringify(React.use(searchParams))}`);
    },
    { $$typeof: Symbol.for("react.client.reference") },
  );

  const clientSearchPageOverrides = {
    buildPageElement: ((_route, params, _opts, searchParams, buildOptions) =>
      buildPageElements({
        metadataRoutes: [],
        params,
        pageRequest: {
          isRscRequest: true,
          mountedSlotsHeader: null,
          observeMetadataSearchParamsAccess:
            buildOptions?.observeMetadataSearchParamsAccess === true,
          observePageSearchParamsAccess: buildOptions?.observePageSearchParamsAccess === true,
          opts: undefined,
          request: new Request(`https://example.test/client?${searchParams}`),
          searchParams,
        },
        route: {
          layouts: [],
          page: { default: ClientSearchPage },
          pattern: "/client",
          routeSegments: ["client"],
        },
        routePath: "/client",
      }).then(toDispatchElementRecord)) satisfies DispatchOptions["buildPageElement"],
    cleanPathname: "/client",
    // A literal page without generateStaticParams, as the fixture exports none.
    generateStaticParams: null,
    // A literal route has no params.
    params: {},
    route: createRoute({ pattern: "/client", routeSegments: ["client"] }),
  };

  it("keeps a canary query out of an RSC-only miss's entry and serves it to every query", async () => {
    const canary = crypto.randomUUID();
    const { cache, isrGet, isrSet } = createCache();
    const overrides = { ...clientSearchPageOverrides, isRscRequest: true, isrGet, isrSet };

    const miss = await dispatchQuery(`?canary=${canary}`, overrides);

    // The miss waits for its entry, which leaves the query out, so its MISS
    // is final whatever the query: Next.js 16.4.6 sets `x-nextjs-cache: MISS`
    // on an SSG page's stored miss (build/templates/app-page-runtime.ts:
    // 2039-2059), and App Router's cache key is the pathname (719-739).
    expect(miss.response.headers.get("x-vinext-cache")).toBe("MISS");
    expect(miss.body).toContain("ClientPageRoot");
    expect(miss.body).not.toContain(canary);
    // The stand-in SSR doesn't render the client page, so the miss stores a
    // document beside the payload too. The document is written first: Next.js
    // writes both parts as one entry (server/response-cache/index.ts, v16.4.6),
    // so once the payload hits, its document must hit too.
    expect([...cache.keys()]).toEqual(["html:/client", "rsc:/client"]);
    for (const entry of cache.values()) expectEntryFreeOf(entry, canary);
    for (const search of ["", "?other=1"]) {
      const hit = await dispatchQuery(search, overrides);
      expect(hit.response.headers.get("x-vinext-cache"), search).toBe("HIT");
      expect(hit.body, search).toBe(miss.body);
    }
    expect(isrSet).toHaveBeenCalledTimes(2);
  });

  // An RSC-only miss resolves its status by rendering the document's shell
  // from the completed payload. These overrides render a page whose
  // notFound() the stand-in Flight render reports, with a payload that
  // completes once `payloadReleased` settles.
  function createNotFoundPayloadOverrides(input: {
    payloadReleased: Promise<void>;
    shellRenders: { cleared: boolean; pathname: string }[];
    isCleared: () => boolean;
    navigation: { current: NavigationContext | null };
    onPayloadComplete?: () => void;
    suspense: boolean;
  }) {
    function NotFoundPage(): React.ReactNode {
      input.shellRenders.push({ cleared: input.isCleared(), pathname: usePathname() });
      notFound();
    }
    const page = React.createElement(NotFoundPage);
    return {
      buildPageElement: async () =>
        toDispatchElementRecord({
          ...AppElementsWire.createMetadataEntries({
            interceptionContext: null,
            layoutIds: [],
            rootLayoutTreePath: null,
            routeId: ROUTE_ID,
          }),
          [ROUTE_ID]: input.suspense
            ? React.createElement(
                React.Suspense,
                { fallback: React.createElement("p", null, "loading") },
                page,
              )
            : page,
        }),
      clearRequestContext() {
        setHeadersContext(null);
        input.navigation.current = null;
      },
      getNavigationContext: () => input.navigation.current,
      isRscRequest: true,
      loadSsrHandler: createProductionSsrHandler([]),
      renderToReadableStream(payload, { onError }) {
        // The stand-in Flight render doesn't run components, so report the
        // page's notFound() as Flight would.
        try {
          notFound();
        } catch (error) {
          onError(error, undefined, undefined);
        }
        return serializePayloadToStream(payload).pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            flush: async () => {
              await input.payloadReleased;
              input.onPayloadComplete?.();
            },
          }),
        );
      },
      setNavigationContext(next) {
        input.navigation.current = next;
      },
    } satisfies CreateDispatchOptionsOverrides;
  }

  const notFoundCases = [
    { name: "a notFound() that rejects the shell with its status", status: 404, suspense: false },
    // As in Next.js's static generation, one a Suspense boundary caught sets
    // the status too.
    { name: "a notFound() inside Suspense with its status", status: 404, suspense: true },
  ];

  // On core, the MISS waits for its whole payload and its stored entry, as
  // Next.js 16.4.6 buffers an SSG page's MISS
  // (build/templates/app-page-runtime.ts:2089-2109), so the shell pass runs
  // before the response leaves.
  it.each(notFoundCases)(
    "waits for the payload of an RSC-only miss on core and stores $name",
    async ({ status, suspense }) => {
      const { cache, isrGet, isrSet } = createCache();
      const events: string[] = [];
      const shellRenders: { cleared: boolean; pathname: string }[] = [];

      const { body, response } = await dispatchQuery(
        "",
        {
          ...createNotFoundPayloadOverrides({
            isCleared: () => false,
            navigation: { current: null },
            onPayloadComplete: () => events.push("payload complete"),
            payloadReleased: Promise.resolve(),
            shellRenders,
            suspense,
          }),
          isrGet,
          isrSet,
        },
        undefined,
        () => events.push("response"),
      );

      expect(events).toEqual(["payload complete", "response"]);
      expect(body).not.toBe("");
      expect(shellRenders.length).toBeGreaterThan(0);
      expect(shellRenders).toEqual(
        shellRenders.map(() => ({ cleared: false, pathname: "/posts/hello" })),
      );
      expect(response.headers.get("x-vinext-cache")).toBe("MISS");
      // A special error leaves its document to an HTML request, whether it
      // rejected the shell or a Suspense boundary caught it.
      expect([...cache.keys()]).toEqual(["rsc:/posts/hello"]);
      const stored = cache.get("rsc:/posts/hello")!.value.value as CachedAppPageValue;
      expect(stored.status).toBe(status);
      expect(new TextDecoder().decode(stored.rscData)).toBe(body);
    },
  );

  // An adapter that stores the completed response itself gets the MISS while
  // it streams. The payload can then complete after the response has left
  // and the request's context is cleared, so the shell pass must carry its
  // own navigation context, and the admitted response takes its status.
  it.each(notFoundCases)(
    "admits $name to Workers Cache after the request context is cleared",
    async ({ status, suspense }) => {
      setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
      try {
        let cleared = false;
        let releasePayload!: () => void;
        const payloadReleased = new Promise<void>((resolve) => {
          releasePayload = resolve;
        });
        const shellRenders: { cleared: boolean; pathname: string }[] = [];
        const request = new Request("https://example.test/posts/hello", {
          headers: { Accept: "text/x-component", RSC: "1" },
        });
        const context = createWorkerCacheabilityAdmissionContext(
          { waitUntil() {} },
          request,
          null,
          "build-a",
          true,
          undefined,
          undefined,
          undefined,
          { applyCompletedResponsePolicy: true },
        );
        const { options } = createDispatchOptions({
          ...createNotFoundPayloadOverrides({
            isCleared: () => cleared,
            navigation: { current: null },
            payloadReleased,
            shellRenders,
            suspense,
          }),
          // A scanned /posts/[slug] route is a cache candidate through
          // generateStaticParams, as in dispatchQuery.
          generateStaticParams: async () => [{ slug: "hello" }],
          isProduction: true,
          request,
          route: createRoute({ isDynamic: true, params: ["slug"] }),
          searchParams: new URLSearchParams(),
        });

        const response = await runWithRequestContext(
          createRequestContext({
            executionContext: context,
            headersContext: headersContextFromRequest(request),
          }),
          async () => {
            const dispatched = await runWithExecutionContext(context, () =>
              dispatchAppPage(options),
            );
            // The response has left: clear the request's context before the
            // payload completes.
            setHeadersContext(null);
            cleared = true;
            releasePayload();
            return finalizeWorkerCacheabilityResponse(dispatched, context);
          },
        );
        const body = await response.text();

        expect(body).not.toBe("");
        // React renders a Suspense boundary's failed content again before
        // falling back to the client.
        expect(shellRenders.length).toBeGreaterThan(0);
        expect(shellRenders).toEqual(
          shellRenders.map(() => ({ cleared: true, pathname: "/posts/hello" })),
        );
        expect(response.status).toBe(status);
      } finally {
        setCdnCacheAdapter(new DefaultCdnCacheAdapter());
      }
    },
  );

  // A dynamic-segment route without generateStaticParams is ƒ: it renders
  // per request, so useSearchParams() inside Suspense server-renders the real
  // query, and nothing is stored.
  it("renders real useSearchParams() values inside Suspense on a route that isn't static", async () => {
    const { isrGet, isrSet } = createCache();
    const renders: (boolean | undefined)[] = [];
    for (const revalidateSeconds of [null, 60]) {
      // A dynamic route without generateStaticParams isn't static or SSG.
      const { body, response } = await dispatchQuery("?q=secret", {
        generateStaticParams: null,
        isrGet,
        isrSet,
        loadSsrHandler: createProductionSsrHandler(renders),
        revalidateSeconds,
      });

      expect(body).toContain("search:q=secret");
      expect(body).not.toContain("<p>search-fallback</p>");
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
    }
    expect(renders).toEqual([false, false]);
    expect(isrGet).not.toHaveBeenCalled();
    expect(isrSet).not.toHaveBeenCalled();
  });

  // Row 7a residual: with an edge adapter an RSC-only render never runs SSR,
  // so a client page's use(searchParams) never runs and the render stays
  // static. The RSC entry carries no query. Next.js prerenders the HTML beside
  // it and marks such a page dynamic, as an RSC miss that renders its document
  // for an origin store does (see the production server test).
  it("stores a query-free RSC entry for an RSC-only request to a client page that reads searchParams with an edge adapter (row 7a residual)", async () => {
    setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
    try {
      const { cache, isrGet, isrSet } = createCache();

      const { body } = await dispatchQuery("?q=secret", {
        ...clientSearchPageOverrides,
        isRscRequest: true,
        isrGet,
        isrSet,
      });

      expect(body).toContain("ClientPageRoot");
      expect(body).not.toContain("secret");
      expect([...cache.keys()]).toEqual(["rsc:/client"]);
      expectEntryFreeOf(cache.get("rsc:/client"), "secret");
    } finally {
      setCdnCacheAdapter(new DefaultCdnCacheAdapter());
    }
  });

  // A Workers Cache runtime-check path keeps candidate mode, and its dispatch
  // keeps the query, so each render sees the request's own query.
  it("renders a runtime-check Workers Cache path in candidate mode with the request's query", async () => {
    const manifest = parseCacheabilityManifest(
      JSON.stringify({
        buildId: "build-a",
        routes: {
          [cacheabilityManifestRouteKey("app-page", "/posts/[slug]")]: {
            kind: "app-page",
            pattern: "/posts/[slug]",
            runtimePaths: ["/posts/hello"],
            state: "runtime-check",
          },
        },
        version: 1,
      }),
      "build-a",
    );
    const renders: (boolean | undefined)[] = [];
    const pageQueries: (string | null)[] = [];
    for (const q of ["1", "2"]) {
      const context: ExecutionContextLike = { waitUntil() {} };
      const state: RouteCacheabilityState = {
        admission: {
          manifest,
          policy: "manifest",
          representation: "html",
          routePathname: "/posts/hello",
        },
        captureDeadlineAt: Date.now() + 10_000,
        mode: "admit",
      };
      Reflect.set(context, CACHEABILITY_REQUEST_STATE, state);
      await dispatchQuery(
        `?q=${q}`,
        {
          async buildPageElement(_route, _params, _opts, searchParams) {
            pageQueries.push(searchParams.get("q"));
            return suspenseSearchPayload();
          },
          loadSsrHandler: createProductionSsrHandler(renders),
          revalidateSeconds: 60,
        },
        context,
      );
    }

    expect(renders).toEqual([true, true]);
    expect(pageQueries).toEqual(["1", "2"]);
  });

  // A `[]` generateStaticParams route is SSG with the revalidate = false
  // default, so one HTML miss stores both representations, as Next.js does.
  it("writes rsc: alongside html: on an HTML miss of an empty generateStaticParams route", async () => {
    const { cache, isrGet, isrSet } = createCache();

    const { response } = await dispatchQuery("", {
      generateStaticParams: async () => [],
      isrGet,
      isrSet,
      loadSsrHandler: createProductionSsrHandler([]),
      route: createRoute({ isDynamic: true, params: ["slug"] }),
    });

    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    expect(
      Object.fromEntries(
        isrSet.mock.calls.map(([key, , policy]) => [key, policy.cacheControl.revalidate]),
      ),
    ).toEqual({ "html:/posts/hello": Infinity, "rsc:/posts/hello": Infinity });
    expect(cache.size).toBe(2);
  });

  // Next.js stores and sends min(route revalidate, cacheLife). A page with a
  // cacheLife of 60 s under the revalidate = false default, on a literal route
  // and on a `[]` generateStaticParams route (Next.js /uc-gsp).
  describe("with cacheLife({ revalidate: 60 })", () => {
    const routes = [
      [
        "a literal route",
        "/about",
        {
          cleanPathname: "/about",
          generateStaticParams: null,
          params: {},
          route: createRoute({ pattern: "/about", routeSegments: ["about"] }),
        },
      ],
      [
        "an empty generateStaticParams route",
        "/posts/hello",
        {
          generateStaticParams: async () => [],
          route: createRoute({ isDynamic: true, params: ["slug"] }),
        },
      ],
    ] as const;

    // Page code runs while Flight renders, so this stand-in calls cacheLife()
    // after the RSC stream's first chunk, in the render's request context:
    // once dispatch has returned the response's headers when the response
    // streams, or right away when the MISS waits for its store decision, as
    // Next.js 16.4.6 buffers an SSG page's MISS
    // (build/templates/app-page-runtime.ts:2089-2109).
    function createDeferredCacheLifeRender({ afterHeaders }: { afterHeaders: boolean }) {
      const events: string[] = [];
      let resolveHeaders!: () => void;
      const headersSent = new Promise<void>((resolve) => {
        resolveHeaders = resolve;
      });
      const renderToReadableStream: DispatchOptions["renderToReadableStream"] = (payload) => {
        ssrFlight.payload = payload;
        events.push("stream");
        return new ReadableStream({
          async start(controller) {
            const json = JSON.stringify(await serializeFlightValue(payload, new WeakSet()));
            controller.enqueue(new TextEncoder().encode(json));
            if (afterHeaders) await headersSent;
            cacheLife({ revalidate: 60 });
            events.push("cacheLife");
            controller.close();
          },
        });
      };
      return {
        events,
        onResponse: () => {
          events.push("headers");
          resolveHeaders();
        },
        overrides: {
          buildPageElement: async () => suspenseSearchPayload(),
          renderToReadableStream,
        },
      };
    }

    for (const [label, pathname, routeOverrides] of routes) {
      it(`sends s-maxage=60 on a core HIT (${label})`, async () => {
        const { isrGet, isrSet } = createCache();
        const render = createDeferredCacheLifeRender({ afterHeaders: false });
        const overrides = {
          ...routeOverrides,
          ...render.overrides,
          isrGet,
          isrSet,
          loadSsrHandler: createProductionSsrHandler([]),
        };
        const request = () => new Request(`https://example.test${pathname}`);

        await dispatchQuery("", { ...overrides, request: request() }, undefined, render.onResponse);
        expect(render.events).toEqual(["stream", "cacheLife", "headers"]);
        expect(
          Object.fromEntries(
            isrSet.mock.calls.map(([key, , policy]) => [key, policy.cacheControl.revalidate]),
          ),
        ).toEqual({ [`html:${pathname}`]: 60, [`rsc:${pathname}`]: 60 });

        for (const isRscRequest of [false, true]) {
          const hit = await dispatchQuery("", { ...overrides, isRscRequest, request: request() });
          expect(hit.response.headers.get("x-vinext-cache")).toBe("HIT");
          expect(hit.response.headers.get("cache-control")).toMatch(/^s-maxage=60(,|$)/);
        }
      });

      it(`sends Cloudflare-CDN-Cache-Control max-age=60 with browser max-age=0 from Workers Cache (${label})`, async () => {
        setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
        try {
          for (const isRscRequest of [false, true]) {
            const request = new Request(`https://example.test${pathname}`, {
              headers: isRscRequest
                ? { Accept: "text/x-component", RSC: "1" }
                : { Accept: "text/html" },
            });
            const context = createWorkerCacheabilityAdmissionContext(
              { waitUntil() {} },
              request,
              null,
              "build-a",
              true,
              undefined,
              undefined,
              undefined,
              { applyCompletedResponsePolicy: true },
            );
            const render = createDeferredCacheLifeRender({ afterHeaders: true });
            let navigationContext: ReturnType<DispatchOptions["getNavigationContext"]> = null;
            const { options } = createDispatchOptions({
              ...routeOverrides,
              ...render.overrides,
              getNavigationContext: () => navigationContext,
              isProduction: true,
              isRscRequest,
              loadSsrHandler: createProductionSsrHandler([]),
              request,
              setNavigationContext(next) {
                navigationContext = next;
              },
            });
            const response = await runWithRequestContext(
              createRequestContext({
                executionContext: context,
                headersContext: headersContextFromRequest(request),
              }),
              async () => {
                const dispatched = await runWithExecutionContext(context, () =>
                  dispatchAppPage(options),
                );
                render.onResponse();
                return finalizeWorkerCacheabilityResponse(dispatched, context);
              },
            );
            await response.text();

            const representation = isRscRequest ? "RSC" : "HTML";
            expect(render.events, representation).toEqual(["stream", "headers", "cacheLife"]);
            expect(response.headers.get("cache-control"), representation).toBe(
              "private, max-age=0, must-revalidate",
            );
            expect(response.headers.get("cloudflare-cdn-cache-control"), representation).toMatch(
              /^public, max-age=60(,|$)/,
            );
          }
        } finally {
          setCdnCacheAdapter(new DefaultCdnCacheAdapter());
        }
      });
    }
  });
});

// Next.js defers a staged render's fallback params, less those that can still
// be prerendered when the fallback shell may be empty
// (getStagedFallbackParams, server/request/fallback-params.ts:56-86;
// build/static-paths/app.ts:437-466 and 557-636).
describe("selectStagedFallbackParamNames", () => {
  const routeParamNames = ["locale", "slug"];
  const staticParams = [{ locale: "en", slug: "hello" }];

  it("keeps a still-prerenderable param in the static stage under a shell a generated path extends", () => {
    // /en/[slug] may be empty: /en/hello is generated below it, and `slug`
    // comes from generateStaticParams.
    expect(
      selectStagedFallbackParamNames({
        fallbackParamNames: ["slug"],
        paramMatching: null,
        params: { locale: "en", slug: "new-post" },
        routeParamNames,
        staticParams,
      }),
    ).toEqual([]);
  });

  it("defers every fallback param when the shell must not be empty", () => {
    // Nothing generated under /fr, so /fr/[slug] is a leaf shell.
    expect(
      selectStagedFallbackParamNames({
        fallbackParamNames: ["locale", "slug"],
        paramMatching: null,
        params: { locale: "fr", slug: "x" },
        routeParamNames,
        staticParams: [],
      }),
    ).toEqual(["locale", "slug"]);
    // The shell starting at an explicit `fallback` boundary validates it.
    expect(
      selectStagedFallbackParamNames({
        fallbackParamNames: ["slug"],
        paramMatching: { slug: "fallback" },
        params: { locale: "en", slug: "new-post" },
        routeParamNames,
        staticParams,
      }),
    ).toEqual(["slug"]);
  });

  it("defers a param nothing can prerender", () => {
    // `slug` has no generated values and no prerenderable policy.
    expect(
      selectStagedFallbackParamNames({
        fallbackParamNames: ["slug"],
        paramMatching: null,
        params: { locale: "en", slug: "new-post" },
        routeParamNames,
        staticParams: [{ locale: "en" }],
      }),
    ).toEqual(["slug"]);
  });
});

// Next.js's getPrefetchingModeForPage (app-render.tsx:5452-5470) and
// anySegmentHasPartialPrefetchingEnabled: next.config, or any segment's
// `prefetch = "partial"`, a parallel slot's included.
describe("usesPartialPrefetching", () => {
  const routeWith = (extra: Record<string, unknown>) =>
    ({ ...createRoute(), ...extra }) as unknown as Parameters<typeof usesPartialPrefetching>[0];

  it("reads a segment's prefetch config, slots included", () => {
    expect(usesPartialPrefetching(routeWith({}))).toBe(false);
    expect(usesPartialPrefetching(routeWith({ layouts: [{ prefetch: "partial" }] }))).toBe(true);
    expect(usesPartialPrefetching(routeWith({ page: { prefetch: "partial" } }))).toBe(true);
    expect(
      usesPartialPrefetching(
        routeWith({ slots: { modal: { page: { unstable_prefetch: "partial" } } } }),
      ),
    ).toBe(true);
    expect(usesPartialPrefetching(routeWith({ page: { prefetch: "auto" } }))).toBe(false);
  });

  it("follows next.config partialPrefetching", () => {
    vi.stubEnv("__VINEXT_PARTIAL_PREFETCHING", "true");
    try {
      expect(usesPartialPrefetching(routeWith({}))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// Next.js stages the initial payload of a document it renders dynamically
// (app-render.tsx:3892-4060, 2215-2216); a static route it serves prerendered.
// vinext may store a document it renders, so only a route the build found
// dynamic is staged, and a stored one never carries one render's byte lengths.
describe("staged dynamic document", () => {
  it.each<[string, string[] | null, boolean]>([
    ["the build found dynamic", ["/other"], true],
    ["has no build classification", null, false],
  ])("stages a Cache Components document whose route %s: %s", async (_name, patterns, expected) => {
    vi.stubEnv("__NEXT_EXPERIMENTAL_CACHED_NAVIGATIONS", "true");
    setPrerenderedAppRoutePatterns(patterns);
    try {
      let sent: Record<string, unknown> | null = null;
      const { options } = createDispatchOptions({
        // Only an elements record carries the stage byte lengths beside its
        // entries, as Next.js's `l` sits beside the tree in its payload.
        buildPageElement: async () => ({
          "page:/posts/hello": React.createElement("main", null, "page"),
        }),
        isProduction: true,
        isRscRequest: false,
        pprRuntime: appPagePprRuntime,
        renderToReadableStream(element) {
          sent = element as Record<string, unknown>;
          return createStream(["flight"]);
        },
      });
      const response = await dispatchAppPage(options);
      await response.text();
      const outgoing = sent as Record<string, unknown> | null;
      expect(outgoing !== null && Object.hasOwn(outgoing, APP_STATIC_STAGE_BYTE_LENGTH_KEY)).toBe(
        expected,
      );
    } finally {
      setPrerenderedAppRoutePatterns(null);
      vi.unstubAllEnvs();
    }
  });
});
