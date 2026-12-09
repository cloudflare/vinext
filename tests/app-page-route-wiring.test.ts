import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  Fragment,
  cloneElement,
  createElement,
  isValidElement,
  Suspense,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { notFound, useSelectedLayoutSegments } from "../packages/vinext/src/shims/navigation.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";
import {
  APP_BFCACHE_SEGMENT_IDENTITIES_KEY,
  APP_LAYOUT_IDS_KEY,
  APP_SKIPPED_LAYOUT_IDS_KEY,
  APP_PREFETCH_LOADING_SHELL_MARKER_KEY,
  APP_PREFETCH_LOADING_SHELL_ROUTE_STATE_KEY,
  APP_PREFETCH_LOADING_SHELL_SLOT_IDS_KEY,
  APP_PREFETCH_LOADING_SHELL_TREE_POSITION_KEY,
  APP_ROOT_LAYOUT_KEY,
  APP_ROUTE_HEAD_ID_PREFIX,
  APP_SOURCE_PAGE_SEGMENTS_KEY,
  APP_STATIC_SIBLINGS_KEY,
  AppElementsWire,
  APP_SLOT_BINDINGS_KEY,
  APP_UNMATCHED_SLOT_WIRE_VALUE,
  type AppElements,
} from "../packages/vinext/src/server/app-elements.js";
import type { AppPageParams } from "../packages/vinext/src/server/app-page-boundary.js";
import {
  type AppPageModule,
  type AppPageRouteHead,
  type AppPageSlotOverride,
  buildAppPageElements,
  createAppPageLayoutEntries,
  createInterceptLayoutSlotProps,
  getAppPageSlotFallbackComponent,
  probeAppPageLayout,
  resolveAppPageChildSegments,
  resolveAppPageLoadingModuleAtOrAbove,
} from "../packages/vinext/src/server/app-page-route-wiring.js";
import {
  APP_PAGE_NOT_FOUND_BOUNDARY_ID,
  resolveAppPageCaughtAccessBoundaries,
} from "../packages/vinext/src/server/app-page-execution.js";
import {
  APP_RSC_RENDER_MODE_PREFETCH_EMPTY,
  APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
} from "../packages/vinext/src/server/app-rsc-render-mode.js";
import { makeThenableParams } from "../packages/vinext/src/shims/thenable-params.js";
import { consumeUnreadSlotFallbackError } from "../packages/vinext/src/server/prerender-render-error.js";
import {
  createMountedSlotToken,
  normalizeMountedSlotsHeader,
  parseMountedSlotsHeader,
  type MountedSlots,
} from "../packages/vinext/src/server/app-mounted-slots-header.js";
import { registerCachedFunction } from "../packages/vinext/src/shims/cache-runtime.js";
import { MemoryCacheHandler, setCacheHandler } from "../packages/vinext/src/shims/cache.js";
import {
  APP_PAGE_INTERCEPTION_MARKER_TRAVERSALS,
  buildPageElements as buildResolvedPageElements,
} from "../packages/vinext/src/server/app-page-element-builder.js";
import { createNextBfcacheIdMap } from "../packages/vinext/src/server/app-bfcache-identity.js";
import {
  resolveAppPagePatternStateKey,
  type AppPageSemanticSegment,
} from "../packages/vinext/src/server/app-page-segment-state.js";
import { createAppPageRenderDependency } from "../packages/vinext/src/server/app-render-dependency.js";
import {
  canCommitOptimisticRouteTemplate,
  createOptimisticRouteElements,
  createOptimisticRouteTemplate,
  type OptimisticRouteTemplate,
} from "../packages/vinext/src/server/app-optimistic-routing.js";
import { createNestedBfcacheSlotSegmentId } from "../packages/vinext/src/server/bfcache-identity.js";
import { resolveHeldLayoutIds } from "../packages/vinext/src/server/app-mounted-layouts.js";
import type {
  GraphVersion,
  RouteManifest,
} from "../packages/vinext/src/routing/app-route-graph.js";

/**
 * Build the resolved semantic branch the route matcher hands to slot overrides.
 * Production parses filesystem syntax once, in
 * `resolveInterceptedSlotIdentitySegments`; fixtures still spell segments the
 * filesystem way, so this mirrors that resolution for readability.
 */
function toSemanticSegments(segments: readonly string[]): AppPageSemanticSegment[] {
  let beforeMarker = true;
  return segments.map((segment) => {
    const marker =
      APP_PAGE_INTERCEPTION_MARKER_TRAVERSALS.find(({ prefix }) => segment.startsWith(prefix))
        ?.prefix ?? null;
    const paramSource = beforeMarker && marker === null ? "route" : "slot";
    if (marker !== null) beforeMarker = false;
    return {
      marker,
      paramSource,
      segment: marker === null ? segment : segment.slice(marker.length),
    };
  });
}

function createResolvedHead(): AppPageRouteHead {
  return {
    metadata: Promise.resolve(null),
    outlet: Promise.resolve(null),
    viewport: Promise.resolve({}),
  };
}

function readNode(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function readChildren(value: unknown): ReactNode {
  if (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => readChildren(item));
  }

  if (isValidElement(value)) {
    return value;
  }

  return null;
}

function containsElementType(node: unknown, type: unknown): boolean {
  if (Array.isArray(node)) {
    return node.some((child) => containsElementType(child, type));
  }
  node = foldSegmentKeyBoundary(node);

  if (!isValidElement<{ children?: unknown; fallback?: unknown }>(node)) {
    return false;
  }

  return (
    getAppPageSlotFallbackComponent(node.type) === type ||
    containsElementType(node.props.children, type) ||
    containsElementType(node.props.fallback, type)
  );
}

function getElementTypeName(type: unknown): string {
  if (typeof type === "string") return type;
  if (typeof type === "function") {
    return (
      (type as { displayName?: string; name?: string }).displayName ??
      (type as { name?: string }).name ??
      ""
    );
  }
  return String(type);
}

type InspectableElementProps = Record<string, unknown> & {
  children?: unknown;
  fallback?: unknown;
  id?: unknown;
};

// The server keys a segment's boundaries through SegmentKeyBoundary, a client
// component that keys its children structurally while the server renders and
// by its concrete `segmentKey` in the browser, so a fallback shell resumes
// with the request's params (#3341, vercel/next.js#98944). These helpers read
// the keys the browser renders: a boundary reads as the element it keys,
// keyed by its segment key, the tree React reconciles there. Folds are cached
// so a boundary folds to the same element every time it's read.
const foldedSegmentKeyBoundaries = new WeakMap<object, unknown>();
function foldSegmentKeyBoundary(node: unknown): unknown {
  if (
    !isValidElement<InspectableElementProps>(node) ||
    getElementTypeName(node.type) !== "SegmentKeyBoundary"
  ) {
    return node;
  }
  if (foldedSegmentKeyBoundaries.has(node)) return foldedSegmentKeyBoundaries.get(node);
  const key = String(node.props.segmentKey);
  const children = node.props.children;
  const folded =
    isValidElement(children) && children.key === null
      ? cloneElement(children, { key })
      : createElement(Fragment, { key }, children as ReactNode);
  foldedSegmentKeyBoundaries.set(node, folded);
  return folded;
}

function findElement(
  node: unknown,
  predicate: (element: ReactElement<InspectableElementProps>) => boolean,
): ReactElement<InspectableElementProps> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findElement(child, predicate);
      if (match) return match;
    }
    return null;
  }
  node = foldSegmentKeyBoundary(node);

  if (!isValidElement<InspectableElementProps>(node)) {
    return null;
  }

  if (predicate(node)) return node;

  for (const value of Object.values(node.props)) {
    const match = findElement(value, predicate);
    if (match) return match;
  }

  return null;
}

function findElementByTypeName(
  node: unknown,
  typeName: string,
): ReactElement<Record<string, unknown>> | null {
  const match = findElement(node, (element) => getElementTypeName(element.type) === typeName);
  return match as ReactElement<Record<string, unknown>> | null;
}

function findSlotById(node: unknown, id: string): ReactElement<Record<string, unknown>> | null {
  const match = findElement(
    node,
    (element) =>
      getElementTypeName(element.type) === "Slot" &&
      typeof element.props.id === "string" &&
      element.props.id === id,
  );
  return match as ReactElement<Record<string, unknown>> | null;
}

// Element types and keys from the root down to the slot with this id. React
// keeps a mounted subtree only while this chain is the same between renders.
function findSlotPath(node: unknown, id: string): string[] | null {
  if (Array.isArray(node)) {
    for (const [index, child] of node.entries()) {
      const path = findSlotPath(child, id);
      if (path) return [`[${index}]`, ...path];
    }
    return null;
  }
  node = foldSegmentKeyBoundary(node);
  if (!isValidElement<InspectableElementProps>(node)) return null;

  const signature = `${getElementTypeName(node.type)}#${node.key ?? ""}`;
  if (getElementTypeName(node.type) === "Slot" && node.props.id === id) return [signature];
  for (const [prop, value] of Object.entries(node.props)) {
    const path = findSlotPath(value, id);
    if (path) return [signature, prop, ...path];
  }
  return null;
}

// Keyed elements in a tree, in order, as `type#key`.
function collectElementKeys(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap((child) => collectElementKeys(child));
  node = foldSegmentKeyBoundary(node);
  if (!isValidElement<InspectableElementProps>(node)) return [];
  const own = node.key === null ? [] : [`${getElementTypeName(node.type)}#${node.key}`];
  return [...own, ...Object.values(node.props).flatMap((value) => collectElementKeys(value))];
}

function collectResetKeys(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap((child) => collectResetKeys(child));
  if (!isValidElement<InspectableElementProps>(node)) return [];
  const { resetKey } = node.props;
  const own = typeof resetKey === "string" ? [`${getElementTypeName(node.type)}#${resetKey}`] : [];
  return [...own, ...Object.values(node.props).flatMap((value) => collectResetKeys(value))];
}

function collectBfcacheSpine(node: unknown): string[] {
  const spine: string[] = [];
  findElement(node, (element) => {
    const typeName = getElementTypeName(element.type);
    if (typeName === "BfcacheChildrenBoundary") {
      spine.push(`list ${String(element.props.stateKey ?? element.props.id)}`);
    } else if (
      typeName === "Slot" &&
      !String(element.props.id).startsWith(APP_ROUTE_HEAD_ID_PREFIX)
    ) {
      spine.push(String(element.props.id));
    }
    return false;
  });
  return spine;
}

function segmentKey(path: string[]): string {
  return JSON.stringify(["segment", JSON.stringify(path)]);
}

function findSuspenseWithFallback(
  node: unknown,
  fallbackTypeName: string,
): ReactElement<Record<string, unknown>> | null {
  const match = findElement(node, (element) => {
    if (getElementTypeName(element.type) !== "Symbol(react.suspense)") {
      return false;
    }
    const fallback = element.props.fallback;
    return isValidElement(fallback) && getElementTypeName(fallback.type) === fallbackTypeName;
  });
  return match as ReactElement<Record<string, unknown>> | null;
}

function findBoundaryWithFallback(
  node: unknown,
  boundaryTypeName: string,
  fallbackTypeName: string,
): ReactElement<Record<string, unknown>> | null {
  const match = findElement(node, (element) => {
    if (getElementTypeName(element.type) !== boundaryTypeName) return false;
    const fallback = element.props.fallback;
    return isValidElement(fallback) && getElementTypeName(fallback.type) === fallbackTypeName;
  });
  return match as ReactElement<Record<string, unknown>> | null;
}

function countSuspenseWithFallback(node: unknown, fallbackTypeName: string): number {
  if (Array.isArray(node)) {
    return node.reduce(
      (count, child) => count + countSuspenseWithFallback(child, fallbackTypeName),
      0,
    );
  }
  node = foldSegmentKeyBoundary(node);

  if (!isValidElement<InspectableElementProps>(node)) {
    return 0;
  }

  const fallback = node.props.fallback;
  const isMatch =
    getElementTypeName(node.type) === "Symbol(react.suspense)" &&
    isValidElement(fallback) &&
    getElementTypeName(fallback.type) === fallbackTypeName;

  return Object.values(node.props).reduce<number>(
    (count, value) => count + countSuspenseWithFallback(value, fallbackTypeName),
    isMatch ? 1 : 0,
  );
}

async function readStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    text += decoder.decode(value, { stream: true });
  }

  return text + decoder.decode();
}

function throwRenderError(error: unknown): never {
  throw error instanceof Error ? error : new Error(String(error));
}

async function renderHtml(
  node: ReactNode,
  onError: (error: unknown) => void = throwRenderError,
): Promise<string> {
  const { renderToReadableStream } = await import("react-dom/server.edge");
  const stream = await renderToReadableStream(node, { onError });

  return readStream(stream);
}

async function renderRouteEntry(elements: AppElements, routeId: string): Promise<string> {
  const { ElementsContext, Slot } = await import("../packages/vinext/src/shims/slot.js");
  return renderHtml(
    createElement(
      ElementsContext.Provider,
      { value: elements },
      createElement(Slot, { id: routeId }),
    ),
  );
}

// A loading-shell template learned from these elements for the URL they were
// rendered for, as the browser's prefetch learner builds it.
function createShellTemplate(
  elements: AppElements,
  options: {
    pageElementIds: string[];
    params?: Record<string, string | string[]>;
    routeId: string;
  },
): OptimisticRouteTemplate {
  const routeStateKey = elements[APP_PREFETCH_LOADING_SHELL_ROUTE_STATE_KEY];
  const shellSlotIds = elements[APP_PREFETCH_LOADING_SHELL_SLOT_IDS_KEY];
  return {
    elements,
    loadingTreePosition: null,
    mountedSlotsHeader: null,
    omittedBfcacheSegmentIds: [],
    omittedLayoutIds: [],
    pageElementIds: options.pageElementIds,
    params: options.params ?? {},
    routeId: options.routeId,
    routeStateKey: typeof routeStateKey === "string" ? routeStateKey : null,
    shellSlotIds: Array.isArray(shellSlotIds) ? (shellSlotIds as string[]) : [],
    urlRouteStateKey: typeof routeStateKey === "string" ? routeStateKey : "[]",
  };
}

// Renders a loading shell the way the browser commits it optimistically: the
// page entries stay suspended, so only the HTML up to their boundaries streams.
async function renderOptimisticRouteEntry(
  elements: AppElements,
  routeId: string,
  pageId: string,
): Promise<string> {
  const { ElementsContext, Slot } = await import("../packages/vinext/src/shims/slot.js");
  const { renderToReadableStream } = await import("react-dom/server.edge");
  const optimisticElements = createOptimisticRouteElements(
    createShellTemplate(elements, { pageElementIds: [pageId], routeId }),
  );
  if (optimisticElements === null) throw new Error("Expected the shell to commit");
  const controller = new AbortController();
  const stream = await renderToReadableStream(
    createElement(
      ElementsContext.Provider,
      { value: optimisticElements },
      createElement(Slot, { id: routeId }),
    ),
    { onError() {}, signal: controller.signal },
  );
  controller.abort();
  return readStream(stream);
}

/**
 * Count the Suspense boundaries each entry adds itself. Entries render behind
 * dependency barriers, so each is rendered alone, in the given order (parents
 * first), with its <Slot>s left empty.
 */
async function countEntrySuspenseBoundaries(
  elements: AppElements,
  ids: readonly string[],
): Promise<Record<string, number>> {
  const { ElementsContext } = await import("../packages/vinext/src/shims/slot.js");
  const boundaries: Record<string, number> = {};
  for (const id of ids) {
    const html = await renderHtml(
      createElement(ElementsContext.Provider, { value: {} }, readChildren(elements[id])),
    );
    boundaries[id] = html.split("<!--$-->").length - 1;
  }
  return boundaries;
}

async function renderRouteDocument(
  elements: AppElements,
  routeId: string,
  onError?: (error: unknown) => void,
): Promise<string> {
  const { ElementsContext, Slot } = await import("../packages/vinext/src/shims/slot.js");
  // Match production Flight serialization, which starts the flat page and
  // route entries concurrently before the decoded route tree is rendered.
  const pageEntry = Object.entries(elements).find(([key]) => key.startsWith("page:"))?.[1];
  return renderHtml(
    createElement(
      "html",
      null,
      createElement("head"),
      createElement(
        "body",
        null,
        createElement(
          ElementsContext.Provider,
          { value: elements },
          createElement(
            Fragment,
            null,
            pageEntry as ReactNode,
            createElement(Slot, { id: routeId }),
          ),
        ),
      ),
    ),
    onError,
  );
}

function readDocumentSection(html: string, tagName: "head" | "body"): string {
  const start = html.indexOf(`<${tagName}>`);
  const end = html.indexOf(`</${tagName}>`);
  if (start === -1 || end === -1) {
    throw new Error(`Rendered document is missing <${tagName}>`);
  }
  return html.slice(start, end + tagName.length + 3);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      reject(new Error(`Timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timeoutId);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timeoutId);
        reject(error);
      },
    );
  });
}

function RootLayout(props: Record<string, unknown>) {
  const segments = useSelectedLayoutSegments();
  const sidebarSegments = useSelectedLayoutSegments("sidebar");
  return createElement(
    "div",
    {
      "data-layout": "root",
      "data-segments": segments.join("|"),
      "data-sidebar-segments": sidebarSegments.join("|"),
    },
    createElement("aside", { "data-slot": "sidebar" }, readChildren(props.sidebar)),
    readChildren(props.children),
  );
}

function GroupLayout(props: Record<string, unknown>) {
  const segments = useSelectedLayoutSegments();
  return createElement(
    "section",
    {
      "data-layout": "group",
      "data-segments": segments.join("|"),
    },
    readChildren(props.children),
  );
}

function SlotLayout(props: Record<string, unknown>) {
  return createElement("div", { "data-slot-layout": "sidebar" }, readChildren(props.children));
}

function NestedSlotLayout(props: Record<string, unknown>) {
  return createElement("div", { "data-slot-layout": "nested" }, readChildren(props.children));
}

function InterceptOuterLayout(props: Record<string, unknown>) {
  return createElement("div", { "data-intercept-layout": "outer" }, readChildren(props.children));
}

function InterceptInnerLayout(props: Record<string, unknown>) {
  return createElement("div", { "data-intercept-layout": "inner" }, readChildren(props.children));
}

function SlotPage(props: Record<string, unknown>) {
  return createElement("p", { "data-slot-page": readNode(props.label) }, readNode(props.label));
}

function ParentModalLayout(props: Record<string, unknown>) {
  return createElement(
    "div",
    { "data-layout": "parent-modal-layout" },
    createElement("div", { "data-parent-modal": "true" }, readChildren(props.modal)),
    readChildren(props.children),
  );
}

function ChildModalLayout(props: Record<string, unknown>) {
  return createElement(
    "section",
    { "data-layout": "child-modal-layout" },
    createElement("div", { "data-child-modal": "true" }, readChildren(props.modal)),
    readChildren(props.children),
  );
}

function RootTemplate(props: Record<string, unknown>) {
  return createElement("div", { "data-template": "root" }, readChildren(props.children));
}

let lastGroupTemplateProps: Record<string, unknown> | null = null;

function GroupTemplate(props: Record<string, unknown>) {
  lastGroupTemplateProps = props;
  return createElement("div", { "data-template": "group" }, readChildren(props.children));
}

function PageProbe() {
  const segments = useSelectedLayoutSegments();
  return createElement("main", { "data-page-segments": segments.join("|") }, "Page");
}

async function generatePageMetadata() {
  return {
    title: "generated page",
    alternates: {
      canonical: "https://example.com/generated",
      languages: { "en-US": "https://example.com/en/generated" },
    },
    robots: { index: false, follow: false },
  };
}

async function buildGeneratedMetadataRouteElements(
  userAgent: string,
  htmlLimitedBots?: string,
  serveStreamingMetadata?: boolean,
  options: {
    generateMetadata?: () => Promise<Record<string, unknown>>;
    placeStreamedMetadataInHead?: boolean;
  } = {},
): Promise<AppElements> {
  return buildResolvedPageElements({
    route: {
      error: null,
      errors: [null],
      layoutTreePositions: [0],
      layouts: [{ default: RootLayout }],
      loading: null,
      notFound: null,
      notFounds: [null],
      page: {
        default: PageProbe,
        generateMetadata: options.generateMetadata ?? generatePageMetadata,
      },
      params: [],
      pattern: "/generated",
      routeSegments: ["generated"],
      slots: {},
      templateTreePositions: [],
      templates: [],
    },
    params: {},
    routePath: "/generated",
    pageRequest: {
      isRscRequest: false,
      mountedSlotsHeader: null,
      request: new Request("http://localhost/generated", {
        headers: { "user-agent": userAgent },
      }),
      searchParams: null,
      serveStreamingMetadata,
      placeStreamedMetadataInHead: options.placeStreamedMetadataInHead,
    },
    metadataRoutes: [],
    htmlLimitedBots,
  });
}

async function buildGeneratedMetadataRouteHtml(
  userAgent: string,
  htmlLimitedBots?: string,
  serveStreamingMetadata?: boolean,
  placeStreamedMetadataInHead?: boolean,
): Promise<string> {
  const elements = await buildGeneratedMetadataRouteElements(
    userAgent,
    htmlLimitedBots,
    serveStreamingMetadata,
    { placeStreamedMetadataInHead },
  );
  return renderRouteDocument(elements, "route:/generated");
}

function RouteLoadingProbe() {
  return createElement("p", null, "Route loading");
}

function SlotLoadingProbe() {
  return createElement("p", null, "Slot loading");
}

function LayoutWithoutChildren() {
  return createElement("div", { "data-layout": "without-children" }, "Layout only");
}

describe("app page route wiring helpers", () => {
  // Parallel slots must render alongside children, including a scanner-supported
  // name that matches the cache wrapper's page marker. Like Next.js, a slot named
  // `$$isLayout` is overwritten by the layout marker.
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-routes-root-slot/parallel-routes-root-slot.test.ts
  it.each(["$$isPage"])(
    "renders the %s parallel slot in cached and uncached layouts",
    async (slotName) => {
      setCacheHandler(new MemoryCacheHandler());
      const renderLayout = (props: Record<string, unknown>) =>
        createElement(
          "section",
          null,
          createElement("div", { key: "slot" }, props[slotName] as ReactNode),
          createElement("div", { key: "children" }, props.children as ReactNode),
        );
      const cachedLayout = registerCachedFunction(
        async (props: Record<string, unknown>) => renderLayout(props),
        `wired-marker-slot:${slotName}`,
      );
      const build = (layout: typeof renderLayout | typeof cachedLayout) =>
        buildAppPageElements({
          element: createElement("main", null, "main page"),
          makeThenableParams,
          matchedParams: {},
          route: {
            error: null,
            errors: [null],
            layoutTreePositions: [0],
            layouts: [{ default: layout }],
            loading: null,
            notFound: null,
            notFounds: [null],
            routeSegments: ["dashboard"],
            slots: {
              [slotName]: {
                default: null,
                error: null,
                layout: null,
                layoutIndex: 0,
                loading: null,
                name: slotName,
                page: { default: () => createElement("aside", null, `${slotName} content`) },
                routeSegments: [],
              },
            },
            templateTreePositions: [],
            templates: [],
          },
          routePath: "/dashboard",
          rootNotFoundModule: null,
        });
      const uncached = await renderRouteEntry(build(renderLayout), "route:/dashboard");
      const cached = await renderRouteEntry(build(cachedLayout), "route:/dashboard");
      expect(uncached).toContain(`${slotName} content`);
      expect(uncached).toContain("main page");
      expect(cached).toBe(uncached);
      expect(await renderRouteEntry(build(cachedLayout), "route:/dashboard")).toBe(uncached);
    },
  );

  it("selects the nearest positioned loading module with a default export", () => {
    const legacyLoading = { default: () => null };
    const rootLoading = { default: () => null };
    const leafWithoutDefault = { generateMetadata: () => null };

    expect(
      resolveAppPageLoadingModuleAtOrAbove(
        {
          loading: legacyLoading,
          loadings: [rootLoading, leafWithoutDefault],
          loadingTreePositions: [0, 2],
        },
        2,
      ),
    ).toBe(rootLoading);
    expect(
      resolveAppPageLoadingModuleAtOrAbove(
        {
          loading: legacyLoading,
          loadings: [rootLoading],
          loadingTreePositions: [],
        },
        2,
      ),
    ).toBe(legacyLoading);
  });

  it("probes the server components a layout returns", async () => {
    const calls: string[] = [];

    function Child() {
      calls.push("child");
      return null;
    }

    function Layout() {
      calls.push("layout");
      return createElement("section", null, createElement(Child));
    }

    await probeAppPageLayout({
      layoutIndex: 0,
      makeThenableParams,
      matchedParams: {},
      route: {
        layoutTreePositions: [0],
        layouts: [{ default: Layout }],
        routeSegments: ["dashboard"],
      },
    });

    expect(calls).toEqual(["layout", "child"]);
  });

  it("probes layout branches that render only when children are present", async () => {
    const calls: string[] = [];

    function Chrome() {
      calls.push("chrome");
      return null;
    }

    function Layout(props: { children?: ReactNode }) {
      calls.push("layout");
      if (!props.children) return null;
      return createElement("section", null, createElement(Chrome), props.children);
    }

    await probeAppPageLayout({
      layoutIndex: 0,
      makeThenableParams,
      matchedParams: {},
      route: {
        layoutTreePositions: [0],
        layouts: [{ default: Layout }],
        routeSegments: ["dashboard"],
      },
    });

    expect(calls).toEqual(["layout", "chrome"]);
  });

  it("streams generated metadata into the body for streaming-capable requests", async () => {
    // Ported from Next.js: test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
    const html = await buildGeneratedMetadataRouteHtml("HeadlessChrome");
    const head = readDocumentSection(html, "head");
    const body = readDocumentSection(html, "body");

    expect(head).not.toContain("<title>generated page</title>");
    expect(head).not.toContain('rel="canonical"');
    // React renders the body's tags, as Next.js's metadata elements
    // (metadata-elements.tsx:244-252): `rel`, `hrefLang`, then `href`.
    expect(head).not.toMatch(/hreflang="en-US"/i);
    expect(head).not.toContain('name="robots"');
    expect(body).toContain("<title>generated page</title>");
    expect(body).toContain('rel="canonical" href="https://example.com/generated"');
    expect(body).toContain(
      'rel="alternate" hrefLang="en-US" href="https://example.com/en/generated"',
    );
    expect(body).toContain('name="robots" content="noindex, nofollow"');
  });

  it("renders generated metadata in the head for configured html-limited bots", async () => {
    // Ported from Next.js: test/e2e/app-dir/metadata-streaming/metadata-streaming-customized-rule.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-streaming/metadata-streaming-customized-rule.test.ts
    const html = await buildGeneratedMetadataRouteHtml("Minibot", "Minibot");
    const head = readDocumentSection(html, "head");
    const body = readDocumentSection(html, "body");

    expect(head).toContain("<title>generated page</title>");
    expect(head).toContain('rel="canonical" href="https://example.com/generated"');
    expect(body).not.toContain("<title>generated page</title>");
  });

  it("renders the route head as its own entry beside the layout tree", async () => {
    const elements = await buildGeneratedMetadataRouteElements("Minibot", "Minibot");
    const headId = `${APP_ROUTE_HEAD_ID_PREFIX}route:/generated`;
    expect(Object.hasOwn(elements, headId)).toBe(true);

    const html = await renderRouteDocument(elements, "route:/generated");
    expect(readDocumentSection(html, "head")).toContain("<title>generated page</title>");

    // The route entry only names the head, so a client can keep the head it
    // holds while the layout tree beside it changes.
    const { [headId]: _head, ...withoutHead } = elements;
    const htmlWithoutHead = await renderRouteDocument(withoutHead, "route:/generated");
    expect(htmlWithoutHead).not.toContain("<title>generated page</title>");
    expect(htmlWithoutHead).toContain("Page");
  });

  it("streams generated metadata for bots outside the configured html-limited rule", async () => {
    // The custom rule replaces the default bot list, so Twitterbot is streaming-capable here.
    const html = await buildGeneratedMetadataRouteHtml("Twitterbot", "Minibot");
    const head = readDocumentSection(html, "head");
    const body = readDocumentSection(html, "body");

    expect(head).not.toContain("<title>generated page</title>");
    expect(body).toContain("<title>generated page</title>");
  });

  it("renders generated metadata in the head for default html-limited bots", async () => {
    // Ported from Next.js: test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
    const html = await buildGeneratedMetadataRouteHtml("Twitterbot");
    const head = readDocumentSection(html, "head");
    const body = readDocumentSection(html, "body");

    expect(head).toContain("<title>generated page</title>");
    expect(head).toContain('rel="canonical" href="https://example.com/generated"');
    expect(body).not.toContain("<title>generated page</title>");
  });

  it("renders generated metadata in the head when streaming is disabled for prerendering", async () => {
    // Ported from Next.js: test/e2e/app-dir/metadata-streaming-static-generation/metadata-streaming-static-generation.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-streaming-static-generation/metadata-streaming-static-generation.test.ts
    const html = await buildGeneratedMetadataRouteHtml("HeadlessChrome", undefined, false);
    const head = readDocumentSection(html, "head");
    const body = readDocumentSection(html, "body");

    expect(head).toContain("<title>generated page</title>");
    expect(body).not.toContain("<title>generated page</title>");
  });

  it("waits for streamed metadata in the head of a document rendered whole", async () => {
    // Next.js renders a static or ISR page whole before serving it, so React
    // hoists its streamed metadata into <head>.
    const html = await buildGeneratedMetadataRouteHtml("HeadlessChrome", undefined, true, true);
    const head = readDocumentSection(html, "head");
    const body = readDocumentSection(html, "body");

    expect(head).toContain("<title>generated page</title>");
    expect(head).toContain('rel="canonical" href="https://example.com/generated"');
    expect(body).not.toContain("<title>generated page</title>");
  });

  it("rethrows a head-placed streamed metadata error in the outlet, not the shell", async () => {
    const elements = await buildGeneratedMetadataRouteElements("HeadlessChrome", undefined, true, {
      async generateMetadata() {
        notFound();
      },
      placeStreamedMetadataInHead: true,
    });
    const digests: unknown[] = [];

    const html = await renderRouteDocument(elements, "route:/generated", (error) => {
      digests.push((error as { digest?: unknown } | null)?.digest);
    });

    expect(html).toContain('data-layout="root"');
    expect(readDocumentSection(html, "head")).not.toContain("<title>");
    expect(digests).toEqual(["NEXT_HTTP_ERROR_FALLBACK;404"]);
  });

  it("falls back to the default html-limited bot list for an empty config string", async () => {
    // Next.js normalizes a falsy htmlLimitedBots config to the default bot regex.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/streaming-metadata.ts
    const html = await buildGeneratedMetadataRouteHtml("HeadlessChrome", "");
    const head = readDocumentSection(html, "head");
    const body = readDocumentSection(html, "body");

    expect(head).not.toContain("<title>generated page</title>");
    expect(body).toContain("<title>generated page</title>");
  });

  it("resolves child segments from tree positions and preserves route groups", () => {
    expect(
      resolveAppPageChildSegments(["(marketing)", "blog", "[slug]", "[...parts]"], 1, {
        parts: ["a", "b"],
        slug: "post",
      }),
    ).toEqual(["blog", "post", "a/b", "__PAGE__"]);
  });

  it("builds layout entries from tree paths instead of visible URL segments", () => {
    const entries = createAppPageLayoutEntries({
      layouts: [{ default: RootLayout }, { default: GroupLayout }],
      layoutTreePositions: [0, 1],
      notFounds: [null, null],
      routeSegments: ["(marketing)", "blog", "[slug]"],
    });

    expect(entries.map((entry) => entry.id)).toEqual(["layout:/", "layout:/!KG1hcmtldGluZyk"]);
    expect(entries.map((entry) => entry.treePath)).toEqual(["/", "/(marketing)"]);
  });

  it("passes only segment-applicable params to each layout", () => {
    // Ported from Next.js: test/e2e/app-dir/app/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app/index.test.ts
    const paramCalls: AppPageParams[] = [];

    buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        paramCalls.push({ ...params });
        return Promise.resolve(params);
      },
      matchedParams: { category: "books", id: "hello-world" },
      route: {
        error: null,
        errors: [null, null, null],
        layoutTreePositions: [1, 2, 3],
        layouts: [{ default: RootLayout }, { default: GroupLayout }, { default: GroupLayout }],
        loading: null,
        notFound: null,
        notFounds: [null, null, null],
        routeSegments: ["dynamic", "[category]", "[id]"],
        slots: null,
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dynamic/books/hello-world",
      rootNotFoundModule: null,
    });

    expect(paramCalls).toEqual([
      {},
      { category: "books" },
      { category: "books", id: "hello-world" },
    ]);
  });

  it("encodes the active app source page from route segments", () => {
    // Ported from Next.js: test/e2e/app-dir/app/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app/index.test.ts
    // Each folder travels as its segment request key part, as Next.js encodes
    // a segment (segment-value-encoding.ts:13-75): `$d$name` for a dynamic
    // one, `!` + base64url for a name that isn't URL-safe.
    const cases: Array<{
      routePath: string;
      routeSegments: readonly string[];
      sourcePage: string;
      wireSegments: readonly string[];
    }> = [
      {
        routePath: "/dashboard",
        routeSegments: ["dashboard"],
        sourcePage: "/dashboard/page",
        wireSegments: ["dashboard", "page"],
      },
      {
        routePath: "/dynamic/category-1/id-2",
        routeSegments: ["dynamic", "[category]", "[id]"],
        sourcePage: "/dynamic/[category]/[id]/page",
        wireSegments: ["dynamic", "$d$category", "$d$id", "page"],
      },
      {
        routePath: "/dashboard/another",
        routeSegments: ["(newroot)", "dashboard", "another"],
        sourcePage: "/(newroot)/dashboard/another/page",
        wireSegments: ["!KG5ld3Jvb3Qp", "dashboard", "another", "page"],
      },
    ];

    for (const { routePath, routeSegments, sourcePage, wireSegments } of cases) {
      const elements = buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [],
          layoutTreePositions: [],
          layouts: [],
          loading: null,
          notFound: null,
          notFounds: [],
          routeSegments,
          slots: null,
          templateTreePositions: [],
          templates: [],
        },
        routePath,
        rootNotFoundModule: null,
      });

      expect(elements[APP_SOURCE_PAGE_SEGMENTS_KEY]).toEqual(wireSegments);
      expect(AppElementsWire.readMetadata(elements).sourcePage).toBe(sourcePage);
    }
  });

  it("retains each layout's children under the segment rendered below it", () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null, null],
        layoutTreePositions: [0, 1],
        layouts: [{ default: RootLayout }, { default: GroupLayout }],
        loading: null,
        notFound: null,
        notFounds: [null, null],
        routeSegments: ["blog"],
        slots: {},
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/blog",
      rootNotFoundModule: null,
    });

    const route = elements["route:/blog"];
    const childrenBoundaryId = (layoutId: string) => {
      const slot = findSlotById(route, layoutId);
      return findElementByTypeName(slot?.props.children, "BfcacheChildrenBoundary")?.props.id;
    };
    // Next.js keeps the Activity list in the parent's layout router, so the
    // root layout retains the nested layout and the nested layout the page.
    expect(childrenBoundaryId("layout:/")).toBe("layout:/blog");
    expect(childrenBoundaryId("layout:/blog")).toBe("page:/blog");
  });

  it("keeps a retention list at each segment level without a layout under cacheComponents", () => {
    const previousCacheComponents = process.env.__NEXT_CACHE_COMPONENTS;
    process.env.__NEXT_CACHE_COMPONENTS = "true";
    try {
      const elements = buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: { id: "a" },
        route: {
          error: null,
          errors: [null, null],
          layoutTreePositions: [0, 3],
          layouts: [{ default: RootLayout }, { default: GroupLayout }],
          loading: null,
          notFound: null,
          notFounds: [null, null],
          routeSegments: ["(marketing)", "chat", "[id]"],
          slots: {},
          templateTreePositions: [2],
          templates: [{ default: GroupTemplate }],
        },
        routePath: "/chat/a",
        rootNotFoundModule: null,
      });

      const spine = collectBfcacheSpine(elements["route:/chat/a"]);
      // Next.js keeps an Activity list at every segment level, implicit layouts
      // included. Levels above the child element key by the child segment, and
      // each list sits outside the next level's template.
      expect(spine).toEqual([
        "layout:/",
        `list ${segmentKey(["(marketing)"])}`,
        `list ${segmentKey(["(marketing)", "chat"])}`,
        "list layout:/!KG1hcmtldGluZyk/chat/$d$id",
        "template:/!KG1hcmtldGluZyk/chat",
        "layout:/!KG1hcmtldGluZyk/chat/$d$id",
        "list page:/chat/a",
        "page:/chat/a",
      ]);
    } finally {
      if (previousCacheComponents === undefined) {
        delete process.env.__NEXT_CACHE_COMPONENTS;
      } else {
        process.env.__NEXT_CACHE_COMPONENTS = previousCacheComponents;
      }
    }
  });

  it("keeps a sibling intercept's segment levels down to its page element", () => {
    const previousCacheComponents = process.env.__NEXT_CACHE_COMPONENTS;
    process.env.__NEXT_CACHE_COMPONENTS = "true";
    try {
      const photoKeys = ["gallery", JSON.stringify(["(.)", "photo"]), "id|1|d"];
      const elements = buildAppPageElements({
        element: null,
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        renderElementWithMetadataOutlet: () => createElement(PageProbe),
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: ["gallery"],
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/gallery",
        rootNotFoundModule: null,
        semanticPageIdentity: {
          boundSegmentKey: JSON.stringify(["gallery", "photo", "id|1|d"]),
          interceptionGraphId: "interception:/gallery->/gallery/photo/:id",
          sourceBoundSegmentKey: JSON.stringify(["gallery"]),
          sourceRouteGraphId: "route:/gallery",
        },
        siblingInterceptSegmentKeys: photoKeys,
        sourcePageSegments: ["gallery", "(.)photo", "[id]"],
      });

      // The intercepting route's levels follow its own segments, so its
      // "gallery" entry is the one /gallery renders into.
      expect(collectBfcacheSpine(elements["route:/gallery"])).toEqual([
        "layout:/",
        `list ${segmentKey(photoKeys.slice(0, 1))}`,
        `list ${segmentKey(photoKeys.slice(0, 2))}`,
        `list ${segmentKey(photoKeys)}`,
        "list page:/gallery",
        "page:/gallery",
      ]);
    } finally {
      if (previousCacheComponents === undefined) {
        delete process.env.__NEXT_CACHE_COMPONENTS;
      } else {
        process.env.__NEXT_CACHE_COMPONENTS = previousCacheComponents;
      }
    }
  });

  it("keeps segment levels for a page under a layout with named slots", () => {
    const previousCacheComponents = process.env.__NEXT_CACHE_COMPONENTS;
    process.env.__NEXT_CACHE_COMPONENTS = "true";
    try {
      const buildSpine = (childrenSlot: { state: "active" | "default"; synthetic?: boolean }) => {
        const elements = buildAppPageElements({
          element: createElement(PageProbe),
          makeThenableParams(params) {
            return Promise.resolve(params);
          },
          matchedParams: { id: "a" },
          route: {
            childrenSlot: {
              id: "graph-slot:children",
              ownerTreePath: "/panels",
              ...childrenSlot,
            },
            error: null,
            errors: [null, null],
            layoutTreePositions: [0, 1],
            layouts: [{ default: RootLayout }, { default: GroupLayout }],
            loading: null,
            notFound: null,
            notFounds: [null, null],
            routeSegments: ["panels", "[id]", "more"],
            slots: {
              panel: {
                default: { default: SlotPage },
                error: null,
                layout: null,
                layoutIndex: 1,
                loading: null,
                name: "panel",
                page: null,
                routeSegments: null,
              },
            },
            templateTreePositions: [],
            templates: [],
          },
          routePath: "/panels/a/more",
          rootNotFoundModule: null,
        });
        return collectBfcacheSpine(elements["route:/panels/a/more"]);
      };

      // Every page under the panels layout binds its children slot. Like
      // Next.js, the layout still keys its list by [id], so /panels/a and
      // /panels/a/more share an entry.
      const childrenSlotId = AppElementsWire.encodeSlotId("children", "/panels");
      expect(buildSpine({ state: "active" })).toEqual([
        "layout:/",
        "list layout:/panels",
        "layout:/panels",
        `list ${segmentKey(["panels", "id|a|d"])}`,
        `list ${segmentKey(["panels", "id|a|d", "more"])}`,
        `list ${childrenSlotId}`,
        childrenSlotId,
      ]);
      // A slot sub-route's segments name the slot page, not the default or
      // sibling catch-all its children render, so it keeps one list.
      const singleList = [
        "layout:/",
        "list layout:/panels",
        "layout:/panels",
        `list ${childrenSlotId}`,
        childrenSlotId,
      ];
      expect(buildSpine({ state: "default", synthetic: true })).toEqual(singleList);
      expect(buildSpine({ state: "active", synthetic: true })).toEqual(singleList);
    } finally {
      if (previousCacheComponents === undefined) {
        delete process.env.__NEXT_CACHE_COMPONENTS;
      } else {
        process.env.__NEXT_CACHE_COMPONENTS = previousCacheComponents;
      }
    }
  });

  it("keys a loading shell's segment levels like the full render", () => {
    const previousCacheComponents = process.env.__NEXT_CACHE_COMPONENTS;
    process.env.__NEXT_CACHE_COMPONENTS = "true";
    try {
      const build = (renderMode?: typeof APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL) =>
        buildAppPageElements({
          element: createElement(PageProbe),
          makeThenableParams(params) {
            return Promise.resolve(params);
          },
          matchedParams: { id: "a" },
          route: {
            error: null,
            errors: [null, null],
            layoutTreePositions: [0, 2],
            layouts: [{ default: RootLayout }, { default: GroupLayout }],
            loading: null,
            loadings: [{ default: RouteLoadingProbe }],
            loadingTreePositions: [1],
            notFound: null,
            notFounds: [null, null],
            routeSegments: ["chat", "[id]"],
            templateTreePositions: [],
            templates: [],
          },
          routePath: "/chat/a",
          rootNotFoundModule: null,
          renderMode,
        });
      const shell = build(APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL);
      expect(shell[APP_PREFETCH_LOADING_SHELL_MARKER_KEY]).toBe("LoadingBoundary");

      // The shell stops at chat's loading boundary, above the [id] layout, but
      // keys chat's level by that layout so the full render lands in the same
      // entry instead of leaving the shell behind as a hidden one.
      expect(collectBfcacheSpine(shell["route:/chat/a"])).toEqual([
        "layout:/",
        `list ${segmentKey(["chat"])}`,
        "list layout:/chat/$d$id",
      ]);
      expect(collectBfcacheSpine(build()["route:/chat/a"])).toEqual([
        "layout:/",
        `list ${segmentKey(["chat"])}`,
        "list layout:/chat/$d$id",
        "layout:/chat/$d$id",
        "list page:/chat/a",
        "page:/chat/a",
      ]);
    } finally {
      if (previousCacheComponents === undefined) {
        delete process.env.__NEXT_CACHE_COMPONENTS;
      } else {
        process.env.__NEXT_CACHE_COMPONENTS = previousCacheComponents;
      }
    }
  });

  it("builds a flat elements map with route, layout, template, page, and slot entries", async () => {
    lastGroupTemplateProps = null;
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: { slug: "post" },
      route: {
        error: null,
        errors: [null, null],
        layoutTreePositions: [0, 1],
        layouts: [{ default: RootLayout }, { default: GroupLayout }],
        loading: null,
        notFound: null,
        notFounds: [null, null],
        routeSegments: ["(marketing)", "blog", "[slug]"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: { default: SlotLayout },
            layoutIndex: 0,
            loading: null,
            name: "sidebar",
            page: { default: SlotPage },
            routeSegments: ["members"],
          },
        },
        templateTreePositions: [1],
        templates: [{ default: GroupTemplate }],
      },
      routePath: "/blog/post",
      rootNotFoundModule: null,
      slotOverrides: {
        sidebar: {
          pageModule: { default: SlotPage },
          params: { slug: "post" },
          props: { label: "intercepted" },
        },
      },
    });

    expect(elements.__route).toBe("route:/blog/post");
    expect(elements.__srcPage).toEqual(["!KG1hcmtldGluZyk", "blog", "$d$slug", "page"]);
    expect(elements.__layoutIds).toEqual(["layout:/", "layout:/!KG1hcmtldGluZyk"]);
    expect(elements.__rootLayout).toBe("/");
    expect(elements["layout:/"]).toBeDefined();
    expect(elements["layout:/!KG1hcmtldGluZyk"]).toBeDefined();
    expect(elements["template:/!KG1hcmtldGluZyk"]).toBeDefined();
    expect(elements["page:/blog/post"]).toBeDefined();
    expect(elements["slot:sidebar:/"]).toBeDefined();
    expect(elements["route:/blog/post"]).toBeDefined();

    const html = await renderRouteEntry(elements, "route:/blog/post");

    expect(lastGroupTemplateProps).not.toHaveProperty("params");
    expect(html).toContain('data-layout="root"');
    expect(html).toContain('data-layout="group"');
    expect(html).toContain('data-template="group"');
    const groupLayoutPos = html.indexOf('data-layout="group"');
    const groupTemplatePos = html.indexOf('data-template="group"');
    expect(groupLayoutPos).toBeLessThan(groupTemplatePos);
    expect(html).toContain('data-slot-layout="sidebar"');
    expect(html).toContain('data-slot-page="intercepted"');
    expect(html).toContain('data-page-segments=""');
    expect(html).toContain('data-segments="(marketing)|blog|post"');
    expect(html).toContain('data-segments="blog|post"');
  });

  it("keeps default children segments at the parent for synthetic named-slot routes", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        childrenRouteSegments: ["dashboard"],
        childrenSlot: {
          id: "slot:children:/dashboard",
          ownerTreePath: "/dashboard",
          state: "default",
          synthetic: true,
        },
        error: null,
        errors: [null],
        layoutTreePositions: [1],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard", "members"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            name: "sidebar",
            page: { default: SlotPage },
            routeSegments: ["members"],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard/members",
      rootNotFoundModule: null,
    });

    const html = await renderRouteEntry(elements, "route:/dashboard/members");

    // As in Next.js, the default in the page's place is a `__DEFAULT__` segment
    // and the slot's segments start at its `(__SLOT__)` directory segment.
    expect(html).toContain('data-segments="__DEFAULT__"');
    expect(html).toContain('data-sidebar-segments="(__SLOT__)|members"');
  });

  // Probed against Next.js 16.4.6 with webpack and Turbopack: a slot's
  // segments start at its `(__SLOT__)` directory segment, and a slot rendering
  // its default.tsx is one `__DEFAULT__` segment.
  it.each([
    { name: "a slot's root page", rendersPage: true, expected: "(__SLOT__)" },
    { name: "a slot's default", rendersPage: false, expected: "__DEFAULT__" },
  ])("gives the slot segments of $name", async ({ rendersPage, expected }) => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: [],
        slots: {
          sidebar: {
            default: rendersPage ? null : { default: SlotPage },
            page: rendersPage ? { default: SlotPage } : null,
            routeSegments: rendersPage ? [] : null,
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            name: "sidebar",
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/",
      rootNotFoundModule: null,
    });

    const html = await renderRouteEntry(elements, "route:/");

    expect(html).toContain(`data-sidebar-segments="${expected}"`);
  });

  it("omits mounted default-only named-slot state from soft-navigation providers", () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      isRscRequest: true,
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      mountedSlots: new Map([["slot:sidebar:/", null]]),
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard", "settings"],
        slots: {
          sidebar: {
            default: { default: SlotPage },
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            name: "sidebar",
            page: null,
            routeSegments: null,
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard/settings",
      rootNotFoundModule: null,
    });

    const provider = findElementByTypeName(
      elements["route:/dashboard/settings"],
      "LayoutSegmentProvider",
    );

    expect(provider?.props.segmentMap).toEqual({ children: ["dashboard", "settings"] });
    expect(provider?.props.providerId).toBe("layout:/");
  });

  it("omits mounted unmatched named-slot state without default.tsx from providers", () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      isRscRequest: true,
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      mountedSlots: new Map([["slot:sidebar:/", null]]),
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard", "settings"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            name: "sidebar",
            page: null,
            routeSegments: null,
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard/settings",
      rootNotFoundModule: null,
    });

    const provider = findElementByTypeName(
      elements["route:/dashboard/settings"],
      "LayoutSegmentProvider",
    );

    expect(provider?.props.segmentMap).toEqual({ children: ["dashboard", "settings"] });
    expect(provider?.props.providerId).toBe("layout:/");
  });

  it("renders nested active slot layouts inside the slot root layout", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard"],
        slots: {
          sidebar: {
            configLayouts: [{ default: NestedSlotLayout }],
            default: null,
            error: null,
            layout: { default: SlotLayout },
            layoutIndex: 0,
            loading: null,
            name: "sidebar",
            page: { default: SlotPage },
            routeSegments: ["members"],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
    });

    const html = await renderRouteEntry(elements, "route:/dashboard");
    expect(html.indexOf('data-slot-layout="sidebar"')).toBeLessThan(
      html.indexOf('data-slot-layout="nested"'),
    );
    expect(html.indexOf('data-slot-layout="nested"')).toBeLessThan(html.indexOf("data-slot-page"));
  });

  // Ported from Next.js: test/e2e/app-dir/parallel-routes-and-interception
  // ("should match parallel routes"). A layout in a slot's sub-route takes its
  // own slots beside the slot's page.
  it("renders the slots of a layout in a slot's sub-route", async () => {
    function NestedSlotsLayout(props: Record<string, unknown>) {
      return createElement(
        "div",
        { "data-slot-layout": "nested" },
        createElement("section", { "data-nested-slot": "a" }, readChildren(props.a)),
        createElement("section", { "data-nested-slot": "b" }, readChildren(props.b)),
        readChildren(props.children),
      );
    }
    const NestedA = () => createElement("p", null, "nested @a page");
    const NestedB = () => createElement("p", null, "nested @b default");
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard"],
        slots: {
          sidebar: {
            configLayoutPageSlots: ["children"],
            configLayoutSlotModules: [
              null,
              null,
              null,
              null,
              null,
              { default: NestedA },
              null,
              null,
              null,
              null,
              null,
              { default: NestedB },
            ],
            configLayoutSlots: [
              { isDefault: false, layoutIndex: 0, name: "a", segmentCount: 1 },
              { isDefault: true, layoutIndex: 0, name: "b", segmentCount: 1 },
            ],
            configLayoutTreePositions: [1],
            configLayouts: [{ default: NestedSlotsLayout }],
            default: null,
            error: null,
            layout: { default: SlotLayout },
            layoutIndex: 0,
            loading: null,
            name: "sidebar",
            page: { default: SlotPage },
            routeSegments: ["members"],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
    });

    const html = await renderRouteEntry(elements, "route:/dashboard");
    expect(html).toContain('<section data-nested-slot="a"><p>nested @a page</p></section>');
    expect(html).toContain('<section data-nested-slot="b"><p>nested @b default</p></section>');
    expect(html.indexOf('data-slot-layout="nested"')).toBeLessThan(html.indexOf("data-slot-page"));
  });

  // Ported from Next.js: test/e2e/app-dir/parallel-routes-pruned-matchers
  // ("keeps a complete nested parallel route matcher"): @outer/layout gets
  // @outer/@inner/specific beside @outer/specific at /nested-parallel/specific.
  it("renders the slots of a parallel slot's own layout", async () => {
    function OuterLayout(props: Record<string, unknown>) {
      return createElement(
        "div",
        { "data-slot-layout": "outer" },
        readChildren(props.children),
        createElement("section", { "data-nested-slot": "inner" }, readChildren(props.inner)),
      );
    }
    const InnerPage = () => createElement("p", null, "nested inner specific page");
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["specific"],
        // RootLayout renders the `sidebar` slot, so @outer of Next.js's test
        // sits there.
        slots: {
          sidebar: {
            configLayoutPageSlots: [],
            configLayoutSlotModules: [null, null, null, null, null, { default: InnerPage }],
            configLayoutSlots: [
              { isDefault: false, layoutIndex: -1, name: "inner", segmentCount: 1 },
            ],
            configLayoutTreePositions: [],
            configLayouts: [],
            default: null,
            error: null,
            layout: { default: OuterLayout },
            layoutIndex: 0,
            loading: null,
            name: "sidebar",
            page: { default: SlotPage },
            routeSegments: ["specific"],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/specific",
      rootNotFoundModule: null,
    });

    const html = await renderRouteEntry(elements, "route:/specific");
    expect(html).toContain(
      '<section data-nested-slot="inner"><p>nested inner specific page</p></section>',
    );
    expect(html.indexOf('data-slot-layout="outer"')).toBeLessThan(html.indexOf("data-slot-page"));
  });

  // Issue #4810: the RSC payload carries the route's server-component font
  // rules, for the browser to add after a client navigation. The element
  // renders nothing on the server, so the document is unchanged.
  it("carries the route's font rules in the route element", async () => {
    const routeFonts = {
      styles: [".__font_local_abc { font-family: 'fontA', sans-serif; }"],
      preloads: [{ href: "/assets/font-a.woff2", type: "font/woff2" }],
      links: [],
    };
    const buildElements = (fonts: typeof routeFonts | null) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: ["fonts"],
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routeFonts: fonts,
        routePath: "/fonts",
        rootNotFoundModule: null,
      });

    const elements = buildElements(routeFonts);
    expect(findElementByTypeName(elements["route:/fonts"], "RouteFontsInsertion")?.props).toEqual(
      routeFonts,
    );
    expect(await renderRouteEntry(elements, "route:/fonts")).not.toContain("fontA");
    expect(
      findElementByTypeName(buildElements(null)["route:/fonts"], "RouteFontsInsertion"),
    ).toBeNull();
  });

  it("keeps route loading boundaries in the rendered tree", () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: { default: RouteLoadingProbe },
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard"],
        slots: {},
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
    });

    expect(containsElementType(elements["route:/dashboard"], RouteLoadingProbe)).toBe(true);
  });

  it("keeps slot loading boundaries in the rendered tree", () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [],
        layoutTreePositions: [],
        layouts: [],
        loading: null,
        notFound: null,
        notFounds: [],
        routeSegments: ["dashboard"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: -1,
            loading: { default: SlotLoadingProbe },
            name: "sidebar",
            page: { default: SlotPage },
            routeSegments: ["members"],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
    });

    expect(containsElementType(elements["slot:sidebar:/"], SlotLoadingProbe)).toBe(true);
  });

  it("applies an owning segment loading boundary to named parallel slots", () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [],
        layoutTreePositions: [],
        layouts: [],
        loading: null,
        loadings: [{ default: RouteLoadingProbe }],
        loadingTreePositions: [0],
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: -1,
            loading: null,
            name: "sidebar",
            ownerTreePosition: 0,
            page: { default: SlotPage },
            routeSegments: [],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
    });

    expect(
      containsElementType(
        elements[AppElementsWire.encodeSlotId("sidebar", "/")],
        RouteLoadingProbe,
      ),
    ).toBe(true);
  });

  it("wraps a named slot in its owning segment's error boundary", () => {
    // Next.js passes a segment's error.tsx to the LayoutRouter of each of its
    // parallel routes, not only `children` (create-component-tree.tsx).
    function OwnerError() {
      return createElement("p", null, "owner error");
    }
    function AboveOwnerError() {
      return createElement("p", null, "above owner error");
    }
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [{ default: AboveOwnerError }, { default: OwnerError }],
        errorTreePositions: [0, 1],
        layoutTreePositions: [],
        layouts: [],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: -1,
            loading: null,
            name: "sidebar",
            ownerTreePosition: 1,
            page: { default: SlotPage },
            routeSegments: [],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
    });

    // Next.js's loader puts a virtual `(__SLOT__)` segment above the slot's
    // own segments, and the owner's boundary sits in its entry, outside the
    // slot's entry lists.
    const spine: string[] = [];
    findElement(elements[AppElementsWire.encodeSlotId("sidebar", "/")], (element) => {
      const typeName = getElementTypeName(element.type);
      if (typeName === "ErrorBoundary") {
        spine.push(getElementTypeName(element.props.fallback));
      } else if (typeName === "BfcacheSegmentBoundary") {
        spine.push("entry");
      }
      return false;
    });
    expect(spine).toEqual(["OwnerError", "entry"]);
  });

  it("renders no access fallbacks under a layout without a children slot", () => {
    // With experimental.explicitParallelRouteChildren, Next.js leaves
    // `children` out of a named-only layout's loader tree, and a segment's
    // not-found, forbidden and unauthorized files go to its `children` alone
    // (create-component-tree.tsx), so none of them renders.
    function RootNotFound() {
      return createElement("p", null, "root not found");
    }
    function RootForbidden() {
      return createElement("p", null, "root forbidden");
    }
    const buildFallbackIds = (omitted: boolean) =>
      Object.keys(
        buildAppPageElements({
          element: null,
          makeThenableParams(params) {
            return Promise.resolve(params);
          },
          matchedParams: { case: "missing" },
          route: {
            childrenSlot: {
              id: "graph-slot:children",
              ownerTreePath: "/",
              state: "unmatched",
              synthetic: true,
              ...(omitted ? { omitted: true } : {}),
            },
            error: null,
            errors: [null],
            layoutTreePositions: [0],
            layouts: [{ default: RootLayout }],
            loading: null,
            notFound: null,
            notFounds: [null],
            routeSegments: ["[case]"],
            slots: {
              slot: {
                default: null,
                error: null,
                layout: null,
                layoutIndex: 0,
                loading: null,
                name: "slot",
                ownerTreePosition: 0,
                page: { default: SlotPage },
                routeSegments: ["[case]"],
              },
            },
            templateTreePositions: [],
            templates: [],
          },
          routePath: "/[case]",
          rootForbiddenModule: { default: RootForbidden },
          rootNotFoundModule: { default: RootNotFound },
        }),
      ).filter((id) => id.startsWith("__vinext_route_fallback:"));

    expect(buildFallbackIds(false)).not.toEqual([]);
    expect(buildFallbackIds(true)).toEqual([]);
  });

  it("gives a layout without a children slot no children prop", async () => {
    // Next.js builds a layout's props from the parallel route keys left in
    // its loader tree, and explicitParallelRouteChildren leaves `children`
    // out (create-component-tree.tsx).
    function ChildrenProbeLayout(props: Record<string, unknown>) {
      // getSelectedLayoutSegmentPath finds no `children` branch either.
      const childrenSegments = useSelectedLayoutSegments();
      return createElement(
        "div",
        {
          "data-children-segments": childrenSegments.join("/"),
          "data-has-children": String("children" in props),
        },
        readNode(props.slot),
      );
    }
    const renderOwner = (omitted: boolean) =>
      renderRouteDocument(
        buildAppPageElements({
          element: null,
          makeThenableParams(params) {
            return Promise.resolve(params);
          },
          matchedParams: {},
          route: {
            childrenSlot: {
              id: "graph-slot:children",
              ownerTreePath: "/",
              state: "unmatched",
              synthetic: true,
              ...(omitted ? { omitted: true } : {}),
            },
            error: null,
            errors: [null],
            layoutTreePositions: [0],
            layouts: [{ default: ChildrenProbeLayout }],
            loading: null,
            notFound: null,
            notFounds: [null],
            routeSegments: ["panel"],
            slots: {
              slot: {
                default: null,
                error: null,
                layout: null,
                layoutIndex: 0,
                loading: null,
                name: "slot",
                ownerTreePosition: 0,
                page: { default: SlotPage },
                routeSegments: ["panel"],
              },
            },
            templateTreePositions: [],
            templates: [],
          },
          routePath: "/panel",
        }),
        "route:/panel",
      );

    const withChildren = await renderOwner(false);
    expect(withChildren).toContain('data-has-children="true"');
    expect(withChildren).toContain('data-children-segments="panel"');
    const withoutChildren = await renderOwner(true);
    expect(withoutChildren).toContain('data-has-children="false"');
    expect(withoutChildren).toContain('data-children-segments=""');
  });

  it("gives the metadata outlet to a slot below a held layout without a children slot", () => {
    // Next.js hands MetadataOutlet to `children` alone, but a navigation
    // renders from below the layouts it shares, giving each changed slot the
    // outlet (walk-tree-with-flight-router-state.tsx). So a layout without
    // `children` loses metadata errors on a full render only.
    const buildNamedOnly = (
      omitted: boolean,
      mountedLayouts: ReadonlySet<string> | null = null,
      { isUncacheableRender = true, usesFullTreeForNavigation = false } = {},
    ) =>
      buildAppPageElements({
        element: null,
        isRscRequest: true,
        isUncacheableRender,
        usesFullTreeForNavigation,
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: { case: "metadata-error" },
        mountedLayouts,
        resolveHead: createResolvedHead,
        route: {
          childrenSlot: {
            id: "graph-slot:children",
            ownerTreePath: "/",
            state: "unmatched",
            synthetic: true,
            ...(omitted ? { omitted: true } : {}),
          },
          error: null,
          errors: [null],
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: ["[case]"],
          slots: {
            slot: {
              default: null,
              error: null,
              layout: null,
              layoutIndex: 0,
              loading: null,
              name: "slot",
              ownerTreePosition: 0,
              page: { default: SlotPage },
              routeSegments: ["[case]"],
            },
          },
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/metadata-error",
        rootNotFoundModule: null,
      });
    const outletId = "__vinext_streaming_metadata_outlet:route:/metadata-error";
    const slotId = AppElementsWire.encodeSlotId("slot", "/");
    const heldRoot = new Set(["layout:/"]);

    expect(findSlotById(buildNamedOnly(true, heldRoot)[slotId], outletId)).not.toBeNull();
    // A full render, or a layout with `children`, keeps the outlet off the slot.
    expect(findSlotById(buildNamedOnly(true)[slotId], outletId)).toBeNull();
    expect(findSlotById(buildNamedOnly(false, heldRoot)[slotId], outletId)).toBeNull();
    // Cache Components dev renders a navigation's whole tree in Next.js
    // (explicit-parallel-route-children-known-limitations' usesFullTreeForNavigation).
    expect(
      findSlotById(
        buildNamedOnly(true, heldRoot, { usesFullTreeForNavigation: true })[slotId],
        outletId,
      ),
    ).toBeNull();

    // A render that may be stored renders from below the held layouts too, so
    // the payload with the slot's outlet is partial: never stored, and never
    // replayed to a client that doesn't hold them.
    const storable = buildNamedOnly(true, heldRoot, { isUncacheableRender: false });
    expect(findSlotById(storable[slotId], outletId)).not.toBeNull();
    expect(AppElementsWire.readMetadata(storable).skippedLayoutIds).toEqual(["layout:/"]);
    expect(storable["layout:/"]).toBeUndefined();
    // A layout with `children` keeps a storable render whole.
    const whole = buildNamedOnly(false, heldRoot, { isUncacheableRender: false });
    expect(Object.hasOwn(whole, AppElementsWire.keys.skippedLayoutIds)).toBe(false);
  });

  it("applies the nearest loading boundary above a named-slot owner", () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [],
        layoutTreePositions: [],
        layouts: [],
        loading: null,
        loadings: [{ default: RouteLoadingProbe }],
        loadingTreePositions: [0],
        notFound: null,
        notFounds: [],
        routeSegments: ["dashboard", "members"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: -1,
            loading: null,
            name: "sidebar",
            ownerTreePosition: 1,
            page: { default: SlotPage },
            routeSegments: [],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard/members",
      rootNotFoundModule: null,
    });

    expect(
      containsElementType(
        elements[AppElementsWire.encodeSlotId("sidebar", "/")],
        RouteLoadingProbe,
      ),
    ).toBe(true);
  });

  // Next.js 16.4.6 (webpack and Turbopack): a layout inside a slot sees only
  // the segments below it, so @sidebar/(a)/layout.tsx sees [] beside its page.
  it("gives a layout inside a slot only the segments below it", async () => {
    const segmentsLayout =
      (name: string) =>
      (props: Record<string, unknown>): ReactNode =>
        createElement(
          "div",
          { [`data-${name}`]: useSelectedLayoutSegments().join("|") },
          readChildren(props.children),
        );
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: [],
        slots: {
          sidebar: {
            configLayouts: [{ default: segmentsLayout("group-layout") }],
            configLayoutTreePositions: [1],
            default: null,
            error: null,
            layout: { default: segmentsLayout("slot-layout") },
            layoutIndex: 0,
            loading: null,
            name: "sidebar",
            page: { default: SlotPage },
            routeSegments: ["(a)", "sub"],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/",
      rootNotFoundModule: null,
    });

    const html = await renderRouteEntry(elements, "route:/");
    expect(html).toContain('data-sidebar-segments="(__SLOT__)|(a)|sub"');
    expect(html).toContain('data-slot-layout="(a)|sub"');
    expect(html).toContain('data-group-layout="sub"');
  });

  it("positions nested named-slot loading boundaries inside co-located layouts", () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [],
        layoutTreePositions: [],
        layouts: [],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard"],
        slots: {
          sidebar: {
            configLayouts: [{ default: NestedSlotLayout }],
            configLayoutTreePositions: [1],
            default: null,
            error: null,
            layout: null,
            layoutIndex: -1,
            loading: null,
            loadings: [{ default: SlotLoadingProbe }],
            loadingTreePositions: [1],
            name: "sidebar",
            page: { default: SlotPage },
            routeSegments: ["members"],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
    });

    const slotEntry = elements[AppElementsWire.encodeSlotId("sidebar", "/")];
    const nestedLayout = findElementByTypeName(slotEntry, "NestedSlotLayout");
    expect(nestedLayout).not.toBeNull();
    expect(
      findSuspenseWithFallback(nestedLayout?.props.children, "SlotLoadingProbe"),
    ).not.toBeNull();
    expect(
      containsElementType(
        findSuspenseWithFallback(nestedLayout?.props.children, "SlotLoadingProbe")?.props.children,
        NestedSlotLayout,
      ),
    ).toBe(false);
  });

  it("serializes route loading UI instead of page content for loading-shell prefetches", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: { default: RouteLoadingProbe },
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard"],
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
      renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
      // A render that can never be stored still renders its loading shell.
      isUncacheableRender: true,
    });

    expect(elements["page:/dashboard"]).toBeNull();
    expect(elements[APP_PREFETCH_LOADING_SHELL_MARKER_KEY]).toBe("LoadingBoundary");
    // A leaf loading's position equals the route's segment count.
    expect(elements[APP_PREFETCH_LOADING_SHELL_TREE_POSITION_KEY]).toBe(1);
    // The shell stops at the route's own loading.tsx, so it renders the route's
    // boundaries and the commit suspends inside them.
    const html = await renderOptimisticRouteEntry(elements, "route:/dashboard", "page:/dashboard");

    expect(html).toContain("Route loading");
    expect(html).not.toContain("Page");
  });

  it("serializes the nearest ancestor loading UI for loading-shell prefetches", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        loadings: [{ default: RouteLoadingProbe }],
        loadingTreePositions: [0],
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard", "slow"],
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard/slow",
      rootNotFoundModule: null,
      renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
    });

    expect(elements[APP_PREFETCH_LOADING_SHELL_MARKER_KEY]).toBe("LoadingBoundary");
    expect(elements[APP_PREFETCH_LOADING_SHELL_TREE_POSITION_KEY]).toBe(0);
    // It stops above the route's own boundaries, so carries no route state.
    expect(elements[APP_PREFETCH_LOADING_SHELL_ROUTE_STATE_KEY]).toBeUndefined();
    const html = await renderRouteEntry(elements, "route:/dashboard/slow");
    expect(html).toContain("Route loading");
    expect(html).not.toContain("Page");
  });

  // The client compares the boundary's key at this position to tell whether the
  // shell's loading boundary is already mounted (app-optimistic-routing.ts).
  it("marks a leaf loading-shell boundary at its loading entry's tree position", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: { default: RouteLoadingProbe },
        loadings: [{ default: RouteLoadingProbe }],
        loadingTreePositions: [2],
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard", "slow"],
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard/slow",
      rootNotFoundModule: null,
      renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
    });

    expect(elements[APP_PREFETCH_LOADING_SHELL_TREE_POSITION_KEY]).toBe(2);
    const html = await renderOptimisticRouteEntry(
      elements,
      "route:/dashboard/slow",
      "page:/dashboard/slow",
    );
    expect(html).toContain("Route loading");
    expect(html).not.toContain("Page");
  });

  it("stops loading-shell prefetches at the first ancestor boundary", async () => {
    function ParentLoading(): ReactNode {
      return createElement("p", null, "Parent loading");
    }
    function LeafLoading(): ReactNode {
      return createElement("p", null, "Leaf loading");
    }
    function DescendantLayout(props: Record<string, unknown>): ReactNode {
      return createElement("section", { "data-descendant": "true" }, readChildren(props.children));
    }

    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null, null],
        layoutTreePositions: [0, 2],
        layouts: [{ default: RootLayout }, { default: DescendantLayout }],
        loading: { default: LeafLoading },
        loadings: [{ default: ParentLoading }, { default: LeafLoading }],
        loadingTreePositions: [1, 2],
        notFound: null,
        notFounds: [null, null],
        routeSegments: ["parent", "slow"],
        slots: {},
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/parent/slow",
      rootNotFoundModule: null,
      renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
    });

    expect(elements["layout:/parent/slow"]).toBeUndefined();
    expect(elements[APP_PREFETCH_LOADING_SHELL_TREE_POSITION_KEY]).toBe(1);
    const html = await renderRouteEntry(elements, "route:/parent/slow");
    expect(html).toContain("Parent loading");
    expect(html).not.toContain("Leaf loading");
    expect(html).not.toContain('data-descendant="true"');
  });

  it("skips an already-shared root loading boundary for loading-shell prefetches", async () => {
    function RootLoading(): ReactNode {
      return createElement("p", null, "Root loading");
    }
    function NestedLoading(): ReactNode {
      return createElement("p", null, "Nested loading");
    }

    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: { default: NestedLoading },
        loadings: [{ default: RootLoading }, { default: NestedLoading }],
        loadingTreePositions: [0, 2],
        notFound: null,
        notFounds: [null],
        routeSegments: ["prefetch-auto", "slug"],
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/prefetch-auto/slug",
      rootNotFoundModule: null,
      renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
    });

    const html = await renderOptimisticRouteEntry(
      elements,
      "route:/prefetch-auto/slug",
      "page:/prefetch-auto/slug",
    );
    expect(html).toContain("Nested loading");
    expect(html).not.toContain("Root loading");
  });

  // Ported from cloudflare/vinext#4138, #4204 and #4205 (@james-elicx). In
  // Next.js 16.4.6 the shell's fallback and the page share one LoadingBoundary
  // (packages/next/src/client/components/layout-router.tsx), so the full
  // payload reconciles with the fallback the optimistic shell committed.
  it("renders a route loading shell's boundaries where the full render renders them", () => {
    // Regression test for cloudflare/vinext#4075: the full payload must
    // reconcile with the boundaries the optimistic shell committed, or React
    // replaces the shell's fallback with a newly mounted one.
    function RootLoading(): ReactNode {
      return createElement("p", null, "Root loading");
    }
    const build = (
      renderMode: typeof APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL | undefined,
      pageRenderDependency: ReturnType<typeof createAppPageRenderDependency> | null,
    ) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: { slug: "hello" },
        pageRenderDependency,
        renderMode,
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: { default: RouteLoadingProbe },
          loadings: [{ default: RootLoading }, { default: RouteLoadingProbe }],
          loadingTreePositions: [0, 2],
          notFound: null,
          notFounds: [null],
          routeSegments: ["blog", "[slug]"],
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/blog/hello",
        rootNotFoundModule: null,
      });

    const shell = build(
      APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
      createAppPageRenderDependency(),
    );
    const full = build(undefined, createAppPageRenderDependency());
    // Without a page dependency the full route entry is not behind a barrier,
    // so its element tree is inspectable. The dependency does not change it.
    const fullRoute = build(undefined, null)["route:/blog/hello"];

    const shellPath = findSlotPath(shell["route:/blog/hello"], "page:/blog/hello");
    expect(shellPath).not.toBeNull();
    expect(shellPath).toEqual(findSlotPath(fullRoute, "page:/blog/hello"));
    expect(shellPath?.join(" ")).toContain("AppRouterScrollTarget");

    const shellPage = foldSegmentKeyBoundary(shell["page:/blog/hello"]);
    const fullPage = foldSegmentKeyBoundary(full["page:/blog/hello"]);
    if (!isValidElement<InspectableElementProps>(shellPage)) {
      throw new Error("Expected the shell to carry the page loading boundary");
    }
    if (!isValidElement<InspectableElementProps>(fullPage)) {
      throw new Error("Expected the full render to wrap the page in its loading boundary");
    }
    expect(shellPage.type).toBe(fullPage.type);
    expect(shellPage.key).toBe(fullPage.key);
    expect(findSuspenseWithFallback(shellPage, "RouteLoadingProbe")).toBe(shellPage);
    expect(shellPage.props.children).toBeNull();
    expect(containsElementType(shellPage, PageProbe)).toBe(false);

    // The browser computes a target's route state key from its URL, which
    // matches the server's. A template committed for another route state is
    // keyed for the target in the route's own boundaries and keeps the shared
    // ancestor's.
    const routeStateKey = resolveAppPagePatternStateKey(["blog", ":slug"], { slug: "hello" });
    expect(shellPage.key).toBe(routeStateKey);
    expect(shell[APP_PREFETCH_LOADING_SHELL_ROUTE_STATE_KEY]).toBe(routeStateKey);
    const template = createShellTemplate(shell, {
      pageElementIds: ["page:/blog/hello"],
      params: { slug: "hello" },
      routeId: "route:/blog/:slug",
    });
    const kept = createOptimisticRouteElements(template)!;
    expect(findSlotPath(kept["route:/blog/hello"], "page:/blog/hello")).toEqual(shellPath);
    const otherRouteStateKey = resolveAppPagePatternStateKey(["blog", ":slug"], { slug: "other" });
    const rekeyed = createOptimisticRouteElements(template, { slug: "other" }, otherRouteStateKey)!;
    const routeBoundary = `Symbol(react.suspense)#${routeStateKey}`;
    expect(shellPath).toContain(routeBoundary);
    // The root loading.tsx's boundary is keyed by its child segment, as
    // Next.js keys it inside the child's TemplateContext.Provider
    // (layout-router.tsx, createRouterCacheKey), with vinext's template state
    // key for that segment (resolveAppPageTemplateStateKey).
    expect(shellPath).toContain('Symbol(react.suspense)#["blog"]');
    expect(findSlotPath(rekeyed["route:/blog/hello"], "page:/blog/hello")).toEqual(
      shellPath?.map((entry) =>
        entry === routeBoundary ? `Symbol(react.suspense)#${otherRouteStateKey}` : entry,
      ),
    );
    const rekeyedPage = foldSegmentKeyBoundary(rekeyed["page:/blog/hello"]);
    expect(isValidElement(rekeyedPage) && rekeyedPage.key).toBe(otherRouteStateKey);

    // Without a render dependency (client and class pages) neither render
    // gives the page entry a boundary of its own, and the shell mirrors the
    // route entry's.
    const clientShell = build(APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL, null);
    expect(clientShell["page:/blog/hello"]).toBeNull();
    const clientShellPath = findSlotPath(clientShell["route:/blog/hello"], "page:/blog/hello");
    expect(clientShellPath).toEqual(findSlotPath(fullRoute, "page:/blog/hello"));
    expect(clientShell[APP_PREFETCH_LOADING_SHELL_ROUTE_STATE_KEY]).toBe(routeStateKey);
    const clientRekeyed = createOptimisticRouteElements(
      { ...template, elements: clientShell },
      { slug: "other" },
      otherRouteStateKey,
    )!;
    expect(findSlotPath(clientRekeyed["route:/blog/hello"], "page:/blog/hello")).toEqual(
      clientShellPath?.map((entry) =>
        entry === routeBoundary ? `Symbol(react.suspense)#${otherRouteStateKey}` : entry,
      ),
    );
  });

  it("renders the route's loading boundary around a slot where the full render does", async () => {
    // app/blog/[slug]/{layout,loading,page}.tsx and @sidebar/page.tsx: the
    // route's own loading.tsx wraps the slot of the layout at its segment too.
    // Both renders wait for the layouts above, behind a barrier the browser
    // receives resolved, so a separate wiring instance passes it through.
    vi.doMock("../packages/vinext/src/server/app-render-dependency.js", async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      renderAfterAppDependencies: (children: ReactNode) => children,
    }));
    try {
      const wiringSpecifier = "../packages/vinext/src/server/app-page-route-wiring.js?slot";
      const {
        buildAppPageElements: buildElements,
      }: typeof import("../packages/vinext/src/server/app-page-route-wiring.js") = await import(
        /* @vite-ignore */ wiringSpecifier
      );
      const build = (renderMode: typeof APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL | undefined) =>
        buildElements({
          element: createElement(PageProbe),
          makeThenableParams(params) {
            return Promise.resolve(params);
          },
          matchedParams: { slug: "hello" },
          renderMode,
          route: {
            error: null,
            errors: [null, null],
            layoutTreePositions: [0, 2],
            layouts: [{ default: RootLayout }, { default: RootLayout }],
            loading: { default: RouteLoadingProbe },
            loadings: [{ default: RouteLoadingProbe }],
            loadingTreePositions: [2],
            notFound: null,
            notFounds: [null, null],
            routeSegments: ["blog", "[slug]"],
            slots: {
              sidebar: {
                default: null,
                error: null,
                layout: null,
                layoutIndex: 1,
                loading: null,
                name: "sidebar",
                ownerTreePosition: 2,
                page: { default: SlotPage },
                routeSegments: [],
              },
            },
            templateTreePositions: [],
            templates: [],
          },
          routePath: "/blog/hello",
          rootNotFoundModule: null,
        });

      const shell = build(APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL);
      const full = build(undefined);
      const slotId = AppElementsWire.encodeSlotId("sidebar", "/blog/[slug]");
      const shellSlot = foldSegmentKeyBoundary(shell[slotId]);
      const fullSlot = foldSegmentKeyBoundary(full[slotId]);
      if (!isValidElement<InspectableElementProps>(shellSlot)) {
        throw new Error("Expected the shell to carry the slot's loading boundary");
      }
      if (!isValidElement<InspectableElementProps>(fullSlot)) {
        throw new Error("Expected the full render to wrap the slot in its loading boundary");
      }
      expect(shellSlot.type).toBe(Suspense);
      expect(shellSlot.type).toBe(fullSlot.type);
      expect(shellSlot.key).toBe(fullSlot.key);
      expect(findSuspenseWithFallback(shellSlot, "RouteLoadingProbe")).toBe(shellSlot);
      expect(findSuspenseWithFallback(fullSlot, "RouteLoadingProbe")).toBe(fullSlot);
      expect(shellSlot.props.children).toBeNull();
      expect(containsElementType(fullSlot, SlotPage)).toBe(true);
      // The shell names the slot entries it renders the boundary in.
      expect(shell[APP_PREFETCH_LOADING_SHELL_SLOT_IDS_KEY]).toEqual([slotId]);
      expect(full[APP_PREFETCH_LOADING_SHELL_SLOT_IDS_KEY]).toBeUndefined();

      // The optimistic commit suspends inside it, so the full render's slot
      // reuses the fallback it mounted.
      const shellSlotEntry = shell[slotId];
      if (!isValidElement(shellSlotEntry)) {
        throw new Error("Expected the shell's slot entry to be an element");
      }
      const committed = createOptimisticRouteElements(
        createShellTemplate(
          // As Flight decodes it: the barrier, a keyless server component, puts
          // its keyed result in an array.
          { ...shell, [slotId]: [shellSlotEntry] },
          {
            pageElementIds: ["page:/blog/hello"],
            params: { slug: "hello" },
            routeId: "route:/blog/:slug",
          },
        ),
      )!;
      const committedEntry = committed[slotId];
      if (!Array.isArray(committedEntry) || committedEntry.length !== 1) {
        throw new Error("Expected the committed slot entry in an array");
      }
      const committedSlot: unknown = foldSegmentKeyBoundary(committedEntry[0]);
      if (!isValidElement<InspectableElementProps>(committedSlot)) {
        throw new Error("Expected the committed slot boundary");
      }
      expect(committedSlot.key).toBe(fullSlot.key);
      expect(findSuspenseWithFallback(committedSlot, "RouteLoadingProbe")).toBe(committedSlot);
      const suspender = committedSlot.props.children;
      expect(isValidElement(suspender) && getElementTypeName(suspender.type)).toBe(
        "OptimisticRouteSegment",
      );
    } finally {
      vi.doUnmock("../packages/vinext/src/server/app-render-dependency.js");
    }
  });

  it("keys a shell committed for another URL as the target's full render", async () => {
    // app/loading.tsx, app/error.tsx, app/not-found.tsx and
    // app/[id]/loading.tsx: the root loading, error and not-found boundaries
    // are keyed by the [id] segment alone, the route's by its state. The
    // browser receives entries as Flight renders them, so a separate wiring
    // instance passes the dependency barriers through.
    vi.doMock("../packages/vinext/src/server/app-render-dependency.js", async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      renderAfterAppDependencies: (children: ReactNode) => children,
      renderAppComponentWithDependencyBarrier: (
        component: ComponentType<Record<string, unknown>>,
        props: Record<string, unknown>,
      ) => createElement(component, props),
    }));
    try {
      const wiringSpecifier = "../packages/vinext/src/server/app-page-route-wiring.js?rebind";
      const {
        buildAppPageElements: buildElements,
      }: typeof import("../packages/vinext/src/server/app-page-route-wiring.js") = await import(
        /* @vite-ignore */ wiringSpecifier
      );
      const RootLoading = () => createElement("p", null, "Root loading");
      const IdLayout = (props: Record<string, unknown>): ReactNode =>
        createElement("section", null, readChildren(props.children));
      const rootError = { default: () => createElement("p", null, "Error") };
      const rootNotFound = { default: () => createElement("p", null, "Not found") };
      const build = (
        id: string,
        options: {
          idLayout?: boolean;
          renderMode?: typeof APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL;
        },
      ) =>
        buildElements({
          element: createElement(PageProbe),
          makeThenableParams(params) {
            // As Flight decodes a fulfilled promise.
            return Object.assign(Promise.resolve(params), { status: "fulfilled", value: params });
          },
          matchedParams: { id },
          pageRenderDependency: createAppPageRenderDependency(),
          route: {
            error: rootError,
            errors: options.idLayout ? [rootError, null] : [rootError],
            layoutTreePositions: options.idLayout ? [0, 1] : [0],
            layouts: options.idLayout
              ? [{ default: RootLayout }, { default: IdLayout }]
              : [{ default: RootLayout }],
            loading: { default: RouteLoadingProbe },
            loadings: [{ default: RootLoading }, { default: RouteLoadingProbe }],
            loadingTreePositions: [0, 1],
            notFound: rootNotFound,
            notFounds: options.idLayout ? [rootNotFound, null] : [rootNotFound],
            routeSegments: ["[id]"],
            templateTreePositions: [],
            templates: [],
          },
          routePath: `/${id}`,
          rootNotFoundModule: null,
          ...(options.renderMode ? { renderMode: options.renderMode } : {}),
        });

      const routeStateKey = (id: string) => resolveAppPagePatternStateKey([":id"], { id });
      const learn = (idLayout: boolean): OptimisticRouteTemplate =>
        createShellTemplate(
          build("2", { idLayout, renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL }),
          { pageElementIds: ["page:/2"], params: { id: "2" }, routeId: "route:/:id" },
        );
      const optimistic = createOptimisticRouteElements(
        learn(false),
        { id: "3" },
        routeStateKey("3"),
      )!;
      const full = build("3", {});

      const routeKeys = collectElementKeys(full["route:/3"]);
      // The root loading.tsx's boundary is keyed by its child segment (the
      // template state key of `[id]`: resolveAppPageTemplateStateKey), as
      // Next.js keys it inside that child's TemplateContext.Provider.
      const idSegmentKey = JSON.stringify([JSON.parse(routeStateKey("3"))[0]]);
      expect(routeKeys).toContain(`Symbol(react.suspense)#${idSegmentKey}`);
      expect(collectElementKeys(optimistic["route:/2"])).toEqual(routeKeys);
      expect(findSlotPath(optimistic["route:/2"], "page:/2")).toEqual(
        findSlotPath(full["route:/3"], "page:/3"),
      );
      // A boundary showing /2's fallback must reset when the shell commits.
      const resetKeys = collectResetKeys(full["route:/3"]);
      expect(resetKeys).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^ErrorBoundary#.*id\|3\|d/),
          expect.stringMatching(/^NotFoundBoundary#.*id\|3\|d/),
        ]),
      );
      expect(collectResetKeys(optimistic["route:/2"])).toEqual(resetKeys);

      // app/[id]/layout.tsx is rendered with /2's params, so a shell learned
      // from /2 is not committed for /3.
      expect(
        createOptimisticRouteElements(learn(true), { id: "3" }, routeStateKey("3")),
      ).toBeNull();
    } finally {
      vi.doUnmock("../packages/vinext/src/server/app-render-dependency.js");
    }
  });

  it("reaches every loading-shell component in the full render", async () => {
    // Flight serializes every prop, so it renders each element below, Suspense
    // fallbacks included. A separate wiring instance passes the dependency
    // barriers through, so the walk sees the elements they wrap.
    vi.doMock("../packages/vinext/src/server/app-render-dependency.js", async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      renderAfterAppDependencies: (children: ReactNode) => children,
      renderAppComponentWithDependencyBarrier: (
        component: ComponentType<Record<string, unknown>>,
        props: Record<string, unknown>,
      ) => createElement(component, props),
    }));
    try {
      const wiringSpecifier = "../packages/vinext/src/server/app-page-route-wiring.js?walk";
      const {
        buildAppPageElements: buildElements,
      }: typeof import("../packages/vinext/src/server/app-page-route-wiring.js") = await import(
        /* @vite-ignore */ wiringSpecifier
      );
      const RootLoading = () => createElement("p", null, "Root loading");
      const SectionLoading = () => createElement("p", null, "Section loading");
      const LeafLoading = () => createElement("p", null, "Leaf loading");
      const SidebarLoading = () => createElement("p", null, "Sidebar loading");
      const SectionLayout = (props: Record<string, unknown>): ReactNode =>
        createElement("section", null, readChildren(props.children));
      const userComponents = [
        RootLayout,
        SectionLayout,
        RootLoading,
        SectionLoading,
        LeafLoading,
        SidebarLoading,
      ];
      const reached = (renderMode?: typeof APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL) => {
        const elements = buildElements({
          element: createElement(PageProbe),
          makeThenableParams(params) {
            return Promise.resolve(params);
          },
          matchedParams: {},
          route: {
            error: null,
            errors: [null, null],
            layoutTreePositions: [0, 1],
            layouts: [{ default: RootLayout }, { default: SectionLayout }],
            loading: { default: LeafLoading },
            loadings: [
              { default: RootLoading },
              { default: SectionLoading },
              { default: LeafLoading },
            ],
            loadingTreePositions: [0, 1, 2],
            notFound: null,
            notFounds: [null, null],
            routeSegments: ["dashboard", "settings"],
            slots: {
              sidebar: {
                default: null,
                error: null,
                layout: null,
                layoutIndex: 0,
                loading: null,
                loadings: [{ default: SidebarLoading }],
                loadingTreePositions: [0],
                name: "sidebar",
                ownerTreePosition: 0,
                page: { default: SlotPage },
                routeSegments: [],
              },
            },
            templateTreePositions: [],
            templates: [],
          },
          routePath: "/dashboard/settings",
          rootNotFoundModule: null,
          ...(renderMode ? { renderMode } : {}),
        });
        const types = new Set<unknown>();
        const walk = (node: unknown): void => {
          if (Array.isArray(node)) {
            node.forEach(walk);
          } else if (isValidElement<Record<string, unknown>>(node)) {
            types.add(node.type);
            Object.values(node.props).forEach(walk);
          }
        };
        Object.values(elements).forEach(walk);
        return userComponents.filter((component) => types.has(component));
      };

      const shell = reached(APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL);
      expect(shell).toEqual([
        RootLayout,
        SectionLayout,
        RootLoading,
        SectionLoading,
        SidebarLoading,
      ]);
      // A loading boundary's dynamic API therefore makes the full render
      // dynamic too, as in Next.js, where loading.js is part of the segment's
      // server render.
      expect(reached()).toEqual(expect.arrayContaining(shell));
    } finally {
      vi.doUnmock("../packages/vinext/src/server/app-render-dependency.js");
    }
  });

  it("renders a server loading component in Flight when the page never suspends", async () => {
    const script = String.raw`
      import React from "react";
      import { renderToReadableStream } from "./node_modules/@vitejs/plugin-rsc/dist/vendor/react-server-dom/server.edge.js";

      const calls = [];
      function Loading() {
        calls.push("loading");
        return null;
      }
      function Page() {
        calls.push("page");
        return null;
      }
      const stream = renderToReadableStream(
        React.createElement(React.Suspense, { fallback: React.createElement(Loading) }, React.createElement(Page)),
        null,
      );
      const reader = stream.getReader();
      while (!(await reader.read()).done) {}
      process.stdout.write(JSON.stringify(calls));
    `;

    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--conditions", "react-server", "--input-type=module", "-e", script],
      { cwd: process.cwd(), env: { ...process.env, NODE_ENV: "production" }, timeout: 10_000 },
    );

    expect(JSON.parse(stdout)).toEqual(["loading", "page"]);
  });

  it("builds slot-only loading shells and omits unprotected parallel branches", async () => {
    function SlotLoading(): ReactNode {
      return createElement("p", null, "Slot loading shell");
    }
    function UnprotectedPage(): ReactNode {
      return createElement("p", null, "Unprotected slot page");
    }

    const buildElements = (
      renderMode?: typeof APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
    ): AppElements =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null],
          ids: {
            layouts: [AppElementsWire.encodeLayoutId("/")],
            page: "page:/dashboard",
            rootBoundary: null,
            route: "route:/dashboard",
            routeHandler: null,
            slots: {
              panel: AppElementsWire.encodeSlotId("panel", "/"),
              sidebar: AppElementsWire.encodeSlotId("sidebar", "/"),
            },
            templates: [],
          },
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: ["dashboard"],
          slots: {
            sidebar: {
              configLayouts: [{ default: NestedSlotLayout }],
              configLayoutTreePositions: [1],
              default: null,
              error: null,
              layout: null,
              layoutIndex: 0,
              loading: null,
              loadings: [{ default: SlotLoading }],
              loadingTreePositions: [0],
              name: "sidebar",
              ownerTreePosition: 0,
              page: { default: SlotPage },
              routeSegments: ["slow", "child"],
            },
            panel: {
              default: null,
              error: null,
              layout: null,
              layoutIndex: 0,
              loading: null,
              name: "panel",
              ownerTreePosition: 0,
              page: { default: UnprotectedPage },
              routeSegments: [],
            },
          },
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/dashboard",
        rootNotFoundModule: null,
        ...(renderMode ? { renderMode } : {}),
      });

    const elements = buildElements(APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL);

    expect(elements[APP_PREFETCH_LOADING_SHELL_MARKER_KEY]).toBe("LoadingBoundary");
    expect(elements[AppElementsWire.encodeSlotId("panel", "/")]).toBeUndefined();
    const html = await renderRouteEntry(elements, "route:/dashboard");
    expect(html).toContain("Slot loading shell");
    expect(html).not.toContain("Unprotected slot page");
    expect(html).not.toContain("Page");

    const rootLayoutId = AppElementsWire.encodeLayoutId("/");
    const sidebarSlotId = AppElementsWire.encodeSlotId("sidebar", "/");
    const routeId = "route:/dashboard";
    const routeManifest: RouteManifest = {
      graphVersion: "graph:test" as GraphVersion,
      segmentGraph: {
        boundaries: new Map(),
        defaults: new Map(),
        interceptions: new Map(),
        interceptionsBySlotId: new Map(),
        layouts: new Map([
          [
            rootLayoutId,
            {
              id: rootLayoutId,
              paramNames: [],
              patternParts: [],
              rootBoundaryId: null,
              treePath: "/",
            },
          ],
        ]),
        pages: new Map(),
        rootBoundaries: new Map(),
        routeHandlers: new Map(),
        routes: new Map([
          [
            routeId,
            {
              id: routeId,
              isDynamic: false,
              layoutIds: [rootLayoutId],
              pageId: "page:/dashboard",
              paramNames: [],
              pattern: "/dashboard",
              patternParts: ["dashboard"],
              treeSegments: ["dashboard"],
              rootBoundaryId: null,
              rootParamNames: [],
              routeHandlerId: null,
              slotIds: [sidebarSlotId],
              templateIds: [],
            },
          ],
        ]),
        slotBindings: new Map([
          [
            `${routeId}::${sidebarSlotId}`,
            {
              defaultId: null,
              id: `${routeId}::${sidebarSlotId}`,
              ownerLayoutId: rootLayoutId,
              routeId,
              routeSegments: ["slow", "child"],
              slotId: sidebarSlotId,
              state: "active",
            },
          ],
        ]),
        slots: new Map(),
        templates: new Map(),
      },
    };
    const template = createOptimisticRouteTemplate({
      allowLoadingShell: true,
      basePath: "",
      elements,
      href: "/dashboard",
      interceptionContext: null,
      mountedSlotsHeader: "sidebar",
      routeManifest,
    });
    if (template === null) throw new Error("Expected optimistic route template");

    const omittedSegmentId = createNestedBfcacheSlotSegmentId(sidebarSlotId, 2);
    expect(template.omittedBfcacheSegmentIds).toContain(omittedSegmentId);
    const currentElements = buildElements();
    expect(
      canCommitOptimisticRouteTemplate({
        currentElements,
        currentLayoutIds: AppElementsWire.readMetadata(currentElements).layoutIds,
        currentParams: {},
        routeManifest,
        segmentFallbackShown: false,
        targetRouteParams: {},
        targetUrlParts: ["dashboard"],
        template,
      }),
    ).toBe(false);
  });

  it("emits the route loading fallback for slots owned at the shell cutoff", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: { default: RouteLoadingProbe },
        loadings: [{ default: RouteLoadingProbe }],
        loadingTreePositions: [0],
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: { default: SlotLoadingProbe },
            name: "sidebar",
            ownerTreePosition: 0,
            page: { default: SlotPage },
            routeSegments: [],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
      renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
    });

    const html = await renderRouteEntry(elements, "route:/dashboard");
    expect(html.match(/Route loading/g)).toHaveLength(2);
    expect(html).not.toContain("Slot page");
  });

  // An intercepting route's slot still renders beside the closest layout.
  it("uses the slot owner position when no layout exists at the loading cutoff", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        loadings: [{ default: RouteLoadingProbe }],
        loadingTreePositions: [1],
        notFound: null,
        notFounds: [null],
        routeSegments: ["foo", "photo"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: { default: SlotLoadingProbe },
            name: "sidebar",
            ownerTreePosition: 1,
            page: { default: SlotPage },
            routeSegments: ["photo"],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/foo/photo",
      rootNotFoundModule: null,
      renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
      slotOverrides: { sidebar: { pageModule: { default: SlotPage } } },
    });

    const html = await renderRouteEntry(elements, "route:/foo/photo");
    expect(html.match(/Route loading/g)).toHaveLength(2);
    expect(html).not.toContain("Slot page");
  });

  // As in Next.js (create-component-tree.tsx), a segment without a layout
  // renders only its children: app/foo/@sidebar renders nowhere, and the root
  // layout's own sidebar slot is left to its default.
  it("drops the slots of a segment without a layout", async () => {
    const sidebar = (ownerTreePosition: number, label: string) => ({
      default: null,
      error: null,
      layout: null,
      layoutIndex: 0,
      loading: null,
      name: "sidebar",
      ownerTreePosition,
      page: {
        default: (_props: Record<string, unknown>): ReactNode => createElement("p", null, label),
      },
      routeSegments: ["photo"],
    });
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["foo", "photo"],
        slots: {
          "sidebar@foo/@sidebar": sidebar(1, "foo sidebar"),
          "sidebar@@sidebar": sidebar(0, "root sidebar"),
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/foo/photo",
      rootNotFoundModule: null,
    });

    const html = await renderRouteEntry(elements, "route:/foo/photo");
    expect(html).toContain("root sidebar");
    expect(html).not.toContain("foo sidebar");

    // An override that only gives the slot its own params doesn't fill it.
    const withParamsOverride = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["foo", "photo"],
        slots: {
          "sidebar@foo/@sidebar": sidebar(1, "foo sidebar"),
          "sidebar@@sidebar": sidebar(0, "root sidebar"),
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/foo/photo",
      rootNotFoundModule: null,
      slotOverrides: { "sidebar@foo/@sidebar": { params: { name: "photo" } } },
    });
    const paramsOverrideHtml = await renderRouteEntry(withParamsOverride, "route:/foo/photo");
    expect(paramsOverrideHtml).toContain("root sidebar");
    expect(paramsOverrideHtml).not.toContain("foo sidebar");

    // A name-only override is ambiguous when both slots are named sidebar, so
    // it fills neither and the segment's slot is still dropped.
    const withNameOnlyOverride = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["foo", "photo"],
        slots: {
          "sidebar@foo/@sidebar": sidebar(1, "foo sidebar"),
          "sidebar@@sidebar": sidebar(0, "root sidebar"),
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/foo/photo",
      rootNotFoundModule: null,
      slotOverrides: {
        sidebar: { pageModule: { default: SlotPage }, props: { label: "ambiguous-override" } },
      },
    });
    const nameOnlyOverrideHtml = await renderRouteEntry(withNameOnlyOverride, "route:/foo/photo");
    expect(nameOnlyOverrideHtml).toContain("root sidebar");
    expect(nameOnlyOverrideHtml).not.toContain("foo sidebar");
    expect(nameOnlyOverrideHtml).not.toContain("ambiguous-override");
  });

  // With PPR, Next.js renders layouts for every production prefetch
  // (isRoutePPREnabled in walkTreeWithFlightRouterState()).
  it("keeps the layouts of a PPR loading-shell prefetch without a loading boundary", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard"],
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
      renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
    });

    expect(elements["page:/dashboard"]).toBeNull();
    expect(elements["route:/dashboard"]).not.toBeNull();
    expect(elements[APP_PREFETCH_LOADING_SHELL_MARKER_KEY]).toBeUndefined();
    const html = await renderRouteEntry(elements, "route:/dashboard");

    expect(html).not.toContain("Page");
    expect(html).toContain('data-layout="root"');
  });

  // Next.js: a pre-PPR prefetch with no loading boundary returns only the
  // router state and a [null, null] head (walkTreeWithFlightRouterState()):
  // https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/server/app-render/walk-tree-with-flight-router-state.tsx
  it("renders only the route tree for loading-shell prefetches without a loading boundary", () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      metadataPlacement: "body",
      resolveHead: createResolvedHead,
      route: {
        error: null,
        errors: [null, null],
        layoutTreePositions: [0, 1],
        layouts: [{ default: RootLayout }, { default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null, null],
        routeSegments: ["dashboard"],
        staticSiblings: ["settings"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            name: "sidebar",
            ownerTreePosition: 0,
            page: { default: SlotPage },
            routeSegments: ["dashboard"],
          },
        },
        templateTreePositions: [0],
        templates: [{ default: RootLayout }],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
      renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
      routeTreeOnlyPrefetchShell: true,
    });

    // A render that may be stored too: no layout runs, so nothing in it
    // depends on the request.
    expect(elements[APP_PREFETCH_LOADING_SHELL_MARKER_KEY]).toBeUndefined();
    expect(elements["page:/dashboard"]).toBeNull();
    expect(elements["route:/dashboard"]).toBeNull();
    expect(
      Object.keys(elements).filter(
        (key) =>
          key.startsWith("layout:") ||
          key.startsWith("template:") ||
          key.startsWith("slot:") ||
          key.startsWith("__vinext_streaming_metadata"),
      ),
    ).toEqual([]);
    // The route's metadata still describes the whole route.
    expect(elements[APP_LAYOUT_IDS_KEY]).toEqual(["layout:/", "layout:/dashboard"]);
    expect(elements[APP_ROOT_LAYOUT_KEY]).toBe("/");
    expect(elements[APP_STATIC_SIBLINGS_KEY]).toEqual(["settings"]);
  });

  it("renders layouts for a navigation render that can never be stored", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard"],
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
      isUncacheableRender: true,
    });

    expect(elements["route:/dashboard"]).not.toBeNull();
    expect(elements["page:/dashboard"]).not.toBeNull();
  });

  describe("layouts the navigating client holds", () => {
    const buildDashboardSettings = (
      overrides: Partial<Parameters<typeof buildAppPageElements>[0]> = {},
    ) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null, null],
          layoutTreePositions: [0, 1],
          layouts: [{ default: RootLayout }, { default: GroupLayout }],
          loading: null,
          notFound: null,
          notFounds: [null, null],
          routeSegments: ["dashboard", "settings"],
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/dashboard/settings",
        rootNotFoundModule: null,
        isRscRequest: true,
        isUncacheableRender: true,
        ...overrides,
      });
    const identities =
      AppElementsWire.readMetadata(buildDashboardSettings()).bfcacheSegmentIdentities;
    const held = (...layoutIds: string[]) => new Set(layoutIds);

    it("leaves out the outermost layouts it holds", async () => {
      const elements = buildDashboardSettings({
        mountedLayouts: held("layout:/", "layout:/dashboard"),
      });

      expect(elements["layout:/"]).toBeUndefined();
      expect(elements["layout:/dashboard"]).toBeUndefined();
      expect(elements[APP_SKIPPED_LAYOUT_IDS_KEY]).toEqual(["layout:/", "layout:/dashboard"]);
      // The metadata still describes every layout, so the client can check
      // that it holds the ones left out.
      const metadata = AppElementsWire.readMetadata(elements);
      expect(metadata.layoutIds).toEqual(["layout:/", "layout:/dashboard"]);
      expect(metadata.bfcacheSegmentIdentities["layout:/dashboard"]).toBe(
        identities["layout:/dashboard"],
      );
      // The page waits on no layout the render left out.
      expect(await renderRouteEntry(elements, "page:/dashboard/settings")).toContain("Page");
    });

    it("renders every layout below the first one it doesn't hold", () => {
      const rootOnly = buildDashboardSettings({ mountedLayouts: held("layout:/") });
      expect(rootOnly["layout:/"]).toBeUndefined();
      expect(rootOnly["layout:/dashboard"]).toBeDefined();
      expect(rootOnly[APP_SKIPPED_LAYOUT_IDS_KEY]).toEqual(["layout:/"]);

      const nestedOnly = buildDashboardSettings({ mountedLayouts: held("layout:/dashboard") });
      expect(nestedOnly["layout:/"]).toBeDefined();
      expect(nestedOnly["layout:/dashboard"]).toBeDefined();
      expect(nestedOnly[APP_SKIPPED_LAYOUT_IDS_KEY]).toBeUndefined();
    });

    it("renders a layout whose params changed", () => {
      const buildTeamSettings = (team: string, mountedLayouts?: ReadonlySet<string>) =>
        buildDashboardSettings({
          matchedParams: { team },
          mountedLayouts,
          route: {
            error: null,
            errors: [null, null],
            layoutTreePositions: [0, 1],
            layouts: [{ default: RootLayout }, { default: GroupLayout }],
            loading: null,
            notFound: null,
            notFounds: [null, null],
            routeSegments: ["[team]", "settings"],
            templateTreePositions: [],
            templates: [],
          },
          routePath: `/${team}/settings`,
        });
      // The client on team a sends its tree; the server's walk stops at the
      // param that changed (walk-tree-with-flight-router-state.tsx:41-59).
      const teamATree = encodeURIComponent(
        JSON.stringify([
          "",
          {
            children: [
              ["team", "a", "d", null],
              { children: ["settings", { children: ["__PAGE__", {}] }] },
            ],
          },
        ]),
      );
      const heldOnTeamA = resolveHeldLayoutIds(
        teamATree,
        { layoutTreePositions: [0, 1], layouts: [{}, {}], routeSegments: ["[team]", "settings"] },
        { team: "b" },
      );
      expect(heldOnTeamA).toEqual(new Set(["layout:/"]));

      const teamB = buildTeamSettings("b", heldOnTeamA ?? undefined);

      // The root layout sits above the param, so it's the one the client holds.
      expect(teamB[APP_SKIPPED_LAYOUT_IDS_KEY]).toEqual(["layout:/"]);
      expect(teamB["layout:/$d$team"]).toBeDefined();
    });

    // Next.js renders from the first node of the client's router state tree
    // that changed or carries `refetch`
    // (walk-tree-with-flight-router-state.tsx:116-157, v16.4.6).
    describe("from the router state tree", () => {
      const stateTree = (tree: unknown) => encodeURIComponent(JSON.stringify(tree));
      const teamRoute = {
        layoutTreePositions: [0, 1, 2],
        layouts: [{}, {}, {}],
        routeSegments: ["(site)", "[team]", "settings"],
      };
      const teamTree = (team: string, refetchAt?: "team" | "settings") => [
        "",
        {
          children: [
            "(site)",
            {
              children: [
                ["team", team, "d", null],
                {
                  children: [
                    "settings",
                    { children: ["__PAGE__", {}] },
                    null,
                    refetchAt === "settings" ? "refetch" : null,
                  ],
                },
                null,
                refetchAt === "team" ? "refetch" : null,
              ],
            },
          ],
        },
      ];

      it("holds the layouts above where the tree diverges", () => {
        expect(resolveHeldLayoutIds(stateTree(teamTree("a")), teamRoute, { team: "a" })).toEqual(
          new Set(["layout:/", "layout:/!KHNpdGUp", "layout:/!KHNpdGUp/$d$team"]),
        );
        // Another param value: the root and the group above it are held.
        expect(resolveHeldLayoutIds(stateTree(teamTree("b")), teamRoute, { team: "a" })).toEqual(
          new Set(["layout:/", "layout:/!KHNpdGUp"]),
        );
      });

      it("renders from the refetch marker down", () => {
        expect(
          resolveHeldLayoutIds(stateTree(teamTree("a", "team")), teamRoute, { team: "a" }),
        ).toEqual(new Set(["layout:/", "layout:/!KHNpdGUp"]));
        expect(
          resolveHeldLayoutIds(stateTree(["", {}, null, "refetch"]), teamRoute, { team: "a" }),
        ).toBeNull();
      });

      it("holds nothing for vinext's prefetch state or no tree", () => {
        expect(
          resolveHeldLayoutIds(
            stateTree({ pathAndSearch: "/a/settings", routeId: "route:/a" }),
            teamRoute,
            { team: "a" },
          ),
        ).toBeNull();
        expect(resolveHeldLayoutIds(null, teamRoute, { team: "a" })).toBeNull();
      });

      it("leaves out the layouts it names by id", () => {
        const elements = buildDashboardSettings({
          mountedLayouts: resolveHeldLayoutIds(
            stateTree([
              "",
              { children: ["dashboard", { children: ["settings", {}, null, "refetch"] }] },
            ]),
            {
              layoutTreePositions: [0, 1],
              layouts: [{}, {}],
              routeSegments: ["dashboard", "settings"],
            },
            {},
          ),
        });

        expect(elements[APP_SKIPPED_LAYOUT_IDS_KEY]).toEqual(["layout:/", "layout:/dashboard"]);
      });
    });

    it.each<{ name: string; overrides: Partial<Parameters<typeof buildAppPageElements>[0]> }>([
      { name: "a render that may be stored", overrides: { isUncacheableRender: false } },
      { name: "a document render", overrides: { isRscRequest: false } },
      {
        name: "a prefetch",
        overrides: { renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL },
      },
    ])("renders every layout for $name", ({ overrides }) => {
      const elements = buildDashboardSettings({
        mountedLayouts: held("layout:/", "layout:/dashboard"),
        ...overrides,
      });

      expect(elements[APP_SKIPPED_LAYOUT_IDS_KEY]).toBeUndefined();
    });
  });

  it("renders a slot-only loading shell for a render that can never be stored", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: { default: SlotLoadingProbe },
            name: "sidebar",
            ownerTreePosition: 0,
            page: { default: SlotPage },
            routeSegments: ["dashboard"],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
      renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
      isUncacheableRender: true,
    });

    expect(elements["route:/dashboard"]).not.toBeNull();
    const html = await renderRouteEntry(elements, "route:/dashboard");
    expect(html).toContain("Slot loading");
    expect(html).not.toContain("Slot page");
  });

  // Ported from Next.js: test/e2e/app-dir/segment-cache/metadata/segment-cache-metadata.test.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/segment-cache/metadata/segment-cache-metadata.test.ts
  it("leaves streamed generateMetadata() tags out of loading-shell prefetches without a loading boundary", () => {
    const buildElements = (
      renderMode: typeof APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL | undefined,
      hasLoadingBoundary: boolean,
      pageRenderDependency: ReturnType<typeof createAppPageRenderDependency> | null = null,
    ) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        metadataPlacement: "body",
        pageRenderDependency,
        resolveHead: createResolvedHead,
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: hasLoadingBoundary ? { default: RouteLoadingProbe } : null,
          notFound: null,
          notFounds: [null],
          routeSegments: ["dashboard"],
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/dashboard",
        rootNotFoundModule: null,
        renderMode,
      });
    const bodyId = "__vinext_streaming_metadata_body:route:/dashboard";

    // Next.js short-circuits a pre-PPR prefetch with no loading boundary to the
    // router state and a [null, null] head.
    const shell = buildElements(APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL, false);
    expect(Object.hasOwn(shell, bodyId)).toBe(false);
    expect(findSlotById(shell["route:/dashboard"], bodyId)).toBeNull();

    // A shell that renders a loading boundary carries the head, as
    // walkTreeWithFlightRouterState() returns rscHead with it.
    const loadingShell = buildElements(APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL, true);
    expect(loadingShell[APP_PREFETCH_LOADING_SHELL_MARKER_KEY]).toBe("LoadingBoundary");
    expect(Object.hasOwn(loadingShell, bodyId)).toBe(true);
    expect(findSlotById(loadingShell["route:/dashboard"], bodyId)).not.toBeNull();

    const full = buildElements(undefined, false);
    expect(Object.hasOwn(full, bodyId)).toBe(true);
    expect(findSlotById(full["route:/dashboard"], bodyId)).not.toBeNull();

    // The metadata outlet belongs to the page segment, which a loading shell
    // stops above, even one that mirrors the page entry's boundary.
    const outletId = "__vinext_streaming_metadata_outlet:route:/dashboard";
    const mirroringShell = buildElements(
      APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
      true,
      createAppPageRenderDependency(),
    );
    expect(
      findSuspenseWithFallback(mirroringShell["page:/dashboard"], "RouteLoadingProbe"),
    ).not.toBeNull();
    expect(findSlotById(mirroringShell["route:/dashboard"], outletId)).toBeNull();
    expect(findSlotById(full["route:/dashboard"], outletId)).not.toBeNull();
  });

  it("treats a nested slot loading boundary as the loading shell when the slot override only carries params", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      metadataPlacement: "body",
      resolveHead: createResolvedHead,
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            loadings: [{ default: SlotLoadingProbe }],
            loadingTreePositions: [1],
            name: "sidebar",
            ownerTreePosition: 0,
            page: { default: SlotPage },
            routeSegments: ["members"],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
      renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
      // An inherited slot with its own param names gets a params-only
      // override. It does not change the slot's tree, so the nested loading
      // boundary still renders.
      slotOverrides: { sidebar: { params: { team: "core" } } },
    });

    const html = await renderRouteEntry(elements, "route:/dashboard");
    expect(html).toContain("Slot loading");
    expect(elements[APP_PREFETCH_LOADING_SHELL_MARKER_KEY]).toBe("LoadingBoundary");
    // The shell stops only at a slot's loading, so no children boundary is
    // compared.
    expect(elements[APP_PREFETCH_LOADING_SHELL_TREE_POSITION_KEY]).toBeUndefined();
    expect(Object.hasOwn(elements, "__vinext_streaming_metadata_body:route:/dashboard")).toBe(true);
  });

  // In development, React's Node Flight server keeps a component's props for as
  // long as a promise the component created is alive. A head resolver in the
  // props would keep the head's own promises, and with them the render, alive.
  it("names the head by an id within a request, not by its resolver", async () => {
    const resolveHead = (): AppPageRouteHead => ({
      metadata: Promise.resolve({ title: "Dashboard" }),
      outlet: Promise.resolve(null),
      viewport: Promise.resolve({}),
    });
    await runWithRequestContext(createRequestContext(), async () => {
      const elements = buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        metadataPlacement: "body",
        resolveHead,
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: ["dashboard"],
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/dashboard",
        rootNotFoundModule: null,
      });
      const bodyId = "__vinext_streaming_metadata_body:route:/dashboard";
      const outletId = "__vinext_streaming_metadata_outlet:route:/dashboard";
      for (const id of [bodyId, outletId]) {
        const element = elements[id] as ReactElement<{ head: unknown }>;
        expect(typeof element.props.head).toBe("string");
      }
      expect(await renderRouteEntry(elements, bodyId)).toContain("<title>Dashboard</title>");
    });
  });

  it("omits page, layout, and loading content for empty Next prefetch payloads", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: { default: RouteLoadingProbe },
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            name: "sidebar",
            page: { default: SlotPage },
            routeSegments: ["members"],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
      renderMode: APP_RSC_RENDER_MODE_PREFETCH_EMPTY,
      metadataPlacement: "body",
      resolveHead: createResolvedHead,
    });

    const html = await renderRouteEntry(elements, "route:/dashboard");
    expect(html).not.toContain("Page");
    expect(html).not.toContain("Layout");
    expect(html).not.toContain("Route loading");
    expect(html).not.toContain("slot-page");
    expect(Object.keys(elements).some((key) => key.startsWith("slot:"))).toBe(false);
    expect(Object.keys(elements).some((key) => key.startsWith("__vinext_streaming_metadata"))).toBe(
      false,
    );
    expect(elements[APP_LAYOUT_IDS_KEY]).toEqual([]);
    expect(elements[APP_ROOT_LAYOUT_KEY]).toBeNull();
  });

  it("uses override params for slot segment maps when an override page is active", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            name: "sidebar",
            page: { default: SlotPage },
            routeSegments: ["members", "[id]"],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
      slotOverrides: {
        sidebar: {
          pageModule: { default: SlotPage },
          params: { id: "42" },
          props: { label: "override" },
        },
      },
    });

    const html = await renderRouteEntry(elements, "route:/dashboard");

    expect(html).toContain('data-slot-page="override"');
    expect(html).toContain('data-sidebar-segments="(__SLOT__)|members|42"');
  });

  it("uses override route segments for intercepted named slots", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: [],
        slots: {
          modal: {
            default: { default: SlotPage },
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            name: "modal",
            page: null,
            routeSegments: null,
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/interception-dyn-seg",
      rootNotFoundModule: null,
      slotOverrides: {
        modal: {
          pageModule: { default: SlotPage },
          params: { username: "foo", id: "1" },
          routeSegments: ["[username]", "[id]"],
        },
      },
    });

    const provider = findElementByTypeName(
      elements["route:/interception-dyn-seg"],
      "LayoutSegmentProvider",
    );

    expect(provider?.props.segmentMap).toEqual({
      children: [],
      modal: ["(__SLOT__)", "foo", "1"],
    });
    expect(provider?.props.providerId).toBe("layout:/");
  });

  it("wraps a named slot's branch in each of its not-found boundaries inside the segment layouts", () => {
    function SlotLayout({ children }: { children?: React.ReactNode }) {
      return createElement("section", null, children);
    }
    function MembersLayout({ children }: { children?: React.ReactNode }) {
      return createElement("div", null, children);
    }
    function SlotNotFound() {
      return createElement("p", null, "slot not found");
    }
    function MembersNotFound() {
      return createElement("p", null, "members not found");
    }
    function InterceptNotFound() {
      return createElement("p", null, "intercept not found");
    }

    const slotLayoutModule: AppPageModule = { default: SlotLayout };
    const membersLayoutModule: AppPageModule = { default: MembersLayout };
    const slotNotFoundModule: AppPageModule = { default: SlotNotFound };
    const membersNotFoundModule: AppPageModule = { default: MembersNotFound };
    const slotPageModule: AppPageModule = { default: SlotPage };
    const buildSlotElements = (
      slotOverrides?: Record<string, AppPageSlotOverride<AppPageModule>>,
    ) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(value) {
          return Promise.resolve(value);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [],
          layouts: [],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: [],
          slots: {
            modal: {
              configLayouts: [membersLayoutModule],
              configLayoutTreePositions: [1],
              default: null,
              error: null,
              layout: slotLayoutModule,
              layoutIndex: -1,
              loading: null,
              name: "modal",
              notFound: membersNotFoundModule,
              notFoundTreePosition: 1,
              notFounds: [slotNotFoundModule, membersNotFoundModule],
              notFoundTreePositions: [0, 1],
              page: slotPageModule,
              routeSegments: ["members"],
            },
          },
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/members",
        rootNotFoundModule: null,
        slotOverrides,
      });
    const fallbackType = (boundary: React.ReactElement<Record<string, unknown>> | null) => {
      const fallback = boundary?.props.fallback;
      return isValidElement(fallback) ? getAppPageSlotFallbackComponent(fallback.type) : null;
    };

    // Each boundary sits inside its own segment's layout, so the slot root's
    // boundary also catches the members layout's own notFound().
    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/");
    const slotLayout = findElementByTypeName(buildSlotElements()[modalSlotId], "SlotLayout");
    const outerBoundary = findElementByTypeName(slotLayout?.props.children, "NotFoundBoundary");
    expect(fallbackType(outerBoundary)).toBe(SlotNotFound);
    const membersLayout = findElementByTypeName(outerBoundary?.props.children, "MembersLayout");
    const innerBoundary = findElementByTypeName(membersLayout?.props.children, "NotFoundBoundary");
    expect(fallbackType(innerBoundary)).toBe(MembersNotFound);

    // An intercepting route in the slot brings its own not-found files.
    const intercepted = buildSlotElements({
      modal: {
        branchSegments: ["(.)photo", "[id]"],
        layoutModules: [],
        layoutSegments: [],
        notFoundModules: [{ default: InterceptNotFound }],
        notFoundTreePositions: [2],
        pageModule: { default: SlotPage },
        params: { id: "1" },
      },
    })[modalSlotId];
    expect(fallbackType(findElementByTypeName(intercepted, "NotFoundBoundary"))).toBe(
      InterceptNotFound,
    );

    // And its forbidden and unauthorized files, in Next.js's per-segment
    // order: Unauthorized > Forbidden > NotFound > page.
    function InterceptForbidden() {
      return createElement("p", null, "intercept forbidden");
    }
    function InterceptUnauthorized() {
      return createElement("p", null, "intercept unauthorized");
    }
    const interceptedWithAccess = buildSlotElements({
      modal: {
        branchSegments: ["(.)photo", "[id]"],
        forbiddenModules: [{ default: InterceptForbidden }],
        forbiddenTreePositions: [2],
        layoutModules: [],
        layoutSegments: [],
        notFoundModules: [{ default: InterceptNotFound }],
        notFoundTreePositions: [2],
        pageModule: { default: SlotPage },
        params: { id: "1" },
        unauthorizedModules: [{ default: InterceptUnauthorized }],
        unauthorizedTreePositions: [2],
      },
    })[modalSlotId];
    const unauthorizedBoundary = findElementByTypeName(
      interceptedWithAccess,
      "UnauthorizedBoundary",
    );
    expect(fallbackType(unauthorizedBoundary)).toBe(InterceptUnauthorized);
    const forbiddenBoundary = findElementByTypeName(
      unauthorizedBoundary?.props.children,
      "ForbiddenBoundary",
    );
    expect(fallbackType(forbiddenBoundary)).toBe(InterceptForbidden);
    expect(
      fallbackType(findElementByTypeName(forbiddenBoundary?.props.children, "NotFoundBoundary")),
    ).toBe(InterceptNotFound);

    // Each forbidden file sits inside its own segment's layout, so the slot
    // root's forbidden also catches `@modal/feed/layout`'s own forbidden().
    function SlotForbidden() {
      return createElement("p", null, "slot forbidden");
    }
    function FeedLayout({ children }: { children?: ReactNode }) {
      return createElement("section", null, children);
    }
    const interceptedUnderFeed = buildSlotElements({
      modal: {
        branchSegments: ["feed", "(.)photo"],
        forbiddenModules: [{ default: SlotForbidden }, { default: InterceptForbidden }],
        forbiddenTreePositions: [0, 1],
        layoutModules: [{ default: FeedLayout }],
        layoutSegments: [["feed"]],
        pageModule: { default: SlotPage },
        params: {},
      },
    })[modalSlotId];
    const slotForbidden = findElementByTypeName(interceptedUnderFeed, "ForbiddenBoundary");
    expect(fallbackType(slotForbidden)).toBe(SlotForbidden);
    const feedLayout = findElementByTypeName(slotForbidden?.props.children, "FeedLayout");
    expect(feedLayout).not.toBeNull();
    expect(
      fallbackType(findElementByTypeName(feedLayout?.props.children, "ForbiddenBoundary")),
    ).toBe(InterceptForbidden);

    // Its error.tsx files do the same, outside the segment's access
    // boundaries, so `@modal/feed/(.)photo/error.tsx` catches its page's
    // errors, and its generateMetadata()'s through the outlet beside it.
    function SlotError() {
      return createElement("p", null, "slot error");
    }
    function InterceptError() {
      return createElement("p", null, "intercept error");
    }
    function MetadataOutletProbe() {
      return null;
    }
    const interceptedWithErrors = buildSlotElements({
      modal: {
        branchSegments: ["feed", "(.)photo"],
        errorModules: [{ default: SlotError }, { default: InterceptError }],
        errorTreePositions: [0, 1],
        forbiddenModules: [{ default: InterceptForbidden }],
        forbiddenTreePositions: [1],
        layoutModules: [{ default: FeedLayout }],
        layoutSegments: [["feed"]],
        metadataOutlet: createElement(MetadataOutletProbe),
        pageModule: { default: SlotPage },
        params: {},
      },
    })[modalSlotId];
    const slotError = findElementByTypeName(interceptedWithErrors, "ErrorBoundary");
    expect(slotError?.props.fallback).toBe(SlotError);
    const feedLayoutWithErrors = findElementByTypeName(slotError?.props.children, "FeedLayout");
    expect(feedLayoutWithErrors).not.toBeNull();
    const interceptError = findElementByTypeName(
      feedLayoutWithErrors?.props.children,
      "ErrorBoundary",
    );
    expect(interceptError?.props.fallback).toBe(InterceptError);
    const interceptErrorForbidden = findElementByTypeName(
      interceptError?.props.children,
      "ForbiddenBoundary",
    );
    expect(fallbackType(interceptErrorForbidden)).toBe(InterceptForbidden);
    expect(
      findElementByTypeName(interceptErrorForbidden?.props.children, "MetadataOutletProbe"),
    ).not.toBeNull();
  });

  // The RSC render builds a slot's forbidden and unauthorized files as their
  // boundaries' fallbacks before the slot calls the signal, which Next.js
  // never does for a slot. A request API error such a file throws there, as
  // headers() on a `dynamic = "error"` route does, is noted as unread, so the
  // render counts it only if the document shows the fallback.
  it.each(["forbidden", "unauthorized"] as const)(
    "notes what a slot's %s file throws while the RSC render builds its fallback as unread",
    async (kind) => {
      const accessError = new Error('headers() on a `dynamic = "error"` route');
      async function SlotAccessFile(): Promise<ReactNode> {
        throw accessError;
      }
      const elements = buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(value) {
          return Promise.resolve(value);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [],
          layouts: [],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: [],
          slots: {
            modal: {
              default: null,
              error: null,
              layout: null,
              layoutIndex: -1,
              loading: null,
              name: "modal",
              page: { default: SlotPage },
              routeSegments: [],
            },
          },
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/",
        rootNotFoundModule: null,
        slotOverrides: {
          modal: {
            branchSegments: ["(.)photo", "[id]"],
            layoutModules: [],
            layoutSegments: [],
            pageModule: { default: SlotPage },
            params: { id: "1" },
            ...(kind === "forbidden"
              ? { forbiddenModules: [{ default: SlotAccessFile }], forbiddenTreePositions: [2] }
              : {
                  unauthorizedModules: [{ default: SlotAccessFile }],
                  unauthorizedTreePositions: [2],
                }),
          },
        },
      });
      const boundary = findElementByTypeName(
        elements[AppElementsWire.encodeSlotId("modal", "/")],
        kind === "forbidden" ? "ForbiddenBoundary" : "UnauthorizedBoundary",
      );
      const fallback = boundary?.props.fallback;
      if (!isValidElement(fallback)) throw new Error(`Expected the slot's ${kind} fallback`);
      expect(getAppPageSlotFallbackComponent(fallback.type)).toBe(SlotAccessFile);

      // Nothing is noted until the RSC render builds the fallback.
      expect(consumeUnreadSlotFallbackError(accessError)).toBe(false);
      const rendered = (fallback.type as () => unknown)();
      await expect(rendered).rejects.toBe(accessError);
      // One note answers the RSC render's one report of the throw, so the
      // same error reported again, as the page's own access, still counts.
      expect(consumeUnreadSlotFallbackError(accessError)).toBe(true);
      expect(consumeUnreadSlotFallbackError(accessError)).toBe(false);
    },
  );

  it("renders a slot's metadata outlet beside its default.tsx when no slot page matches", () => {
    // Next.js renders a MetadataOutlet in a `__DEFAULT__` segment as in a page
    // segment, so the default branch's metadata errors reach the slot. That
    // segment holds only default.tsx, so the slot's error.tsx doesn't wrap it
    // (next-app-loader's setSyntheticDefault, Turbopack's default_route_tree).
    function SlotError() {
      return createElement("p", null, "slot error");
    }
    function SlotDefault() {
      return createElement("p", null, "slot default");
    }
    function MetadataOutletProbe() {
      return null;
    }
    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/");
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(value) {
        return Promise.resolve(value);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [],
        layouts: [],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: [],
        slots: {
          modal: {
            default: { default: SlotDefault },
            error: { default: SlotError },
            layout: null,
            layoutIndex: -1,
            loading: null,
            name: "modal",
            page: null,
            routeSegments: null,
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/",
      rootNotFoundModule: null,
      slotOverrides: { modal: { metadataOutlet: createElement(MetadataOutletProbe) } },
    });
    const slot = elements[modalSlotId];
    expect(findElementByTypeName(slot, "SlotDefault")).not.toBeNull();
    expect(findElementByTypeName(slot, "MetadataOutletProbe")).not.toBeNull();
    expect(findElementByTypeName(slot, "ErrorBoundary")).toBeNull();
  });

  it("tags a slot's notFound() with the id of its own not-found boundary that catches it", async () => {
    // The document renders that boundary caught, as the client does, instead
    // of the fallback above the layout rendering the slot. A separate wiring
    // instance passes the layout's dependency barrier through, so the walk
    // sees the slot's elements.
    vi.doMock("../packages/vinext/src/server/app-render-dependency.js", async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      renderAfterAppDependencies: (children: ReactNode) => children,
    }));
    const wiringSpecifier = "../packages/vinext/src/server/app-page-route-wiring.js?slot-not-found";
    const {
      buildAppPageElements: buildElements,
    }: typeof import("../packages/vinext/src/server/app-page-route-wiring.js") = await import(
      /* @vite-ignore */ wiringSpecifier
    );
    vi.doUnmock("../packages/vinext/src/server/app-render-dependency.js");
    function MembersLayout(): ReactNode {
      notFound();
    }
    function SlotNotFound() {
      return createElement("p", null, "slot not found");
    }
    function MembersNotFound() {
      return createElement("p", null, "members not found");
    }
    const pageElements: { slotLayoutIndex?: number; slotNotFoundBoundary?: string }[] = [];
    const buildSlotElements = (slotNotFounds: readonly number[]) =>
      buildElements({
        createPageElement(component, props, slotLayoutIndex, slotNotFoundBoundary) {
          pageElements.push({ slotLayoutIndex, slotNotFoundBoundary });
          return createElement(component, props);
        },
        element: createElement(PageProbe),
        makeThenableParams(value) {
          return Promise.resolve(value);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: [],
          slots: {
            modal: {
              configLayouts: [{ default: MembersLayout }],
              configLayoutTreePositions: [1],
              default: null,
              error: null,
              layout: null,
              layoutIndex: 0,
              loading: null,
              name: "modal",
              notFound: null,
              notFounds: slotNotFounds.map((position) => ({
                default: position === 0 ? SlotNotFound : MembersNotFound,
              })),
              notFoundTreePositions: slotNotFounds,
              page: { default: SlotPage },
              routeSegments: ["members"],
            },
          },
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/members",
        rootNotFoundModule: null,
      });
    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/");
    const layoutNotFoundBoundaries = (slot: unknown) => {
      // The members layout's notFound() reaches the boundary outside it.
      const invoker = findElementByTypeName(slot, "SlotLayoutInvoker");
      if (!invoker) throw new Error("expected the members layout's invoker");
      try {
        (invoker.type as () => unknown)();
      } catch (error) {
        const digest = "NEXT_HTTP_ERROR_FALLBACK;404";
        return resolveAppPageCaughtAccessBoundaries(Object.assign(new Error(digest), { digest }), [
          error,
        ]);
      }
      throw new Error("expected the members layout to throw");
    };

    const slot = buildSlotElements([0, 1])[modalSlotId];
    // The page is caught by the innermost boundary, the members segment's.
    expect(pageElements.at(-1)).toEqual({
      slotLayoutIndex: 0,
      slotNotFoundBoundary: `${modalSlotId}:1`,
    });
    expect(findElementByTypeName(slot, "NotFoundBoundary")?.props.caughtId).toBe(
      `${modalSlotId}:0`,
    );
    expect(layoutNotFoundBoundaries(slot)).toEqual([`${modalSlotId}:0`]);

    // Without a boundary above it, the members layout's notFound() is caught
    // above the layout rendering the slot.
    const membersOnly = buildSlotElements([1])[modalSlotId];
    expect(pageElements.at(-1)?.slotNotFoundBoundary).toBe(`${modalSlotId}:1`);
    expect(layoutNotFoundBoundaries(membersOnly)).toBeNull();
    buildSlotElements([]);
    expect(pageElements.at(-1)).toEqual({ slotLayoutIndex: 0, slotNotFoundBoundary: undefined });
  });

  it("leaves an unmatched slot's default.tsx outside the slot's not-found boundaries", async () => {
    // Next.js renders an unmatched slot as a `__DEFAULT__` segment carrying
    // only the default page, so the slot directory's not-found.tsx never
    // catches the default's notFound(): it is caught above the layout
    // rendering the slot, on the client and in the document.
    vi.doMock("../packages/vinext/src/server/app-render-dependency.js", async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      renderAfterAppDependencies: (children: ReactNode) => children,
    }));
    const wiringSpecifier =
      "../packages/vinext/src/server/app-page-route-wiring.js?slot-default-not-found";
    const {
      buildAppPageElements: buildElements,
    }: typeof import("../packages/vinext/src/server/app-page-route-wiring.js") = await import(
      /* @vite-ignore */ wiringSpecifier
    );
    vi.doUnmock("../packages/vinext/src/server/app-render-dependency.js");
    function SlotDefault(): ReactNode {
      notFound();
    }
    function SlotNotFound() {
      return createElement("p", null, "slot not found");
    }
    const pageElements: {
      component: unknown;
      slotLayoutIndex?: number;
      slotNotFoundBoundary?: string;
    }[] = [];
    const buildSlotElements = (page: AppPageModule | null) =>
      buildElements({
        createPageElement(component, props, slotLayoutIndex, slotNotFoundBoundary) {
          pageElements.push({ component, slotLayoutIndex, slotNotFoundBoundary });
          return createElement(component, props);
        },
        element: createElement(PageProbe),
        makeThenableParams(value) {
          return Promise.resolve(value);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: [],
          slots: {
            modal: {
              default: { default: SlotDefault },
              error: null,
              layout: null,
              layoutIndex: 0,
              loading: null,
              name: "modal",
              notFound: { default: SlotNotFound },
              notFoundTreePosition: 0,
              notFounds: [{ default: SlotNotFound }],
              notFoundTreePositions: [0],
              page,
              routeSegments: page ? [] : null,
            },
          },
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/",
        rootNotFoundModule: null,
      });
    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/");

    const defaultSlot = buildSlotElements(null)[modalSlotId];
    expect(pageElements.at(-1)).toEqual({
      component: SlotDefault,
      slotLayoutIndex: 0,
      slotNotFoundBoundary: undefined,
    });
    expect(findElementByTypeName(defaultSlot, "NotFoundBoundary")).toBeNull();

    // The slot's page is still caught by the slot's own boundary.
    const pageSlot = buildSlotElements({ default: SlotPage })[modalSlotId];
    expect(pageElements.at(-1)).toEqual({
      component: SlotPage,
      slotLayoutIndex: 0,
      slotNotFoundBoundary: `${modalSlotId}:0`,
    });
    expect(findElementByTypeName(pageSlot, "NotFoundBoundary")?.props.caughtId).toBe(
      `${modalSlotId}:0`,
    );
  });

  it("uses intercepted override segments for named slot reset boundaries", async () => {
    function SlotError() {
      return createElement("div", null, "slot error");
    }

    const buildInterceptedElements = (params: { username: string; id: string }) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(value) {
          return Promise.resolve(value);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [],
          layouts: [],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: [],
          slots: {
            modal: {
              default: null,
              error: { default: SlotError },
              layout: null,
              layoutIndex: -1,
              loading: null,
              name: "modal",
              page: null,
              routeSegments: null,
            },
          },
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/interception-dyn-seg",
        rootNotFoundModule: null,
        slotOverrides: {
          modal: {
            pageModule: { default: SlotPage },
            params,
            routeSegments: ["(group)", "[username]", "(nested)", "[id]"],
          },
        },
      });

    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/");
    const fooElements = buildInterceptedElements({ username: "foo", id: "1" });
    const fooOtherIdElements = buildInterceptedElements({ username: "foo", id: "2" });
    const barElements = buildInterceptedElements({ username: "bar", id: "2" });
    const fooBoundary = findElementByTypeName(fooElements[modalSlotId], "ErrorBoundary");
    const barBoundary = findElementByTypeName(barElements[modalSlotId], "ErrorBoundary");

    expect(fooBoundary?.props.resetKey).toBe(JSON.stringify(["username|foo|d", "id|1|d"]));
    expect(barBoundary?.props.resetKey).toBe(JSON.stringify(["username|bar|d", "id|2|d"]));
    expect(barBoundary?.props.resetKey).not.toBe(fooBoundary?.props.resetKey);
    const fooIdentity =
      AppElementsWire.readMetadata(fooElements).bfcacheSegmentIdentities[modalSlotId];
    const barIdentity =
      AppElementsWire.readMetadata(barElements).bfcacheSegmentIdentities[modalSlotId];
    const fooOtherIdIdentity =
      AppElementsWire.readMetadata(fooOtherIdElements).bfcacheSegmentIdentities[modalSlotId];
    const repeatedFooIdentity = AppElementsWire.readMetadata(
      buildInterceptedElements({ username: "foo", id: "1" }),
    ).bfcacheSegmentIdentities[modalSlotId];

    expect(fooIdentity).toBeTypeOf("string");
    expect(barIdentity).toBeTypeOf("string");
    expect(fooIdentity).not.toBe(fooBoundary?.props.resetKey);
    expect(barIdentity).not.toBe(barBoundary?.props.resetKey);
    expect(barIdentity).toBe(fooIdentity);
    expect(fooOtherIdIdentity).toBe(fooIdentity);
    expect(repeatedFooIdentity).toBe(fooIdentity);

    const fooIdentities = AppElementsWire.readMetadata(fooElements).bfcacheSegmentIdentities;
    const fooOtherIdIdentities =
      AppElementsWire.readMetadata(fooOtherIdElements).bfcacheSegmentIdentities;
    const nestedSegmentIds = Object.keys(fooIdentities)
      .filter((id) => id.startsWith("slot:\0vinext_bfcache_segment_"))
      .sort();
    expect(nestedSegmentIds).toHaveLength(5);
    const [
      outerGroupSegmentId,
      usernameSegmentId,
      nestedGroupSegmentId,
      idSegmentId,
      pageSegmentId,
    ] = nestedSegmentIds;
    expect(fooOtherIdIdentities[outerGroupSegmentId]).toBe(fooIdentities[outerGroupSegmentId]);
    expect(fooOtherIdIdentities[usernameSegmentId]).toBe(fooIdentities[usernameSegmentId]);
    expect(fooOtherIdIdentities[nestedGroupSegmentId]).toBe(fooIdentities[nestedGroupSegmentId]);
    expect(fooOtherIdIdentities[idSegmentId]).not.toBe(fooIdentities[idSegmentId]);
    expect(fooOtherIdIdentities[pageSegmentId]).not.toBe(fooIdentities[pageSegmentId]);

    const fooBfcacheIds = createNextBfcacheIdMap({
      current: {},
      currentElements: fooElements,
      elements: fooElements,
    });
    const fooOtherIdBfcacheIds = createNextBfcacheIdMap({
      current: fooBfcacheIds,
      currentElements: fooElements,
      elements: fooOtherIdElements,
    });
    expect(fooOtherIdBfcacheIds[modalSlotId]).toBe(fooBfcacheIds[modalSlotId]);
    expect(fooOtherIdBfcacheIds[outerGroupSegmentId]).toBe(fooBfcacheIds[outerGroupSegmentId]);
    expect(fooOtherIdBfcacheIds[usernameSegmentId]).toBe(fooBfcacheIds[usernameSegmentId]);
    expect(fooOtherIdBfcacheIds[nestedGroupSegmentId]).toBe(fooBfcacheIds[nestedGroupSegmentId]);
    expect(fooOtherIdBfcacheIds[idSegmentId]).not.toBe(fooBfcacheIds[idSegmentId]);

    const missingProofElements = { ...fooOtherIdElements };
    delete missingProofElements[APP_BFCACHE_SEGMENT_IDENTITIES_KEY];
    const missingProofIds = createNextBfcacheIdMap({
      current: fooBfcacheIds,
      currentElements: fooElements,
      elements: missingProofElements,
    });
    expect(missingProofIds[idSegmentId]).toMatch(/^_b_\d+_$/);
    expect(missingProofIds[idSegmentId]).not.toBe(fooBfcacheIds[idSegmentId]);

    const previousCacheComponents = process.env.__NEXT_CACHE_COMPONENTS;
    process.env.__NEXT_CACHE_COMPONENTS = "true";
    try {
      const cachedElements = buildInterceptedElements({ username: "foo", id: "1" });
      expect(
        findElementByTypeName(cachedElements[modalSlotId], "BfcacheSegmentBoundary")?.props
          .stateKey,
      ).toBe("(group)");
      expect(
        findElementByTypeName(cachedElements[modalSlotId], "BfcacheSegmentBoundary")?.props.id,
      ).toBe(outerGroupSegmentId);
    } finally {
      if (previousCacheComponents === undefined) {
        delete process.env.__NEXT_CACHE_COMPONENTS;
      } else {
        process.env.__NEXT_CACHE_COMPONENTS = previousCacheComponents;
      }
    }
  });

  it("gives each slot BFCache entry its own copy of the boundaries of the segment above it", () => {
    // Like Next.js's per-entry boundaries, an error caught in one entry of a
    // level leaves that level's hidden entries mounted.
    function SlotError() {
      return createElement("p", null, "slot error");
    }
    function PhotosError() {
      return createElement("p", null, "photos error");
    }
    function PhotoError() {
      return createElement("p", null, "photo error");
    }
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(value) {
        return Promise.resolve(value);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [],
        layouts: [],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: [],
        slots: {
          modal: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: -1,
            loading: null,
            name: "modal",
            page: null,
            routeSegments: null,
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/photos/1",
      rootNotFoundModule: null,
      slotOverrides: {
        modal: {
          branchSegments: ["photos", "[id]"],
          errorModules: [{ default: SlotError }, { default: PhotosError }, { default: PhotoError }],
          errorTreePositions: [0, 1, 2],
          identitySegments: toSemanticSegments(["(.)photos", "[id]"]),
          pageModule: { default: SlotPage },
          params: { id: "1" },
          routeSegments: ["photos", "[id]"],
        },
      },
    });

    const spine: string[] = [];
    findElement(elements[AppElementsWire.encodeSlotId("modal", "/")], (element) => {
      const typeName = getElementTypeName(element.type);
      if (typeName === "BfcacheSegmentBoundary") {
        spine.push(`entry ${String(element.props.stateKey)}`);
      } else if (typeName === "ErrorBoundary") {
        spine.push(`error ${getElementTypeName(element.props.fallback)}`);
      }
      return false;
    });
    expect(spine).toEqual([
      `entry ${JSON.stringify(["(.)", "photos"])}`,
      "error SlotError",
      "entry id|1|d",
      "error PhotosError",
      "entry __PAGE__",
      "error PhotoError",
    ]);
  });

  it("wraps a named slot's page in the error boundaries of its own segments", () => {
    // An error.tsx inside a slot catches in its own segment, so hidden
    // entries above it stay mounted, as for an intercepted slot branch.
    function SlotError() {
      return createElement("p", null, "slot error");
    }
    function PhotoError() {
      return createElement("p", null, "photo error");
    }
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(value) {
        return Promise.resolve(value);
      },
      matchedParams: { id: "1" },
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [],
        layouts: [],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: [],
        slots: {
          modal: {
            default: null,
            error: { default: SlotError },
            errors: [{ default: SlotError }, { default: PhotoError }],
            errorTreePositions: [0, 2],
            layout: null,
            layoutIndex: -1,
            loading: null,
            name: "modal",
            page: { default: SlotPage },
            routeSegments: ["photos", "[id]"],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/photos/1",
      rootNotFoundModule: null,
    });

    const spine: string[] = [];
    findElement(elements[AppElementsWire.encodeSlotId("modal", "/")], (element) => {
      const typeName = getElementTypeName(element.type);
      if (typeName === "BfcacheSegmentBoundary") {
        spine.push(`entry ${String(element.props.stateKey)}`);
      } else if (typeName === "ErrorBoundary") {
        spine.push(`error ${getElementTypeName(element.props.fallback)}`);
      }
      return false;
    });
    expect(spine).toEqual([
      "entry photos",
      "error SlotError",
      "entry id|1|d",
      "entry __PAGE__",
      "error PhotoError",
    ]);
  });

  it("retains matching intercepted layouts with marker-bearing branch segments", () => {
    function PhotosLayout(props: { children?: ReactNode }) {
      return createElement("section", { "data-photos-layout": true }, props.children);
    }

    function AlbumLayout(props: { children?: ReactNode }) {
      return createElement("section", { "data-album-layout": true }, props.children);
    }

    const buildElements = (album: string, id: string) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(value) {
          return Promise.resolve(value);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [],
          layouts: [],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: [],
          slots: {
            modal: {
              default: null,
              error: null,
              layout: null,
              layoutIndex: -1,
              loading: null,
              name: "modal",
              page: null,
              routeSegments: null,
            },
          },
          templateTreePositions: [],
          templates: [],
        },
        routePath: `/photos/${album}/${id}`,
        rootNotFoundModule: null,
        slotOverrides: {
          modal: {
            branchSegments: ["photos", "[album]", "[id]"],
            identitySegments: toSemanticSegments(["(.)photos", "[album]", "[id]"]),
            layoutModules: [
              { default: PhotosLayout } as AppPageModule,
              { default: AlbumLayout } as AppPageModule,
            ],
            layoutSegments: [["(.)photos"], ["(.)photos", "[album]"]],
            pageModule: { default: SlotPage },
            params: { album, id },
            routeSegments: ["photos", "[album]", "[id]"],
          },
        },
      });

    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/");
    const firstElements = buildElements("a", "1");
    const changedLeafElements = buildElements("a", "2");
    const firstIdentities = AppElementsWire.readMetadata(firstElements).bfcacheSegmentIdentities;
    const changedLeafIdentities =
      AppElementsWire.readMetadata(changedLeafElements).bfcacheSegmentIdentities;
    const nestedIds = Object.keys(firstIdentities)
      .filter((id) => id.startsWith("slot:\0vinext_bfcache_segment_"))
      .sort();

    expect(nestedIds).toHaveLength(4);
    const [photosSegmentId, albumSegmentId, idSegmentId, pageSegmentId] = nestedIds;
    const slotElement = firstElements[modalSlotId];
    expect(isValidElement(slotElement) && getElementTypeName(slotElement.type)).toBe(
      "BfcacheSegmentBoundary",
    );
    expect(isValidElement<Record<string, unknown>>(slotElement) ? slotElement.props.id : null).toBe(
      photosSegmentId,
    );
    expect(findElementByTypeName(slotElement, "PhotosLayout")).not.toBeNull();
    expect(findElementByTypeName(slotElement, "AlbumLayout")).not.toBeNull();
    expect(
      findElement(
        slotElement,
        (element) =>
          getElementTypeName(element.type) === "BfcacheSegmentBoundary" &&
          element.props.id === albumSegmentId,
      )?.props.stateKey,
    ).toBe("album|a|d");
    expect(
      findElement(
        slotElement,
        (element) =>
          getElementTypeName(element.type) === "BfcacheSegmentBoundary" &&
          element.props.id === idSegmentId,
      )?.props.stateKey,
    ).toBe("id|1|d");
    expect(changedLeafIdentities[albumSegmentId]).toBe(firstIdentities[albumSegmentId]);
    expect(changedLeafIdentities[idSegmentId]).not.toBe(firstIdentities[idSegmentId]);
    expect(changedLeafIdentities[pageSegmentId]).not.toBe(firstIdentities[pageSegmentId]);

    const firstBfcacheIds = createNextBfcacheIdMap({
      current: {},
      currentElements: firstElements,
      elements: firstElements,
    });
    const changedLeafBfcacheIds = createNextBfcacheIdMap({
      current: firstBfcacheIds,
      currentElements: firstElements,
      elements: changedLeafElements,
    });
    expect(changedLeafBfcacheIds[albumSegmentId]).toBe(firstBfcacheIds[albumSegmentId]);
    expect(changedLeafBfcacheIds[idSegmentId]).not.toBe(firstBfcacheIds[idSegmentId]);
  });

  it("preserves source-only interception ancestors and distinguishes conventions", () => {
    function SourceLayout(props: { children?: ReactNode }) {
      return createElement("section", { "data-source-layout": true }, props.children);
    }

    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/");
    const buildElements = (
      sourceId: string,
      targetId: string,
      marker = "(..)photo",
      targetKind = "photo",
    ) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        interception: {
          sourceMatchedUrl: `/source/${sourceId}`,
          sourceRouteId: `route:/source/${sourceId}`,
          slotId: modalSlotId,
          targetMatchedUrl: `/${targetKind}/${targetId}`,
          targetRouteId: `route:/${targetKind}/${targetId}`,
        },
        makeThenableParams(value) {
          return Promise.resolve(value);
        },
        matchedParams: { id: sourceId },
        route: {
          error: null,
          errors: [null],
          ids: {
            layouts: [],
            page: "graph-page:/source/[id]",
            rootBoundary: "graph-root:/",
            route: "graph-route:/source/[id]",
            routeHandler: null,
            slots: { modal: "graph-slot:modal" },
            templates: [],
          },
          layoutTreePositions: [],
          layouts: [],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: ["[id]"],
          slots: {
            modal: {
              default: null,
              error: null,
              layout: null,
              layoutIndex: -1,
              loading: null,
              name: "modal",
              page: null,
              routeSegments: null,
            },
          },
          templateTreePositions: [],
          templates: [],
        },
        routePath: `/${targetKind}/${targetId}`,
        rootNotFoundModule: null,
        semanticInterceptionTargetRouteId: `graph-route:/${targetKind}/[id]`,
        slotOverrides: {
          modal: {
            branchSegments: ["[id]", "photo", "[id]"],
            identitySegments: toSemanticSegments(["[id]", marker, "[id]"]),
            layoutModules: [{ default: SourceLayout } as AppPageModule],
            layoutSegments: [["[id]"]],
            pageModule: { default: SlotPage },
            params: { id: targetId },
            routeSegments: ["photo", "[id]"],
          },
        },
      });

    const firstElements = buildElements("source-a", "target-1");
    const changedLeafElements = buildElements("source-a", "target-2");
    const otherSourceElements = buildElements("source-b", "target-1");
    const otherConventionElements = buildElements("source-a", "target-1", "(.)photo");
    const otherTargetElements = buildElements("source-a", "target-1", "(..)video", "video");
    const firstIdentities = AppElementsWire.readMetadata(firstElements).bfcacheSegmentIdentities;
    const changedLeafIdentities =
      AppElementsWire.readMetadata(changedLeafElements).bfcacheSegmentIdentities;
    const otherConventionIdentities =
      AppElementsWire.readMetadata(otherConventionElements).bfcacheSegmentIdentities;
    const otherSourceIdentities =
      AppElementsWire.readMetadata(otherSourceElements).bfcacheSegmentIdentities;
    const otherTargetIdentities =
      AppElementsWire.readMetadata(otherTargetElements).bfcacheSegmentIdentities;
    const nestedIds = Object.keys(firstIdentities)
      .filter((id) => id.startsWith("slot:\0vinext_bfcache_segment_"))
      .sort();

    expect(nestedIds).toHaveLength(4);
    const [sourceSegmentId, targetSegmentId, leafSegmentId, pageSegmentId] = nestedIds;
    expect(isValidElement(firstElements[modalSlotId])).toBe(true);
    expect(getElementTypeName((firstElements[modalSlotId] as ReactElement).type)).toBe(
      "BfcacheSegmentBoundary",
    );
    expect(findElementByTypeName(firstElements[modalSlotId], "SourceLayout")).not.toBeNull();
    expect(changedLeafIdentities[modalSlotId]).toBe(firstIdentities[modalSlotId]);
    expect(changedLeafIdentities[sourceSegmentId]).toBe(firstIdentities[sourceSegmentId]);
    expect(changedLeafIdentities[targetSegmentId]).toBe(firstIdentities[targetSegmentId]);
    expect(changedLeafIdentities[leafSegmentId]).not.toBe(firstIdentities[leafSegmentId]);
    expect(changedLeafIdentities[pageSegmentId]).not.toBe(firstIdentities[pageSegmentId]);
    expect(otherSourceIdentities[modalSlotId]).toBe(firstIdentities[modalSlotId]);
    expect(otherSourceIdentities[sourceSegmentId]).not.toBe(firstIdentities[sourceSegmentId]);
    expect(otherTargetIdentities[sourceSegmentId]).toBe(firstIdentities[sourceSegmentId]);
    expect(otherTargetIdentities[targetSegmentId]).not.toBe(firstIdentities[targetSegmentId]);
    expect(otherConventionIdentities[targetSegmentId]).not.toBe(firstIdentities[targetSegmentId]);
    expect(otherConventionIdentities[leafSegmentId]).not.toBe(firstIdentities[leafSegmentId]);
  });

  it.each([
    ["short", ["(.)photo"]],
    ["long", ["(.)photo", "[id]", "extra"]],
  ])("omits authoritative proof for %s interception identity metadata", (_, identitySegments) => {
    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/");
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(value) {
        return Promise.resolve(value);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [],
        layouts: [],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: [],
        slots: {
          modal: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: -1,
            loading: null,
            name: "modal",
            page: null,
            routeSegments: null,
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/photo/1",
      rootNotFoundModule: null,
      slotOverrides: {
        modal: {
          branchSegments: ["photo", "[id]"],
          identitySegments: toSemanticSegments(identitySegments),
          pageModule: { default: SlotPage },
          params: { id: "1" },
          routeSegments: ["photo", "[id]"],
        },
      },
    });
    const identities = AppElementsWire.readMetadata(elements).bfcacheSegmentIdentities;
    const fallbackBoundary = findElementByTypeName(elements[modalSlotId], "BfcacheSegmentBoundary");

    expect(identities[modalSlotId]).toBeUndefined();
    expect(
      Object.keys(identities).some((id) => id.startsWith("slot:\0vinext_bfcache_segment_")),
    ).toBe(false);
    expect(fallbackBoundary?.props.stateKey).toBe(JSON.stringify(["photo", "id|1|d"]));
  });

  it("emits opaque slot identities from effective route facts", async () => {
    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/");
    const buildSlotElements = (options: {
      defaultModule: AppPageModule | null;
      pageModule: AppPageModule | null;
      targetPath?: string;
    }) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(value) {
          return Promise.resolve(value);
        },
        matchedParams: { id: "42" },
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [],
          layouts: [],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: ["photos", "[id]"],
          slots: {
            modal: {
              default: options.defaultModule,
              error: null,
              layout: null,
              layoutIndex: -1,
              loading: null,
              name: "modal",
              page: options.pageModule,
              routeSegments: ["photos", "[id]"],
            },
          },
          templateTreePositions: [],
          templates: [],
        },
        ...(options.targetPath
          ? {
              interception: {
                sourceMatchedUrl: "/feed",
                sourceRouteId: "route:/feed",
                slotId: modalSlotId,
                targetMatchedUrl: options.targetPath,
                targetRouteId: `route:${options.targetPath}`,
              },
              interceptionContext: "/feed",
            }
          : {}),
        routePath: "/photos/42",
        rootNotFoundModule: null,
      });

    const activeIdentities = AppElementsWire.readMetadata(
      buildSlotElements({
        defaultModule: null,
        pageModule: { default: SlotPage },
        targetPath: "/photos/42",
      }),
    ).bfcacheSegmentIdentities;
    const changedTargetIdentities = AppElementsWire.readMetadata(
      buildSlotElements({
        defaultModule: null,
        pageModule: { default: SlotPage },
        targetPath: "/photos/43",
      }),
    ).bfcacheSegmentIdentities;
    const defaultIdentities = AppElementsWire.readMetadata(
      buildSlotElements({ defaultModule: { default: SlotPage }, pageModule: null }),
    ).bfcacheSegmentIdentities;
    const unmatchedIdentities = AppElementsWire.readMetadata(
      buildSlotElements({ defaultModule: null, pageModule: null }),
    ).bfcacheSegmentIdentities;
    const firstSegmentId = Object.keys(activeIdentities).find((id) =>
      id.startsWith("slot:\0vinext_bfcache_segment_"),
    );

    expect(firstSegmentId).toBeTypeOf("string");
    if (firstSegmentId === undefined) return;
    expect(activeIdentities[modalSlotId]).toBe(changedTargetIdentities[modalSlotId]);
    expect(activeIdentities[modalSlotId]).toBe(defaultIdentities[modalSlotId]);
    expect(defaultIdentities[modalSlotId]).toBe(unmatchedIdentities[modalSlotId]);
    expect(changedTargetIdentities[firstSegmentId]).toBe(activeIdentities[firstSegmentId]);
    expect(defaultIdentities[firstSegmentId]).not.toBe(activeIdentities[firstSegmentId]);
    expect(unmatchedIdentities[firstSegmentId]).not.toBe(defaultIdentities[firstSegmentId]);
  });

  it("derives BFCache identities from graph semantic ids when available", () => {
    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/");
    const buildElements = (graph: {
      pageId: string | null;
      rootBoundaryId: string;
      routeId: string;
    }) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(value) {
          return Promise.resolve(value);
        },
        matchedParams: { id: "42" },
        route: {
          error: null,
          errors: [null],
          ids: {
            layouts: ["layout:/"],
            page: graph.pageId,
            rootBoundary: graph.rootBoundaryId,
            route: graph.routeId,
            routeHandler: null,
            slots: { modal: "graph-slot:modal" },
            templates: [],
          },
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: ["photos", "[id]"],
          slots: {
            modal: {
              default: null,
              error: null,
              id: modalSlotId,
              layout: null,
              layoutIndex: 0,
              loading: null,
              name: "modal",
              page: { default: SlotPage },
              routeSegments: ["photos", "[id]"],
            },
          },
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/photos/42",
        rootNotFoundModule: null,
      });

    const baseline = AppElementsWire.readMetadata(
      buildElements({
        pageId: "page:/photos/[id]",
        rootBoundaryId: "root-boundary:/",
        routeId: "route:/photos/[id]",
      }),
    ).bfcacheSegmentIdentities;
    const changedGraphIds = AppElementsWire.readMetadata(
      buildElements({
        pageId: "page:/albums/[id]",
        rootBoundaryId: "root-boundary:/",
        routeId: "route:/albums/[id]",
      }),
    ).bfcacheSegmentIdentities;
    const changedRootBoundary = AppElementsWire.readMetadata(
      buildElements({
        pageId: "page:/photos/[id]",
        rootBoundaryId: "root-boundary:/!KHNoZWxsKQ",
        routeId: "route:/photos/[id]",
      }),
    ).bfcacheSegmentIdentities;
    const layoutOnly = AppElementsWire.readMetadata(
      buildElements({
        pageId: null,
        rootBoundaryId: "root-boundary:/",
        routeId: "route:/photos/[id]",
      }),
    ).bfcacheSegmentIdentities;

    expect(changedGraphIds["page:/photos/42"]).not.toBe(baseline["page:/photos/42"]);
    // An unchanged active parallel slot is independent of an unrelated change
    // to the aggregate children route.
    expect(changedGraphIds[modalSlotId]).toBe(baseline[modalSlotId]);
    expect(changedRootBoundary["page:/photos/42"]).not.toBe(baseline["page:/photos/42"]);
    expect(layoutOnly["page:/photos/42"]).toBeDefined();
    expect(JSON.parse(baseline[modalSlotId])[1]).toBe("graph-slot:modal");
  });

  it.each([false, true])(
    "binds nested slot identities to their dynamic owner with cacheComponents=%s",
    (cacheComponents) => {
      const previousCacheComponents = process.env.__NEXT_CACHE_COMPONENTS;
      if (cacheComponents) {
        process.env.__NEXT_CACHE_COMPONENTS = "true";
      } else {
        delete process.env.__NEXT_CACHE_COMPONENTS;
      }

      try {
        const modalSlotId = AppElementsWire.encodeSlotId("modal", "/[teamID]");
        const buildElements = (teamID: string, catchAll: string) =>
          buildAppPageElements({
            element: createElement(PageProbe),
            makeThenableParams(value) {
              return Promise.resolve(value);
            },
            matchedParams: { catchAll: [catchAll], teamID },
            route: {
              error: null,
              errors: [null],
              ids: {
                layouts: ["graph-layout:/", "graph-layout:/$d$teamID"],
                page: "graph-page:/[teamID]/dashboard",
                rootBoundary: "graph-root:/",
                route: "graph-route:/[teamID]/dashboard",
                routeHandler: null,
                slots: { modal: "graph-slot:modal" },
                templates: [],
              },
              layoutTreePositions: [0, 1],
              layouts: [{ default: RootLayout }, { default: RootLayout }],
              loading: null,
              notFound: null,
              notFounds: [null],
              routeSegments: ["[teamID]", "dashboard"],
              slots: {
                modal: {
                  default: null,
                  error: null,
                  id: modalSlotId,
                  layout: null,
                  layoutIndex: 1,
                  loading: null,
                  name: "modal",
                  ownerTreePosition: 1,
                  page: { default: SlotPage },
                  routeSegments: ["projects", "[...catchAll]"],
                },
              },
              templateTreePositions: [],
              templates: [],
            },
            routePath: `/${teamID}/dashboard`,
            rootNotFoundModule: null,
          });

        const alphaElements = buildElements("alpha", "same");
        const betaElements = buildElements("beta", "same");
        const alphaOtherLeafElements = buildElements("alpha", "other");
        const alphaIdentities =
          AppElementsWire.readMetadata(alphaElements).bfcacheSegmentIdentities;
        const betaIdentities = AppElementsWire.readMetadata(betaElements).bfcacheSegmentIdentities;
        const alphaOtherLeafIdentities =
          AppElementsWire.readMetadata(alphaOtherLeafElements).bfcacheSegmentIdentities;
        const nestedSegmentId = Object.keys(alphaIdentities)
          .filter((id) => id.startsWith("slot:\0vinext_bfcache_segment_"))
          .sort()
          .at(-1);

        expect(nestedSegmentId).toBeTypeOf("string");
        if (nestedSegmentId === undefined) return;
        expect(betaIdentities[modalSlotId]).not.toBe(alphaIdentities[modalSlotId]);
        expect(betaIdentities[nestedSegmentId]).not.toBe(alphaIdentities[nestedSegmentId]);
        expect(alphaOtherLeafIdentities[modalSlotId]).toBe(alphaIdentities[modalSlotId]);
        expect(alphaOtherLeafIdentities[nestedSegmentId]).not.toBe(
          alphaIdentities[nestedSegmentId],
        );

        const alphaBfcacheIds = createNextBfcacheIdMap({
          current: {},
          currentElements: alphaElements,
          elements: alphaElements,
        });
        const betaBfcacheIds = createNextBfcacheIdMap({
          current: alphaBfcacheIds,
          currentElements: alphaElements,
          elements: betaElements,
        });
        expect(betaBfcacheIds[modalSlotId]).not.toBe(alphaBfcacheIds[modalSlotId]);
        expect(betaBfcacheIds[nestedSegmentId]).not.toBe(alphaBfcacheIds[nestedSegmentId]);
      } finally {
        if (previousCacheComponents === undefined) {
          delete process.env.__NEXT_CACHE_COMPONENTS;
        } else {
          process.env.__NEXT_CACHE_COMPONENTS = previousCacheComponents;
        }
      }
    },
  );

  it.each([false, true])(
    "retains named-slot route-group ownership with cacheComponents=%s",
    (cacheComponents) => {
      const previousCacheComponents = process.env.__NEXT_CACHE_COMPONENTS;
      if (cacheComponents) {
        process.env.__NEXT_CACHE_COMPONENTS = "true";
      } else {
        delete process.env.__NEXT_CACHE_COMPONENTS;
      }

      try {
        const panelSlotId = AppElementsWire.encodeSlotId("panel", "/");
        const buildElements = (id: string) =>
          buildAppPageElements({
            element: createElement(PageProbe),
            makeThenableParams(value) {
              return Promise.resolve(value);
            },
            matchedParams: { id },
            route: {
              error: null,
              errors: [null],
              ids: {
                layouts: [],
                page: "graph-page:/dashboard",
                rootBoundary: "graph-root:/",
                route: "graph-route:/dashboard",
                routeHandler: null,
                slots: { panel: "graph-slot:panel" },
                templates: [],
              },
              layoutTreePositions: [],
              layouts: [],
              loading: null,
              notFound: null,
              notFounds: [null],
              routeSegments: ["dashboard"],
              slots: {
                panel: {
                  configLayouts: [{ default: GroupLayout }],
                  configLayoutTreePositions: [1],
                  default: null,
                  error: null,
                  id: panelSlotId,
                  layout: { default: SlotLayout },
                  layoutIndex: -1,
                  loading: null,
                  name: "panel",
                  page: { default: SlotPage },
                  routeSegments: ["(shared)", "[id]"],
                },
              },
              templateTreePositions: [],
              templates: [],
            },
            routePath: `/dashboard/${id}`,
            rootNotFoundModule: null,
          });

        const firstElements = buildElements("a");
        const secondElements = buildElements("b");
        const firstIdentities =
          AppElementsWire.readMetadata(firstElements).bfcacheSegmentIdentities;
        const secondIdentities =
          AppElementsWire.readMetadata(secondElements).bfcacheSegmentIdentities;
        const nestedSegmentIds = Object.keys(firstIdentities)
          .filter((candidate) => candidate.startsWith("slot:\0vinext_bfcache_segment_"))
          .sort();
        const groupSegmentId = nestedSegmentIds[0];
        const nestedSegmentId = nestedSegmentIds[1];

        // The group and [id] levels, then the page's.
        expect(nestedSegmentIds).toHaveLength(3);
        expect(nestedSegmentId).toBeTypeOf("string");
        if (nestedSegmentId === undefined) return;
        expect(firstIdentities[panelSlotId]).toBe(secondIdentities[panelSlotId]);
        expect(firstIdentities[nestedSegmentId]).not.toBe(secondIdentities[nestedSegmentId]);
        expect(
          isValidElement(firstElements[panelSlotId]) &&
            getElementTypeName(firstElements[panelSlotId].type),
        ).toBe("SlotLayout");
        expect(findElementByTypeName(firstElements[panelSlotId], "GroupLayout")).not.toBeNull();

        const firstSegmentBoundary = findElement(
          firstElements[panelSlotId],
          (element) =>
            getElementTypeName(element.type) === "BfcacheSegmentBoundary" &&
            element.props.id === groupSegmentId,
        );
        expect(firstSegmentBoundary?.props.stateKey).toBe("(shared)");
      } finally {
        if (previousCacheComponents === undefined) {
          delete process.env.__NEXT_CACHE_COMPONENTS;
        } else {
          process.env.__NEXT_CACHE_COMPONENTS = previousCacheComponents;
        }
      }
    },
  );

  it("keys a named slot's first dynamic segment without cache components", () => {
    const previousCacheComponents = process.env.__NEXT_CACHE_COMPONENTS;
    delete process.env.__NEXT_CACHE_COMPONENTS;
    try {
      const panelSlotId = AppElementsWire.encodeSlotId("panel", "/");
      const buildElements = (id: string) =>
        buildAppPageElements({
          element: createElement(PageProbe),
          makeThenableParams(value) {
            return Promise.resolve(value);
          },
          matchedParams: { id },
          route: {
            error: null,
            errors: [null],
            layoutTreePositions: [],
            layouts: [],
            loading: null,
            notFound: null,
            notFounds: [null],
            routeSegments: [],
            slots: {
              panel: {
                default: null,
                error: null,
                layout: null,
                layoutIndex: -1,
                loading: null,
                name: "panel",
                page: { default: SlotPage },
                routeSegments: ["[id]"],
              },
            },
            templateTreePositions: [],
            templates: [],
          },
          routePath: `/panel/${id}`,
          rootNotFoundModule: null,
        });

      const firstElements = buildElements("a");
      const secondElements = buildElements("b");
      const firstIdentities = AppElementsWire.readMetadata(firstElements).bfcacheSegmentIdentities;
      const secondIdentities =
        AppElementsWire.readMetadata(secondElements).bfcacheSegmentIdentities;
      const firstSegmentId = Object.keys(firstIdentities).find((id) =>
        id.startsWith("slot:\0vinext_bfcache_segment_"),
      );
      expect(firstSegmentId).toBeTypeOf("string");
      if (firstSegmentId === undefined) return;
      const firstSegmentBoundary = findElement(
        firstElements[panelSlotId],
        (element) =>
          getElementTypeName(element.type) === "BfcacheSegmentBoundary" &&
          element.props.id === firstSegmentId,
      );

      expect(secondIdentities[panelSlotId]).toBe(firstIdentities[panelSlotId]);
      expect(secondIdentities[firstSegmentId]).not.toBe(firstIdentities[firstSegmentId]);
      expect(firstSegmentBoundary?.props.stateKey).toBe("id|a|d");
    } finally {
      if (previousCacheComponents === undefined) {
        delete process.env.__NEXT_CACHE_COMPONENTS;
      } else {
        process.env.__NEXT_CACHE_COMPONENTS = previousCacheComponents;
      }
    }
  });

  it("keys an empty named-slot branch by its dynamic owner without cache components", () => {
    const previousCacheComponents = process.env.__NEXT_CACHE_COMPONENTS;
    delete process.env.__NEXT_CACHE_COMPONENTS;
    try {
      const panelSlotId = AppElementsWire.encodeSlotId("panel", "/");
      const buildElements = (team: string) =>
        buildAppPageElements({
          element: createElement(PageProbe),
          makeThenableParams(value) {
            return Promise.resolve(value);
          },
          matchedParams: { team },
          route: {
            error: null,
            errors: [null],
            ids: {
              layouts: [],
              page: "graph-page:/[team]",
              rootBoundary: "graph-root:/",
              route: "graph-route:/[team]",
              routeHandler: null,
              slots: { panel: "graph-slot:panel" },
              templates: [],
            },
            layoutTreePositions: [],
            layouts: [],
            loading: null,
            notFound: null,
            notFounds: [null],
            routeSegments: ["[team]"],
            slots: {
              panel: {
                default: null,
                error: null,
                id: panelSlotId,
                layout: null,
                layoutIndex: -1,
                loading: null,
                name: "panel",
                ownerTreePosition: 1,
                page: { default: SlotPage },
                routeSegments: [],
              },
            },
            templateTreePositions: [],
            templates: [],
          },
          routePath: `/${team}`,
          rootNotFoundModule: null,
        });

      const firstElements = buildElements("a");
      const secondElements = buildElements("b");
      const firstIdentities = AppElementsWire.readMetadata(firstElements).bfcacheSegmentIdentities;
      const secondIdentities =
        AppElementsWire.readMetadata(secondElements).bfcacheSegmentIdentities;
      const branchSegmentId = Object.keys(firstIdentities).find((id) =>
        id.startsWith("slot:\0vinext_bfcache_segment_"),
      );
      expect(branchSegmentId).toBeTypeOf("string");
      if (branchSegmentId === undefined) return;
      const ownerBoundary = findElement(
        firstElements[panelSlotId],
        (element) =>
          getElementTypeName(element.type) === "BfcacheSegmentBoundary" &&
          element.props.id === branchSegmentId,
      );

      expect(secondIdentities[panelSlotId]).not.toBe(firstIdentities[panelSlotId]);
      expect(secondIdentities[branchSegmentId]).not.toBe(firstIdentities[branchSegmentId]);
      expect(ownerBoundary?.props.stateKey).toBe("active");
    } finally {
      if (previousCacheComponents === undefined) {
        delete process.env.__NEXT_CACHE_COMPONENTS;
      } else {
        process.env.__NEXT_CACHE_COMPONENTS = previousCacheComponents;
      }
    }
  });

  it("separates empty active and default slot branches without cache components", () => {
    const previousCacheComponents = process.env.__NEXT_CACHE_COMPONENTS;
    delete process.env.__NEXT_CACHE_COMPONENTS;
    try {
      const panelSlotId = AppElementsWire.encodeSlotId("panel", "/");
      const buildElements = (active: boolean) =>
        buildAppPageElements({
          element: createElement(PageProbe),
          makeThenableParams(value) {
            return Promise.resolve(value);
          },
          matchedParams: {},
          route: {
            error: null,
            errors: [null],
            layoutTreePositions: [],
            layouts: [],
            loading: null,
            notFound: null,
            notFounds: [null],
            routeSegments: [],
            slots: {
              panel: {
                default: active ? null : { default: SlotPage },
                error: null,
                layout: null,
                layoutIndex: -1,
                loading: null,
                name: "panel",
                page: active ? { default: SlotPage } : null,
                routeSegments: [],
              },
            },
            templateTreePositions: [],
            templates: [],
          },
          routePath: "/",
          rootNotFoundModule: null,
        });

      const activeElements = buildElements(true);
      const defaultElements = buildElements(false);
      const activeIdentities =
        AppElementsWire.readMetadata(activeElements).bfcacheSegmentIdentities;
      const defaultIdentities =
        AppElementsWire.readMetadata(defaultElements).bfcacheSegmentIdentities;
      const branchSegmentId = Object.keys(activeIdentities).find((id) =>
        id.startsWith("slot:\0vinext_bfcache_segment_"),
      );

      expect(branchSegmentId).toBeTypeOf("string");
      if (branchSegmentId === undefined) return;
      expect(defaultIdentities[panelSlotId]).toBe(activeIdentities[panelSlotId]);
      expect(defaultIdentities[branchSegmentId]).not.toBe(activeIdentities[branchSegmentId]);
      expect(
        findElementByTypeName(activeElements[panelSlotId], "BfcacheSegmentBoundary")?.props
          .stateKey,
      ).toBe("active");
      expect(
        findElementByTypeName(defaultElements[panelSlotId], "BfcacheSegmentBoundary")?.props
          .stateKey,
      ).toBe("default");
    } finally {
      if (previousCacheComponents === undefined) {
        delete process.env.__NEXT_CACHE_COMPONENTS;
      } else {
        process.env.__NEXT_CACHE_COMPONENTS = previousCacheComponents;
      }
    }
  });

  it("does not over-key intercepted segments by leaf route ids", () => {
    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/");
    const buildIdentity = (
      wireTargetRouteId: string,
      semanticTargetRouteId: string | null,
      sourceId = "a",
    ): string | undefined => {
      const elements = buildAppPageElements({
        element: createElement(PageProbe),
        interception: {
          sourceMatchedUrl: "/feed",
          sourceRouteId: "route:/feed",
          slotId: modalSlotId,
          targetMatchedUrl: "/photos/42",
          targetRouteId: wireTargetRouteId,
        },
        makeThenableParams(value) {
          return Promise.resolve(value);
        },
        matchedParams: { id: "42", sourceId },
        route: {
          error: null,
          errors: [null],
          ids: {
            layouts: ["graph-layout:root"],
            page: "graph-page:/feed",
            rootBoundary: "graph-root:/",
            route: "graph-route:/feed/[sourceId]",
            routeHandler: null,
            slots: { modal: "graph-slot:modal" },
            templates: [],
          },
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: ["feed", "[sourceId]"],
          slots: {
            modal: {
              default: null,
              error: null,
              id: "transport-independent-slot-id",
              layout: null,
              layoutIndex: 0,
              loading: null,
              name: "modal",
              page: { default: SlotPage },
              routeSegments: ["photos", "[id]"],
            },
          },
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/photos/42",
        rootNotFoundModule: null,
        semanticInterceptionTargetRouteId: semanticTargetRouteId,
      });
      const identities = elements[AppElementsWire.keys.bfcacheSegmentIdentities];
      if (typeof identities !== "object" || identities === null || Array.isArray(identities)) {
        throw new Error("Expected BFCache identity metadata");
      }
      const identityId = Object.keys(identities).find((id) =>
        id.startsWith("slot:\0vinext_bfcache_segment_"),
      );
      const identity = identityId
        ? (identities as Readonly<Record<string, unknown>>)[identityId]
        : undefined;
      if (identity !== undefined && typeof identity !== "string") {
        throw new Error("Expected modal BFCache identity");
      }
      return identity;
    };

    const baseline = buildIdentity("route:/photos/42", "graph-route:/photos/[id]");
    const changedWireId = buildIdentity(
      "route:/transport-format-changed/photos/42",
      "graph-route:/photos/[id]",
    );
    const changedGraphId = buildIdentity("route:/photos/42", "graph-route:/albums/[id]");
    const changedSourceParams = buildIdentity("route:/photos/42", "graph-route:/photos/[id]", "b");
    const missingGraphId = buildIdentity("route:/photos/42", null);

    expect(changedWireId).toBe(baseline);
    expect(changedGraphId).toBe(baseline);
    // Next.js keys named-slot Activity from the slot's active segment. Opening
    // the same interception target from another source instance must retain
    // the slot identity; the parent route owns source-state separation.
    expect(changedSourceParams).toBe(baseline);
    expect(missingGraphId).toBeDefined();
    expect(baseline).toBeDefined();
    if (baseline === undefined) return;
    expect(JSON.parse(baseline)).toMatchObject({
      1: "graph-slot:modal",
      2: "graph-layout:root",
      4: null,
      5: null,
    });
  });

  it("retains an intercepted target's shared physical segment identities", () => {
    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/");
    const buildIdentities = (
      identitySegments: string[],
      targetRouteId: string,
    ): Readonly<Record<string, string>> => {
      const elements = buildAppPageElements({
        element: createElement(PageProbe),
        interception: {
          sourceMatchedUrl: "/feed",
          sourceRouteId: "route:/feed",
          slotId: modalSlotId,
          targetMatchedUrl: "/photo/42",
          targetRouteId: "route:/photo/42",
        },
        makeThenableParams(value) {
          return Promise.resolve(value);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null],
          ids: {
            layouts: ["graph-layout:root"],
            page: "graph-page:/feed",
            rootBoundary: "graph-root:/",
            route: "graph-route:/feed",
            routeHandler: null,
            slots: { modal: "graph-slot:modal" },
            templates: [],
          },
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: ["feed"],
          slots: {
            modal: {
              default: null,
              error: null,
              id: modalSlotId,
              layout: null,
              layoutIndex: 0,
              loading: null,
              name: "modal",
              page: null,
              routeSegments: null,
            },
          },
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/photo/42",
        rootNotFoundModule: null,
        semanticInterceptionTargetRouteId: targetRouteId,
        slotOverrides: {
          modal: {
            branchSegments: identitySegments.map((segment) => segment.replace("(.)", "")),
            identitySegments: toSemanticSegments(identitySegments),
            pageModule: { default: SlotPage },
            params: { id: "42" },
            routeSegments: identitySegments.map((segment) => segment.replace("(.)", "")),
          },
        },
      });
      const identities = elements[AppElementsWire.keys.bfcacheSegmentIdentities];
      if (typeof identities !== "object" || identities === null || Array.isArray(identities)) {
        throw new Error("Expected BFCache identity metadata");
      }
      return identities as Readonly<Record<string, string>>;
    };

    const base = buildIdentities(["(.)photo", "[id]"], "graph-route:/photo/[id]");
    const extended = buildIdentities(
      ["(.)photo", "[id]", "details"],
      "graph-route:/photo/[id]/details",
    );
    const baseSegmentIds = Object.keys(base)
      .filter((id) => id.startsWith("slot:\0vinext_bfcache_segment_"))
      .sort();
    const extendedSegmentIds = Object.keys(extended)
      .filter((id) => id.startsWith("slot:\0vinext_bfcache_segment_"))
      .sort();

    // Below [id], the base page and the details segment are two entries of
    // one level, like Next.js's __PAGE__ and details.
    expect(baseSegmentIds).toHaveLength(3);
    expect(extendedSegmentIds).toHaveLength(4);
    expect(extended[extendedSegmentIds[0]!]).toBe(base[baseSegmentIds[0]!]);
    expect(extended[extendedSegmentIds[1]!]).toBe(base[baseSegmentIds[1]!]);
    expect(extendedSegmentIds[2]).toBe(baseSegmentIds[2]);
    expect(extended[extendedSegmentIds[2]!]).toBeTypeOf("string");
    expect(extended[extendedSegmentIds[2]!]).not.toBe(base[baseSegmentIds[2]!]);
  });

  it("keys synthetic children-slot page elements with their emitted identity", () => {
    const childrenSlotId = AppElementsWire.encodeSlotId("children", "/");
    const buildElements = (id: string) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(value) {
          return Promise.resolve(value);
        },
        matchedParams: { id },
        route: {
          childrenSlot: {
            id: "graph-slot:children",
            ownerTreePath: "/",
            state: "active",
          },
          error: null,
          errors: [null],
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: ["photos", "[id]"],
          templateTreePositions: [],
          templates: [],
        },
        routePath: `/photos/${id}`,
        rootNotFoundModule: null,
      });

    const firstIdentity = AppElementsWire.readMetadata(buildElements("42"))
      .bfcacheSegmentIdentities[childrenSlotId];
    const repeatedIdentity = AppElementsWire.readMetadata(buildElements("42"))
      .bfcacheSegmentIdentities[childrenSlotId];
    const changedIdentity = AppElementsWire.readMetadata(buildElements("43"))
      .bfcacheSegmentIdentities[childrenSlotId];

    expect(firstIdentity).toBeTypeOf("string");
    expect(JSON.parse(firstIdentity)[1]).toBe("graph-slot:children");
    expect(repeatedIdentity).toBe(firstIdentity);
    expect(changedIdentity).not.toBe(firstIdentity);
  });

  it("wraps intercepted slot overrides with intercept layout modules inside the slot layout", async () => {
    function SlotRootLoading() {
      return createElement("p", null, "Slot root loading");
    }

    const sidebarOverride: AppPageSlotOverride<AppPageModule> = {
      layoutModules: [{ default: InterceptOuterLayout }, { default: InterceptInnerLayout }],
      loadingModules: [{ default: SlotLoadingProbe }],
      loadingTreePositions: [1],
      pageModule: { default: SlotPage },
      props: { label: "intercepted" },
    };

    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: { default: SlotLayout },
            layoutIndex: 0,
            loading: { default: SlotRootLoading },
            name: "sidebar",
            page: { default: SlotPage },
            routeSegments: [],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
      slotOverrides: {
        sidebar: sidebarOverride,
      },
    });

    const html = await renderRouteEntry(elements, "route:/dashboard");

    expect(html).toContain('data-slot-layout="sidebar"');
    expect(html).toContain('data-intercept-layout="outer"');
    expect(html).toContain('data-intercept-layout="inner"');
    expect(html).toContain('data-slot-page="intercepted"');
    const slotLayoutPos = html.indexOf('data-slot-layout="sidebar"');
    const outerLayoutPos = html.indexOf('data-intercept-layout="outer"');
    const innerLayoutPos = html.indexOf('data-intercept-layout="inner"');
    const pagePos = html.indexOf('data-slot-page="intercepted"');

    expect(slotLayoutPos).toBeLessThan(outerLayoutPos);
    expect(outerLayoutPos).toBeLessThan(innerLayoutPos);
    expect(innerLayoutPos).toBeLessThan(pagePos);
  });

  it("retains slot-root loading outside intercepted branch loading", () => {
    function SlotRootLoading() {
      return createElement("p", null, "Slot root loading");
    }
    function NormalBranchLoading() {
      return createElement("p", null, "Normal branch loading");
    }

    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [],
        layoutTreePositions: [],
        layouts: [],
        loading: null,
        notFound: null,
        notFounds: [],
        routeSegments: ["dashboard"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: -1,
            loading: { default: SlotRootLoading },
            loadings: [{ default: SlotRootLoading }, { default: NormalBranchLoading }],
            loadingTreePositions: [0, 1],
            name: "sidebar",
            page: { default: SlotPage },
            routeSegments: [],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
      slotOverrides: {
        sidebar: {
          loadingModules: [{ default: SlotLoadingProbe }],
          loadingTreePositions: [1],
          pageModule: { default: SlotPage },
          routeSegments: ["photo"],
        },
      },
    });

    const slotEntry = elements[AppElementsWire.encodeSlotId("sidebar", "/")];
    const rootBoundary = findSuspenseWithFallback(slotEntry, "SlotRootLoading");
    const interceptBoundary = findSuspenseWithFallback(slotEntry, "SlotLoadingProbe");
    expect(rootBoundary).not.toBeNull();
    expect(interceptBoundary).not.toBeNull();
    expect(findSuspenseWithFallback(slotEntry, "NormalBranchLoading")).toBeNull();
    expect(
      findSuspenseWithFallback(rootBoundary?.props.children, "SlotLoadingProbe"),
    ).not.toBeNull();
  });

  it("renders same-named slot props independently at different layout levels", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null, null],
        layoutTreePositions: [0, 1],
        layouts: [{ default: ParentModalLayout }, { default: ChildModalLayout }],
        loading: null,
        notFound: null,
        notFounds: [null, null],
        routeSegments: ["parent", "child"],
        slots: {
          "modal@parent/@modal": {
            default: {
              default: () => createElement("p", { "data-parent-slot": "true" }, "parent-slot"),
            },
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            name: "modal",
            page: null,
            routeSegments: null,
          },
          "modal@parent/child/@modal": {
            default: {
              default: () => createElement("p", { "data-child-slot": "true" }, "child-slot"),
            },
            error: null,
            layout: null,
            layoutIndex: 1,
            loading: null,
            name: "modal",
            page: null,
            routeSegments: null,
          },
        },
        templateTreePositions: [0, 1],
        templates: [null, null],
      },
      routePath: "/parent/child",
      rootNotFoundModule: null,
    });

    const html = await renderRouteEntry(elements, "route:/parent/child");

    expect(html).toContain('data-layout="parent-modal-layout"');
    expect(html).toContain('data-layout="child-modal-layout"');
    expect(html).toContain('data-parent-slot="true"');
    expect(html).toContain("parent-slot");
    expect(html).toContain('data-child-slot="true"');
    expect(html).toContain("child-slot");
  });

  it("does not apply ambiguous name-only slot overrides when same-named slots exist", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null, null],
        layoutTreePositions: [0, 1],
        layouts: [{ default: ParentModalLayout }, { default: ChildModalLayout }],
        loading: null,
        notFound: null,
        notFounds: [null, null],
        routeSegments: ["parent", "child"],
        slots: {
          "modal@parent/@modal": {
            default: {
              default: () => createElement("p", { "data-parent-slot": "true" }, "parent-slot"),
            },
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            name: "modal",
            page: null,
            routeSegments: null,
          },
          "modal@parent/child/@modal": {
            default: {
              default: () => createElement("p", { "data-child-slot": "true" }, "child-slot"),
            },
            error: null,
            layout: null,
            layoutIndex: 1,
            loading: null,
            name: "modal",
            page: null,
            routeSegments: null,
          },
        },
        templateTreePositions: [0, 1],
        templates: [null, null],
      },
      routePath: "/parent/child",
      rootNotFoundModule: null,
      slotOverrides: {
        modal: {
          pageModule: { default: SlotPage },
          props: { label: "ambiguous-override" },
        },
      },
    });

    const html = await renderRouteEntry(elements, "route:/parent/child");

    expect(html).toContain('data-parent-slot="true"');
    expect(html).toContain("parent-slot");
    expect(html).toContain('data-child-slot="true"');
    expect(html).toContain("child-slot");
    expect(html).not.toContain('data-slot-page="ambiguous-override"');
  });

  it("omits slot key on RSC request when slot has only default.tsx (no page) and slot is already mounted", () => {
    const DefaultPage = () => createElement("p", null, "default-slot");
    const elements = buildAppPageElements({
      isRscRequest: true,
      mountedSlots: new Map([["slot:team:/", null]]),
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: [],
        slots: {
          team: {
            default: { default: DefaultPage },
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            name: "team",
            page: null,
            routeSegments: [],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/",
      rootNotFoundModule: null,
    });

    // On RSC soft nav, a slot with only default.tsx (no page) should have its
    // key absent so the browser retains prior content — but only when the slot
    // is already mounted (browser told us via X-Vinext-Mounted-Slots header).
    expect(elements["slot:team:/"]).toBeUndefined();
  });

  it("renders slot default.tsx on RSC request when slot is not in mountedSlots (first entry)", () => {
    const DefaultPage = () => createElement("p", null, "default-slot");
    const elements = buildAppPageElements({
      isRscRequest: true,
      mountedSlots: new Map(),
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: [],
        slots: {
          team: {
            default: { default: DefaultPage },
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            name: "team",
            page: null,
            routeSegments: [],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/",
      rootNotFoundModule: null,
    });

    // Even on an RSC request, when the slot has not been mounted on the client
    // yet (first navigation into this layout), default.tsx must render so the
    // initial slot content is populated.
    expect(elements["slot:team:/"]).toBeDefined();
  });

  it("omits a mounted default-only slot only while its owner renders for the same params", () => {
    const AsideDefault = () => createElement("p", null, "aside-default");
    const OwnerLayout = ({ children }: { children?: React.ReactNode }) =>
      createElement("section", null, children);
    const build = (id: string, mountedSlots: MountedSlots | null) =>
      buildAppPageElements({
        isRscRequest: true,
        mountedSlots,
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: { id },
        route: {
          error: null,
          errors: [null, null],
          layoutTreePositions: [0, 1],
          layouts: [{ default: RootLayout }, { default: OwnerLayout }],
          loading: null,
          notFound: null,
          notFounds: [null, null],
          routeSegments: ["[id]"],
          slots: {
            aside: {
              default: { default: AsideDefault },
              error: null,
              layout: null,
              layoutIndex: 1,
              loading: null,
              name: "aside",
              page: null,
              routeSegments: [],
            },
          },
          templateTreePositions: [],
          templates: [],
        },
        routePath: `/${id}`,
        rootNotFoundModule: null,
      });
    const slotId = "slot:aside:/$d$id";
    const mounted = build("1", null);
    expect(mounted[slotId]).toBeDefined();
    const identities = mounted[APP_BFCACHE_SEGMENT_IDENTITIES_KEY] as Record<string, string>;
    const mountedSlots = parseMountedSlotsHeader(
      normalizeMountedSlotsHeader(createMountedSlotToken(slotId, identities[slotId])),
    );

    // Next.js keeps what the slot shows while its layout renders for the same
    // params, and renders its default afresh for others.
    expect(build("1", mountedSlots)[slotId]).toBeUndefined();
    expect(build("2", mountedSlots)[slotId]).toBeDefined();
    // A token without the shell's identity keeps the slot as before.
    expect(build("2", new Map([[slotId, null]]))[slotId]).toBeUndefined();
  });

  it("renders slot default.tsx without its slot layout on hard navigation", async () => {
    const DefaultPage = () => createElement("p", null, "default-slot");
    const elements = buildAppPageElements({
      isRscRequest: false,
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: [],
        slots: {
          sidebar: {
            default: { default: DefaultPage },
            error: null,
            layout: { default: SlotLayout },
            layoutIndex: 0,
            loading: null,
            name: "sidebar",
            page: null,
            routeSegments: [],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/",
      rootNotFoundModule: null,
    });

    // On hard navigation the default.tsx must render so the initial HTML is
    // fully populated, but Next.js does not wrap the fallback in the slot's
    // own layout because default.tsx sits beside that layout in the loader tree.
    expect(elements["slot:sidebar:/"]).toBeDefined();
    const html = await renderRouteEntry(elements, "route:/");
    expect(html).toContain("default-slot");
    expect(html).not.toContain('data-slot-layout="sidebar"');
  });

  it.each([
    {
      label: "page module without default export",
      slotModule: { default: null, page: {} },
    },
    {
      label: "default module without default export",
      slotModule: { default: {}, page: null },
    },
  ])("marks slots unmatched when the effective $label is not renderable", ({ slotModule }) => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: [],
        slots: {
          team: {
            default: slotModule.default,
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            name: "team",
            page: slotModule.page,
            routeSegments: [],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/",
      rootNotFoundModule: null,
    });

    expect(elements[APP_SLOT_BINDINGS_KEY]).toEqual([
      {
        ownerLayoutId: "layout:/",
        slotId: "slot:team:/",
        state: "unmatched",
      },
    ]);
    expect(elements["slot:team:/"]).toBe(APP_UNMATCHED_SLOT_WIRE_VALUE);
  });

  it("does not deadlock when a layout renders without children", async () => {
    const elements = buildAppPageElements({
      element: createElement("main", null, "Page content"),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: LayoutWithoutChildren }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: [],
        slots: null,
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/layout-only",
      rootNotFoundModule: null,
    });

    const body = await withTimeout(renderRouteEntry(elements, "route:/layout-only"), 1_000);

    expect(body).toContain("Layout only");
    expect(body).not.toContain("Page content");
  });

  it("preserves route subtree when a layout entry has no default export", async () => {
    const elements = buildAppPageElements({
      element: createElement("main", null, "Page content"),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null, null],
        layoutTreePositions: [0, 1],
        layouts: [{ default: RootLayout }, null],
        loading: null,
        notFound: null,
        notFounds: [null, null],
        routeSegments: ["dashboard"],
        slots: null,
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
    });

    const body = await renderRouteEntry(elements, "route:/dashboard");

    expect(body).toContain('data-layout="root"');
    expect(body).toContain("Page content");
  });

  it("waits for template-only segments before serializing the page entry", async () => {
    let activeLocale = "en";

    async function AsyncTemplate(props: Record<string, unknown>) {
      await Promise.resolve();
      activeLocale = "de";
      return createElement("div", { "data-template": "async" }, readChildren(props.children));
    }

    function LocalePage() {
      return createElement("main", null, `page:${activeLocale}`);
    }

    const elements = buildAppPageElements({
      element: createElement(LocalePage),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [],
        layoutTreePositions: [],
        layouts: [],
        loading: null,
        notFound: null,
        notFounds: [],
        routeSegments: ["blog"],
        slots: null,
        templateTreePositions: [1],
        templates: [{ default: AsyncTemplate }],
      },
      routePath: "/blog",
      rootNotFoundModule: null,
    });

    const body = await renderHtml(
      createElement(
        Fragment,
        null,
        readChildren(elements["template:/blog"]),
        readChildren(elements["page:/blog"]),
      ),
    );

    expect(body).toContain("page:de");
    expect(body).not.toContain("page:en");
  });

  it("waits for page initialization before serializing parallel slot entries", async () => {
    let activeLocale = "en";
    const pageRenderDependency = createAppPageRenderDependency();

    function LocaleSlot() {
      return createElement("aside", null, `slot:${activeLocale}`);
    }

    const elements = buildAppPageElements({
      element: createElement("main", null, "Page content"),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      pageRenderDependency,
      route: {
        error: null,
        errors: [],
        layoutTreePositions: [],
        layouts: [],
        loading: null,
        notFound: null,
        notFounds: [],
        routeSegments: ["dashboard"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: -1,
            loading: null,
            name: "sidebar",
            page: { default: LocaleSlot },
            routeSegments: [],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
    });

    const slotId = AppElementsWire.encodeSlotId("sidebar", "/");
    let slotRenderSettled = false;
    const slotHtmlPromise = renderHtml(readChildren(elements[slotId])).then((html) => {
      slotRenderSettled = true;
      return html;
    });

    await Promise.resolve();
    expect(slotRenderSettled).toBe(false);

    activeLocale = "de";
    pageRenderDependency.release();
    const html = await withTimeout(slotHtmlPromise, 1_000);

    expect(html).toContain("slot:de");
    expect(html).not.toContain("slot:en");
  });

  it("preserves parent-before-child execution under an ancestor loading boundary", async () => {
    let activeLocale = "en";

    async function AsyncTemplate(props: Record<string, unknown>) {
      await Promise.resolve();
      activeLocale = "de";
      return createElement("div", null, readChildren(props.children));
    }
    function LocalePage() {
      return createElement("main", null, `page:${activeLocale}`);
    }

    const elements = buildAppPageElements({
      element: createElement(LocalePage),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [],
        layoutTreePositions: [],
        layouts: [],
        loading: null,
        loadings: [{ default: RouteLoadingProbe }],
        loadingTreePositions: [0],
        notFound: null,
        notFounds: [],
        routeSegments: ["blog"],
        slots: null,
        templateTreePositions: [1],
        templates: [{ default: AsyncTemplate }],
      },
      routePath: "/blog",
      rootNotFoundModule: null,
    });

    const body = await renderHtml(
      createElement(
        Fragment,
        null,
        readChildren(elements["template:/blog"]),
        readChildren(elements["page:/blog"]),
      ),
    );

    expect(body).toContain("page:de");
    expect(body).not.toContain("page:en");
  });

  it("renders template-only segments in the route entry even without a matching layout", async () => {
    function BlogTemplate(props: Record<string, unknown>) {
      return createElement("div", { "data-template": "blog" }, readChildren(props.children));
    }

    function BlogPage() {
      return createElement("main", null, "Blog page");
    }

    const elements = buildAppPageElements({
      element: createElement(BlogPage),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["blog"],
        slots: null,
        templateTreePositions: [1],
        templates: [{ default: BlogTemplate }],
      },
      routePath: "/blog",
      rootNotFoundModule: null,
    });

    const body = await renderRouteEntry(elements, "route:/blog");

    expect(body).toContain('data-layout="root"');
    expect(body).toContain('data-template="blog"');
    expect(body).toContain("Blog page");
  });

  // Ported from Next.js: test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
  it("wraps the streaming metadata outlet in the built-in not-found boundary", () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      resolveHead: createResolvedHead,
      streamingMetadataOutletSuspended: true,
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["metadata-not-found"],
        slots: {},
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/metadata-not-found",
      rootNotFoundModule: null,
    });

    const notFoundBoundary = findElementByTypeName(
      elements["route:/metadata-not-found"],
      "NotFoundBoundary",
    );

    expect(notFoundBoundary).not.toBeNull();
    if (!notFoundBoundary) throw new Error("Expected the built-in not-found boundary");
    expect(getElementTypeName((notFoundBoundary.props.fallback as ReactElement).type)).toBe(
      "DefaultNotFound",
    );
    expect(notFoundBoundary.props.caughtId).toBe(APP_PAGE_NOT_FOUND_BOUNDARY_ID);
    expect(
      findSlotById(
        notFoundBoundary.props.children,
        "__vinext_streaming_metadata_outlet:route:/metadata-not-found",
      ),
    ).not.toBeNull();
  });

  it("owns the built-in not-found boundary at the root layout", () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null, null],
        layoutTreePositions: [0, 1],
        layouts: [{ default: RootLayout }, { default: GroupLayout }],
        loading: null,
        notFound: null,
        notFounds: [null, null],
        routeSegments: ["dashboard", "reports"],
        slots: {},
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard/reports",
      rootNotFoundModule: null,
    });

    const routeEntry = elements["route:/dashboard/reports"];
    const rootLayoutSlot = findSlotById(routeEntry, "layout:/");
    const nestedLayoutSlot = findSlotById(routeEntry, "layout:/dashboard");
    expect(rootLayoutSlot).not.toBeNull();
    expect(nestedLayoutSlot).not.toBeNull();
    if (!rootLayoutSlot || !nestedLayoutSlot) {
      throw new Error("Expected both root and nested layout slots");
    }

    const rootNotFoundBoundary = findElementByTypeName(
      rootLayoutSlot.props.children,
      "NotFoundBoundary",
    );
    expect(rootNotFoundBoundary).not.toBeNull();
    if (!rootNotFoundBoundary) throw new Error("Expected the built-in not-found boundary");
    expect(getElementTypeName((rootNotFoundBoundary.props.fallback as ReactElement).type)).toBe(
      "DefaultNotFound",
    );
    expect(findSlotById(rootNotFoundBoundary.props.children, "layout:/dashboard")).not.toBeNull();
    expect(findElementByTypeName(nestedLayoutSlot.props.children, "NotFoundBoundary")).toBeNull();
    // It catches the page's notFound(), so the document can render it caught
    // beside a slot's own boundary.
    expect(rootNotFoundBoundary.props.caughtId).toBe(APP_PAGE_NOT_FOUND_BOUNDARY_ID);
  });

  it("ids the page-level not-found boundary that catches the page's notFound()", () => {
    function PageNotFound() {
      return createElement("p", null, "page not found");
    }
    const collectNotFoundBoundaries = (
      siblingIntercept: boolean,
      segmentNotFound: boolean,
    ): ReactElement<Record<string, unknown>>[] => {
      const elements = buildAppPageElements({
        element: siblingIntercept ? null : createElement(PageProbe),
        renderElementWithMetadataOutlet: siblingIntercept ? () => createElement(PageProbe) : null,
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: null,
          notFound: { default: PageNotFound },
          notFounds: [segmentNotFound ? { default: PageNotFound } : null],
          notFoundTreePosition: segmentNotFound ? 0 : null,
          routeSegments: ["reports"],
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/reports",
        rootNotFoundModule: null,
      });
      const boundaries: ReactElement<Record<string, unknown>>[] = [];
      findElement(elements["route:/reports"], (element) => {
        if (getElementTypeName(element.type) === "NotFoundBoundary") {
          boundaries.push(element as ReactElement<Record<string, unknown>>);
        }
        return false;
      });
      return boundaries;
    };
    const boundaries = collectNotFoundBoundaries(false, false);
    const pageBoundary = boundaries.find(
      (boundary) =>
        getElementTypeName((boundary.props.fallback as ReactElement).type) === "PageNotFound",
    );
    expect(pageBoundary?.props.caughtId).toBe(APP_PAGE_NOT_FOUND_BOUNDARY_ID);
    // No other boundary carries the id.
    expect(
      boundaries.filter((boundary) => boundary.props.caughtId === APP_PAGE_NOT_FOUND_BOUNDARY_ID),
    ).toHaveLength(1);
    // When the segment owns the not-found, its boundary carries the id instead.
    expect(
      collectNotFoundBoundaries(false, true).filter(
        (boundary) => boundary.props.caughtId === APP_PAGE_NOT_FOUND_BOUNDARY_ID,
      ),
    ).toHaveLength(1);

    // A sibling intercept page brings its own boundaries and renders only for
    // an RSC navigation, which never replays a caught document, so neither the
    // source route's page-level nor its segment boundary carries the id.
    for (const segmentNotFound of [false, true]) {
      const interceptBoundaries = collectNotFoundBoundaries(true, segmentNotFound);
      expect(interceptBoundaries.length).toBeGreaterThan(0);
      expect(
        interceptBoundaries.filter(
          (boundary) => boundary.props.caughtId === APP_PAGE_NOT_FOUND_BOUNDARY_ID,
        ),
      ).toEqual([]);
    }
  });

  it("ids the boundaries that catch the page's forbidden() and unauthorized()", () => {
    // A document whose parallel slots keep rendering beside the boundary that
    // caught the page's signal renders that boundary caught, so the one that
    // catches the page's own signal carries an id, as the not-found one does.
    function NfLayout(props: Record<string, unknown>) {
      return createElement("section", null, props.children as ReactNode);
    }
    function SubLayout(props: Record<string, unknown>) {
      return createElement("div", null, props.children as ReactNode);
    }
    function NfNotFound() {
      return createElement("p", null, "nf not found");
    }
    function PageForbidden() {
      return createElement("p", null, "page forbidden");
    }
    function PageUnauthorized() {
      return createElement("p", null, "page unauthorized");
    }
    const nfNotFound: AppPageModule = { default: NfNotFound };
    const pageForbidden: AppPageModule = { default: PageForbidden };
    const pageUnauthorized: AppPageModule = { default: PageUnauthorized };
    const layoutModules: AppPageModule[] = [
      { default: RootLayout },
      { default: NfLayout },
      { default: SubLayout },
    ];
    const build = (leaf: string, withSubLayout: boolean) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: withSubLayout ? [null, null, null] : [null, null],
          forbidden: pageForbidden,
          forbiddenTreePosition: 2,
          forbiddens: withSubLayout ? [null, null, null] : [null, null],
          layoutTreePositions: withSubLayout ? [0, 1, 2] : [0, 1],
          layouts: withSubLayout ? layoutModules : layoutModules.slice(0, 2),
          loading: null,
          notFound: nfNotFound,
          notFoundTreePosition: 1,
          notFounds: withSubLayout ? [null, null, null] : [null, null],
          routeSegments: ["nf", leaf],
          segmentForbiddens: [pageForbidden],
          segmentForbiddenTreePositions: [2],
          segmentNotFounds: [nfNotFound],
          segmentNotFoundTreePositions: [1],
          segmentUnauthorizeds: [pageUnauthorized],
          segmentUnauthorizedTreePositions: [2],
          slots: {},
          templateTreePositions: [],
          templates: [],
          unauthorized: pageUnauthorized,
          unauthorizedTreePosition: 2,
        },
        routePath: `/nf/${leaf}`,
        rootNotFoundModule: null,
      })[`route:/nf/${leaf}`];
    const caughtIdOf = (node: unknown, boundaryName: string, fallbackName: string) => {
      const boundary = findBoundaryWithFallback(node, boundaryName, fallbackName);
      if (!boundary) throw new Error(`Expected a ${boundaryName} rendering ${fallbackName}`);
      return boundary.props.caughtId;
    };

    const denied = build("denied", false);
    // The page-level forbidden and unauthorized boundaries catch the page's.
    expect(caughtIdOf(denied, "ForbiddenBoundary", "PageForbidden")).toBe("page:403");
    expect(caughtIdOf(denied, "UnauthorizedBoundary", "PageUnauthorized")).toBe("page:401");
    // A layout's signal keeps the fallback document, so no boundary above a
    // layout carries an id of its own.
    expect(caughtIdOf(denied, "ForbiddenBoundary", "DefaultForbidden")).toBeUndefined();
    expect(caughtIdOf(denied, "UnauthorizedBoundary", "DefaultUnauthorized")).toBeUndefined();
    // The page's notFound() passes up to nf/not-found, which carries the id.
    const sub = build("sub", true);
    expect(caughtIdOf(sub, "NotFoundBoundary", "NfNotFound")).toBe(APP_PAGE_NOT_FOUND_BOUNDARY_ID);
    expect(caughtIdOf(sub, "NotFoundBoundary", "DefaultNotFound")).toBeUndefined();
    expect(caughtIdOf(sub, "NotFoundBoundary", "HttpAccessFallbackPassthrough")).toBeUndefined();
  });

  it("clears the built-in not-found boundary on the visible pathname, not the route", () => {
    // With no custom not-found file, the built-in boundary at the root layout
    // catches the page's notFound(). Next.js resets it on any pathname change,
    // so /docs/missing -> /docs/present must leave the fallback, but not on a
    // search-only change that rewrites to another page. Its reset key only
    // tracks the docs segment below it, which both pages share, so the
    // boundary compares the visible pathname.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/http-access-fallback/error-boundary.tsx
    const build = (slug: string) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: { slug },
        route: {
          error: null,
          errors: [null, null],
          layoutTreePositions: [0, 1],
          layouts: [{ default: RootLayout }, { default: GroupLayout }],
          loading: null,
          notFound: null,
          notFounds: [null, null],
          routeSegments: ["docs", "[slug]"],
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/docs/[slug]",
        rootNotFoundModule: null,
      })["route:/docs/[slug]"];
    const readRootBoundary = (routeEntry: ReturnType<typeof build>) => {
      const rootLayoutSlot = findSlotById(routeEntry, "layout:/");
      if (!rootLayoutSlot) throw new Error("Expected the root layout slot");
      const boundary = findElementByTypeName(rootLayoutSlot.props.children, "NotFoundBoundary");
      if (!boundary) throw new Error("Expected the built-in not-found boundary");
      return boundary;
    };

    expect(readRootBoundary(build("missing")).props.resetKey).toBe(JSON.stringify(["docs"]));
    expect(readRootBoundary(build("present")).props.resetKey).toBe(JSON.stringify(["docs"]));
  });

  // https://github.com/cloudflare/vinext/issues/4092
  it("hands the page's access signals to the ancestor layout that owns the file", () => {
    // Next.js hands a segment's not-found/forbidden/unauthorized file to that
    // segment's children LayoutRouter, so it replaces every layout below it.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
    function SectionNotFound() {
      return createElement("p", null, "Section not found");
    }
    function SectionForbidden() {
      return createElement("p", null, "Section forbidden");
    }
    function SectionUnauthorized() {
      return createElement("p", null, "Section unauthorized");
    }
    const notFoundModule: AppPageModule = { default: SectionNotFound };
    const forbiddenModule: AppPageModule = { default: SectionForbidden };
    const unauthorizedModule: AppPageModule = { default: SectionUnauthorized };
    const build = (boundaryTreePosition: number, layoutBoundaries: boolean) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null, null, null],
          forbidden: forbiddenModule,
          forbiddenTreePosition: boundaryTreePosition,
          forbiddens: layoutBoundaries ? [null, forbiddenModule, null] : [null, null, null],
          layoutTreePositions: [0, 1, 2],
          layouts: [{ default: RootLayout }, { default: GroupLayout }, { default: GroupLayout }],
          loading: null,
          notFound: notFoundModule,
          notFoundTreePosition: boundaryTreePosition,
          notFounds: layoutBoundaries ? [null, notFoundModule, null] : [null, null, null],
          routeSegments: ["section", "child"],
          slots: {},
          templateTreePositions: [],
          templates: [],
          unauthorized: unauthorizedModule,
          unauthorizedTreePosition: boundaryTreePosition,
          unauthorizeds: layoutBoundaries ? [null, unauthorizedModule, null] : [null, null, null],
        },
        routePath: "/section/child",
        rootNotFoundModule: null,
      })["route:/section/child"];
    // The same files beside the page wrap it at the leaf.
    const leafEntry = build(2, false);
    const routeEntry = build(1, true);
    const sectionLayoutSlot = findSlotById(routeEntry, "layout:/section");
    const childLayoutSlot = findSlotById(routeEntry, "layout:/section/child");
    if (!sectionLayoutSlot || !childLayoutSlot) throw new Error("Expected both layout slots");

    for (const [boundaryName, fallbackName] of [
      ["NotFoundBoundary", "SectionNotFound"],
      ["ForbiddenBoundary", "SectionForbidden"],
      ["UnauthorizedBoundary", "SectionUnauthorized"],
    ]) {
      // The page-level boundary stays, so the element shape matches routes
      // whose file sits beside the page, but hands the signal to the layout.
      const pageBoundary = findElementByTypeName(childLayoutSlot.props.children, boundaryName);
      if (!pageBoundary) throw new Error(`Expected a page-level ${boundaryName}`);
      expect(getElementTypeName((pageBoundary.props.fallback as ReactElement).type)).toBe(
        "HttpAccessFallbackPassthrough",
      );
      const leafBoundary = findBoundaryWithFallback(leafEntry, boundaryName, fallbackName);
      if (!leafBoundary) throw new Error(`Expected a page-level ${boundaryName}`);
      const boundary = findElementByTypeName(sectionLayoutSlot.props.children, boundaryName);
      if (!boundary) throw new Error(`Expected ${boundaryName} above the child layout`);
      expect(getElementTypeName((boundary.props.fallback as ReactElement).type)).toBe(fallbackName);
      expect(findSlotById(boundary.props.children, "layout:/section/child")).not.toBeNull();
      // The segment below the boundary is the page's, so it clears on the
      // same reset key as when it wraps the page.
      expect(boundary.props.resetKey).toBe(leafBoundary.props.resetKey);
    }
  });

  it("clears a segment boundary when a same-path rewrite changes the route group below it", () => {
    // Next.js's LayoutRouter keys the subtree below a segment by the child
    // segment, route groups included, so a rewrite from section/(a)/foo to
    // section/(b)/bar remounts section/not-found.tsx even though the visible
    // pathname stays the same.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/layout-router.tsx
    function SectionNotFound() {
      return createElement("p", null, "Section not found");
    }
    const sectionNotFound: AppPageModule = { default: SectionNotFound };
    const build = (group: string, leaf: string) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null, null],
          layoutTreePositions: [0, 1],
          layouts: [{ default: RootLayout }, { default: GroupLayout }],
          loading: null,
          notFound: sectionNotFound,
          notFoundTreePosition: 1,
          notFounds: [null, null],
          routeSegments: ["section", group, leaf],
          segmentNotFounds: [sectionNotFound],
          segmentNotFoundTreePositions: [1],
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routePath: `/section/${group}/${leaf}`,
        rootNotFoundModule: null,
      })[`route:/section/${group}/${leaf}`];
    const readSectionBoundary = (routeEntry: ReturnType<typeof build>) => {
      const sectionLayoutSlot = findSlotById(routeEntry, "layout:/section");
      if (!sectionLayoutSlot) throw new Error("Expected the section layout slot");
      const boundary = findBoundaryWithFallback(
        sectionLayoutSlot.props.children,
        "NotFoundBoundary",
        "SectionNotFound",
      );
      if (!boundary) throw new Error("Expected the section NotFoundBoundary");
      return boundary;
    };

    expect(readSectionBoundary(build("(a)", "foo")).props.resetKey).toBe(
      JSON.stringify(["section", "(a)"]),
    );
    expect(readSectionBoundary(build("(b)", "bar")).props.resetKey).toBe(
      JSON.stringify(["section", "(b)"]),
    );
  });

  // https://github.com/cloudflare/vinext/issues/4092
  // https://github.com/cloudflare/vinext/issues/4045
  it("wraps the layouts below a segment without a layout in that segment's boundaries", () => {
    // Next.js wraps each segment's children in its own boundaries, with or
    // without a layout, so [lang]/not-found.tsx replaces the shop layout.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
    function LangNotFound() {
      return createElement("p", null, "Lang not found");
    }
    function LangForbidden() {
      return createElement("p", null, "Lang forbidden");
    }
    function ItemNotFound() {
      return createElement("p", null, "Item not found");
    }
    const langNotFound: AppPageModule = { default: LangNotFound };
    const langForbidden: AppPageModule = { default: LangForbidden };
    const itemNotFound: AppPageModule = { default: ItemNotFound };
    const build = (leaf: string, ownNotFound: boolean) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: { lang: "en" },
        route: {
          error: null,
          errors: [null, null],
          forbidden: langForbidden,
          forbiddenTreePosition: 1,
          forbiddens: [null, null],
          layoutTreePositions: [0, 2],
          layouts: [{ default: RootLayout }, { default: GroupLayout }],
          loading: null,
          notFound: ownNotFound ? itemNotFound : langNotFound,
          notFoundTreePosition: ownNotFound ? 3 : 1,
          notFounds: [null, null],
          routeSegments: ["[lang]", "shop", leaf],
          segmentForbiddens: [langForbidden],
          segmentForbiddenTreePositions: [1],
          segmentNotFounds: ownNotFound ? [langNotFound, itemNotFound] : [langNotFound],
          segmentNotFoundTreePositions: ownNotFound ? [1, 3] : [1],
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routePath: `/[lang]/shop/${leaf}`,
        rootNotFoundModule: null,
      })[`route:/[lang]/shop/${leaf}`];

    const routeEntry = build("gone", false);
    const rootLayoutSlot = findSlotById(routeEntry, "layout:/");
    const shopLayoutSlot = findSlotById(routeEntry, "layout:/$d$lang/shop");
    if (!rootLayoutSlot || !shopLayoutSlot) throw new Error("Expected both layout slots");
    const pageNotFound = findElementByTypeName(shopLayoutSlot.props.children, "NotFoundBoundary");
    if (!pageNotFound) throw new Error("Expected a page-level NotFoundBoundary");

    for (const [boundaryName, fallbackName] of [
      ["NotFoundBoundary", "LangNotFound"],
      ["ForbiddenBoundary", "LangForbidden"],
    ]) {
      const boundary = findBoundaryWithFallback(
        rootLayoutSlot.props.children,
        boundaryName,
        fallbackName,
      );
      if (!boundary) throw new Error(`Expected the [lang] ${boundaryName}`);
      // The boundary replaces the shop layout, which also covers that
      // layout's own notFound() below a loading.tsx (issue #4045).
      expect(findSlotById(boundary.props.children, "layout:/$d$lang/shop")).not.toBeNull();
      // It clears when the shop segment below it changes, not on the route
      // reset key, so a rewrite to a sibling page keeps the fallback.
      expect(boundary.props.resetKey).toBe(JSON.stringify(["lang|en|d", "shop"]));
      expect(pageNotFound.props.resetKey).toBe(JSON.stringify(["lang|en|d", "shop", "gone"]));
      const pageBoundary = findElementByTypeName(shopLayoutSlot.props.children, boundaryName);
      if (!pageBoundary) throw new Error(`Expected a page-level ${boundaryName}`);
      expect(getElementTypeName((pageBoundary.props.fallback as ReactElement).type)).toBe(
        "HttpAccessFallbackPassthrough",
      );
    }

    // A sibling with its own not-found keeps the same boundary above the shop
    // layout, so moving between the two never remounts that layout's subtree.
    const siblingEntry = build("item", true);
    const siblingRootSlot = findSlotById(siblingEntry, "layout:/");
    const siblingShopSlot = findSlotById(siblingEntry, "layout:/$d$lang/shop");
    if (!siblingRootSlot || !siblingShopSlot) throw new Error("Expected both layout slots");
    const siblingLangBoundary = findBoundaryWithFallback(
      siblingRootSlot.props.children,
      "NotFoundBoundary",
      "LangNotFound",
    );
    if (!siblingLangBoundary) throw new Error("Expected the [lang] NotFoundBoundary");
    expect(findSlotById(siblingLangBoundary.props.children, "layout:/$d$lang/shop")).not.toBeNull();
    // The segment below it is still shop, so its reset key is unchanged. Like
    // Next.js it still clears when the visible pathname changes, even if only
    // a deeper param does.
    expect(siblingLangBoundary.props.resetKey).toBe(JSON.stringify(["lang|en|d", "shop"]));
    expect(
      findBoundaryWithFallback(siblingShopSlot.props.children, "NotFoundBoundary", "ItemNotFound"),
    ).not.toBeNull();
  });

  it("gives a first-layer route group the root boundary when it has none of its own", () => {
    // Turbopack copies the root not-found, forbidden and unauthorized files
    // into a first-layer route group without its own, so the root file
    // renders inside the group's layout.
    // https://github.com/vercel/next.js/blob/canary/crates/next-core/src/app_structure.rs
    function RootNotFound() {
      return createElement("p", null, "Root not found");
    }
    const rootNotFound: AppPageModule = { default: RootNotFound };
    const routeEntry = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null, null, null],
        layoutTreePositions: [0, 1, 2],
        layouts: [{ default: RootLayout }, { default: GroupLayout }, { default: GroupLayout }],
        loading: null,
        notFound: rootNotFound,
        notFoundTreePosition: 0,
        notFounds: [rootNotFound, null, null],
        routeSegments: ["(shop)", "cart", "items"],
        segmentNotFounds: [rootNotFound],
        segmentNotFoundTreePositions: [0],
        slots: {},
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/cart/items",
      rootNotFoundModule: rootNotFound,
    })["route:/cart/items"];

    const groupLayoutSlot = findSlotById(routeEntry, "layout:/!KHNob3Ap");
    if (!groupLayoutSlot) throw new Error("Expected the group layout slot");
    const groupBoundary = findBoundaryWithFallback(
      groupLayoutSlot.props.children,
      "NotFoundBoundary",
      "RootNotFound",
    );
    if (!groupBoundary) throw new Error("Expected the root not-found inside the group layout");
    expect(findSlotById(groupBoundary.props.children, "layout:/!KHNob3Ap/cart")).not.toBeNull();
    const cartLayoutSlot = findSlotById(routeEntry, "layout:/!KHNob3Ap/cart");
    if (!cartLayoutSlot) throw new Error("Expected the cart layout slot");
    const pageBoundary = findElementByTypeName(cartLayoutSlot.props.children, "NotFoundBoundary");
    if (!pageBoundary) throw new Error("Expected a page-level NotFoundBoundary");
    expect(getElementTypeName((pageBoundary.props.fallback as ReactElement).type)).toBe(
      "HttpAccessFallbackPassthrough",
    );
    // It sits inside the group layout, so it clears when the cart segment
    // below it changes.
    expect(groupBoundary.props.resetKey).toBe(JSON.stringify(["(shop)", "cart"]));
  });

  it.each([
    { boundaryTypeName: "ForbiddenBoundary", builtInTypeName: "DefaultForbidden" },
    { boundaryTypeName: "UnauthorizedBoundary", builtInTypeName: "DefaultUnauthorized" },
  ])(
    "places the built-in $builtInTypeName at the root and in a first-layer route group",
    ({ boundaryTypeName, builtInTypeName }) => {
      // Without forbidden/unauthorized files, Next.js gives the root segment
      // its built-in pages, and a first-layer route group inherits them.
      // https://github.com/vercel/next.js/blob/canary/crates/next-core/src/app_structure.rs
      const routeEntry = buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null, null, null],
          layoutTreePositions: [0, 1, 2],
          layouts: [{ default: RootLayout }, { default: GroupLayout }, { default: GroupLayout }],
          loading: null,
          notFound: null,
          notFounds: [null, null, null],
          routeSegments: ["(shop)", "cart", "items"],
          segmentForbiddens: [],
          segmentForbiddenTreePositions: [],
          segmentNotFounds: [],
          segmentNotFoundTreePositions: [],
          segmentUnauthorizeds: [],
          segmentUnauthorizedTreePositions: [],
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/cart/items",
        rootForbiddenModule: null,
        rootNotFoundModule: null,
        rootUnauthorizedModule: null,
      })["route:/cart/items"];

      const rootLayoutSlot = findSlotById(routeEntry, "layout:/");
      if (!rootLayoutSlot) throw new Error("Expected the root layout slot");
      const rootBoundary = findBoundaryWithFallback(
        rootLayoutSlot.props.children,
        boundaryTypeName,
        builtInTypeName,
      );
      if (!rootBoundary) throw new Error("Expected the built-in page inside the root layout");
      expect(findSlotById(rootBoundary.props.children, "layout:/!KHNob3Ap")).not.toBeNull();
      const groupLayoutSlot = findSlotById(routeEntry, "layout:/!KHNob3Ap");
      if (!groupLayoutSlot) throw new Error("Expected the group layout slot");
      const groupBoundary = findBoundaryWithFallback(
        groupLayoutSlot.props.children,
        boundaryTypeName,
        builtInTypeName,
      );
      if (!groupBoundary) throw new Error("Expected the built-in page inside the group layout");
      expect(findSlotById(groupBoundary.props.children, "layout:/!KHNob3Ap/cart")).not.toBeNull();
      // Like every access boundary, a built-in page clears when the visible
      // pathname or the segment below it changes.
      expect(rootBoundary.props.resetKey).toBe(JSON.stringify(["(shop)"]));
      expect(groupBoundary.props.resetKey).toBe(JSON.stringify(["(shop)", "cart"]));
      const cartLayoutSlot = findSlotById(routeEntry, "layout:/!KHNob3Ap/cart");
      if (!cartLayoutSlot) throw new Error("Expected the cart layout slot");
      expect(findElementByTypeName(cartLayoutSlot.props.children, boundaryTypeName)).toBeNull();
    },
  );

  it("renders a boundary file above a deeper root layout inside that layout", () => {
    // app/(site)/not-found.tsx sits above the app/(site)/[lang]/layout.tsx
    // root layout. Rendering it above that layout would drop <html>, so it
    // renders inside it, as the server's fallback does.
    function SiteNotFound() {
      return createElement("p", null, "Site not found");
    }
    const siteNotFound: AppPageModule = { default: SiteNotFound };
    const routeEntry = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: { lang: "en" },
      route: {
        error: null,
        errors: [null, null],
        layoutTreePositions: [2, 3],
        layouts: [{ default: RootLayout }, { default: GroupLayout }],
        loading: null,
        notFound: siteNotFound,
        notFoundTreePosition: 1,
        notFounds: [null, null],
        routeSegments: ["(site)", "[lang]", "shop", "[id]"],
        segmentNotFounds: [siteNotFound],
        segmentNotFoundTreePositions: [1],
        slots: {},
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/(site)/[lang]/shop/[id]",
      rootNotFoundModule: null,
    })["route:/(site)/[lang]/shop/[id]"];

    const rootLayoutSlot = findSlotById(routeEntry, "layout:/!KHNpdGUp/$d$lang");
    if (!rootLayoutSlot) throw new Error("Expected the root layout slot");
    const siteBoundary = findBoundaryWithFallback(
      rootLayoutSlot.props.children,
      "NotFoundBoundary",
      "SiteNotFound",
    );
    if (!siteBoundary) throw new Error("Expected the site not-found inside the root layout");
    expect(
      findSlotById(siteBoundary.props.children, "layout:/!KHNpdGUp/$d$lang/shop"),
    ).not.toBeNull();
    const shopLayoutSlot = findSlotById(routeEntry, "layout:/!KHNpdGUp/$d$lang/shop");
    if (!shopLayoutSlot) throw new Error("Expected the shop layout slot");
    // The page's signal goes up to it, so the shop layout does not render.
    const pageBoundary = findElementByTypeName(shopLayoutSlot.props.children, "NotFoundBoundary");
    if (!pageBoundary) throw new Error("Expected a page-level NotFoundBoundary");
    expect(getElementTypeName((pageBoundary.props.fallback as ReactElement).type)).toBe(
      "HttpAccessFallbackPassthrough",
    );
  });

  it("nests per-segment NotFoundBoundary inside the template wrapper", () => {
    function RootNotFound() {
      return createElement("div", { "data-not-found": "root" }, "Not Found");
    }

    function LeafPage() {
      return createElement("main", null, "Page");
    }

    const elements = buildAppPageElements({
      element: createElement(LeafPage),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [{ default: RootNotFound }],
        routeSegments: ["blog"],
        slots: {},
        templateTreePositions: [0],
        templates: [{ default: RootTemplate }],
      },
      routePath: "/blog",
      rootNotFoundModule: null,
    });

    function walkDepth(node: unknown, depth: number, found: Map<string, number>): void {
      if (!isValidElement(node)) return;
      const element = node as { type: unknown; props: Record<string, unknown> };

      if (typeof element.props.id === "string" && element.props.id.startsWith("template:")) {
        found.set(`template:${element.props.id}`, depth);
      }

      const typeName =
        typeof element.type === "function"
          ? ((element.type as { displayName?: string; name?: string }).displayName ??
            (element.type as { name?: string }).name ??
            "")
          : typeof element.type === "string"
            ? element.type
            : "";

      if (!found.has(typeName)) {
        found.set(typeName, depth);
      }

      const { children, ...rest } = element.props;
      for (const value of Object.values(rest)) {
        walkDepth(value, depth + 1, found);
      }
      if (Array.isArray(children)) {
        for (const child of children) {
          walkDepth(child, depth + 1, found);
        }
      } else {
        walkDepth(children, depth + 1, found);
      }
    }

    const depthMap = new Map<string, number>();
    walkDepth(elements["route:/blog"], 0, depthMap);

    const templateDepth = depthMap.get("template:template:/");
    const notFoundDepth = depthMap.get("NotFoundBoundaryInner") ?? depthMap.get("NotFoundBoundary");

    expect(templateDepth).toBeDefined();
    expect(notFoundDepth).toBeDefined();
    expect(templateDepth).toBeLessThan(notFoundDepth!);
  });

  it("keys template slots with the semantic segment state key", () => {
    function LeafTemplate(props: { children?: ReactNode }) {
      return createElement("section", { "data-template": "leaf" }, readChildren(props.children));
    }

    const buildElements = (slug: string) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: { slug },
        route: {
          error: null,
          errors: [null, null],
          ids: {
            layouts: ["graph-layout:/", "graph-layout:/docs"],
            page: "graph-page:/docs/[slug]",
            rootBoundary: "graph-root:/",
            route: "graph-route:/docs/[slug]",
            routeHandler: null,
            slots: {},
            templates: ["graph-template:/docs"],
          },
          layoutTreePositions: [0, 1],
          layouts: [{ default: RootLayout }, { default: GroupLayout }],
          loading: null,
          notFound: null,
          notFounds: [null, null],
          routeSegments: ["docs", "[slug]"],
          slots: {},
          templateTreePositions: [1],
          templates: [{ default: LeafTemplate }],
        },
        routePath: `/docs/${slug}`,
        rootNotFoundModule: null,
      });
    const elements = buildElements("launch");

    const templateSlot = findSlotById(elements["route:/docs/launch"], "template:/docs");

    expect(templateSlot).not.toBeNull();
    expect(templateSlot?.key).toBe(JSON.stringify(["docs", "slug|launch|d"]));
    expect(
      AppElementsWire.readMetadata(buildElements("release")).bfcacheSegmentIdentities[
        "template:/docs"
      ],
    ).not.toBe(AppElementsWire.readMetadata(elements).bfcacheSegmentIdentities["template:/docs"]);

    const buildTenantElements = (tenant: string) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: { tenant },
        route: {
          error: null,
          errors: [null, null],
          ids: {
            layouts: ["graph-layout:/", "graph-layout:/$d$tenant"],
            page: "graph-page:/[tenant]/settings",
            rootBoundary: "graph-root:/",
            route: "graph-route:/[tenant]/settings",
            routeHandler: null,
            slots: {},
            templates: ["graph-template:/$d$tenant"],
          },
          layoutTreePositions: [0, 1],
          layouts: [{ default: RootLayout }, { default: GroupLayout }],
          loading: null,
          notFound: null,
          notFounds: [null, null],
          routeSegments: ["[tenant]", "settings"],
          slots: {},
          templateTreePositions: [1],
          templates: [{ default: LeafTemplate }],
        },
        routePath: `/${tenant}/settings`,
        rootNotFoundModule: null,
      });
    const tenantAIdentity = AppElementsWire.readMetadata(buildTenantElements("a"))
      .bfcacheSegmentIdentities["template:/$d$tenant"];
    const tenantBIdentity = AppElementsWire.readMetadata(buildTenantElements("b"))
      .bfcacheSegmentIdentities["template:/$d$tenant"];
    expect(tenantAIdentity).toBeTypeOf("string");
    expect(tenantBIdentity).not.toBe(tenantAIdentity);

    const buildGroupedElements = (group: string, id: string) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: { id },
        route: {
          error: null,
          errors: [null],
          ids: {
            layouts: ["graph-layout:/"],
            page: `graph-page:/${group}/[id]`,
            rootBoundary: "graph-root:/",
            route: `graph-route:/${group}/[id]`,
            routeHandler: null,
            slots: {},
            templates: ["graph-template:/"],
          },
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: null,
          notFound: null,
          notFounds: [null],
          routeSegments: [group, "[id]"],
          slots: {},
          templateTreePositions: [0],
          templates: [{ default: LeafTemplate }],
        },
        routePath: `/${id}`,
        rootNotFoundModule: null,
      });
    const groupedAIdentity = AppElementsWire.readMetadata(buildGroupedElements("(stable)", "a"))
      .bfcacheSegmentIdentities["template:/"];
    const groupedBIdentity = AppElementsWire.readMetadata(buildGroupedElements("(stable)", "b"))
      .bfcacheSegmentIdentities["template:/"];
    const otherGroupIdentity = AppElementsWire.readMetadata(buildGroupedElements("(other)", "a"))
      .bfcacheSegmentIdentities["template:/"];
    expect(groupedBIdentity).toBe(groupedAIdentity);
    expect(otherGroupIdentity).not.toBe(groupedAIdentity);

    const previousCacheComponents = process.env.__NEXT_CACHE_COMPONENTS;
    process.env.__NEXT_CACHE_COMPONENTS = "true";
    try {
      const cachedElements = buildElements("launch");
      expect(findSlotById(cachedElements["route:/docs/launch"], "template:/docs")?.key).toBeNull();
    } finally {
      if (previousCacheComponents === undefined) {
        delete process.env.__NEXT_CACHE_COMPONENTS;
      } else {
        process.env.__NEXT_CACHE_COMPONENTS = previousCacheComponents;
      }
    }
  });

  // #3341, ported from vercel/next.js#98944: a key a server component sets
  // travels in Flight as it is, so a fallback shell prerendered with
  // placeholder params would resume under keys the request doesn't render.
  // The server hands the concrete key to SegmentKeyBoundary, which keys
  // structurally while the server renders and concretely in the browser.
  it("keys segment boundaries through SegmentKeyBoundary instead of server element keys", () => {
    function LeafTemplate(props: { children?: ReactNode }) {
      return createElement("section", null, readChildren(props.children));
    }
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: { slug: "launch" },
      route: {
        error: null,
        errors: [null, null],
        ids: {
          layouts: ["graph-layout:/", "graph-layout:/docs"],
          page: "graph-page:/docs/[slug]",
          rootBoundary: "graph-root:/",
          route: "graph-route:/docs/[slug]",
          routeHandler: null,
          slots: {},
          templates: ["graph-template:/docs"],
        },
        layoutTreePositions: [0, 1],
        layouts: [{ default: RootLayout }, { default: GroupLayout }],
        loading: { default: RouteLoadingProbe },
        notFound: null,
        notFounds: [null, null],
        routeSegments: ["docs", "[slug]"],
        slots: {},
        templateTreePositions: [1],
        templates: [{ default: LeafTemplate }],
      },
      routePath: "/docs/launch",
      rootNotFoundModule: null,
    });
    const routeStateKey = resolveAppPagePatternStateKey(["docs", ":slug"], { slug: "launch" });
    // The tree as the server builds it, without the helpers' fold.
    const segmentKeys: string[] = [];
    const elementKeys: string[] = [];
    const keyedChildren: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const child of node) walk(child);
        return;
      }
      if (!isValidElement<InspectableElementProps>(node)) return;
      if (node.key !== null) elementKeys.push(node.key);
      if (getElementTypeName(node.type) === "SegmentKeyBoundary") {
        segmentKeys.push(String(node.props.segmentKey));
        const child = node.props.children;
        if (isValidElement(child)) keyedChildren.push(getElementTypeName(child.type));
      }
      for (const value of Object.values(node.props)) walk(value);
    };
    walk(Object.values(elements));

    // The page's loading boundary and the template slot are keyed by
    // SegmentKeyBoundary, with the concrete keys the browser reconciles by.
    expect(segmentKeys).toContain(routeStateKey);
    expect(segmentKeys).toContain(JSON.stringify(["docs", "slug|launch|d"]));
    expect(keyedChildren).toContain("Symbol(react.suspense)");
    expect(keyedChildren).toContain("Slot");
    // No server element carries the param's value in its own key.
    expect(elementKeys.filter((key) => key.includes("slug|launch|"))).toEqual([]);
  });

  it("nests per-segment loading boundaries around slow child layouts without duplicating the leaf", () => {
    function ParentLoading() {
      return createElement("p", null, "Loading layout");
    }

    function LeafLoading() {
      return createElement("p", null, "Loading page");
    }

    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null, null],
        layoutTreePositions: [0, 2],
        layouts: [{ default: RootLayout }, { default: GroupLayout }],
        loading: { default: LeafLoading },
        loadings: [{ default: ParentLoading }, { default: LeafLoading }],
        loadingTreePositions: [1, 2],
        notFound: null,
        notFounds: [null, null],
        routeSegments: ["parent", "slow"],
        slots: {},
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/parent/slow",
      rootNotFoundModule: null,
    });

    const routeEntry = elements["route:/parent/slow"];
    const parentBoundary = findSuspenseWithFallback(routeEntry, "ParentLoading");
    const leafBoundary = findSuspenseWithFallback(routeEntry, "LeafLoading");

    expect(parentBoundary?.key).toBe(JSON.stringify(["parent", "slow"]));
    expect(leafBoundary?.key).toBe(JSON.stringify(["parent", "slow"]));
    expect(findSuspenseWithFallback(parentBoundary?.props.children, "LeafLoading")).not.toBeNull();
    expect(findSlotById(parentBoundary?.props.children, "layout:/parent/slow")).not.toBeNull();
    expect(countSuspenseWithFallback(routeEntry, "LeafLoading")).toBe(1);
  });
  // cloudflare/vinext#3725: app/dashboard/loading.tsx above
  // app/dashboard/(protected)/layout.tsx must wrap that layout, like Next.js's
  // LoadingBoundary around each child segment, and stay mounted while the
  // pages inside the group change.
  it("keeps an ancestor loading boundary around a shared group layout instead of the page", () => {
    function DashboardLoading() {
      return createElement("p", null, "Loading dashboard");
    }

    const buildElements = (
      routeSegments: string[],
      routePath: string,
      withPageRenderDependency = true,
    ) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        // The page render dependency is what lets the page entry carry a leaf
        // loading boundary; without it, the route entry is not gated and stays
        // inspectable.
        pageRenderDependency: withPageRenderDependency ? createAppPageRenderDependency() : null,
        route: {
          error: null,
          errors: [null, null],
          layoutTreePositions: [0, 2],
          layouts: [{ default: RootLayout }, { default: GroupLayout }],
          loading: null,
          loadings: [{ default: DashboardLoading }],
          loadingTreePositions: [1],
          notFound: null,
          notFounds: [null, null],
          routeSegments,
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routePath,
        rootNotFoundModule: null,
      });

    const overview = buildElements(["dashboard", "(protected)"], "/dashboard");
    const settings = buildElements(["dashboard", "(protected)", "settings"], "/dashboard/settings");
    expect(overview["page:/dashboard"]).toBeDefined();
    expect(settings["page:/dashboard/settings"]).toBeDefined();
    expect(countSuspenseWithFallback(overview["page:/dashboard"], "DashboardLoading")).toBe(0);
    expect(
      countSuspenseWithFallback(settings["page:/dashboard/settings"], "DashboardLoading"),
    ).toBe(0);

    const stableKey = JSON.stringify(["dashboard", "(protected)"]);
    for (const routeEntry of [
      buildElements(["dashboard", "(protected)"], "/dashboard", false)["route:/dashboard"],
      buildElements(["dashboard", "(protected)", "settings"], "/dashboard/settings", false)[
        "route:/dashboard/settings"
      ],
    ]) {
      const boundary = findSuspenseWithFallback(routeEntry, "DashboardLoading");
      expect(boundary?.key).toBe(stableKey);
      expect(
        findSlotById(boundary?.props.children, "layout:/dashboard/!KHByb3RlY3RlZCk"),
      ).not.toBeNull();
    }
  });

  it("keys slot-owner ancestor loading boundaries by the group and keeps them off templates", () => {
    function DashboardLoading() {
      return createElement("p", null, "Loading dashboard");
    }

    function GroupTemplate(props: Record<string, unknown>): ReactElement {
      return createElement("div", null, props.children as ReactNode);
    }

    // No layouts, so the template and slot entries are not gated on layout
    // render dependencies and stay inspectable. The slot then has no target
    // layout and keeps its own boundary; Next.js would not render a named slot
    // of a layout-less segment at all, so only its key is pinned here.
    const buildElements = (
      routeSegments: string[],
      routePath: string,
      templates: { default: typeof GroupTemplate }[],
    ) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [],
          layoutTreePositions: [],
          layouts: [],
          loading: null,
          loadings: [{ default: DashboardLoading }],
          loadingTreePositions: [1],
          notFound: null,
          notFounds: [],
          routeSegments,
          slots: {
            panel: {
              default: null,
              error: null,
              layout: null,
              layoutIndex: -1,
              loading: null,
              name: "panel",
              ownerTreePosition: 2,
              page: { default: SlotPage },
              routeSegments: [],
            },
          },
          templateTreePositions: templates.length > 0 ? [2] : [],
          templates,
        },
        routePath,
        rootNotFoundModule: null,
      });

    const stableKey = JSON.stringify(["dashboard", "(protected)"]);
    const slotId = AppElementsWire.encodeSlotId("panel", "/");
    const templateId = "template:/dashboard/!KHByb3RlY3RlZCk";
    for (const [routeSegments, routePath] of [
      [["dashboard", "(protected)"], "/dashboard"],
      [["dashboard", "(protected)", "settings"], "/dashboard/settings"],
    ] as const) {
      const withoutTemplate = buildElements([...routeSegments], routePath, []);
      expect(findSuspenseWithFallback(withoutTemplate[slotId], "DashboardLoading")?.key).toBe(
        stableKey,
      );

      // The route entry renders the template in a Slot keyed by its child
      // segment, so the template entry must not carry the boundary; the route
      // entry's per-segment boundary outside that Slot does, with a stable key.
      const withTemplate = buildElements([...routeSegments], routePath, [
        { default: GroupTemplate },
      ]);
      expect(withTemplate[templateId]).toBeDefined();
      expect(countSuspenseWithFallback(withTemplate[templateId], "DashboardLoading")).toBe(0);
      expect(findSuspenseWithFallback(withTemplate[slotId], "DashboardLoading")?.key).toBe(
        stableKey,
      );
      const routeBoundary = findSuspenseWithFallback(
        withTemplate[`route:${routePath}`],
        "DashboardLoading",
      );
      expect(routeBoundary?.key).toBe(stableKey);
      expect(findSlotById(routeBoundary?.props.children, templateId)).not.toBeNull();
    }
  });

  // A layout at the group segment (position 2) owns a slow @panel slot.
  async function renderSlotOwnerDocument(
    loadingTreePosition: number,
  ): Promise<{ html: string; shell: string }> {
    function DashboardLoading() {
      return createElement("p", { "data-loading": "dashboard" }, "Loading dashboard");
    }

    function PanelLayout(props: Record<string, unknown>) {
      return createElement(
        "section",
        { "data-layout": "panel-owner" },
        createElement("aside", null, readChildren(props.panel)),
        readChildren(props.children),
      );
    }

    let releasePanel!: () => void;
    const panelReady = new Promise<void>((resolve) => {
      releasePanel = resolve;
    });
    async function SlowPanelPage() {
      await panelReady;
      return createElement("p", { "data-slot-page": "panel" }, "Panel");
    }

    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [2],
        layouts: [{ default: PanelLayout }],
        loading: null,
        loadings: [{ default: DashboardLoading }],
        loadingTreePositions: [loadingTreePosition],
        notFound: null,
        notFounds: [null],
        routeSegments: ["dashboard", "(protected)"],
        slots: {
          panel: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            name: "panel",
            ownerTreePosition: 2,
            page: { default: SlowPanelPage },
            routeSegments: [],
          },
        },
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/dashboard",
      rootNotFoundModule: null,
    });

    // The panel stays pending until the first chunk is read, so the nearest
    // boundary around it emits its fallback.
    const { renderToReadableStream } = await import("react-dom/server.edge");
    const { ElementsContext, Slot } = await import("../packages/vinext/src/shims/slot.js");
    const stream = await withTimeout(
      renderToReadableStream(
        createElement(
          "html",
          null,
          createElement("head"),
          createElement(
            "body",
            null,
            createElement(
              ElementsContext.Provider,
              { value: elements },
              createElement(Slot, { id: "route:/dashboard" }),
            ),
          ),
        ),
        { onError: throwRenderError },
      ),
      2_000,
    );
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const first = await withTimeout(reader.read(), 2_000);
    const shell = first.value ? decoder.decode(first.value, { stream: true }) : "";
    let html = shell;
    releasePanel();
    for (;;) {
      const { done, value } = await withTimeout(reader.read(), 5_000);
      if (done) break;
      html += decoder.decode(value, { stream: true });
    }
    return { html: html + decoder.decode(), shell };
  }

  it("leaves an ancestor loading boundary off a slot owned by the loading's child layout", async () => {
    // The layout entry's boundary sits outside the owner layout, so a
    // suspending slot falls back above the layout instead of inside it.
    const { html, shell } = await renderSlotOwnerDocument(1);
    expect(shell).toContain('data-loading="dashboard"');
    expect(shell).not.toContain('data-layout="panel-owner"');
    const layoutStart = html.indexOf('<section data-layout="panel-owner"');
    const layoutEnd = html.indexOf("</section>", layoutStart);
    expect(layoutStart).toBeGreaterThan(-1);
    expect(html.slice(layoutStart, layoutEnd)).not.toContain('data-loading="dashboard"');
    expect(html.split('data-loading="dashboard"')).toHaveLength(2);
    expect(html.indexOf('data-loading="dashboard"')).toBeLessThan(layoutStart);
    expect(html).toContain('data-slot-page="panel"');
  });

  it("keeps the owner segment's loading boundary on its slot inside the owner layout", async () => {
    // Within one segment the layout wraps the loading, so the owner's own
    // loading falls back inside the layout, around the suspending slot.
    const { html, shell } = await renderSlotOwnerDocument(2);
    const shellPanelStart = shell.indexOf('<section data-layout="panel-owner"><aside>');
    expect(shellPanelStart).toBeGreaterThan(-1);
    expect(shell.slice(shellPanelStart, shell.indexOf("</aside>", shellPanelStart))).toContain(
      'data-loading="dashboard"',
    );
    const layoutStart = html.indexOf('<section data-layout="panel-owner"');
    const layoutEnd = html.indexOf("</section>", layoutStart);
    expect(layoutStart).toBeGreaterThan(-1);
    const panelStart = html.indexOf("<aside>", layoutStart);
    const panelEnd = html.indexOf("</aside>", panelStart);
    expect(panelStart).toBeGreaterThan(layoutStart);
    expect(panelEnd).toBeLessThan(layoutEnd);
    expect(html.slice(panelStart, panelEnd)).toContain('data-loading="dashboard"');
    expect(html.split('data-loading="dashboard"')).toHaveLength(2);
    expect(html).toContain('data-slot-page="panel"');
  });

  it("keys a shared group layout entry's ancestor loading boundary by the group", () => {
    function DashboardLoading() {
      return createElement("p", null, "Loading dashboard");
    }

    // The group layout is the only layout, so its entry is not gated on an
    // earlier layout's render dependency and stays inspectable.
    const buildElements = (routeSegments: string[], routePath: string) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [2],
          layouts: [{ default: GroupLayout }],
          loading: null,
          loadings: [{ default: DashboardLoading }],
          loadingTreePositions: [1],
          notFound: null,
          notFounds: [null],
          routeSegments,
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routePath,
        rootNotFoundModule: null,
      });

    const layoutId = "layout:/dashboard/!KHByb3RlY3RlZCk";
    for (const [routeSegments, routePath] of [
      [["dashboard", "(protected)"], "/dashboard"],
      [["dashboard", "(protected)", "settings"], "/dashboard/settings"],
    ] as const) {
      const elements = buildElements([...routeSegments], routePath);
      expect(findSuspenseWithFallback(elements[layoutId], "DashboardLoading")?.key).toBe(
        JSON.stringify(["dashboard", "(protected)"]),
      );
    }
  });

  it("leaves an ancestor loading boundary off a layout below a layout-less segment", () => {
    function SectionLoading() {
      return createElement("p", null, "Loading section");
    }

    // The leaf layout is the only layout, so its entry is not gated on an
    // earlier layout's render dependency and stays inspectable.
    const buildElements = (routeSegments: string[], routePath: string) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [3],
          layouts: [{ default: GroupLayout }],
          loading: null,
          loadings: [{ default: SectionLoading }],
          loadingTreePositions: [1],
          notFound: null,
          notFounds: [null],
          routeSegments,
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routePath,
        rootNotFoundModule: null,
      });

    // The browser keys each layout entry's Slot by its layout, so a boundary on
    // the entry would remount between /section/plain/three and .../four. The
    // route entry's per-segment boundary, keyed by "plain", carries it.
    for (const leaf of ["three", "four"]) {
      const routePath = `/section/plain/${leaf}`;
      const elements = buildElements(["section", "plain", leaf], routePath);
      const layoutId = `layout:${routePath}`;
      expect(elements[layoutId]).toBeDefined();
      expect(countSuspenseWithFallback(elements[layoutId], "SectionLoading")).toBe(0);
      const routeBoundary = findSuspenseWithFallback(
        elements[`route:${routePath}`],
        "SectionLoading",
      );
      expect(routeBoundary?.key).toBe(JSON.stringify(["section", "plain"]));
      expect(findSlotById(routeBoundary?.props.children, layoutId)).not.toBeNull();
    }
  });

  it("leaves an ancestor loading boundary above a template to the route entry", () => {
    function DashboardLoading() {
      return createElement("p", null, "Loading dashboard");
    }

    function GroupTemplate(props: Record<string, unknown>) {
      return createElement("div", null, props.children as ReactNode);
    }

    const buildElements = (withPageRenderDependency: boolean) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        // With a page render dependency the page entry may carry its own
        // boundary; without one the template and route entries are not gated.
        pageRenderDependency: withPageRenderDependency ? createAppPageRenderDependency() : null,
        route: {
          error: null,
          errors: [],
          layoutTreePositions: [],
          layouts: [],
          loading: null,
          loadings: [{ default: DashboardLoading }],
          loadingTreePositions: [1],
          notFound: null,
          notFounds: [],
          routeSegments: ["dashboard", "(protected)", "settings"],
          slots: {},
          templateTreePositions: [2],
          templates: [{ default: GroupTemplate }],
        },
        routePath: "/dashboard/settings",
        rootNotFoundModule: null,
      });

    const withDependency = buildElements(true);
    expect(withDependency["page:/dashboard/settings"]).toBeDefined();
    expect(
      countSuspenseWithFallback(withDependency["page:/dashboard/settings"], "DashboardLoading"),
    ).toBe(0);
    const withoutDependency = buildElements(false);
    const templateId = "template:/dashboard/!KHByb3RlY3RlZCk";
    expect(withoutDependency[templateId]).toBeDefined();
    expect(countSuspenseWithFallback(withoutDependency[templateId], "DashboardLoading")).toBe(0);
    const routeBoundary = findSuspenseWithFallback(
      withoutDependency["route:/dashboard/settings"],
      "DashboardLoading",
    );
    expect(routeBoundary?.key).toBe(JSON.stringify(["dashboard", "(protected)"]));
    expect(findSlotById(routeBoundary?.props.children, templateId)).not.toBeNull();
  });

  it("keeps the route-derived key for a loading at the slot owner's own segment", () => {
    function DashboardLoading() {
      return createElement("p", null, "Loading dashboard");
    }

    const buildElements = (routeSegments: string[], routePath: string) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [],
          layoutTreePositions: [],
          layouts: [],
          loading: null,
          loadings: [{ default: DashboardLoading }],
          loadingTreePositions: [1],
          notFound: null,
          notFounds: [],
          routeSegments,
          slots: {
            panel: {
              default: null,
              error: null,
              layout: null,
              layoutIndex: -1,
              loading: null,
              name: "panel",
              ownerTreePosition: 1,
              page: { default: SlotPage },
              routeSegments: [],
            },
          },
          templateTreePositions: [],
          templates: [],
        },
        routePath,
        rootNotFoundModule: null,
      });

    // The boundary wraps the slot's own child segment here, so the children
    // route's group key must not pin it across slot navigations.
    const slotId = AppElementsWire.encodeSlotId("panel", "/");
    const overviewKey = findSuspenseWithFallback(
      buildElements(["dashboard", "(overview)"], "/dashboard")[slotId],
      "DashboardLoading",
    )?.key;
    const settingsKey = findSuspenseWithFallback(
      buildElements(["dashboard", "(overview)", "settings"], "/dashboard/settings")[slotId],
      "DashboardLoading",
    )?.key;
    // The pre-existing key: the first visible children segment, else the
    // slot's own reset key (empty for a slot with no route segments). Next.js
    // keys this boundary by the slot's own child segment, not modelled here.
    expect(overviewKey).toBe("");
    expect(settingsKey).toBe("settings");
  });

  it("leaves an ancestor loading boundary off the page entry even with nothing in between", () => {
    function RootLoading() {
      return createElement("p", null, "Loading root");
    }

    const buildElements = (
      routeSegments: string[],
      routePath: string,
      withPageRenderDependency = true,
    ) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        pageRenderDependency: withPageRenderDependency ? createAppPageRenderDependency() : null,
        route: {
          error: null,
          errors: [],
          layoutTreePositions: [],
          layouts: [],
          loading: null,
          loadings: [{ default: RootLoading }],
          loadingTreePositions: [0],
          notFound: null,
          notFounds: [],
          routeSegments,
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routePath,
        rootNotFoundModule: null,
      });

    // The browser keys the page's Slot by the page, so a boundary on the page
    // entry would remount between sibling pages. The route entry's
    // per-segment boundary, keyed by the loading segment's child, carries it.
    for (const [routeSegments, routePath] of [
      [["reports", "a"], "/reports/a"],
      [["reports", "b"], "/reports/b"],
    ] as const) {
      const pageId = `page:${routePath}`;
      const withDependency = buildElements([...routeSegments], routePath);
      expect(withDependency[pageId]).toBeDefined();
      expect(countSuspenseWithFallback(withDependency[pageId], "RootLoading")).toBe(0);
      const routeBoundary = findSuspenseWithFallback(
        buildElements([...routeSegments], routePath, false)[`route:${routePath}`],
        "RootLoading",
      );
      expect(routeBoundary?.key).toBe(JSON.stringify(["reports"]));
      expect(findSlotById(routeBoundary?.props.children, pageId)).not.toBeNull();
    }
  });

  it("keeps only the leaf loading boundary on the page entry", () => {
    function AncestorLoading() {
      return createElement("p", null, "Loading dashboard");
    }

    function LeafLoading() {
      return createElement("p", null, "Loading page");
    }

    const buildPageEntry = (
      loading: { default: typeof LeafLoading } | null,
      loadings: { default: typeof LeafLoading }[],
      loadingTreePositions: number[],
    ) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        pageRenderDependency: createAppPageRenderDependency(),
        route: {
          error: null,
          errors: [],
          layoutTreePositions: [],
          layouts: [],
          loading,
          loadings,
          loadingTreePositions,
          notFound: null,
          notFounds: [],
          routeSegments: ["dashboard", "(protected)"],
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/dashboard",
        rootNotFoundModule: null,
      })["page:/dashboard"];

    for (const pageEntry of [
      buildPageEntry(null, [{ default: AncestorLoading }, { default: LeafLoading }], [1, 2]),
      // The legacy route-level loading field is the leaf loading.
      buildPageEntry({ default: LeafLoading }, [], []),
    ]) {
      expect(countSuspenseWithFallback(pageEntry, "LeafLoading")).toBe(1);
      expect(countSuspenseWithFallback(pageEntry, "AncestorLoading")).toBe(0);
    }
  });

  it("keeps the nearest ancestor loading on included layouts of a loading-shell prefetch", () => {
    function RootLoading() {
      return createElement("p", null, "Loading root");
    }

    function SettingsLoading() {
      return createElement("p", null, "Loading settings");
    }

    // The only layout, so its entry is not gated on another layout's render
    // dependency and stays inspectable.
    const buildLayoutEntry = (renderMode?: typeof APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [2],
          layouts: [{ default: GroupLayout }],
          loading: null,
          loadings: [{ default: RootLoading }, { default: SettingsLoading }],
          loadingTreePositions: [0, 3],
          notFound: null,
          notFounds: [null],
          routeSegments: ["dashboard", "(protected)", "settings"],
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/dashboard/settings",
        rootNotFoundModule: null,
        renderMode,
      })["layout:/dashboard/!KHByb3RlY3RlZCk"];

    // A loading shell renders no per-segment boundaries in the route entry, so
    // an included layout keeps its nearest ancestor loading even when the
    // layout is deeper than that loading's child segment.
    const shellBoundary = findSuspenseWithFallback(
      buildLayoutEntry(APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL),
      "RootLoading",
    );
    expect(shellBoundary?.key).toBe(JSON.stringify(["dashboard"]));

    // A full render leaves that loading to the route entry's per-segment
    // boundary: the entry is the bare layout element the shell wraps.
    const layoutEntry = buildLayoutEntry();
    const shellLayoutElement = shellBoundary?.props.children;
    expect(isValidElement(shellLayoutElement)).toBe(true);
    expect(isValidElement(layoutEntry) && getElementTypeName(layoutEntry.type)).toBe(
      isValidElement(shellLayoutElement) && getElementTypeName(shellLayoutElement.type),
    );
    expect(countSuspenseWithFallback(layoutEntry, "RootLoading")).toBe(0);
  });

  it("keeps an ancestor loading boundary off template entries of a loading-shell prefetch", () => {
    function RootLoading() {
      return createElement("p", null, "Loading root");
    }

    function SettingsLoading() {
      return createElement("p", null, "Loading settings");
    }

    function GroupTemplate(props: Record<string, unknown>): ReactElement {
      return createElement("div", null, props.children as ReactNode);
    }

    // The shell cuts off at the settings loading, so it includes the template
    // at position 2 below the root loading.
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [],
        layoutTreePositions: [],
        layouts: [],
        loading: null,
        loadings: [{ default: RootLoading }, { default: SettingsLoading }],
        loadingTreePositions: [0, 3],
        notFound: null,
        notFounds: [],
        routeSegments: ["dashboard", "(protected)", "settings"],
        slots: {},
        templateTreePositions: [2],
        templates: [{ default: GroupTemplate }],
      },
      routePath: "/dashboard/settings",
      rootNotFoundModule: null,
      renderMode: APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
    });

    const templateEntry = elements["template:/dashboard/!KHByb3RlY3RlZCk"];
    expect(templateEntry).toBeDefined();
    expect(countSuspenseWithFallback(templateEntry, "RootLoading")).toBe(0);
  });

  it("keys ancestor loading boundaries by the dynamic child segment's params", () => {
    function ProductsLoading() {
      return createElement("p", null, "Loading products");
    }

    // The [id] layout is the only layout, so its entry is not gated on another
    // layout's render dependency and stays inspectable.
    const buildElements = (id: string) =>
      buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: { id },
        route: {
          error: null,
          errors: [null],
          layoutTreePositions: [2],
          layouts: [{ default: GroupLayout }],
          loading: null,
          loadings: [{ default: ProductsLoading }],
          loadingTreePositions: [1],
          notFound: null,
          notFounds: [null],
          routeSegments: ["products", "[id]"],
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routePath: "/products/[id]",
        rootNotFoundModule: null,
      });

    // Next.js keys the boundary by its child segment, so a param change there
    // remounts it and shows the fallback.
    const keys = ["1", "2"].map((id) => {
      const elements = buildElements(id);
      const layoutKey = findSuspenseWithFallback(
        elements["layout:/products/$d$id"],
        "ProductsLoading",
      )?.key;
      const routeKey = findSuspenseWithFallback(
        elements["route:/products/[id]"],
        "ProductsLoading",
      )?.key;
      expect(layoutKey).toBe(routeKey);
      return layoutKey;
    });
    expect(keys[0]).toBe(JSON.stringify(["products", "id|1|d"]));
    expect(keys[1]).toBe(JSON.stringify(["products", "id|2|d"]));
  });

  it("repeats an ancestor loading boundary only in the outermost entry below it", async () => {
    function RootLoading() {
      return createElement("p", null, "Loading");
    }
    function LangLayout(props: Record<string, unknown>): ReactNode {
      return createElement("div", null, readChildren(props.children));
    }
    function LangTemplate(props: Record<string, unknown>): ReactNode {
      return createElement("div", null, readChildren(props.children));
    }
    function TestingLayout(props: Record<string, unknown>): ReactNode {
      return createElement(
        "section",
        null,
        readChildren(props.children),
        createElement("aside", null, readChildren(props.sidebar)),
      );
    }

    const pageRenderDependency = createAppPageRenderDependency();
    pageRenderDependency.release();
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: { lang: "en" },
      pageRenderDependency,
      route: {
        error: null,
        errors: [null, null],
        layoutTreePositions: [1, 2],
        layouts: [{ default: LangLayout }, { default: TestingLayout }],
        loading: null,
        loadings: [{ default: RootLoading }],
        loadingTreePositions: [0],
        notFound: null,
        notFounds: [null, null],
        routeSegments: ["[lang]", "testing"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: 1,
            loading: null,
            name: "sidebar",
            ownerTreePosition: 2,
            page: { default: SlotPage },
            routeSegments: [],
          },
        },
        templateTreePositions: [1],
        templates: [{ default: LangTemplate }],
      },
      routePath: "/en/testing",
      rootNotFoundModule: null,
    });

    const boundaries = await countEntrySuspenseBoundaries(elements, [
      "page:/en/testing",
      "layout:/$d$lang",
      "template:/$d$lang",
      "layout:/$d$lang/testing",
      AppElementsWire.encodeSlotId("sidebar", "/[lang]/testing"),
    ]);

    // Next.js renders the root loading.tsx as one boundary around [lang]. The
    // [lang] layout entry repeats it; entries rendered inside that layout must
    // not, or one still pending as the outer boundary completes streams the
    // fallback a second time.
    expect(boundaries).toEqual({
      "page:/en/testing": 0,
      "layout:/$d$lang": 1,
      "template:/$d$lang": 0,
      "layout:/$d$lang/testing": 0,
      [AppElementsWire.encodeSlotId("sidebar", "/[lang]/testing")]: 0,
    });
  });

  it("keeps an ancestor loading boundary on a slot passed to a layout above a template", async () => {
    function RootLoading() {
      return createElement("p", null, "Loading");
    }
    function Layout(props: Record<string, unknown>): ReactNode {
      return createElement(
        "div",
        null,
        readChildren(props.children),
        createElement("aside", null, readChildren(props.sidebar)),
      );
    }
    function Template(props: Record<string, unknown>): ReactNode {
      return createElement("div", null, readChildren(props.children));
    }

    // app/loading.tsx, app/foo/template.tsx and app/@sidebar/foo/bar/page.tsx,
    // a prop of the root layout: the template wraps only the children branch,
    // so the slot entry carries the boundary itself. The
    // template entry doesn't (cloudflare/vinext#3788): the route entry's
    // per-segment boundary around its Slot does, keyed by the child segment.
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: Layout }],
        loading: null,
        loadings: [{ default: RootLoading }],
        loadingTreePositions: [0],
        notFound: null,
        notFounds: [null],
        routeSegments: ["foo", "bar"],
        slots: {
          sidebar: {
            default: null,
            error: null,
            layout: null,
            layoutIndex: 0,
            loading: null,
            name: "sidebar",
            ownerTreePosition: 0,
            page: { default: SlotPage },
            routeSegments: ["foo", "bar"],
          },
        },
        templateTreePositions: [1],
        templates: [{ default: Template }],
      },
      routePath: "/foo/bar",
      rootNotFoundModule: null,
    });

    const slotId = AppElementsWire.encodeSlotId("sidebar", "/");
    const boundaries = await countEntrySuspenseBoundaries(elements, [
      "layout:/",
      "template:/foo",
      slotId,
    ]);

    expect(boundaries).toEqual({ "layout:/": 0, "template:/foo": 0, [slotId]: 1 });
    const routeBoundary = findSuspenseWithFallback(elements["route:/foo/bar"], "RootLoading");
    expect(routeBoundary?.key).toBe(JSON.stringify(["foo"]));
    expect(findSlotById(routeBoundary?.props.children, "template:/foo")).not.toBeNull();
  });

  it("leaves an ancestor loading below a layout module without a default export to the route entry", async () => {
    function RootLoading() {
      return createElement("p", null, "Loading");
    }
    function Layout(props: Record<string, unknown>): ReactNode {
      return createElement("div", null, readChildren(props.children));
    }

    // The foo layout module never renders, so the foo/bar layout is the
    // outermost entry below app/loading.tsx. It isn't the loading's child
    // segment, so the browser swaps its Slot on a sibling navigation: the
    // route entry's per-segment boundary, keyed by the child segment, carries
    // the loading instead (cloudflare/vinext#3788).
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null, null],
        layoutTreePositions: [1, 2],
        layouts: [{}, { default: Layout }],
        loading: null,
        loadings: [{ default: RootLoading }],
        loadingTreePositions: [0],
        notFound: null,
        notFounds: [null, null],
        routeSegments: ["foo", "bar"],
        slots: {},
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/foo/bar",
      rootNotFoundModule: null,
    });

    expect(await countEntrySuspenseBoundaries(elements, ["layout:/foo/bar"])).toEqual({
      "layout:/foo/bar": 0,
    });
    const routeBoundary = findSuspenseWithFallback(elements["route:/foo/bar"], "RootLoading");
    expect(routeBoundary?.key).toBe(JSON.stringify(["foo"]));
    expect(findSlotById(routeBoundary?.props.children, "layout:/foo/bar")).not.toBeNull();
  });

  it("threads route state reset keys into loading, error, and not-found boundaries", () => {
    function RouteLoading() {
      return createElement("p", null, "Loading");
    }

    function RouteError() {
      return createElement("p", null, "Error");
    }

    function RouteNotFound() {
      return createElement("p", null, "Not Found");
    }

    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: { id: "alpha" },
      route: {
        error: { default: RouteError },
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: { default: RouteLoading },
        notFound: { default: RouteNotFound },
        notFounds: [null],
        routeSegments: ["products", "[id]"],
        slots: {},
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/products/alpha",
      rootNotFoundModule: null,
    });

    const routeEntry = elements["route:/products/alpha"];
    const loadingBoundary = findSuspenseWithFallback(routeEntry, "RouteLoading");
    const errorBoundary = findElementByTypeName(routeEntry, "ErrorBoundary");
    const notFoundBoundary = findBoundaryWithFallback(
      routeEntry,
      "NotFoundBoundary",
      "RouteNotFound",
    );

    expect(loadingBoundary?.key).toBe(JSON.stringify(["products", "id|alpha|d"]));
    expect(errorBoundary?.props.resetKey).toBe(JSON.stringify(["products", "id|alpha|d"]));
    expect(notFoundBoundary?.props.resetKey).toBe(JSON.stringify(["products", "id|alpha|d"]));
  });

  it("does not collide route reset keys across branches with the same dynamic leaf value", () => {
    function RouteLoading() {
      return createElement("p", null, "Loading");
    }

    function RouteError() {
      return createElement("p", null, "Error");
    }

    function RouteNotFound() {
      return createElement("p", null, "Not Found");
    }

    function buildBranchElements(branch: "posts" | "photos") {
      return buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: { id: "123" },
        route: {
          error: { default: RouteError },
          errors: [null],
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: { default: RouteLoading },
          notFound: { default: RouteNotFound },
          notFounds: [null],
          routeSegments: ["reset-collision", branch, "[id]"],
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routePath: `/reset-collision/${branch}/123`,
        rootNotFoundModule: null,
      })[`route:/reset-collision/${branch}/123`];
    }

    const postsRoute = buildBranchElements("posts");
    const photosRoute = buildBranchElements("photos");
    const postsLoadingBoundary = findSuspenseWithFallback(postsRoute, "RouteLoading");
    const photosLoadingBoundary = findSuspenseWithFallback(photosRoute, "RouteLoading");
    const postsErrorBoundary = findElementByTypeName(postsRoute, "ErrorBoundary");
    const photosErrorBoundary = findElementByTypeName(photosRoute, "ErrorBoundary");
    const postsNotFoundBoundary = findBoundaryWithFallback(
      postsRoute,
      "NotFoundBoundary",
      "RouteNotFound",
    );
    const photosNotFoundBoundary = findBoundaryWithFallback(
      photosRoute,
      "NotFoundBoundary",
      "RouteNotFound",
    );

    expect(postsLoadingBoundary?.key).toBe(
      JSON.stringify(["reset-collision", "posts", "id|123|d"]),
    );
    expect(photosLoadingBoundary?.key).toBe(
      JSON.stringify(["reset-collision", "photos", "id|123|d"]),
    );
    expect(postsLoadingBoundary?.key).not.toBe(photosLoadingBoundary?.key);
    expect(postsErrorBoundary?.props.resetKey).not.toBe(photosErrorBoundary?.props.resetKey);
    expect(postsNotFoundBoundary?.props.resetKey).not.toBe(photosNotFoundBoundary?.props.resetKey);
  });

  it("does not collide route reset keys across static branches with the same leaf segment", () => {
    function RouteLoading() {
      return createElement("p", null, "Loading");
    }

    function RouteError() {
      return createElement("p", null, "Error");
    }

    function buildStaticBranchElements(branch: "account" | "admin") {
      return buildAppPageElements({
        element: createElement(PageProbe),
        makeThenableParams(params) {
          return Promise.resolve(params);
        },
        matchedParams: {},
        route: {
          error: { default: RouteError },
          errors: [null],
          layoutTreePositions: [0],
          layouts: [{ default: RootLayout }],
          loading: { default: RouteLoading },
          notFound: null,
          notFounds: [null],
          routeSegments: ["reset-collision", branch, "settings"],
          slots: {},
          templateTreePositions: [],
          templates: [],
        },
        routePath: `/reset-collision/${branch}/settings`,
        rootNotFoundModule: null,
      })[`route:/reset-collision/${branch}/settings`];
    }

    const accountRoute = buildStaticBranchElements("account");
    const adminRoute = buildStaticBranchElements("admin");
    const accountLoadingBoundary = findSuspenseWithFallback(accountRoute, "RouteLoading");
    const adminLoadingBoundary = findSuspenseWithFallback(adminRoute, "RouteLoading");
    const accountErrorBoundary = findElementByTypeName(accountRoute, "ErrorBoundary");
    const adminErrorBoundary = findElementByTypeName(adminRoute, "ErrorBoundary");

    expect(accountLoadingBoundary?.key).toBe(
      JSON.stringify(["reset-collision", "account", "settings"]),
    );
    expect(adminLoadingBoundary?.key).toBe(
      JSON.stringify(["reset-collision", "admin", "settings"]),
    );
    expect(accountLoadingBoundary?.key).not.toBe(adminLoadingBoundary?.key);
    expect(accountErrorBoundary?.props.resetKey).not.toBe(adminErrorBoundary?.props.resetKey);
  });

  it("threads segment reset keys into boundaries even without template.tsx", () => {
    function SegmentError() {
      return createElement("p", null, "Segment Error");
    }

    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: { slug: "intro" },
      route: {
        error: null,
        errorPaths: [{ default: SegmentError }],
        errors: [null],
        errorTreePositions: [1],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: ["docs", "[slug]"],
        slots: {},
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/docs/intro",
      rootNotFoundModule: null,
    });

    const errorBoundary = findElementByTypeName(elements["route:/docs/intro"], "ErrorBoundary");

    expect(errorBoundary?.props.resetKey).toBe("slug|intro|d");
  });

  it("nests user global errors inside the default global error fallback", () => {
    function UserGlobalError() {
      return createElement("p", null, "User global error");
    }

    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      globalErrorModule: { default: UserGlobalError },
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: [],
        slots: {},
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/",
      rootNotFoundModule: null,
    });

    const routeEntry = elements["route:/"];
    const outerBoundary = findElementByTypeName(routeEntry, "GlobalErrorBoundary");
    const userBoundary = findElementByTypeName(outerBoundary?.props.children, "ErrorBoundary");

    expect(getElementTypeName(outerBoundary?.props.fallback)).toBe("DefaultGlobalError");
    expect(outerBoundary?.props.wrapsGlobalErrorBoundary).toBe(true);
    expect(userBoundary?.props.fallback).toBe(UserGlobalError);
    expect(userBoundary?.props.isGlobalErrorBoundary).toBe(true);
  });

  it("installs the default global error boundary without a user global error", () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams: (params) => Promise.resolve(params),
      matchedParams: {},
      route: {
        error: null,
        errors: [null],
        layoutTreePositions: [0],
        layouts: [{ default: RootLayout }],
        loading: null,
        notFound: null,
        notFounds: [null],
        routeSegments: [],
        slots: {},
        templateTreePositions: [],
        templates: [],
      },
      routePath: "/",
      rootNotFoundModule: null,
    });

    const outerBoundary = findElementByTypeName(elements["route:/"], "GlobalErrorBoundary");
    expect(getElementTypeName(outerBoundary?.props.fallback)).toBe("DefaultGlobalError");
    expect(outerBoundary?.props.wrapsGlobalErrorBoundary).toBe(false);
  });

  it("interleaves templates with their corresponding layouts", async () => {
    const elements = buildAppPageElements({
      element: createElement(PageProbe),
      makeThenableParams(params) {
        return Promise.resolve(params);
      },
      matchedParams: { slug: "post" },
      route: {
        error: null,
        errors: [null, null],
        layoutTreePositions: [0, 1],
        layouts: [{ default: RootLayout }, { default: GroupLayout }],
        loading: null,
        notFound: null,
        notFounds: [null, null],
        routeSegments: ["(marketing)", "blog", "[slug]"],
        slots: {},
        templateTreePositions: [0, 1],
        templates: [{ default: RootTemplate }, { default: GroupTemplate }],
      },
      routePath: "/blog/post",
      rootNotFoundModule: null,
    });

    const html = await renderRouteEntry(elements, "route:/blog/post");

    expect(html).toContain('data-layout="root"');
    expect(html).toContain('data-layout="group"');
    expect(html).toContain('data-template="root"');
    expect(html).toContain('data-template="group"');

    const rootLayoutPos = html.indexOf('data-layout="root"');
    const rootTemplatePos = html.indexOf('data-template="root"');
    const groupLayoutPos = html.indexOf('data-layout="group"');
    const groupTemplatePos = html.indexOf('data-template="group"');
    const pagePos = html.indexOf("data-page-segments=");

    expect(rootLayoutPos).toBeLessThan(rootTemplatePos);
    expect(rootTemplatePos).toBeLessThan(groupLayoutPos);
    expect(groupLayoutPos).toBeLessThan(groupTemplatePos);
    expect(groupTemplatePos).toBeLessThan(pagePos);
  });
});

// Next.js renders an intercepting route's layout with all of its slots. Ported
// from test/e2e/app-dir/interception-dynamic-segment ("should omit undeclared
// children and preserve parent state").
describe("createInterceptLayoutSlotProps", () => {
  it("renders each other slot's page or default, in its slot layouts, for its layout only", async () => {
    const PanelDefault = () => createElement("p", null, "panel default");
    const SidebarLayout = ({ children }: { children?: React.ReactNode }) =>
      createElement("aside", null, children);
    const SidebarPage = ({ searchParams }: { searchParams?: Record<string, string> }) =>
      createElement("p", null, `sidebar ${searchParams?.q ?? ""}`);
    const Outer = () => createElement("p", null, "outer");
    const props = createInterceptLayoutSlotProps(
      {
        layoutSlotModules: [
          // @panel: one segment with nothing, then its default.
          null,
          null,
          null,
          null,
          null,
          { default: PanelDefault },
          // @sidebar: one segment with a layout, then its page.
          { default: SidebarLayout },
          null,
          null,
          null,
          null,
          { default: SidebarPage },
          // Another layout's slot.
          null,
          null,
          null,
          null,
          null,
          { default: Outer },
        ],
        layoutSlots: [
          { isDefault: true, layoutIndex: 1, name: "panel", segmentCount: 1 },
          { isDefault: false, layoutIndex: 1, name: "sidebar", segmentCount: 1 },
          { isDefault: true, layoutIndex: 0, name: "outer", segmentCount: 1 },
        ],
      },
      1,
      { params: makeThenableParams({}), searchParams: { q: "1" } },
    );
    expect(Object.keys(props)).toEqual(["panel", "sidebar"]);
    // No `children`: the layout declares none, so the page's branch goes in
    // its own slot instead.
    const Layout = (layoutProps: Record<string, React.ReactNode>) =>
      createElement(
        "div",
        null,
        Object.keys(layoutProps).sort().join(","),
        layoutProps.panel,
        layoutProps.sidebar,
      );
    expect(await renderHtml(createElement(Layout, props))).toBe(
      "<div>panel,sidebar<p>panel default</p><aside><p>sidebar 1</p></aside></div>",
    );
  });

  // An intercepting route renders on soft navigations only, from the RSC
  // payload, where a server component's notFound() reaches the client and the
  // slot's own boundary catches it there.
  it("wraps a slot in its segments' template and boundaries, innermost last", async () => {
    const { ErrorBoundary, NotFoundBoundary } =
      await import("../packages/vinext/src/shims/error-boundary.js");
    const PanelDefault = () => createElement("p", null, "panel");
    const PanelError = () => createElement("p", null, "panel error");
    const PanelLoading = () => createElement("p", null, "panel loading");
    const PanelNotFound = () => createElement("p", null, "panel not found");
    const PanelTemplate = ({ children }: { children?: React.ReactNode }) =>
      createElement("section", null, children);
    const props = createInterceptLayoutSlotProps(
      {
        layoutSlotModules: [
          null,
          { default: PanelTemplate },
          { default: PanelError },
          { default: PanelLoading },
          { default: PanelNotFound },
          { default: PanelDefault },
        ],
        layoutSlots: [{ isDefault: true, layoutIndex: 0, name: "panel", segmentCount: 1 }],
      },
      0,
      { params: makeThenableParams({}) },
    );
    type Wrapper = React.ReactElement<{
      children: React.ReactNode;
      fallback: React.ReactNode | React.ComponentType;
    }>;
    const template = props.panel as Wrapper;
    expect(template.type).toBe(PanelTemplate);
    const errorBoundary = template.props.children as Wrapper;
    expect(errorBoundary.type).toBe(ErrorBoundary);
    expect(errorBoundary.props.fallback).toBe(PanelError);
    const suspense = errorBoundary.props.children as Wrapper;
    expect((suspense.props.fallback as React.ReactElement).type).toBe(PanelLoading);
    const notFoundBoundary = suspense.props.children as Wrapper;
    expect(notFoundBoundary.type).toBe(NotFoundBoundary);
    expect((notFoundBoundary.props.fallback as React.ReactElement).type).toBe(PanelNotFound);
  });
});
