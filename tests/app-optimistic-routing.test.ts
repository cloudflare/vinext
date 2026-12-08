import { describe, expect, it, vi } from "vite-plus/test";
import {
  createElement,
  Fragment,
  isValidElement,
  Suspense,
  type ComponentProps,
  type ReactNode,
} from "react";
import { ErrorBoundary, RedirectBoundary } from "vinext/shims/error-boundary";
import { LayoutSegmentProvider } from "vinext/shims/layout-segment-context";
import { Slot } from "vinext/shims/slot";
import {
  AppElementsWire,
  APP_BFCACHE_SEGMENT_IDENTITIES_KEY,
  APP_PREFETCH_LOADING_SHELL_MARKER_KEY,
  APP_PREFETCH_LOADING_SHELL_ROUTE_STATE_KEY,
  APP_PREFETCH_LOADING_SHELL_SLOT_IDS_KEY,
  APP_PREFETCH_LOADING_SHELL_TREE_POSITION_KEY,
  APP_STREAMING_METADATA_BODY_ID_PREFIX,
  readOptimisticStateKeyRebinder,
  type AppElements,
} from "../packages/vinext/src/server/app-elements.js";
import {
  canCommitOptimisticRouteTemplate,
  createOptimisticRouteElements,
  createOptimisticRouteTemplate,
  createOptimisticRouteTemplateStore,
  getOptimisticPrefetchSourceKey,
  getOptimisticRouteTemplateKey,
  createShellMetadataKeeper,
  isOptimisticRoutePredictionMismatch,
  keepOptimisticStreamingMetadata,
  matchOptimisticRouteManifestRoute,
  resolveOptimisticNavigationParamsForHref,
  resolveOptimisticNavigationPayload,
  settleOptimisticRouteRows,
  type OptimisticRouteTemplate,
} from "../packages/vinext/src/server/app-optimistic-routing.js";
import type {
  GraphVersion,
  RouteManifest,
  RouteManifestRoute,
  RouteManifestSlotBinding,
} from "../packages/vinext/src/routing/app-route-graph.js";
import {
  createAppPageSourcePage,
  resolveAppPageRouteStateKey,
} from "../packages/vinext/src/server/app-page-segment-state.js";
import {
  createBfcacheChildSegmentStateKey,
  createNestedBfcacheSlotSegmentId,
  deriveBfcacheSegmentIdentity,
} from "../packages/vinext/src/server/bfcache-identity.js";

function route(input: {
  id: string;
  isDynamic: boolean;
  paramNames?: readonly string[];
  pattern: string;
  patternParts: readonly string[];
  slotIds?: readonly string[];
  treeSegments?: readonly string[];
}): RouteManifestRoute {
  return {
    id: input.id,
    isDynamic: input.isDynamic,
    layoutIds: ["layout:/"],
    pageId: `page:${input.pattern}`,
    paramNames: [...(input.paramNames ?? [])],
    pattern: input.pattern,
    patternParts: [...input.patternParts],
    rootBoundaryId: null,
    rootParamNames: [],
    routeHandlerId: null,
    slotIds: [...(input.slotIds ?? [])],
    templateIds: [],
    treeSegments: [...(input.treeSegments ?? input.patternParts.map(toTreeSegment))],
  };
}

function toTreeSegment(part: string): string {
  if (!part.startsWith(":")) return part;
  if (part.endsWith("*")) return `[[...${part.slice(1, -1)}]]`;
  if (part.endsWith("+")) return `[...${part.slice(1, -1)}]`;
  return `[${part.slice(1)}]`;
}

function manifest(
  routes: readonly RouteManifestRoute[],
  slotBindings: readonly RouteManifestSlotBinding[] = [],
  layouts: readonly {
    id: string;
    paramNames: readonly string[];
    patternParts: readonly string[];
    rootBoundaryId: null;
    treePath: string;
  }[] = [],
): RouteManifest {
  return {
    graphVersion: "graph:test" as GraphVersion,
    segmentGraph: {
      boundaries: new Map(),
      defaults: new Map(),
      interceptions: new Map(),
      interceptionsBySlotId: new Map(),
      layouts: new Map(layouts.map((entry) => [entry.id, entry])),
      pages: new Map(),
      rootBoundaries: new Map(),
      routeHandlers: new Map(),
      routes: new Map(routes.map((entry) => [entry.id, entry])),
      slotBindings: new Map(slotBindings.map((entry) => [entry.id, entry])),
      slots: new Map(),
      templates: new Map(),
    },
  };
}

function blogManifest(): RouteManifest {
  return manifest([
    route({
      id: "route:/blog/featured",
      isDynamic: false,
      pattern: "/blog/featured",
      patternParts: ["blog", "featured"],
    }),
    route({
      id: "route:/blog/:slug",
      isDynamic: true,
      paramNames: ["slug"],
      pattern: "/blog/:slug",
      patternParts: ["blog", ":slug"],
    }),
  ]);
}

function dashboardManifestWithoutProfile(): RouteManifest {
  return manifest([
    route({
      id: "route:/dashboard/settings",
      isDynamic: false,
      pattern: "/dashboard/settings",
      patternParts: ["dashboard", "settings"],
    }),
    route({
      id: "route:/dashboard/:catchall+",
      isDynamic: true,
      paramNames: ["catchall"],
      pattern: "/dashboard/:catchall+",
      patternParts: ["dashboard", ":catchall+"],
    }),
  ]);
}

function createBlogElements(): AppElements {
  const routeId = AppElementsWire.encodeRouteId("/blog/post-1", null);
  const pageId = AppElementsWire.encodePageId("/blog/post-1", null);
  return {
    ...AppElementsWire.createMetadataEntries({
      interceptionContext: null,
      layoutIds: ["layout:/"],
      rootLayoutTreePath: "/",
      routeGraphId: "route:/blog/:slug",
      routeId,
    }),
    [pageId]: createElement("article", null, "Post 1"),
    [routeId]: createElement(
      Suspense,
      { fallback: createElement("p", { id: "loading-message" }, "Loading...") },
      createElement("main", null, "Page slot"),
    ),
  };
}

function createBlogLoadingShellElements(
  renderedPath = "/blog/post-1",
  routeGraphId = "route:/blog/:slug",
): AppElements {
  const routeId = AppElementsWire.encodeRouteId(renderedPath, null);
  const pageId = AppElementsWire.encodePageId(renderedPath, null);
  return {
    ...AppElementsWire.createMetadataEntries({
      interceptionContext: null,
      layoutIds: ["layout:/"],
      rootLayoutTreePath: "/",
      routeGraphId,
      routeId,
    }),
    [APP_PREFETCH_LOADING_SHELL_MARKER_KEY]: "LoadingBoundary",
    [pageId]: null,
    [routeId]: createElement("p", { id: "loading-message" }, "Loading post-1..."),
  };
}

function blogRouteStateKey(slug: string): string {
  return resolveAppPageRouteStateKey(["blog", "[slug]"], { slug });
}

function routeElementId(slug: string): string {
  return AppElementsWire.encodeRouteId(`/blog/${slug}`, null);
}

function blogPageIdentity(slug: string): string {
  return deriveBfcacheSegmentIdentity({
    boundSegmentKey: blogRouteStateKey(slug),
    graphId: "page:/blog/:slug",
    kind: "page",
    rootBoundaryId: "/",
  });
}

// A loading shell that stops at the route's own loading.tsx: the route entry
// and page entry carry the boundaries the full render keys by route state,
// which the server names.
function createBlogMirroredLoadingShellElements(slug: string): AppElements {
  const routeId = routeElementId(slug);
  const pageId = AppElementsWire.encodePageId(`/blog/${slug}`, null);
  const key = blogRouteStateKey(slug);
  return {
    ...AppElementsWire.createMetadataEntries({
      bfcacheSegmentIdentities: { [pageId]: blogPageIdentity(slug) },
      interceptionContext: null,
      layoutIds: ["layout:/"],
      rootLayoutTreePath: "/",
      routeGraphId: "route:/blog/:slug",
      routeId,
    }),
    [APP_PREFETCH_LOADING_SHELL_MARKER_KEY]: "LoadingBoundary",
    [APP_PREFETCH_LOADING_SHELL_ROUTE_STATE_KEY]: key,
    [pageId]: createElement(Suspense, { fallback: createElement("p", null, "Loading"), key }, null),
    [routeId]: createElement(
      "main",
      null,
      createElement(Suspense, { fallback: createElement("p", null, "Loading"), key }, "Page slot"),
    ),
  };
}

function learnBlogShell(elements: AppElements, slug: string): OptimisticRouteTemplate {
  const template = createOptimisticRouteTemplate({
    allowLoadingShell: true,
    basePath: "",
    elements,
    href: `/blog/${slug}`,
    interceptionContext: null,
    mountedSlotsHeader: null,
    routeManifest: blogManifest(),
  });
  if (template === null) throw new Error("Expected optimistic route template");
  return template;
}

// Commits a blog template for /blog/<slug>, as a navigation there does.
function commitBlogShell(template: OptimisticRouteTemplate, slug: string): AppElements | null {
  return createOptimisticRouteElements(template, { slug }, blogRouteStateKey(slug));
}

function readSuspense(value: unknown) {
  if (
    !isValidElement<{ children?: unknown; fallback?: unknown }>(value) ||
    value.type !== Suspense
  ) {
    throw new Error("Expected a Suspense boundary");
  }
  return value;
}

function readChild(value: unknown): unknown {
  if (!isValidElement<{ children?: unknown }>(value)) throw new Error("Expected an element");
  return value.props.children;
}

function readTypeName(value: unknown): string | undefined {
  return isValidElement(value) ? (value.type as { name?: string }).name : undefined;
}

function staticSettingsManifest(): RouteManifest {
  return manifest([
    route({
      id: "route:/settings",
      isDynamic: false,
      pattern: "/settings",
      patternParts: ["settings"],
    }),
  ]);
}

function createSettingsLoadingShellElements(): AppElements {
  const routeId = AppElementsWire.encodeRouteId("/settings", null);
  const pageId = AppElementsWire.encodePageId("/settings", null);
  return {
    ...AppElementsWire.createMetadataEntries({
      interceptionContext: null,
      layoutIds: ["layout:/"],
      rootLayoutTreePath: "/",
      routeGraphId: "route:/settings",
      routeId,
    }),
    [APP_PREFETCH_LOADING_SHELL_MARKER_KEY]: "LoadingBoundary",
    [pageId]: null,
    [routeId]: createElement("p", { id: "loading-message" }, "Loading settings..."),
  };
}

describe("App Router optimistic routing", () => {
  it("matches dynamic route params while keeping static siblings authoritative", () => {
    const routes = blogManifest();

    expect(
      matchOptimisticRouteManifestRoute({
        basePath: "",
        href: "/blog/post-1?_rsc=abc",
        routeManifest: routes,
      }),
    ).toMatchObject({
      params: { slug: "post-1" },
      route: { id: "route:/blog/:slug" },
    });

    expect(
      matchOptimisticRouteManifestRoute({
        basePath: "",
        href: "/blog/featured",
        routeManifest: routes,
      })?.route.id,
    ).toBe("route:/blog/featured");
  });

  it("preserves dynamic route param key order", () => {
    const twoSegment = manifest([
      route({
        id: "route:/:category/:id",
        isDynamic: true,
        paramNames: ["category", "id"],
        pattern: "/:category/:id",
        patternParts: [":category", ":id"],
      }),
    ]);

    const twoMatch = matchOptimisticRouteManifestRoute({
      basePath: "",
      href: "/electronics/123",
      routeManifest: twoSegment,
    });
    expect(twoMatch).not.toBeNull();
    expect(Object.keys(twoMatch!.params)).toEqual(["category", "id"]);

    const threeSegment = manifest([
      route({
        id: "route:/:a/:b/:c",
        isDynamic: true,
        paramNames: ["a", "b", "c"],
        pattern: "/:a/:b/:c",
        patternParts: [":a", ":b", ":c"],
      }),
    ]);

    const threeMatch = matchOptimisticRouteManifestRoute({
      basePath: "",
      href: "/x/y/z",
      routeManifest: threeSegment,
    });
    expect(threeMatch).not.toBeNull();
    expect(Object.keys(threeMatch!.params)).toEqual(["a", "b", "c"]);
  });

  it("does not fall through from a known static subtree to a catch-all sibling", () => {
    expect(
      matchOptimisticRouteManifestRoute({
        basePath: "",
        href: "/dashboard/settings/profile",
        routeManifest: dashboardManifestWithoutProfile(),
      }),
    ).toBeNull();
  });

  it("creates loading-only optimistic elements from a learned dynamic route template", () => {
    const routeManifest = blogManifest();
    const elements = createBlogElements();
    const template = createOptimisticRouteTemplate({
      basePath: "",
      elements,
      href: "/blog/post-1?_rsc=abc",
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest,
    });

    expect(template).toMatchObject<Partial<OptimisticRouteTemplate>>({
      routeId: "route:/blog/:slug",
    });
    if (template === null) {
      throw new Error("Expected optimistic route template");
    }

    const pageId = AppElementsWire.encodePageId("/blog/post-1", null);
    const optimisticElements = createOptimisticRouteElements(template)!;
    expect(optimisticElements[pageId]).not.toBe(elements[pageId]);

    const navigationPayload = resolveOptimisticNavigationPayload({
      basePath: "",
      href: "/blog/post-2",
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest,
      templates: new Map([
        [
          getOptimisticRouteTemplateKey({
            interceptionContext: null,
            mountedSlotsHeader: null,
            routeId: template.routeId,
          }),
          template,
        ],
      ]),
    });

    expect(navigationPayload?.params).toEqual({ slug: "post-2" });
    expect(navigationPayload?.elements[pageId]).not.toBe(elements[pageId]);
  });

  // Learns a template for `learnedHref`, which `routeGraphId` renders, whose
  // page identity is keyed by `segmentKeys`, then renders it optimistically
  // for `targetHref`.
  function reifyLearnedTemplate(options: {
    learnedHref: string;
    routeGraphId: string;
    routeManifest: RouteManifest;
    segmentKeys: (href: string) => readonly string[];
    targetHref: string;
  }) {
    const routeId = AppElementsWire.encodeRouteId(options.learnedHref, null);
    const pageId = AppElementsWire.encodePageId(options.learnedHref, null);
    const pageIdentity = (href: string) =>
      deriveBfcacheSegmentIdentity({
        boundSegmentKey: JSON.stringify(options.segmentKeys(href)),
        graphId: "page",
        kind: "page",
        rootBoundaryId: null,
      });
    const elements: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: { [pageId]: pageIdentity(options.learnedHref) },
        interceptionContext: null,
        layoutIds: ["layout:/"],
        rootLayoutTreePath: "/",
        routeGraphId: options.routeGraphId,
        routeId,
      }),
      [pageId]: createElement("article", null, "Page"),
      [routeId]: createElement(
        Suspense,
        { fallback: createElement("p", null, "Loading...") },
        createElement("section", null, "Page slot"),
      ),
    };
    const template = createOptimisticRouteTemplate({
      basePath: "",
      elements,
      href: options.learnedHref,
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest: options.routeManifest,
    });
    if (template === null) throw new Error("Expected optimistic route template");

    const payload = resolveOptimisticNavigationPayload({
      basePath: "",
      href: options.targetHref,
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest: options.routeManifest,
      templates: new Map([
        [
          getOptimisticRouteTemplateKey({
            interceptionContext: null,
            mountedSlotsHeader: null,
            routeId: template.routeId,
          }),
          template,
        ],
      ]),
    });
    if (payload === null) throw new Error("Expected optimistic payload");
    expect(AppElementsWire.readMetadata(payload.elements).bfcacheSegmentIdentities).toEqual({
      [pageId]: pageIdentity(options.targetHref),
    });
    return { elements, pageId, pageIdentity, payload, routeId, template };
  }

  it("rebinds a learned template's BFCache state keys to the target params", () => {
    // Like Next.js's reifyRouteTree: a template learned from /blog/post-1 keys
    // /blog/post-2's segments by post-2, so its optimistic segments don't take
    // over post-1's retained entry.
    const { elements, pageId, pageIdentity, payload, routeId, template } = reifyLearnedTemplate({
      learnedHref: "/blog/post-1",
      routeGraphId: "route:/blog/:slug",
      routeManifest: blogManifest(),
      segmentKeys: (href) => ["blog", `slug|${href.slice("/blog/".length)}|d`],
      targetHref: "/blog/post-2",
    });
    // A level without a layout keeps a fixed key inside the learned tree. The
    // shell carries the function that rebinds it.
    const rebind = readOptimisticStateKeyRebinder(payload.elements);
    expect(
      rebind?.(createBfcacheChildSegmentStateKey(JSON.stringify(["blog", "slug|post-1|d"]))),
    ).toBe(createBfcacheChildSegmentStateKey(JSON.stringify(["blog", "slug|post-2|d"])));
    // The learned template itself is unchanged.
    expect(AppElementsWire.readMetadata(template.elements).bfcacheSegmentIdentities).toEqual({
      [pageId]: pageIdentity("/blog/post-1"),
    });
    // Its own URL keeps the learned keys.
    const ownElements = createOptimisticRouteElements(template)!;
    expect(ownElements[routeId]).toBe(elements[routeId]);
    expect(readOptimisticStateKeyRebinder(ownElements)).toBeNull();
  });

  it("rebinds an optional catch-all that matches nothing in either direction", () => {
    const routeManifest = manifest([
      route({
        id: "route:/docs/:parts*",
        isDynamic: true,
        paramNames: ["parts"],
        pattern: "/docs/:parts*",
        patternParts: ["docs", ":parts*"],
      }),
    ]);
    // An optional catch-all that matches nothing binds "".
    const segmentKeys = (href: string) => ["docs", `parts|${href.slice("/docs/".length)}|oc`];
    reifyLearnedTemplate({
      learnedHref: "/docs",
      routeGraphId: "route:/docs/:parts*",
      routeManifest,
      segmentKeys,
      targetHref: "/docs/a/b",
    });
    reifyLearnedTemplate({
      learnedHref: "/docs/a/b",
      routeGraphId: "route:/docs/:parts*",
      routeManifest,
      segmentKeys,
      targetHref: "/docs",
    });
  });

  it("rebinds params whose names hold the token separator", () => {
    const routeManifest = manifest([
      route({
        id: "route:/blog/:a|b",
        isDynamic: true,
        paramNames: ["a|b"],
        pattern: "/blog/:a|b",
        patternParts: ["blog", ":a|b"],
      }),
    ]);
    reifyLearnedTemplate({
      learnedHref: "/blog/post-1",
      routeGraphId: "route:/blog/:a|b",
      routeManifest,
      segmentKeys: (href) => ["blog", `a|b|${href.slice("/blog/".length)}|d`],
      targetHref: "/blog/post-2",
    });
  });

  it("includes active parallel slot params in optimistic navigation payloads", () => {
    // Mirrors the immediate pre-dynamic-render assertion in Next.js:
    // test/e2e/app-dir/parallel-route-navigations/parallel-route-navigations.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-route-navigations/parallel-route-navigations.test.ts
    const slotId = "slot:/[teamID]/@slot";
    const routeManifest = manifest(
      [
        route({
          id: "route:/:teamID/sub/:folder",
          isDynamic: true,
          paramNames: ["teamID", "folder"],
          pattern: "/:teamID/sub/:folder",
          patternParts: [":teamID", "sub", ":folder"],
          slotIds: [slotId],
        }),
      ],
      [
        {
          defaultId: null,
          id: "route:/:teamID/sub/:folder::slot:/[teamID]/@slot",
          ownerLayoutId: "layout:/[teamID]",
          routeId: "route:/:teamID/sub/:folder",
          routeSegments: ["[...catchAll]"],
          slotId,
          slotParamNames: ["teamID", "catchAll"],
          slotPatternParts: [":teamID", ":catchAll+"],
          state: "active",
        },
      ],
    );
    const elements = createBlogLoadingShellElements(
      "/vercel/sub/folder",
      "route:/:teamID/sub/:folder",
    );
    const template = createOptimisticRouteTemplate({
      allowLoadingShell: true,
      basePath: "",
      elements,
      href: "/vercel/sub/folder",
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest,
    });

    if (template === null) {
      throw new Error("Expected optimistic route template");
    }

    const navigationPayload = resolveOptimisticNavigationPayload({
      basePath: "",
      href: "/vercel/sub/other-folder",
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest,
      templates: new Map([
        [
          getOptimisticRouteTemplateKey({
            interceptionContext: null,
            mountedSlotsHeader: null,
            routeId: template.routeId,
          }),
          template,
        ],
      ]),
    });

    expect(navigationPayload?.params).toEqual({
      teamID: "vercel",
      folder: "other-folder",
      catchAll: ["sub", "other-folder"],
    });
    expect(
      resolveOptimisticNavigationParamsForHref({
        basePath: "",
        href: "/vercel/sub/other-folder",
        routeManifest,
      }),
    ).toEqual({
      teamID: "vercel",
      folder: "other-folder",
      catchAll: ["sub", "other-folder"],
    });
  });

  it("learns optimistic templates from an implicit children slot", () => {
    const childrenSlotId = "slot:children:/blog";
    const routeManifest = manifest([
      route({
        id: "route:/blog/:slug",
        isDynamic: true,
        paramNames: ["slug"],
        pattern: "/blog/:slug",
        patternParts: ["blog", ":slug"],
        slotIds: [childrenSlotId],
      }),
    ]);
    const routeId = AppElementsWire.encodeRouteId("/blog/post-1", null);
    const elements: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: ["layout:/", "layout:/blog"],
        rootLayoutTreePath: "/",
        routeGraphId: "route:/blog/:slug",
        routeId,
      }),
      [childrenSlotId]: createElement("article", null, "Post 1"),
      [routeId]: createElement(
        Suspense,
        { fallback: createElement("p", null, "Loading") },
        createElement("main", null, "Route"),
      ),
    };

    const template = createOptimisticRouteTemplate({
      basePath: "",
      elements,
      href: "/blog/post-1",
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest,
    });

    expect(template?.pageElementIds).toEqual([childrenSlotId]);
    expect(createOptimisticRouteElements(template!)![childrenSlotId]).not.toBe(
      elements[childrenSlotId],
    );
  });

  it("does not learn a template from a payload a rewrite rendered for another route", () => {
    // app/[locale]/[...rest], app/[locale]/datasets/[id] and
    // app/[locale]/accounts/[id]/reports, with middleware rewriting `/x` to
    // `/ja/x`. Next.js learns no pattern from a URL that doesn't match the
    // route tree it rendered (discoverKnownRoutePart in
    // segment-cache/optimistic-routes.ts).
    const routeManifest = manifest([
      route({
        id: "route:/:locale/:rest+",
        isDynamic: true,
        paramNames: ["locale", "rest"],
        pattern: "/:locale/:rest+",
        patternParts: [":locale", ":rest+"],
      }),
      route({
        id: "route:/:locale/datasets/:id",
        isDynamic: true,
        paramNames: ["locale", "id"],
        pattern: "/:locale/datasets/:id",
        patternParts: [":locale", "datasets", ":id"],
      }),
      route({
        id: "route:/:locale/accounts/:id/reports",
        isDynamic: true,
        paramNames: ["locale", "id"],
        pattern: "/:locale/accounts/:id/reports",
        patternParts: [":locale", "accounts", ":id", "reports"],
      }),
    ]);
    // `/datasets/x` reads as `[locale]=datasets` + `[...rest]`, but the server
    // rendered `/ja/datasets/x`.
    const learn = (elements: AppElements, allowLoadingShell: boolean) =>
      createOptimisticRouteTemplate({
        allowLoadingShell,
        basePath: "",
        elements,
        href: "/datasets/x",
        interceptionContext: null,
        mountedSlotsHeader: null,
        routeManifest,
      });
    const renderedRouteId = AppElementsWire.encodeRouteId("/ja/datasets/x", null);
    const metadata = AppElementsWire.createMetadataEntries({
      interceptionContext: null,
      layoutIds: ["layout:/"],
      rootLayoutTreePath: "/",
      routeGraphId: "route:/:locale/datasets/:id",
      routeId: renderedRouteId,
    });
    const pageId = AppElementsWire.encodePageId("/ja/datasets/x", null);

    const loadingShell = learn(
      {
        ...metadata,
        [APP_PREFETCH_LOADING_SHELL_MARKER_KEY]: "LoadingBoundary",
        [pageId]: null,
        [renderedRouteId]: createElement("p", null, "Loading dataset..."),
      },
      true,
    );
    const fullPrefetch = learn(
      {
        ...metadata,
        [pageId]: createElement("article", null, "Dataset x"),
        [renderedRouteId]: createElement(
          Suspense,
          { fallback: createElement("p", null, "Loading dataset...") },
          createElement("main", null, "Page slot"),
        ),
      },
      false,
    );
    expect(loadingShell?.routeId ?? null).toBeNull();
    expect(fullPrefetch?.routeId ?? null).toBeNull();

    // So a navigation to `/accounts/a/reports`, which also reads as
    // `[...rest]`, gets no shell.
    const templates = new Map<string, OptimisticRouteTemplate>();
    for (const template of [loadingShell, fullPrefetch]) {
      if (template === null) continue;
      templates.set(
        getOptimisticRouteTemplateKey({
          interceptionContext: null,
          mountedSlotsHeader: null,
          routeId: template.routeId,
        }),
        template,
      );
    }
    expect(
      resolveOptimisticNavigationPayload({
        basePath: "",
        href: "/accounts/a/reports",
        interceptionContext: null,
        mountedSlotsHeader: null,
        routeManifest,
        templates,
      })?.template.routeId ?? null,
    ).toBeNull();
  });

  it("learns a template from a payload a rewrite rendered for the same route", () => {
    // Next.js checks only static segments against the URL, so a rewrite to
    // other params of the same route still teaches its pattern.
    const template = createOptimisticRouteTemplate({
      allowLoadingShell: true,
      basePath: "/docs",
      elements: createBlogLoadingShellElements("/blog/post-2"),
      href: "/docs/blog/post-1?_rsc=abc",
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest: blogManifest(),
    });

    expect(template?.routeId).toBe("route:/blog/:slug");
    expect(template?.params).toEqual({ slug: "post-1" });
  });

  it("reads a rewritten payload's route from the server, past a static dead end", () => {
    // The server renders `/dashboard/settings/profile` with the catch-all, as
    // it falls back from the static `settings` branch.
    const template = createOptimisticRouteTemplate({
      allowLoadingShell: true,
      basePath: "",
      elements: createBlogLoadingShellElements(
        "/dashboard/settings/profile",
        "route:/dashboard/:catchall+",
      ),
      href: "/dashboard/foo",
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest: dashboardManifestWithoutProfile(),
    });

    expect(template?.routeId).toBe("route:/dashboard/:catchall+");
    expect(template?.params).toEqual({ catchall: ["foo"] });
  });

  it("reads a rewritten payload's route from the server, not its route path", () => {
    const routeManifest = manifest([
      route({ id: "route:/a", isDynamic: false, pattern: "/a", patternParts: ["a"] }),
      route({
        id: "route:/:slug",
        isDynamic: true,
        paramNames: ["slug"],
        pattern: "/:slug",
        patternParts: [":slug"],
      }),
    ]);
    // `/[slug]` serves `/%2561`, whose route path the server decoded once to
    // `/%61`. That is not the static `/a`.
    const learn = (href: string) =>
      createOptimisticRouteTemplate({
        allowLoadingShell: true,
        basePath: "",
        elements: createBlogLoadingShellElements("/%61", "route:/:slug"),
        href,
        interceptionContext: null,
        mountedSlotsHeader: null,
        routeManifest,
      });

    expect(learn("/b")?.routeId).toBe("route:/:slug");
    expect(learn("/a")?.routeId ?? null).toBeNull();
  });

  it("does not learn a template from a payload that names no route", () => {
    // Like a payload a boundary rendered, such as a not-found page.
    const elements = Object.fromEntries(
      Object.entries(createBlogLoadingShellElements()).filter(
        ([key]) => key !== AppElementsWire.keys.routeGraphId,
      ),
    );
    const template = createOptimisticRouteTemplate({
      allowLoadingShell: true,
      basePath: "",
      elements,
      href: "/blog/post-1",
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest: blogManifest(),
    });

    expect(template).toBeNull();
  });

  it("does not learn routes without a loading boundary", () => {
    const routeManifest = blogManifest();
    const routeId = AppElementsWire.encodeRouteId("/blog/post-1", null);
    const elements: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: ["layout:/"],
        rootLayoutTreePath: "/",
        routeGraphId: "route:/blog/:slug",
        routeId,
      }),
      [routeId]: createElement("main", null, "No loading boundary"),
    };

    expect(
      createOptimisticRouteTemplate({
        basePath: "",
        elements,
        href: "/blog/post-1",
        interceptionContext: null,
        mountedSlotsHeader: null,
        routeManifest,
      }),
    ).toBeNull();

    expect(
      createOptimisticRouteTemplate({
        allowLoadingShell: true,
        basePath: "",
        elements: { ...elements, [routeId]: null },
        href: "/blog/post-1",
        interceptionContext: null,
        mountedSlotsHeader: null,
        routeManifest,
      }),
    ).toBeNull();

    expect(
      createOptimisticRouteTemplate({
        allowLoadingShell: true,
        basePath: "",
        elements: { ...elements, [AppElementsWire.encodePageId("/blog/post-1", null)]: null },
        href: "/blog/post-1",
        interceptionContext: null,
        mountedSlotsHeader: null,
        routeManifest,
      }),
    ).toBeNull();
  });

  it("learns dynamic route templates from loading-shell prefetch payloads only when allowed", () => {
    const routeManifest = blogManifest();
    const elements = createBlogLoadingShellElements();

    expect(
      createOptimisticRouteTemplate({
        basePath: "",
        elements,
        href: "/blog/post-1",
        interceptionContext: null,
        mountedSlotsHeader: null,
        routeManifest,
      }),
    ).toBeNull();

    const template = createOptimisticRouteTemplate({
      allowLoadingShell: true,
      basePath: "",
      elements,
      href: "/blog/post-1",
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest,
    });

    expect(template).toMatchObject<Partial<OptimisticRouteTemplate>>({
      pageElementIds: [AppElementsWire.encodePageId("/blog/post-1", null)],
      routeId: "route:/blog/:slug",
    });
  });

  it("learns static route templates from loading-shell prefetch payloads", () => {
    const routeManifest = staticSettingsManifest();
    const template = createOptimisticRouteTemplate({
      allowLoadingShell: true,
      basePath: "",
      elements: createSettingsLoadingShellElements(),
      href: "/settings",
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest,
    });

    expect(template).toMatchObject<Partial<OptimisticRouteTemplate>>({
      pageElementIds: [AppElementsWire.encodePageId("/settings", null)],
      routeId: "route:/settings",
    });
    if (template === null) {
      throw new Error("Expected optimistic route template");
    }

    const navigationPayload = resolveOptimisticNavigationPayload({
      basePath: "",
      href: "/settings?tab=billing",
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest,
      templates: new Map([
        [
          getOptimisticRouteTemplateKey({
            interceptionContext: null,
            mountedSlotsHeader: null,
            routeId: template.routeId,
          }),
          template,
        ],
      ]),
    });

    expect(navigationPayload?.params).toEqual({});
    expect(navigationPayload?.template).toBe(template);
  });

  // Ported from Next.js: test/e2e/app-dir/app-prefetch-false-loading/app-prefetch-false-loading.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-prefetch-false-loading/app-prefetch-false-loading.test.ts
  it("does not commit an ancestor loading shell over a retained layout", () => {
    const rootLayoutId = AppElementsWire.encodeLayoutId("/");
    const sharedLayoutId = AppElementsWire.encodeLayoutId("/projects/[projectId]");
    const currentElements: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: [rootLayoutId, sharedLayoutId],
        rootLayoutTreePath: "/",
        routeId: "route:/projects/alpha",
      }),
      [rootLayoutId]: createElement("div", null, "root"),
      [sharedLayoutId]: createElement("section", null, "shared layout"),
    };
    const loadingShellElements: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: [rootLayoutId, sharedLayoutId],
        rootLayoutTreePath: "/",
        routeGraphId: "route:/projects/:projectId/activity",
        routeId: "route:/projects/alpha/activity",
      }),
      [APP_PREFETCH_LOADING_SHELL_MARKER_KEY]: "LoadingBoundary",
      [rootLayoutId]: createElement("div", null, "root"),
      "page:/projects/:projectId/activity": null,
      "route:/projects/alpha/activity": createElement("p", null, "Loading"),
    };
    const routeManifest = manifest(
      [
        route({
          id: "route:/projects/:projectId/activity",
          isDynamic: true,
          paramNames: ["projectId"],
          pattern: "/projects/:projectId/activity",
          patternParts: ["projects", ":projectId", "activity"],
        }),
      ],
      [],
      [
        {
          id: sharedLayoutId,
          paramNames: ["projectId"],
          patternParts: ["projects", ":projectId"],
          rootBoundaryId: null,
          treePath: "/projects/[projectId]",
        },
      ],
    );
    const template = createOptimisticRouteTemplate({
      allowLoadingShell: true,
      basePath: "",
      elements: loadingShellElements,
      href: "/projects/alpha/activity",
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest,
    });
    if (template === null) {
      throw new Error("Expected optimistic route template");
    }

    expect(template.omittedLayoutIds).toEqual([sharedLayoutId]);
    expect(
      canCommitOptimisticRouteTemplate({
        currentElements,
        currentLayoutIds: [rootLayoutId, sharedLayoutId],
        currentParams: { projectId: "alpha" },
        routeManifest,
        segmentFallbackShown: false,
        targetRouteParams: { projectId: "alpha" },
        targetUrlParts: ["projects", "alpha", "activity"],
        template,
      }),
    ).toBe(false);
    expect(
      canCommitOptimisticRouteTemplate({
        currentElements,
        currentLayoutIds: [rootLayoutId, sharedLayoutId],
        currentParams: { projectId: "alpha" },
        routeManifest,
        segmentFallbackShown: false,
        targetRouteParams: { projectId: "beta" },
        targetUrlParts: ["projects", "beta", "activity"],
        template,
      }),
    ).toBe(true);

    const templates = new Map([
      [
        getOptimisticRouteTemplateKey({
          interceptionContext: null,
          mountedSlotsHeader: null,
          routeId: template.routeId,
        }),
        template,
      ],
    ]);
    for (const [href, projectId] of [
      ["/projects/a%2Fb/activity", "a%2Fb"],
      ["/projects/caf%C3%A9/activity", "caf%C3%A9"],
      ["/projects/a%252Fb/activity", "a%252Fb"],
      ["/projects/a%2561/activity", "a%2561"],
      ["/projects/a%25b/activity", "a%25b"],
    ]) {
      const encodedPayload = resolveOptimisticNavigationPayload({
        basePath: "",
        href,
        interceptionContext: null,
        mountedSlotsHeader: null,
        routeManifest,
        templates,
      });
      expect(encodedPayload?.params).toEqual({ projectId });
      expect(
        encodedPayload &&
          canCommitOptimisticRouteTemplate({
            currentElements,
            currentLayoutIds: [rootLayoutId, sharedLayoutId],
            currentParams: { projectId },
            routeManifest,
            segmentFallbackShown: false,
            targetRouteParams: encodedPayload.routeParams,
            targetUrlParts: encodedPayload.urlParts,
            template: encodedPayload.template,
          }),
      ).toBe(false);
    }
  });

  // Next.js keys a loading boundary by its child segment (the
  // TemplateContext.Provider key in packages/next/src/client/components/layout-router.tsx),
  // so it stays mounted while that child is shared, even with no layout in
  // between.
  it("decides whether a loading shell's boundary is already mounted", () => {
    const routeManifest = manifest([
      route({
        id: "route:/s/one",
        isDynamic: false,
        pattern: "/s/one",
        patternParts: ["s", "one"],
        treeSegments: ["s", "plain", "one"],
      }),
      route({
        id: "route:/s/two",
        isDynamic: false,
        pattern: "/s/two",
        patternParts: ["s", "two"],
        treeSegments: ["s", "plain", "two"],
      }),
      route({
        id: "route:/s/alpha",
        isDynamic: false,
        pattern: "/s/alpha",
        patternParts: ["s", "alpha"],
        treeSegments: ["s", "(g)", "alpha"],
      }),
      route({
        id: "route:/s/beta",
        isDynamic: false,
        pattern: "/s/beta",
        patternParts: ["s", "beta"],
        treeSegments: ["s", "(g)", "beta"],
      }),
      route({
        id: "route:/s/other",
        isDynamic: false,
        pattern: "/s/other",
        patternParts: ["s", "other"],
        treeSegments: ["s", "other"],
      }),
      route({
        id: "route:/p/:id/a",
        isDynamic: true,
        paramNames: ["id"],
        pattern: "/p/:id/a",
        patternParts: ["p", ":id", "a"],
      }),
      route({
        id: "route:/p/:id/b",
        isDynamic: true,
        paramNames: ["id"],
        pattern: "/p/:id/b",
        patternParts: ["p", ":id", "b"],
      }),
      route({
        id: "route:/api/users/me",
        isDynamic: false,
        pattern: "/api/users/me",
        patternParts: ["api", "users", "me"],
      }),
      route({
        id: "route:/api/:resource/:id",
        isDynamic: true,
        paramNames: ["resource", "id"],
        pattern: "/api/:resource/:id",
        patternParts: ["api", ":resource", ":id"],
      }),
    ]);
    const graphIdFor = (path: string): string | null =>
      matchOptimisticRouteManifestRoute({ basePath: "", href: path, routeManifest })?.route.id ??
      null;
    // Real payloads name their source page, built from the route's tree
    // segments.
    const sourcePageFor = (path: string): string | null => {
      const graphId = graphIdFor(path);
      const treeSegments = graphId
        ? routeManifest.segmentGraph.routes.get(graphId)?.treeSegments
        : undefined;
      return treeSegments ? createAppPageSourcePage(treeSegments) : null;
    };
    // Payload route ids carry the concrete matched pathname.
    const metadataFor = (path: string, sourcePage = sourcePageFor(path)): AppElements =>
      AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: [],
        rootLayoutTreePath: "/",
        routeGraphId: graphIdFor(path),
        routeId: `route:${path}`,
        sourcePage,
      });
    const currentElementsFor = (path: string, sourcePage = sourcePageFor(path)): AppElements => ({
      ...metadataFor(path, sourcePage),
      [`page:${path}`]: null,
    });
    const createShellTemplate = (href: string, loadingTreePosition: number | null) => {
      const template = createOptimisticRouteTemplate({
        allowLoadingShell: true,
        basePath: "",
        elements: {
          ...metadataFor(href),
          [APP_PREFETCH_LOADING_SHELL_MARKER_KEY]: "LoadingBoundary",
          ...(loadingTreePosition === null
            ? {}
            : { [APP_PREFETCH_LOADING_SHELL_TREE_POSITION_KEY]: loadingTreePosition }),
          [`page:${href}`]: null,
          [`route:${href}`]: createElement("p", null, "Loading"),
        },
        href,
        interceptionContext: null,
        mountedSlotsHeader: null,
        routeManifest,
      });
      if (template === null) throw new Error("Expected optimistic route template");
      return template;
    };
    const canCommit = (
      template: OptimisticRouteTemplate,
      currentPath: string,
      currentParams: Record<string, string> = {},
      targetRouteParams: Record<string, string> = {},
      currentSourcePage = sourcePageFor(currentPath),
    ) =>
      canCommitOptimisticRouteTemplate({
        currentElements: currentElementsFor(currentPath, currentSourcePage),
        currentLayoutIds: [],
        currentParams,
        routeManifest,
        segmentFallbackShown: false,
        targetRouteParams,
        targetUrlParts: [],
        template,
      });

    // A loading at app/s wraps its child segment: `plain` is shared, while the
    // `(g)` group and `other` are different children.
    const twoShell = createShellTemplate("/s/two", 1);
    expect(twoShell.loadingTreePosition).toBe(1);
    expect(canCommit(twoShell, "/s/one")).toBe(false);
    expect(canCommit(twoShell, "/s/alpha")).toBe(true);
    expect(canCommit(twoShell, "/s/other")).toBe(true);
    // Route groups are part of the key, so pages under the same group share
    // the child segment.
    const betaShell = createShellTemplate("/s/beta", 1);
    expect(canCommit(betaShell, "/s/alpha")).toBe(false);
    expect(canCommit(betaShell, "/s/one")).toBe(true);
    // A shell without a children loading position (slot loading only) is
    // never compared.
    const slotOnlyShell = createShellTemplate("/s/two", null);
    expect(slotOnlyShell.loadingTreePosition).toBeNull();
    expect(canCommit(slotOnlyShell, "/s/one")).toBe(true);
    // A route outside the manifest keeps the shell.
    expect(canCommit(twoShell, "/missing")).toBe(true);
    // So does a current page showing an error or HTTP access fallback, whose
    // owner may sit above the loading boundary.
    expect(
      canCommitOptimisticRouteTemplate({
        currentElements: currentElementsFor("/s/one"),
        currentLayoutIds: [],
        currentParams: {},
        routeManifest,
        segmentFallbackShown: true,
        targetRouteParams: {},
        targetUrlParts: [],
        template: twoShell,
      }),
    ).toBe(true);
    // A not-found or error boundary payload has no page tree.
    expect(
      canCommitOptimisticRouteTemplate({
        currentElements: {
          ...metadataFor("/s/one"),
          "route:/s/one": createElement("p", null, "Not found"),
        },
        currentLayoutIds: [],
        currentParams: {},
        routeManifest,
        segmentFallbackShown: false,
        targetRouteParams: {},
        targetUrlParts: [],
        template: twoShell,
      }),
    ).toBe(true);
    // So does an intercepted current page, whose params may belong to the
    // intercepted route.
    expect(
      canCommitOptimisticRouteTemplate({
        currentElements: {
          ...AppElementsWire.createMetadataEntries({
            interception: {
              sourceMatchedUrl: "/s/one",
              sourceRouteId: AppElementsWire.encodeRouteId("/s/one", null),
              slotId: AppElementsWire.encodeSlotId("modal", "/s/one"),
              targetMatchedUrl: "/s/other",
              targetRouteId: AppElementsWire.encodeRouteId("/s/other", null),
            },
            interceptionContext: null,
            layoutIds: [],
            rootLayoutTreePath: "/",
            routeId: "route:/s/one",
          }),
          "page:/s/one": null,
        },
        currentLayoutIds: [],
        currentParams: {},
        routeManifest,
        segmentFallbackShown: false,
        targetRouteParams: {},
        targetUrlParts: [],
        template: twoShell,
      }),
    ).toBe(true);
    expect(
      canCommitOptimisticRouteTemplate({
        currentElements: {
          ...AppElementsWire.createMetadataEntries({
            interceptionContext: "/s/one",
            layoutIds: [],
            rootLayoutTreePath: "/",
            routeId: "route:/s/one",
          }),
          "page:/s/one": null,
        },
        currentLayoutIds: [],
        currentParams: {},
        routeManifest,
        segmentFallbackShown: false,
        targetRouteParams: {},
        targetUrlParts: [],
        template: twoShell,
      }),
    ).toBe(true);

    // A leaf loading wraps the page, so the same route keeps it mounted. The
    // page's key ignores search params, which the guard never sees.
    const leafShell = createShellTemplate("/s/two", 3);
    expect(canCommit(leafShell, "/s/one")).toBe(true);
    expect(canCommit(leafShell, "/s/two")).toBe(false);
    // A dynamic current route is found by its source page, not its concrete
    // route id.
    const dynamicLeafShell = createShellTemplate("/p/1/a", 3);
    expect(canCommit(dynamicLeafShell, "/p/1/a", { id: "1" }, { id: "1" })).toBe(false);
    expect(canCommit(dynamicLeafShell, "/p/2/a", { id: "2" }, { id: "1" })).toBe(true);

    // The child segment's params are part of its key.
    const dynamicShell = createShellTemplate("/p/1/a", 1);
    expect(canCommit(dynamicShell, "/p/1/b", { id: "1" }, { id: "1" })).toBe(false);
    expect(canCommit(dynamicShell, "/p/2/b", { id: "2" }, { id: "1" })).toBe(true);

    // A dynamic route sharing a prefix with a static one is still found, even
    // though the optimistic matcher does not backtrack out of `users`.
    expect(graphIdFor("/api/users/123")).toBeNull();
    const rootShell = createShellTemplate("/api/posts/5", 0);
    expect(
      canCommit(
        rootShell,
        "/api/users/123",
        { id: "123", resource: "users" },
        { id: "5", resource: "posts" },
        "/api/[resource]/[id]/page",
      ),
    ).toBe(false);
    // The dynamic `[resource]` segment keys differently from a static `users`.
    const staticShell = createShellTemplate("/api/users/me", 1);
    expect(
      canCommit(
        staticShell,
        "/api/users/123",
        { id: "123", resource: "users" },
        {},
        "/api/[resource]/[id]/page",
      ),
    ).toBe(true);
  });

  it("treats a page in an active implicit children slot as a mounted page tree", () => {
    const childrenSlotId = AppElementsWire.encodeSlotId("children", "/f");
    const childrenBinding = (
      routeId: string,
      state: RouteManifestSlotBinding["state"],
    ): RouteManifestSlotBinding => ({
      defaultId: null,
      id: `${routeId}::${childrenSlotId}`,
      ownerLayoutId: null,
      routeId,
      routeSegments: null,
      slotId: childrenSlotId,
      state,
    });
    const routeManifest = manifest(
      ["one", "two", "fallback", "empty"].map((name) =>
        route({
          id: `route:/f/${name}`,
          isDynamic: false,
          pattern: `/f/${name}`,
          patternParts: ["f", name],
          slotIds: [childrenSlotId],
        }),
      ),
      [
        childrenBinding("route:/f/one", "active"),
        childrenBinding("route:/f/two", "active"),
        childrenBinding("route:/f/fallback", "default"),
        childrenBinding("route:/f/empty", "unmatched"),
      ],
    );
    const metadataFor = (routeId: string): AppElements =>
      AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: [],
        rootLayoutTreePath: "/",
        routeGraphId: routeId,
        routeId,
      });
    const createShellTemplate = (href: string) => {
      const template = createOptimisticRouteTemplate({
        allowLoadingShell: true,
        basePath: "",
        elements: {
          ...metadataFor(`route:${href}`),
          [APP_PREFETCH_LOADING_SHELL_MARKER_KEY]: "LoadingBoundary",
          [APP_PREFETCH_LOADING_SHELL_TREE_POSITION_KEY]: 0,
          [childrenSlotId]: null,
          [`route:${href}`]: createElement("p", null, "Loading"),
        },
        href,
        interceptionContext: null,
        mountedSlotsHeader: null,
        routeManifest,
      });
      if (template === null) throw new Error("Expected optimistic route template");
      return template;
    };
    const canCommit = (currentElements: AppElements, template = createShellTemplate("/f/two")) =>
      canCommitOptimisticRouteTemplate({
        currentElements,
        currentLayoutIds: [],
        currentParams: {},
        routeManifest,
        segmentFallbackShown: false,
        targetRouteParams: {},
        targetUrlParts: [],
        template,
      });

    // A loading at app/ wraps the shared `f` child segment.
    const activeCurrent = { ...metadataFor("route:/f/one"), [childrenSlotId]: createElement("p") };
    expect(canCommit(activeCurrent)).toBe(false);
    // A synthetic route's default or unmatched children slot keeps the shell,
    // as does a payload without the children slot entry.
    expect(
      canCommit({ ...metadataFor("route:/f/fallback"), [childrenSlotId]: createElement("p") }),
    ).toBe(true);
    expect(
      canCommit({ ...metadataFor("route:/f/empty"), [childrenSlotId]: createElement("p") }),
    ).toBe(true);
    expect(canCommit(metadataFor("route:/f/one"))).toBe(true);
    // So does a target whose children slot renders its default or nothing.
    expect(canCommit(activeCurrent, createShellTemplate("/f/fallback"))).toBe(true);
    expect(canCommit(activeCurrent, createShellTemplate("/f/empty"))).toBe(true);
  });

  it("preserves raw encoded catch-all params in optimistic payloads", () => {
    const rootLayoutId = AppElementsWire.encodeLayoutId("/");
    const routeManifest = manifest([
      route({
        id: "route:/docs/:parts+",
        isDynamic: true,
        paramNames: ["parts"],
        pattern: "/docs/:parts+",
        patternParts: ["docs", ":parts+"],
      }),
    ]);
    const elements: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: [rootLayoutId],
        rootLayoutTreePath: "/",
        routeGraphId: "route:/docs/:parts+",
        routeId: "route:/docs/source",
      }),
      [APP_PREFETCH_LOADING_SHELL_MARKER_KEY]: "LoadingBoundary",
      [rootLayoutId]: createElement("div", null, "root"),
      "page:/docs/:parts+": null,
      "route:/docs/source": createElement("p", null, "Loading"),
    };
    const template = createOptimisticRouteTemplate({
      allowLoadingShell: true,
      basePath: "",
      elements,
      href: "/docs/source",
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest,
    });
    if (template === null) throw new Error("Expected optimistic route template");

    const payload = resolveOptimisticNavigationPayload({
      basePath: "",
      href: "/docs/a%2561/b%252Fc",
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest,
      templates: new Map([
        [
          getOptimisticRouteTemplateKey({
            interceptionContext: null,
            mountedSlotsHeader: null,
            routeId: template.routeId,
          }),
          template,
        ],
      ]),
    });

    expect(payload?.routeParams).toEqual({ parts: ["a%2561", "b%252Fc"] });
    expect(payload?.params).toEqual(payload?.routeParams);
  });

  it("does not commit a slot loading shell over a retained nested slot segment", () => {
    const rootLayoutId = AppElementsWire.encodeLayoutId("/");
    const sidebarSlotId = AppElementsWire.encodeSlotId("sidebar", "/");
    const nestedSegmentId = createNestedBfcacheSlotSegmentId(sidebarSlotId, 1);
    const routeId = "route:/:slug";
    const routeManifest = manifest(
      [
        route({
          id: routeId,
          isDynamic: true,
          paramNames: ["slug"],
          pattern: "/:slug",
          patternParts: [":slug"],
          slotIds: [sidebarSlotId],
        }),
      ],
      [
        {
          defaultId: null,
          id: `${routeId}::${sidebarSlotId}`,
          ownerLayoutId: rootLayoutId,
          routeId,
          routeSegments: ["[slug]"],
          slotId: sidebarSlotId,
          slotParamNames: ["slug"],
          slotPatternParts: [":slug"],
          state: "active",
        },
      ],
      [
        {
          id: rootLayoutId,
          paramNames: [],
          patternParts: [],
          rootBoundaryId: null,
          treePath: "/",
        },
      ],
    );
    const identityFor = (slug: string) =>
      deriveBfcacheSegmentIdentity({
        activeRouteGraphId: null,
        boundSegmentKey: JSON.stringify([`slug|${slug}|d`]),
        interceptionTargetRouteGraphId: null,
        kind: "slot",
        ownerLayoutGraphId: rootLayoutId,
        slotGraphId: sidebarSlotId,
        state: "active",
      });
    const currentElements: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: { [nestedSegmentId]: identityFor("alpha") },
        interceptionContext: null,
        layoutIds: [rootLayoutId],
        rootLayoutTreePath: "/",
        routeId: "route:/alpha",
      }),
      [nestedSegmentId]: null,
      [rootLayoutId]: createElement("div", null, "root"),
    };
    const createTemplate = (sourceSlug: string, renderedSegment = false) => {
      const elements: AppElements = {
        ...AppElementsWire.createMetadataEntries({
          bfcacheSegmentIdentities: { [nestedSegmentId]: identityFor(sourceSlug) },
          interceptionContext: null,
          layoutIds: [rootLayoutId],
          rootLayoutTreePath: "/",
          routeGraphId: "route:/:slug",
          routeId: `route:/${sourceSlug}`,
        }),
        [APP_PREFETCH_LOADING_SHELL_MARKER_KEY]: "LoadingBoundary",
        [nestedSegmentId]: null,
        [rootLayoutId]: createElement("div", null, "root"),
        "page:/:slug": null,
        [`route:/${sourceSlug}`]: createElement(
          "div",
          renderedSegment ? { id: nestedSegmentId } : null,
          "Slot loading",
        ),
      };
      const template = createOptimisticRouteTemplate({
        allowLoadingShell: true,
        basePath: "",
        elements,
        href: `/${sourceSlug}`,
        interceptionContext: null,
        mountedSlotsHeader: "sidebar",
        routeManifest,
      });
      if (template === null) throw new Error("Expected optimistic route template");
      return template;
    };

    // The learned shell came from beta, but the target/current route is alpha.
    // The commit check must reify the omitted segment identity for alpha rather
    // than comparing against the stale identity stored in the learned shell.
    const retainedTemplate = createTemplate("beta");
    expect(retainedTemplate.omittedBfcacheSegmentIds).toEqual([nestedSegmentId]);
    expect(
      canCommitOptimisticRouteTemplate({
        currentElements,
        currentLayoutIds: [rootLayoutId],
        currentParams: { slug: "alpha" },
        routeManifest,
        segmentFallbackShown: false,
        targetRouteParams: { slug: "alpha" },
        targetUrlParts: ["alpha"],
        template: retainedTemplate,
      }),
    ).toBe(false);

    expect(
      canCommitOptimisticRouteTemplate({
        currentElements,
        currentLayoutIds: [rootLayoutId],
        currentParams: { slug: "alpha" },
        routeManifest,
        segmentFallbackShown: false,
        targetRouteParams: { slug: "gamma" },
        targetUrlParts: ["gamma"],
        template: retainedTemplate,
      }),
    ).toBe(true);
    expect(createTemplate("beta", true).omittedBfcacheSegmentIds).toEqual([]);
  });

  it("reifies an omitted slot page level for the target params", () => {
    const rootLayoutId = AppElementsWire.encodeLayoutId("/");
    const sidebarSlotId = AppElementsWire.encodeSlotId("sidebar", "/");
    // The level below [slug], keyed by the page it renders.
    const pageSegmentId = createNestedBfcacheSlotSegmentId(sidebarSlotId, 2);
    const routeId = "route:/:slug";
    const routeManifest = manifest(
      [
        route({
          id: routeId,
          isDynamic: true,
          paramNames: ["slug"],
          pattern: "/:slug",
          patternParts: [":slug"],
          slotIds: [sidebarSlotId],
        }),
      ],
      [
        {
          defaultId: null,
          id: `${routeId}::${sidebarSlotId}`,
          ownerLayoutId: rootLayoutId,
          routeId,
          routeSegments: ["[slug]"],
          slotId: sidebarSlotId,
          slotParamNames: ["slug"],
          slotPatternParts: [":slug"],
          state: "active",
        },
      ],
      [
        {
          id: rootLayoutId,
          paramNames: [],
          patternParts: [],
          rootBoundaryId: null,
          treePath: "/",
        },
      ],
    );
    const identityFor = (slug: string) =>
      deriveBfcacheSegmentIdentity({
        activeRouteGraphId: null,
        boundSegmentKey: JSON.stringify([`slug|${slug}|d`, "__PAGE__"]),
        interceptionTargetRouteGraphId: null,
        kind: "slot",
        ownerLayoutGraphId: rootLayoutId,
        slotGraphId: sidebarSlotId,
        state: "active",
      });
    const currentElements: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: { [pageSegmentId]: identityFor("alpha") },
        interceptionContext: null,
        layoutIds: [rootLayoutId],
        rootLayoutTreePath: "/",
        routeId: "route:/alpha",
      }),
      [pageSegmentId]: null,
      [rootLayoutId]: createElement("div", null, "root"),
    };
    const template = createOptimisticRouteTemplate({
      allowLoadingShell: true,
      basePath: "",
      elements: {
        ...AppElementsWire.createMetadataEntries({
          bfcacheSegmentIdentities: { [pageSegmentId]: identityFor("beta") },
          interceptionContext: null,
          layoutIds: [rootLayoutId],
          rootLayoutTreePath: "/",
          routeGraphId: routeId,
          routeId: "route:/beta",
        }),
        [APP_PREFETCH_LOADING_SHELL_MARKER_KEY]: "LoadingBoundary",
        [pageSegmentId]: null,
        [rootLayoutId]: createElement("div", null, "root"),
        "page:/:slug": null,
        "route:/beta": createElement("div", null, "Slot loading"),
      },
      href: "/beta",
      interceptionContext: null,
      mountedSlotsHeader: "sidebar",
      routeManifest,
    });
    if (template === null) throw new Error("Expected optimistic route template");
    expect(template.omittedBfcacheSegmentIds).toEqual([pageSegmentId]);

    const canCommit = (slug: string) =>
      canCommitOptimisticRouteTemplate({
        currentElements,
        currentLayoutIds: [rootLayoutId],
        currentParams: { slug: "alpha" },
        routeManifest,
        segmentFallbackShown: false,
        targetRouteParams: { slug },
        targetUrlParts: [slug],
        template,
      });
    expect(canCommit("alpha")).toBe(false);
    expect(canCommit("gamma")).toBe(true);
  });

  it("does not commit a shell over a page a hidden BFCache entry retains", () => {
    const rootLayoutId = AppElementsWire.encodeLayoutId("/");
    const pageId = "page:/rooms/:id";
    const routeId = "route:/rooms/:id";
    const routeManifest = manifest(
      [
        route({
          id: routeId,
          isDynamic: true,
          paramNames: ["id"],
          pattern: "/rooms/:id",
          patternParts: ["rooms", ":id"],
        }),
      ],
      [],
      [
        {
          id: rootLayoutId,
          paramNames: [],
          patternParts: [],
          rootBoundaryId: null,
          treePath: "/",
        },
      ],
    );
    const identityFor = (id: string) =>
      deriveBfcacheSegmentIdentity({
        boundSegmentKey: JSON.stringify(["rooms", `id|${id}|d`]),
        graphId: pageId,
        kind: "page",
        rootBoundaryId: null,
      });
    const elementsFor = (id: string, extra: AppElements) => ({
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: { [pageId]: identityFor(id) },
        interceptionContext: null,
        layoutIds: [rootLayoutId],
        rootLayoutTreePath: "/",
        routeGraphId: routeId,
        routeId: `route:/rooms/${id}`,
      }),
      [rootLayoutId]: createElement("div", null, "root"),
      ...extra,
    });
    // Room b is shown, learned from b's loading-shell prefetch.
    const currentElements = elementsFor("b", { [pageId]: createElement("p", null, "Room b") });
    const template = createOptimisticRouteTemplate({
      allowLoadingShell: true,
      basePath: "",
      elements: elementsFor("b", {
        [APP_PREFETCH_LOADING_SHELL_MARKER_KEY]: "LoadingBoundary",
        [pageId]: null,
        "route:/rooms/b": createElement("p", null, "Loading room"),
      }),
      href: "/rooms/b",
      interceptionContext: null,
      mountedSlotsHeader: null,
      routeManifest,
    });
    if (template === null) throw new Error("Expected optimistic route template");
    const templates = new Map([
      [
        getOptimisticRouteTemplateKey({
          interceptionContext: null,
          mountedSlotsHeader: null,
          routeId: template.routeId,
        }),
        template,
      ],
    ]);

    // Room a's page is retained in a hidden entry.
    const retained = new Set([identityFor("a"), identityFor("b")]);
    const canCommit = (id: string, shownElements?: AppElements) => {
      const payload = resolveOptimisticNavigationPayload({
        basePath: "",
        href: `/rooms/${id}`,
        interceptionContext: null,
        mountedSlotsHeader: null,
        routeManifest,
        templates,
      });
      if (payload === null) throw new Error("Expected optimistic navigation payload");
      return canCommitOptimisticRouteTemplate({
        currentElements,
        currentLayoutIds: [rootLayoutId],
        currentParams: { id: "b" },
        isBfcacheIdentityRetained: (identity) => retained.has(identity),
        routeManifest,
        segmentFallbackShown: false,
        shownElements,
        targetElements: payload.elements,
        targetRouteParams: payload.routeParams,
        targetUrlParts: payload.urlParts,
        template: payload.template,
      });
    };
    expect(canCommit("a")).toBe(false);
    expect(canCommit("c")).toBe(true);
    // The shown page's identity never blocks its own shell.
    expect(canCommit("b")).toBe(true);
    // Once an earlier shell in the navigation shows room c, room b is hidden.
    const shownC = elementsFor("c", { [pageId]: null });
    expect(canCommit("b", shownC)).toBe(false);
    expect(canCommit("c", shownC)).toBe(true);
  });

  it("reifies omitted empty slot branches", () => {
    const rootLayoutId = AppElementsWire.encodeLayoutId("/");
    const sidebarSlotId = AppElementsWire.encodeSlotId("sidebar", "/");
    const nestedSegmentId = createNestedBfcacheSlotSegmentId(sidebarSlotId, 1);
    const routeId = "route:/dashboard";
    const routeManifest = manifest(
      [
        route({
          id: routeId,
          isDynamic: false,
          pattern: "/dashboard",
          patternParts: ["dashboard"],
          slotIds: [sidebarSlotId],
        }),
      ],
      [
        {
          defaultId: "default:sidebar",
          id: `${routeId}::${sidebarSlotId}`,
          ownerLayoutId: rootLayoutId,
          routeId,
          routeSegments: null,
          slotId: sidebarSlotId,
          state: "default",
        },
      ],
      [
        {
          id: rootLayoutId,
          paramNames: [],
          patternParts: [],
          rootBoundaryId: null,
          treePath: "/",
        },
      ],
    );
    const identity = deriveBfcacheSegmentIdentity({
      activeRouteGraphId: null,
      boundSegmentKey: "",
      interceptionTargetRouteGraphId: null,
      kind: "slot",
      ownerLayoutGraphId: rootLayoutId,
      slotGraphId: sidebarSlotId,
      state: "default",
    });
    const metadata = AppElementsWire.createMetadataEntries({
      bfcacheSegmentIdentities: { [nestedSegmentId]: identity },
      interceptionContext: null,
      layoutIds: [rootLayoutId],
      rootLayoutTreePath: "/",
      routeGraphId: routeId,
      routeId,
    });
    const currentElements: AppElements = {
      ...metadata,
      [nestedSegmentId]: null,
      [rootLayoutId]: createElement("div", null, "root"),
    };
    const template = createOptimisticRouteTemplate({
      allowLoadingShell: true,
      basePath: "",
      elements: {
        ...metadata,
        [APP_PREFETCH_LOADING_SHELL_MARKER_KEY]: "LoadingBoundary",
        [nestedSegmentId]: null,
        [rootLayoutId]: createElement("div", null, "root"),
        "page:/dashboard": null,
        [routeId]: createElement("p", null, "Loading"),
      },
      href: "/dashboard",
      interceptionContext: null,
      mountedSlotsHeader: "sidebar",
      routeManifest,
    });
    if (template === null) throw new Error("Expected optimistic route template");

    expect(
      canCommitOptimisticRouteTemplate({
        currentElements,
        currentLayoutIds: [rootLayoutId],
        currentParams: {},
        routeManifest,
        segmentFallbackShown: false,
        targetRouteParams: {},
        targetUrlParts: ["dashboard"],
        template,
      }),
    ).toBe(false);
  });

  it("keeps learned templates distinct across mounted slot headers", () => {
    const routeManifest = blogManifest();
    const slotATemplate = createOptimisticRouteTemplate({
      allowLoadingShell: true,
      basePath: "",
      elements: createBlogLoadingShellElements(),
      href: "/blog/post-1",
      interceptionContext: null,
      mountedSlotsHeader: "modal",
      routeManifest,
    });
    const slotBTemplate = createOptimisticRouteTemplate({
      allowLoadingShell: true,
      basePath: "",
      elements: createBlogLoadingShellElements(),
      href: "/blog/post-2",
      interceptionContext: null,
      mountedSlotsHeader: "drawer",
      routeManifest,
    });

    if (slotATemplate === null || slotBTemplate === null) {
      throw new Error("Expected optimistic route templates");
    }

    const templates = new Map([
      [
        getOptimisticRouteTemplateKey({
          interceptionContext: null,
          mountedSlotsHeader: "modal",
          routeId: slotATemplate.routeId,
        }),
        slotATemplate,
      ],
      [
        getOptimisticRouteTemplateKey({
          interceptionContext: null,
          mountedSlotsHeader: "drawer",
          routeId: slotBTemplate.routeId,
        }),
        slotBTemplate,
      ],
    ]);

    expect(
      resolveOptimisticNavigationPayload({
        basePath: "",
        href: "/blog/post-3",
        interceptionContext: null,
        mountedSlotsHeader: "modal",
        routeManifest,
        templates,
      })?.template,
    ).toBe(slotATemplate);
    expect(
      resolveOptimisticNavigationPayload({
        basePath: "",
        href: "/blog/post-3",
        interceptionContext: null,
        mountedSlotsHeader: "drawer",
        routeManifest,
        templates,
      })?.template,
    ).toBe(slotBTemplate);
  });

  it("scopes prefetch source learning by current router context", () => {
    const cacheKey = "/blog/post-1\0/feed";

    expect(
      getOptimisticPrefetchSourceKey({
        cacheKey,
        interceptionContext: "/feed",
        mountedSlotsHeader: "modal",
      }),
    ).not.toBe(
      getOptimisticPrefetchSourceKey({
        cacheKey,
        interceptionContext: "/gallery",
        mountedSlotsHeader: "modal",
      }),
    );
    expect(
      getOptimisticPrefetchSourceKey({
        cacheKey,
        interceptionContext: "/feed",
        mountedSlotsHeader: "modal",
      }),
    ).not.toBe(
      getOptimisticPrefetchSourceKey({
        cacheKey,
        interceptionContext: "/feed",
        mountedSlotsHeader: "drawer",
      }),
    );
  });

  it("does not learn or resolve optimistic payloads for intercepted contexts", () => {
    const routeManifest = blogManifest();
    const elements = createBlogLoadingShellElements();

    const template = createOptimisticRouteTemplate({
      allowLoadingShell: true,
      basePath: "",
      elements,
      href: "/blog/post-1",
      interceptionContext: "/feed",
      mountedSlotsHeader: null,
      routeManifest,
    });

    expect(template).toBeNull();
    expect(
      resolveOptimisticNavigationPayload({
        basePath: "",
        href: "/blog/post-2",
        interceptionContext: "/feed",
        mountedSlotsHeader: null,
        routeManifest,
        templates: new Map(),
      }),
    ).toBeNull();
  });
});

describe("optimistic route template store", () => {
  function storedTemplate(routeId: string): OptimisticRouteTemplate {
    return {
      elements: {},
      loadingTreePosition: null,
      mountedSlotsHeader: null,
      omittedBfcacheSegmentIds: [],
      omittedLayoutIds: [],
      pageElementIds: [],
      params: {},
      routeId,
      routeStateKey: null,
      shellSlotIds: [],
      urlRouteStateKey: "[]",
    };
  }

  function deferredLearning() {
    let resolve!: (template: OptimisticRouteTemplate) => void;
    const learned = new Promise<OptimisticRouteTemplate>((done) => {
      resolve = done;
    });
    return {
      learnTemplate: async () => {
        const template = await learned;
        return { key: template.routeId, template };
      },
      resolve,
    };
  }

  it("keeps a learned template and its source until cleared", async () => {
    const store = createOptimisticRouteTemplateStore();
    const template = storedTemplate("route:/posts/[id]");

    await store.learn("source:/posts/1", async () => ({ key: template.routeId, template }));

    expect(store.templates.get(template.routeId)).toBe(template);
    expect(store.hasSource("source:/posts/1")).toBe(true);

    store.clear();

    expect(store.templates.size).toBe(0);
    expect(store.hasSource("source:/posts/1")).toBe(false);
  });

  it("does not let a learning started before a clear repopulate the store", async () => {
    const store = createOptimisticRouteTemplateStore();
    const learning = deferredLearning();

    const pending = store.learn("source:/posts/1", learning.learnTemplate);
    expect(store.hasSource("source:/posts/1")).toBe(true);

    store.clear();
    expect(store.pendingLearning()).toEqual([]);
    learning.resolve(storedTemplate("route:/posts/[id]"));
    await pending;

    expect(store.templates.size).toBe(0);
    expect(store.hasSource("source:/posts/1")).toBe(false);
  });

  it("keeps a source learned again after a clear while the earlier learning settles", async () => {
    const store = createOptimisticRouteTemplateStore();
    const earlier = deferredLearning();
    const later = deferredLearning();
    const template = storedTemplate("route:/posts/[id]");

    const earlierPending = store.learn("source:/posts/1", earlier.learnTemplate);
    store.clear();
    const laterPending = store.learn("source:/posts/1", later.learnTemplate);

    earlier.resolve(storedTemplate("route:/posts/[id]"));
    await earlierPending;
    expect(store.pendingLearning()).toEqual([laterPending]);

    later.resolve(template);
    await laterPending;
    expect(store.templates.get(template.routeId)).toBe(template);
    expect(store.hasSource("source:/posts/1")).toBe(true);
  });

  it("stops predicting a retired route and never learns it again", async () => {
    // Next.js marks the pattern with hasDynamicRewrite (markRouteEntryAsDynamicRewrite
    // in segment-cache/cache.ts), and discoverKnownRoutePart keeps that pattern.
    const store = createOptimisticRouteTemplateStore();
    const retired = storedTemplate("route:/:locale/datasets/:id");
    const other = storedTemplate("route:/posts/[id]");
    await store.learn("source:/en/datasets/x", async () => ({ key: "retired", template: retired }));
    await store.learn("source:/en/datasets/x+slots", async () => ({
      key: "retired-with-slots",
      template: retired,
    }));
    await store.learn("source:/posts/1", async () => ({ key: "other", template: other }));

    store.retire(retired.routeId, store.getRetirementEpoch());

    expect([...store.templates.keys()]).toEqual(["other"]);
    expect(store.hasSource("source:/en/datasets/x")).toBe(true);

    // Nor from the same prefetch learned again after a clear (a refresh or a
    // server action), which Next.js's known routes survive too.
    store.clear();
    await store.learn("source:/en/datasets/x", async () => ({ key: "retired", template: retired }));
    expect(store.templates.size).toBe(0);
    expect(store.hasSource("source:/en/datasets/x")).toBe(true);

    // An HMR refresh resets them, as Next.js's resetKnownRoutes does.
    store.clear();
    store.forgetRetiredRoutes();
    await store.learn("source:/en/datasets/x", async () => ({ key: "retired", template: retired }));
    expect(store.templates.get("retired")).toBe(retired);
  });

  it("drops a learning of a retired route that was in flight", async () => {
    const store = createOptimisticRouteTemplateStore();
    const learning = deferredLearning();
    const pending = store.learn("source:/en/datasets/x", learning.learnTemplate);

    store.retire("route:/:locale/datasets/:id", store.getRetirementEpoch());
    learning.resolve(storedTemplate("route:/:locale/datasets/:id"));
    await pending;

    expect(store.templates.size).toBe(0);
  });

  it("ignores a retirement predicted before an HMR refresh reset the retired routes", async () => {
    const store = createOptimisticRouteTemplateStore();
    const template = storedTemplate("route:/:locale/datasets/:id");
    await store.learn("source:/en/datasets/x", async () => ({ key: "datasets", template }));
    const epochBeforeHmr = store.getRetirementEpoch();

    // The navigation's payload resolves after the HMR refresh.
    store.clear();
    store.forgetRetiredRoutes();
    store.retire(template.routeId, epochBeforeHmr);

    await store.learn("source:/en/datasets/x", async () => ({ key: "datasets", template }));
    expect(store.templates.get("datasets")).toBe(template);
  });
});

describe("isOptimisticRoutePredictionMismatch", () => {
  // app/[locale]/[...rest] and app/[locale]/datasets/[id], with middleware
  // rewriting `/x` to `/ja/x`. The payload names the route the server matched
  // (`routeGraphId`, #4734), so no pathname is matched again.
  const payload = (renderedPathname: string, routeGraphId?: string): AppElements =>
    AppElementsWire.createMetadataEntries({
      interceptionContext: null,
      layoutIds: ["layout:/"],
      rootLayoutTreePath: "/",
      routeGraphId,
      routeId: AppElementsWire.encodeRouteId(renderedPathname, null),
    });

  it("flags a payload a rewrite rendered with another route than the predicted one", () => {
    // `/accounts/datasets/y` reads as `[locale]=accounts` + `datasets/[id]`,
    // but the server rendered `/ja/accounts/datasets/y` with `[...rest]`.
    expect(
      isOptimisticRoutePredictionMismatch({
        elements: payload("/ja/accounts/datasets/y", "route:/:locale/:rest+"),
        predictedRouteId: "route:/:locale/datasets/:id",
      }),
    ).toBe(true);
  });

  it("accepts a payload the predicted route rendered, rewritten or not", () => {
    for (const pathname of ["/en/datasets/y", "/ja/datasets/y"]) {
      expect(
        isOptimisticRoutePredictionMismatch({
          elements: payload(pathname, "route:/:locale/datasets/:id"),
          predictedRouteId: "route:/:locale/datasets/:id",
        }),
      ).toBe(false);
    }
  });

  it("says nothing about a payload that doesn't name its route", () => {
    expect(
      isOptimisticRoutePredictionMismatch({
        elements: payload("/"),
        predictedRouteId: "route:/:locale/datasets/:id",
      }),
    ).toBe(false);
  });
});

describe("keepOptimisticStreamingMetadata", () => {
  const metadataId = `${APP_STREAMING_METADATA_BODY_ID_PREFIX}route:/blog/post-2`;
  const shellMetadataOf = (boundary: unknown): unknown => {
    if (!isValidElement<{ fallback: unknown }>(boundary)) return undefined;
    const fallback = boundary.props.fallback;
    return isValidElement<{ children: unknown }>(fallback) ? fallback.props.children : undefined;
  };

  it("renders the payload's streamed metadata with the shell's as its fallback", () => {
    const shellMetadata = createElement("title", null, "Prefetched");
    const payloadMetadata = createElement("title", null, "Streamed");
    const payload: AppElements = { [metadataId]: payloadMetadata, "page:/blog/post-2": "page" };

    const kept = keepOptimisticStreamingMetadata(payload, { [metadataId]: shellMetadata }, "7");

    expect(kept).not.toBe(payload);
    expect(kept["page:/blog/post-2"]).toBe("page");
    const boundary = kept[metadataId];
    if (!isValidElement(boundary)) throw new Error("expected a Suspense element");
    expect(boundary.type).toBe(Suspense);
    expect(boundary.key).toBe("7");
    expect(boundary.props).toMatchObject({ children: payloadMetadata });
    expect(shellMetadataOf(boundary)).toBe(shellMetadata);
  });

  it("shows nothing in place of a shell's metadata that is still streaming", () => {
    const kept = keepOptimisticStreamingMetadata(
      { [metadataId]: createElement("title", null, "Streamed") },
      { [metadataId]: createElement("title", null, "Prefetched") },
      "7",
    );

    const boundary = kept[metadataId];
    if (!isValidElement<{ fallback: unknown }>(boundary)) {
      throw new Error("expected a Suspense element");
    }
    const fallback = boundary.props.fallback;
    if (!isValidElement<{ fallback: unknown }>(fallback)) {
      throw new Error("expected a Suspense fallback");
    }
    expect(fallback.type).toBe(Suspense);
    expect(fallback.props.fallback).toBeNull();
  });

  it("pairs a shell learned for other params with the payload's metadata", () => {
    // A template learned on /blog/post-1 keeps that route's concrete ids when
    // it is reused for /blog/post-2.
    const shellMetadata = createElement("title", null, "post-1");
    const kept = keepOptimisticStreamingMetadata(
      { [metadataId]: createElement("title", null, "post-2") },
      { [`${APP_STREAMING_METADATA_BODY_ID_PREFIX}route:/blog/post-1`]: shellMetadata },
      "8",
    );

    expect(shellMetadataOf(kept[metadataId])).toBe(shellMetadata);
  });

  it("remounts the boundary for each navigation", () => {
    const payload: AppElements = { [metadataId]: createElement("title", null, "Streamed") };
    const shell: AppElements = { [metadataId]: createElement("title", null, "Prefetched") };

    const first = keepOptimisticStreamingMetadata(payload, shell, "1")[metadataId];
    const second = keepOptimisticStreamingMetadata(payload, shell, "2")[metadataId];

    if (!isValidElement(first) || !isValidElement(second)) {
      throw new Error("expected Suspense elements");
    }
    expect(first.key).not.toBe(second.key);
  });

  it("keeps a static shell's metadata once it decodes, after the page's payload was handed over", async () => {
    const shellMetadata = createElement("title", null, "Prefetched");
    let resolveShell!: (elements: AppElements) => void;
    const keeper = createShellMetadataKeeper("3");
    keeper.trackShell(new Promise<AppElements>((resolve) => (resolveShell = resolve)));
    let resolvePayload!: (elements: AppElements) => void;
    const kept = keeper.keep(new Promise<AppElements>((resolve) => (resolvePayload = resolve)));

    resolveShell({ [metadataId]: shellMetadata });
    await Promise.resolve();
    resolvePayload({ [metadataId]: createElement("title", null, "Streamed") });

    expect(shellMetadataOf((await kept)[metadataId])).toBe(shellMetadata);
  });

  it("hands the page's payload over as is without a shell", () => {
    const payload = Promise.resolve<AppElements>({});

    expect(createShellMetadataKeeper("1").keep(payload)).toBe(payload);
  });

  it("keeps the payload when the shell streamed no metadata", () => {
    const payload: AppElements = { [metadataId]: createElement("title", null, "Streamed") };

    expect(keepOptimisticStreamingMetadata(payload, {}, "1")).toBe(payload);
    expect(keepOptimisticStreamingMetadata(payload, { [metadataId]: null }, "1")).toBe(payload);
  });
});
