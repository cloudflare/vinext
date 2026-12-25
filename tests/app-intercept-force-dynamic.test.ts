import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  isAppInterceptRenderedDynamically,
  isAppPageRouteRenderedDynamically,
} from "../packages/vinext/src/build/app-page-static-eligibility.js";
import { toLinkPrefetchRoutes } from "../packages/vinext/src/entries/app-browser-entry.js";
import { generateAppRequestRscEntry } from "../packages/vinext/src/entries/app-rsc-entry.js";
import { buildAppRouteGraph } from "../packages/vinext/src/routing/app-route-graph.js";
import { appRouter, invalidateAppRouteCache } from "../packages/vinext/src/routing/app-router.js";
import { createValidFileMatcher } from "../packages/vinext/src/routing/file-matcher.js";
import { resolveAppPageInterceptSegmentConfig } from "../packages/vinext/src/server/app-page-intercept-segment-config.js";
import {
  createAppRscRouteMatcher,
  SIBLING_PAGE_INTERCEPT_SLOT_KEY,
} from "../packages/vinext/src/server/app-rsc-route-matching.js";

const appDir = path.resolve(import.meta.dirname, "fixtures/app-intercept-force-dynamic-owner/app");

type RequestStageIntercept = { forceDynamic: boolean; targetPattern: string };
type RequestStageRoute = {
  forceDynamic: boolean;
  pattern: string;
  slots: Record<string, { name: string; intercepts: RequestStageIntercept[] }>;
};

// Next.js rewrites an intercepted request to the intercepting route's own app
// path (generateInterceptionRoutesRewrites), and each app path collects segment
// config from its own tree. `next build` of this fixture prerenders `/feed` and
// keeps only `/feed/(.)photo/[id]` dynamic.
describe("intercepting route force-dynamic", () => {
  it("applies an interceptor's force-dynamic to the intercepted render only", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(appDir);
    const feed = routes.find((route) => route.pattern === "/feed");
    expect(feed).toBeDefined();
    expect(feed!.parallelSlots.some((slot) => slot.interceptingRoutes.length > 0)).toBe(true);

    const code = generateAppRequestRscEntry(appDir, routes);
    const serializedRoutes = code.match(/^const __routes = (.+);$/m)?.[1];
    expect(serializedRoutes).toBeDefined();
    const requestRoutes = JSON.parse(serializedRoutes!) as RequestStageRoute[];
    const byPattern = Object.fromEntries(requestRoutes.map((route) => [route.pattern, route]));

    expect(byPattern["/photo/:id"]?.forceDynamic).toBe(false);
    // A direct load of /feed never renders the intercept.
    expect(byPattern["/feed"]?.forceDynamic).toBe(false);
    // The render that shows the intercept stays force-dynamic.
    const modal = Object.values(byPattern["/feed"]!.slots).find((slot) => slot.name === "modal");
    expect(modal?.intercepts).toEqual([
      expect.objectContaining({ forceDynamic: true, targetPattern: "/feed/photo/:id" }),
    ]);
    // The inverse: a force-dynamic source page is not part of the intercept's tree.
    expect(byPattern["/board"]?.forceDynamic).toBe(true);
    const boardModal = Object.values(byPattern["/board"]!.slots).find(
      (slot) => slot.name === "modal",
    );
    expect(boardModal?.intercepts).toEqual([
      expect.objectContaining({ forceDynamic: false, targetPattern: "/board/card/:id" }),
    ]);
    // The owner's force-dynamic layout is part of the intercept's tree.
    const deckModal = Object.values(byPattern["/deck"]!.slots).find(
      (slot) => slot.name === "modal",
    );
    expect(deckModal?.intercepts).toEqual([
      expect.objectContaining({ forceDynamic: true, targetPattern: "/deck/slide/:id" }),
    ]);
    // The request stage's intercept match carries the intercept's own flag.
    expect(code).toContain("interceptionForceDynamic: intercept.forceDynamic === true");
  });

  it("takes the flag from the copy of an inherited intercept the source renders", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(appDir);
    const code = generateAppRequestRscEntry(appDir, routes);
    const requestRoutes = JSON.parse(code.match(/^const __routes = (.+);$/m)![1]!);
    const matcher = createAppRscRouteMatcher(requestRoutes);

    // /shelf/sub shows its own force-dynamic `@aside` page beside the intercept,
    // which /shelf, the owner, does not.
    expect(matcher.findIntercept("/shelf/book/1", "/shelf")?.forceDynamic).toBe(false);
    expect(matcher.findIntercept("/shelf/book/1", "/shelf/sub")?.forceDynamic).toBe(true);
  });

  it("leaves the other slots' nested slots out of an intercepting route rendered whole", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(appDir);
    const code = generateAppRequestRscEntry(appDir, routes);
    const requestRoutes = JSON.parse(code.match(/^const __routes = (.+);$/m)![1]!);
    const matcher = createAppRscRouteMatcher(requestRoutes);

    // From /rack, @aside shows its page and its own force-dynamic @extra page.
    const fromRack = matcher.findIntercept("/rack/item/1", "/rack");
    expect(fromRack?.rendersWholeInterceptingRoute).toBe(false);
    expect(fromRack?.forceDynamic).toBe(true);
    // Rendered whole, the intercepting route shows @aside's default, without
    // its nested slots, so the force-dynamic @extra page isn't in its tree.
    const rack = (requestRoutes as RequestStageRoute[]).find((route) => route.pattern === "/rack");
    const modal = Object.values(rack!.slots).find((slot) => slot.name === "modal");
    expect(modal?.intercepts).toEqual([
      expect.objectContaining({
        forceDynamic: true,
        targetPattern: "/rack/item/:id",
        wholeRouteForceDynamic: false,
      }),
    ]);
  });

  it("counts the slots of the intercepting route's own layouts", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(appDir);
    const code = generateAppRequestRscEntry(appDir, routes);
    const requestRoutes = JSON.parse(code.match(/^const __routes = (.+);$/m)![1]!);
    const studio = (requestRoutes as RequestStageRoute[]).find(
      (route) => route.pattern === "/studio",
    );
    expect(studio?.forceDynamic).toBe(false);
    // @modal/(.)shot/[id]/layout's own @info page is force-dynamic.
    const modal = Object.values(studio!.slots).find((slot) => slot.name === "modal");
    expect(modal?.intercepts).toEqual([
      expect.objectContaining({
        forceDynamic: true,
        targetPattern: "/studio/shot/:id",
        wholeRouteForceDynamic: true,
      }),
    ]);
  });

  // Each config the interception's render reads takes the intercepting
  // route's own slots, beside its layouts and page.
  it.each([
    ["a slot interception", "modal@app/studio/@modal"],
    ["a sibling interception", SIBLING_PAGE_INTERCEPT_SLOT_KEY],
  ])("resolves the config of %s from its layouts' own slots", (_name, interceptSlotKey) => {
    const resolve = (info: Record<string, unknown>) =>
      resolveAppPageInterceptSegmentConfig(
        {
          layouts: [{}],
          layoutTreePositions: [0],
          routeSegments: ["studio"],
          slots: {
            "modal@app/studio/@modal": { name: "modal", ownerTreePosition: 1, default: {} },
          },
        },
        {
          interceptBranchSegments: ["shot", "[id]"],
          interceptBranchSlots: {
            pageSlots: [],
            nestedSlots: [{ name: "info", ownerTreePosition: 2, page: info }],
          },
          interceptLayoutSegments: [["shot", "[id]"]],
          interceptLayouts: [{}],
          interceptPage: { generateStaticParams: async () => [] },
          interceptSlotKey,
          interceptSourcePageSegments: ["studio", "(.)shot", "[id]"],
        },
      );
    expect(resolve({}).dynamicConfig).toBeUndefined();
    expect(resolve({ dynamic: "force-dynamic" }).dynamicConfig).toBe("force-dynamic");
    expect(resolve({ revalidate: 0 }).revalidateSeconds).toBe(0);
    expect(resolve({ fetchCache: "force-no-store" }).fetchCacheMode).toBe("force-no-store");
    expect(resolve({ unstable_dynamicStaleTime: 30 }).dynamicStaleTimeSeconds).toBe(30);
    const edge = resolve({ runtime: "edge" });
    expect(edge.isEdgeRuntime).toBe(true);
    expect(edge.isStaticGenerationEdgeRuntime).toBe(true);
    expect(resolve({}).isStaticGenerationEdgeRuntime).toBe(false);
    // And the policy trees that admit its params.
    expect(resolve({}).dynamicParamsConfig).toBeUndefined();
    expect(resolve({ dynamicParams: false }).dynamicParamsConfig).toBe(false);
    expect(resolve({}).staticParamsDynamicConfig).toBeUndefined();
    expect(resolve({ dynamic: "force-dynamic" }).staticParamsDynamicConfig).toBe("force-dynamic");
    expect(resolve({}).staticParamsRevalidateSeconds).toBeNull();
    expect(resolve({ revalidate: 0 }).staticParamsRevalidateSeconds).toBe(0);
  });

  it("takes a stand-in owner's sibling intercept flag from the source that renders it", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(appDir);
    const code = generateAppRequestRscEntry(appDir, routes);
    const requestRoutes = JSON.parse(code.match(/^const __routes = (.+);$/m)![1]!);
    const matcher = createAppRscRouteMatcher(requestRoutes);

    // /gallery has no page, so the static /gallery/list stands in as the owner.
    const owner = (
      requestRoutes as Array<{ pattern: string; siblingIntercepts?: RequestStageIntercept[] }>
    ).find((route) =>
      route.siblingIntercepts?.some(
        (intercept) => intercept.targetPattern === "/gallery/photo/:id",
      ),
    );
    expect(owner?.pattern).toBe("/gallery/list");
    expect(matcher.findIntercept("/gallery/photo/2", "/gallery/list")?.forceDynamic).toBe(false);
    // From /gallery/photo/1 the intercept renders in that route, beside its
    // force-dynamic `@aside` page.
    const fromPhoto = matcher.findIntercept("/gallery/photo/2", "/gallery/photo/1");
    expect(requestRoutes[fromPhoto!.sourceRouteIndex]?.pattern).toBe("/gallery/photo/:id");
    expect(fromPhoto?.forceDynamic).toBe(true);

    // The source renders all of its layouts around the intercept, including
    // the force-dynamic album/pic/layout.tsx below the owner folder.
    expect(matcher.findIntercept("/album/pic/2", "/album/list")?.forceDynamic).toBe(false);
    const fromPic = matcher.findIntercept("/album/pic/2", "/album/pic/1");
    expect(requestRoutes[fromPic!.sourceRouteIndex]?.pattern).toBe("/album/pic/:id");
    expect(fromPic?.forceDynamic).toBe(true);

    // The intercepting route's own force-dynamic @info page renders with it,
    // whichever source renders it.
    expect(
      (requestRoutes as Array<{ pattern: string; forceDynamic: boolean }>).find(
        (route) => route.pattern === "/reel/list",
      )?.forceDynamic,
    ).toBe(false);
    expect(matcher.findIntercept("/reel/clip", "/reel/list")?.forceDynamic).toBe(true);
  });

  // The browser manifest classifies the intercepted render from the same
  // tree, so automatic prefetches never reuse its full payload.
  it("marks an interception dynamic in the prefetch manifest from its layouts' own slots", async () => {
    const graph = await buildAppRouteGraph(appDir, createValidFileMatcher());
    const prefetchRoutes = toLinkPrefetchRoutes(graph.routes, {
      route: (route) => isAppPageRouteRenderedDynamically(route, null),
      intercept: (intercept, layoutPaths, slotDefaultPaths) =>
        isAppInterceptRenderedDynamically(intercept, layoutPaths, null, slotDefaultPaths),
    });
    const interceptsOf = (pattern: string) =>
      prefetchRoutes
        .find((route) => route.patternParts.join("/") === pattern)
        ?.intercepts?.map((intercept) => [
          intercept.sourcePatternParts.join("/"),
          intercept.rendersDynamically,
        ]);
    // A slot interception, @modal/(.)shot/[id], and a sibling one, (.)clip.
    // Without their @info pages, both would render statically.
    expect(interceptsOf("studio/shot/:id")).toEqual([["studio", true]]);
    expect(interceptsOf("reel/clip")).toEqual([["reel", true]]);
    // The intercepted route's own render stays static.
    expect(
      prefetchRoutes.find((route) => route.patternParts.join("/") === "reel/clip")
        ?.rendersDynamically,
    ).toBeUndefined();
  });
});
