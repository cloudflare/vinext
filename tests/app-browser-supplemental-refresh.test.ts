import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createInterceptionSourceRefreshMerge,
  createSupplementalRefreshCoordinator,
  mergeInterceptionSourceRefresh,
  mergeRefreshedParallelSlot,
  requireCompleteSupplementalRefresh,
  resolvePersistedRefreshInterceptions,
  resolvePersistedSourcePageRefreshes,
  resolveServerActionSupplementalRefresh,
  resolveHistoryKeptSlots,
  resolveHistoryTraversalSlotPaths,
  resolveKeptSlots,
  resolveSupplementalRefreshes,
  SupplementalRefreshError,
  supplyRetainedElements,
  takesSupplementalRefreshes,
  withShownUrlSlotBindings,
} from "../packages/vinext/src/server/app-browser-supplemental-refresh.js";
import {
  APP_ROUTE_HEAD_ID_PREFIX,
  AppElementsWire,
  bindAppElementsSlotRefreshPathAndSearch,
  type AppElements,
  type AppElementsSlotBinding,
} from "../packages/vinext/src/server/app-elements.js";
import { holdsInterceptionSourceTree } from "../packages/vinext/src/server/app-retained-elements.js";
import {
  createAppOwnedHistoryState,
  createExternalHistoryStatePreservingMetadata,
  createHistoryStateWithNavigationMetadata,
  readHistoryStateActiveSlotPaths,
  resolveActiveSlotPaths,
  type ActiveSlotPath,
} from "../packages/vinext/src/server/app-history-state.js";

import { createNestedBfcacheSlotSegmentId } from "../packages/vinext/src/server/bfcache-identity.js";
import { createClientNavigationRenderSnapshot } from "../packages/vinext/src/shims/navigation.js";
import type {
  BrowserRouteManifest,
  BrowserRouteManifestInterception,
} from "../packages/vinext/src/routing/browser-route-manifest.js";

// The slots a history entry names, one per URL.
function historySlotPaths(...paths: string[]): ActiveSlotPath[] {
  return paths.map((pathAndSearch, index) => ({
    intercepted: false,
    pathAndSearch,
    slotId: `slot:s${index}:/`,
  }));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("parallel route supplemental refreshes", () => {
  // Ported from Next.js:
  // test/e2e/app-dir/parallel-routes-revalidation/parallel-routes-revalidation.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-routes-revalidation/parallel-routes-revalidation.test.ts
  it("retains the source query while refreshing an intercepted URL", () => {
    expect(
      resolvePersistedSourcePageRefreshes({
        basePath: "",
        refreshUrl: new URL("https://example.com/refreshing/login?modal=new"),
        state: {
          previousNextUrl: "/refreshing?random=old",
          slotBindings: [],
        },
      }),
    ).toEqual(["/refreshing?random=old"]);
  });

  // An intercept opened from an unmatched URL's not-found page names
  // /_not-found as its source, and renders the intercepting route whole: it
  // keeps no page of that source to fetch.
  it("fetches no source page for an intercept opened from a not-found page", () => {
    for (const basePath of ["", "/docs"]) {
      expect(
        resolvePersistedSourcePageRefreshes({
          basePath,
          refreshUrl: new URL(`https://example.com${basePath}/photos/1`),
          state: { previousNextUrl: `${basePath}/_not-found`, slotBindings: [] },
        }),
      ).toEqual([]);
    }
    expect(
      resolvePersistedSourcePageRefreshes({
        basePath: "/docs",
        refreshUrl: new URL("https://example.com/docs/photos/1"),
        state: { previousNextUrl: "/docs/feed", slotBindings: [] },
      }),
    ).toEqual(["/docs/feed"]);
  });

  // The whole intercepting route renders for a source that shares none of its
  // tree. A refresh of its entry asks for that source's page too, as for an
  // intercepted entry, but none of it merges into the whole route, whose
  // pathname-keyed entries the source page would otherwise overwrite.
  it("merges nothing into a payload of the whole intercepting route", async () => {
    const primary: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: "/club/static",
        layoutIds: ["layout:/", "layout:/club/[slug]"],
        rootLayoutTreePath: "/",
        routeId: "route:/club/static/pics/1",
        slotBindings: [
          {
            activeRouteId: "route:/club/static/pics/1",
            ownerLayoutId: "layout:/club/[slug]",
            slotId: "slot:modal:/club/[slug]",
            state: "active",
          },
        ],
        wholeInterceptionSource: "/club/static",
      }),
      "page:/club/static/pics/1": "club default",
      "route:/club/static/pics/1": "club layout",
      "slot:modal:/club/[slug]": "pic modal",
    };
    const sourcePage: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: ["layout:/"],
        rootLayoutTreePath: "/",
        routeId: "route:/club/static",
        slotBindings: [
          {
            activeRouteId: "route:/club/static",
            ownerLayoutId: "layout:/",
            refreshPathAndSearch: "/club/static",
            slotId: "slot:children:/",
            state: "active",
          },
        ],
      }),
      "page:/club/static": "static club",
      "route:/club/static": "static route",
      "slot:children:/": "static tree",
    };

    expect(mergeRefreshedParallelSlot(primary, sourcePage)).toBe(primary);
    // A mark naming a source other than the payload's context counts for nothing.
    expect(
      AppElementsWire.readMetadata({
        ...primary,
        [AppElementsWire.keys.wholeInterceptionSource]: "/club/other",
      }).wholeInterceptionSource,
    ).toBeNull();

    // A refresh of a state showing it fetches no source page, while an
    // ordinary intercept's state still fetches its own.
    const refreshUrl = new URL("https://example.com/club/static/pics/1");
    const refreshState = { previousNextUrl: "/club/static", slotBindings: [] };
    expect(
      resolvePersistedSourcePageRefreshes({
        basePath: "",
        refreshUrl,
        state: { ...refreshState, elements: primary },
      }),
    ).toEqual([]);
    expect(
      resolvePersistedSourcePageRefreshes({
        basePath: "",
        refreshUrl,
        state: {
          ...refreshState,
          elements: { ...primary, [AppElementsWire.keys.wholeInterceptionSource]: "/club/other" },
        },
      }),
    ).toEqual(["/club/static"]);

    // A traversal learns it from the payload: a source page it fetched can
    // neither fail it nor merge into it.
    let sourceSignal: AbortSignal | undefined;
    const sourceRefresh = (signal: AbortSignal) => {
      sourceSignal = signal;
      return new Promise<AppElements>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    await expect(
      resolveSupplementalRefreshes({
        merge: mergeRefreshedParallelSlot,
        mergesInto: takesSupplementalRefreshes,
        primary: Promise.resolve(primary),
        signal: new AbortController().signal,
        supplemental: [sourceRefresh],
      }),
    ).resolves.toEqual({ degraded: false, value: primary });
    expect(sourceSignal?.aborted).toBe(true);
    await expect(
      resolveSupplementalRefreshes({
        merge: mergeRefreshedParallelSlot,
        mergesInto: takesSupplementalRefreshes,
        primary: Promise.resolve(primary),
        signal: new AbortController().signal,
        supplemental: [() => Promise.reject(new Error("source refresh failed"))],
      }),
    ).resolves.toEqual({ degraded: false, value: primary });
  });

  // A slot of a layout the whole intercepting route shares with the client's
  // tree, with only a default there, is left for the client to keep. A
  // refresh fetches it from the URL it was rendered at, as Next.js refetches
  // a reused segment, and merges that slot alone: none of the source's own
  // tree goes into the whole route.
  it("takes only the slots the whole intercepting route left for the client", async () => {
    const sidebarSegmentId = createNestedBfcacheSlotSegmentId("slot:sidebar:/", 1);
    const primary: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: { [sidebarSegmentId]: "sidebar default" },
        interceptionContext: "/club/static",
        layoutIds: ["layout:/", "layout:/club/[slug]"],
        rootLayoutTreePath: "/",
        routeId: "route:/club/static/pics/1",
        slotBindings: [
          {
            activeRouteId: "route:/club/static/pics/1",
            ownerLayoutId: "layout:/club/[slug]",
            slotId: "slot:modal:/club/[slug]",
            state: "active",
          },
          { ownerLayoutId: "layout:/", slotId: "slot:sidebar:/", state: "default" },
        ],
        wholeInterceptionSource: "/club/static",
      }),
      [sidebarSegmentId]: "sidebar default segment",
      "page:/club/static/pics/1": "club default",
      "slot:children:/": "club layout",
      "slot:modal:/club/[slug]": "pic modal",
    };
    const renderOf = (pathname: string, sidebar: string): AppElements =>
      bindAppElementsSlotRefreshPathAndSearch(
        {
          ...AppElementsWire.createMetadataEntries({
            bfcacheSegmentIdentities: { [sidebarSegmentId]: `${sidebar} identity` },
            interceptionContext: null,
            layoutIds: ["layout:/"],
            rootLayoutTreePath: "/",
            routeId: `route:${pathname}`,
            slotBindings: [
              {
                activeRouteId: `route:${pathname}`,
                ownerLayoutId: "layout:/",
                slotId: "slot:children:/",
                state: "active",
              },
              {
                activeRouteId: `route:${pathname}`,
                ownerLayoutId: "layout:/",
                slotId: "slot:sidebar:/",
                state: "active",
              },
            ],
          }),
          [sidebarSegmentId]: `${sidebar} segment`,
          [`page:${pathname}`]: "source's page",
          "slot:children:/": "source tree",
          "slot:sidebar:/": sidebar,
        },
        pathname,
      );
    const staticRender = renderOf("/club/static", "sidebar static");
    const alphaRender = renderOf("/club/alpha", "sidebar alpha");
    const keptSlots = new Map([
      ["slot:children:/", { intercepted: false, pathAndSearch: "/club/static/pics/1" }],
      ["slot:sidebar:/", { intercepted: false, pathAndSearch: "/club/static" }],
    ]);

    const merged = mergeRefreshedParallelSlot(primary, staticRender, keptSlots);
    expect(merged["slot:sidebar:/"]).toBe("sidebar static");
    expect(merged[sidebarSegmentId]).toBe("sidebar static segment");
    expect(merged["slot:children:/"]).toBe("club layout");
    expect(merged["page:/club/static/pics/1"]).toBe("club default");
    expect(merged["slot:modal:/club/[slug]"]).toBe("pic modal");
    expect(Object.hasOwn(merged, "page:/club/static")).toBe(false);
    const metadata = AppElementsWire.readMetadata(merged);
    expect(metadata.wholeInterceptionSource).toBe("/club/static");
    expect(metadata.bfcacheSegmentIdentities[sidebarSegmentId]).toBe("sidebar static identity");
    expect(metadata.slotBindings.find((binding) => binding.slotId === "slot:sidebar:/")).toEqual(
      expect.objectContaining({ refreshPathAndSearch: "/club/static", state: "active" }),
    );
    expect(
      metadata.slotBindings.find((binding) => binding.slotId === "slot:children:/"),
    ).toBeUndefined();

    // Another URL's render of the same slot, for other params, never fills it,
    // whichever render merges first.
    expect(mergeRefreshedParallelSlot(primary, alphaRender, keptSlots)).toBe(primary);
    for (const renders of [
      [alphaRender, staticRender],
      [staticRender, alphaRender],
    ]) {
      const result = renders.reduce(
        (current, render) => mergeRefreshedParallelSlot(current, render, keptSlots),
        primary,
      );
      expect(result["slot:sidebar:/"]).toBe("sidebar static");
    }
    // A render that leaves the slot out too supplies nothing.
    const { ["slot:sidebar:/"]: _omitted, ...withoutSidebar } = staticRender;
    expect(mergeRefreshedParallelSlot(primary, withoutSidebar, keptSlots)).toBe(primary);
    // An intercepted render supplies only the slot it intercepts.
    const interceptedRender: AppElements = {
      ...staticRender,
      ...AppElementsWire.createMetadataEntries({
        interception: {
          slotId: "slot:modal:/",
          sourceMatchedUrl: "/club/static",
          sourceRouteId: "route:/club/static",
          targetMatchedUrl: "/club/static/pics/2",
          targetRouteId: "route:/club/static/pics/2",
        },
        interceptionContext: "/club/static",
        layoutIds: ["layout:/"],
        rootLayoutTreePath: "/",
        routeId: "route:/club/static/pics/2",
        slotBindings: AppElementsWire.readMetadata(staticRender).slotBindings,
      }),
    };
    expect(mergeRefreshedParallelSlot(primary, interceptedRender, keptSlots)).toBe(primary);

    // The fan-out's render of the source's URL goes in through the source merge.
    const sourceMerge = createInterceptionSourceRefreshMerge({
      keptSlots,
      previousNextUrl: "/club/static",
      refreshUrl: new URL("https://example.com/club/static/pics/1"),
    });
    expect(takesSupplementalRefreshes(primary)).toBe(true);
    expect(sourceMerge.takes("/club/static", primary)).toBe(true);
    await expect(
      resolveSupplementalRefreshes({
        merge: sourceMerge.merge,
        mergesInto: takesSupplementalRefreshes,
        primary: Promise.resolve(primary),
        signal: new AbortController().signal,
        supplemental: [
          async () => alphaRender,
          async () => sourceMerge.track("/club/static", staticRender),
        ],
      }).then((result) => result.value["slot:sidebar:/"]),
    ).resolves.toBe("sidebar static");
    // A failed render degrades the refresh, as for any payload that takes one.
    await expect(
      resolveSupplementalRefreshes({
        merge: sourceMerge.merge,
        mergesInto: takesSupplementalRefreshes,
        primary: Promise.resolve(primary),
        signal: new AbortController().signal,
        supplemental: [() => Promise.reject(new Error("source refresh failed"))],
      }),
    ).resolves.toEqual(expect.objectContaining({ degraded: true, value: primary }));

    // Only a render that can fill a left slot is waited for: another URL's
    // or an intercept's request is cancelled, so it can't fail the refresh.
    expect(sourceMerge.takes("/club/alpha", primary)).toBe(false);
    const signals: AbortSignal[] = [];
    const failing = (signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<AppElements>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    const primaryPromise = Promise.resolve(primary);
    const gated = await resolveSupplementalRefreshes({
      merge: sourceMerge.merge,
      mergesInto: takesSupplementalRefreshes,
      primary: primaryPromise,
      signal: new AbortController().signal,
      supplemental: [
        sourceMerge.load("/club/alpha", primaryPromise, failing),
        sourceMerge.loadIntercepted(
          { slotId: "slot:sidebar:/", targetPathname: "/club/static/pics/2" },
          primaryPromise,
          failing,
        ),
        sourceMerge.load("/club/static", primaryPromise, async () => staticRender),
      ],
    });
    expect(gated.degraded).toBe(false);
    expect(gated.value["slot:sidebar:/"]).toBe("sidebar static");
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);

    // A left slot showing an intercept is filled from that intercept's render,
    // fetched from the URL it was intercepted at.
    const panelPrimary: AppElements = {
      ...primary,
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: "/club/static",
        layoutIds: ["layout:/", "layout:/club/[slug]"],
        rootLayoutTreePath: "/",
        routeId: "route:/club/static/pics/1",
        slotBindings: [
          ...AppElementsWire.readMetadata(primary).slotBindings,
          { ownerLayoutId: "layout:/", slotId: "slot:panel:/", state: "default" },
        ],
        wholeInterceptionSource: "/club/static",
      }),
    };
    const panelKept = resolveKeptSlots([
      {
        activeRouteId: AppElementsWire.encodeRouteId("/club/photos/3", "/club"),
        interceptionId: "interception:slot:panel:/->/club/photos/:id",
        interceptionSourceMatchedUrl: "/club",
        ownerLayoutId: "layout:/",
        refreshPathAndSearch: "/club/photos/3",
        slotId: "slot:panel:/",
        state: "active",
      },
    ]);
    expect(panelKept.get("slot:panel:/")).toEqual({
      intercepted: true,
      pathAndSearch: "/club/photos/3",
    });
    const panelRender = bindAppElementsSlotRefreshPathAndSearch(
      {
        ...AppElementsWire.createMetadataEntries({
          interception: {
            slotId: "slot:panel:/",
            sourceMatchedUrl: "/club",
            sourceRouteId: "route:/club",
            targetMatchedUrl: "/club/photos/3",
            targetRouteId: "route:/club/photos/3",
          },
          interceptionContext: "/club",
          layoutIds: ["layout:/"],
          rootLayoutTreePath: "/",
          routeId: "route:/club/photos/3",
          slotBindings: [
            {
              activeRouteId: "route:/club/photos/3",
              ownerLayoutId: "layout:/",
              slotId: "slot:panel:/",
              state: "active",
            },
          ],
        }),
        "slot:panel:/": "photo panel",
      },
      "/club/photos/3",
    );
    const panelMerge = createInterceptionSourceRefreshMerge({
      keptSlots: panelKept,
      previousNextUrl: "/club/static",
      refreshUrl: new URL("https://example.com/club/static/pics/1"),
    });
    const panelPromise = Promise.resolve(panelPrimary);
    await expect(
      resolveSupplementalRefreshes({
        merge: panelMerge.merge,
        mergesInto: takesSupplementalRefreshes,
        primary: panelPromise,
        signal: new AbortController().signal,
        supplemental: [
          panelMerge.loadIntercepted(
            { slotId: "slot:panel:/", targetPathname: "/club/photos/3" },
            panelPromise,
            async () => panelRender,
          ),
          // Another slot's intercept at the same URL fills nothing, so it is
          // cancelled before it can fail the refresh.
          panelMerge.loadIntercepted(
            { slotId: "slot:drawer:/", targetPathname: "/club/photos/3" },
            panelPromise,
            failing,
          ),
        ],
      }).then((result) => result.value["slot:panel:/"]),
    ).resolves.toBe("photo panel");

    // A slot that showed a page from the URL another slot's intercept was
    // intercepted at takes that page's render, and each takes only its own,
    // whichever merges first.
    const sharedPrimary: AppElements = {
      ...panelPrimary,
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: "/club/static",
        layoutIds: ["layout:/", "layout:/club/[slug]"],
        rootLayoutTreePath: "/",
        routeId: "route:/club/static/pics/1",
        slotBindings: [
          ...AppElementsWire.readMetadata(panelPrimary).slotBindings,
          { ownerLayoutId: "layout:/", slotId: "slot:drawer:/", state: "default" },
        ],
        wholeInterceptionSource: "/club/static",
      }),
    };
    const sharedKept = new Map([
      ...panelKept,
      ["slot:drawer:/", { intercepted: false, pathAndSearch: "/club/photos/3" }],
      // A plain payload below takes the sidebar from the URL it was kept from.
      ["slot:sidebar:/", { intercepted: false, pathAndSearch: "/club/beta" }],
    ]);
    const pageRenderOf = (slotId: string, content: string): AppElements =>
      bindAppElementsSlotRefreshPathAndSearch(
        {
          ...AppElementsWire.createMetadataEntries({
            interceptionContext: null,
            layoutIds: ["layout:/"],
            rootLayoutTreePath: "/",
            routeId: "route:/club/photos/3",
            slotBindings: [
              {
                activeRouteId: "route:/club/photos/3",
                ownerLayoutId: "layout:/",
                slotId,
                state: "active",
              },
            ],
          }),
          [slotId]: content,
        },
        "/club/photos/3",
      );
    const drawerRender: AppElements = {
      ...pageRenderOf("slot:drawer:/", "photo drawer"),
      ...pageRenderOf("slot:panel:/", "photo page in panel"),
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: ["layout:/"],
        rootLayoutTreePath: "/",
        routeId: "route:/club/photos/3",
        slotBindings: [
          ...AppElementsWire.readMetadata(pageRenderOf("slot:drawer:/", "")).slotBindings,
          ...AppElementsWire.readMetadata(pageRenderOf("slot:panel:/", "")).slotBindings,
        ],
      }),
    };
    const interceptedDrawerRender: AppElements = {
      ...panelRender,
      "slot:drawer:/": "intercept's drawer",
      ...AppElementsWire.createMetadataEntries({
        ...AppElementsWire.readMetadata(panelRender),
        slotBindings: [
          ...AppElementsWire.readMetadata(panelRender).slotBindings,
          ...AppElementsWire.readMetadata(pageRenderOf("slot:drawer:/", "")).slotBindings,
        ],
      }),
    };
    const sharedMerge = createInterceptionSourceRefreshMerge({
      keptSlots: sharedKept,
      previousNextUrl: "/club/static",
      refreshUrl: new URL("https://example.com/club/static/pics/1"),
    });
    const sharedPromise = Promise.resolve(sharedPrimary);
    for (const order of [
      ["intercept", "page"],
      ["page", "intercept"],
    ]) {
      const loads = {
        intercept: sharedMerge.loadIntercepted(
          { slotId: "slot:panel:/", targetPathname: "/club/photos/3" },
          sharedPromise,
          async () => interceptedDrawerRender,
        ),
        page: sharedMerge.loadLeftSlots("/club/photos/3", sharedPromise, async () => drawerRender),
      };
      const shared = await resolveSupplementalRefreshes({
        merge: sharedMerge.merge,
        mergesInto: takesSupplementalRefreshes,
        primary: sharedPromise,
        signal: new AbortController().signal,
        supplemental: order.map((name) => loads[name as keyof typeof loads]),
      });
      expect(shared.degraded).toBe(false);
      expect(shared.value["slot:panel:/"]).toBe("photo panel");
      expect(shared.value["slot:drawer:/"]).toBe("photo drawer");
    }
    // Any other payload takes the intercept's render alone, so it never
    // requests that page.
    const pageFetch = vi.fn(async () => drawerRender);
    await expect(
      sharedMerge.loadLeftSlots(
        "/club/photos/3",
        Promise.resolve(staticRender),
        pageFetch,
      )(new AbortController().signal),
    ).resolves.toBe(staticRender);
    expect(pageFetch).not.toHaveBeenCalled();
    // ...and merges nothing from that load, whatever else merged before it.
    const plainPromise = Promise.resolve(alphaRender);
    const plainRefresh = (withLeftSlots: boolean) =>
      resolveSupplementalRefreshes({
        merge: sharedMerge.merge,
        mergesInto: takesSupplementalRefreshes,
        primary: plainPromise,
        signal: new AbortController().signal,
        supplemental: [
          sharedMerge.load("/club/beta", plainPromise, async () =>
            renderOf("/club/beta", "sidebar beta"),
          ),
          ...(withLeftSlots
            ? [sharedMerge.loadLeftSlots("/club/photos/3", plainPromise, pageFetch)]
            : []),
        ],
      }).then((result) => result.value);
    const withoutLeftSlots = await plainRefresh(false);
    expect(withoutLeftSlots).not.toBe(alphaRender);
    expect(await plainRefresh(true)).toEqual(withoutLeftSlots);
    expect(pageFetch).not.toHaveBeenCalled();

    // A traversal starts from another entry, which names no URL a slot was
    // kept from: only the render of the source fills a left slot.
    const traversalMerge = createInterceptionSourceRefreshMerge({
      keptSlots: null,
      previousNextUrl: "/club/static",
      refreshUrl: new URL("https://example.com/club/static/pics/1"),
    });
    expect(traversalMerge.takes("/club/alpha", primary)).toBe(false);
    expect(traversalMerge.takes("/club/static", primary)).toBe(true);
    expect(traversalMerge.merge(primary, traversalMerge.track("/club/alpha", alphaRender))).toBe(
      primary,
    );
    expect(
      traversalMerge.merge(primary, traversalMerge.track("/club/static", staticRender))[
        "slot:sidebar:/"
      ],
    ).toBe("sidebar static");

    // A base path is left out of the URL a slot was kept from.
    const basePathMerge = createInterceptionSourceRefreshMerge({
      basePath: "/docs",
      keptSlots,
      previousNextUrl: "/docs/club/static",
      refreshUrl: new URL("https://example.com/docs/club/static/pics/1"),
    });
    expect(basePathMerge.takes("/docs/club/static", primary)).toBe(true);
    expect(basePathMerge.takes("/docs/club/alpha", primary)).toBe(false);

    // Once it holds the slot, the whole route takes nothing more.
    expect(takesSupplementalRefreshes(merged)).toBe(false);
    expect(sourceMerge.takes("/club/static", merged)).toBe(false);
  });

  it("recovers the active children route when multiple parallel slots are active", () => {
    expect(
      resolvePersistedSourcePageRefreshes({
        basePath: "/docs",
        refreshUrl: new URL("https://example.com/docs/nested-revalidate/modal?view=current"),
        state: {
          previousNextUrl: "/docs/nested-revalidate/drawer",
          slotBindings: [
            {
              // The current page's own slot, at the URL a commit records.
              activeRouteId: "route:/nested-revalidate/modal",
              ownerLayoutId: "layout:/",
              refreshPathAndSearch: "/nested-revalidate/modal?view=current",
              slotId: "slot:children:/",
              state: "active",
            },
            {
              activeRouteId: "route:/nested-revalidate",
              ownerLayoutId: "layout:/nested-revalidate",
              slotId: "slot:children:/nested-revalidate",
              state: "active",
            },
            {
              activeRouteId: "route:/nested-revalidate/drawer",
              ownerLayoutId: "layout:/nested-revalidate",
              slotId: "slot:drawer:/nested-revalidate",
              state: "active",
            },
          ],
        },
      }),
    ).toEqual(["/docs/nested-revalidate/drawer", "/docs/nested-revalidate"]);
  });

  it("keeps a route segment that repeats the basePath when adding it back", () => {
    expect(
      resolvePersistedSourcePageRefreshes({
        activeSlotPaths: historySlotPaths("/docs/guide"),
        basePath: "/docs",
        refreshUrl: new URL("https://example.com/docs/docs/guide/modal"),
        state: {
          previousNextUrl: null,
          slotBindings: [],
        },
      }),
    ).toEqual(["/docs/docs/guide"]);
  });

  it("keeps a route segment that repeats the basePath in a persisted interception target", () => {
    const interception: BrowserRouteManifestInterception = {
      id: "interception:slot:modal:/docs/feed->/docs/guide",
      ownerLayoutId: "layout:/",
      slotId: "slot:modal:/",
      sourcePatternParts: ["docs", "feed"],
      targetPatternParts: ["docs", "guide"],
      targetRouteId: "route:/docs/guide",
    };
    const routeManifest: BrowserRouteManifest = {
      graphVersion: "test",
      segmentGraph: {
        interceptions: new Map([[interception.id, interception]]),
        interceptionsBySlotId: new Map(),
        layouts: new Map(),
        rootBoundaries: new Map(),
        routes: new Map(),
        slotBindings: new Map(),
      },
    };

    expect(
      resolvePersistedRefreshInterceptions({
        basePath: "/docs",
        refreshUrl: new URL("https://example.com/docs/docs/feed?tab=new"),
        requestInterceptionContext: null,
        routeManifest,
        state: {
          interception: null,
          slotBindings: [
            {
              activeRouteId: "route:/docs/guide",
              interceptionId: interception.id,
              interceptionSourceMatchedUrl: "/docs/feed",
              ownerLayoutId: "layout:/",
              slotId: "slot:modal:/",
              state: "active",
            },
          ],
        },
      }),
    ).toEqual([
      {
        interception,
        interceptionContext: "/docs/feed",
        slotId: "slot:modal:/",
        targetPathname: "/docs/docs/guide",
      },
    ]);
  });

  // A caller drops a source-page refresh that names an interception target,
  // so both resolvers must name a retained modal by the same URL: the one it
  // was intercepted at, search included, never its decoded route path nor the
  // current URL's search. Next.js refetches a reused segment at the canonical
  // URL of the route it came from:
  // packages/next/src/client/components/render-tree.ts
  // (reuseActiveSegmentInDefaultSlot, accumulateRefreshUrl).
  it("refreshes a retained intercepted slot at the URL it was intercepted at", () => {
    const interception: BrowserRouteManifestInterception = {
      id: "interception:slot:modal:/feed->/p/[slug]",
      ownerLayoutId: "layout:/",
      slotId: "slot:modal:/",
      sourcePatternParts: ["feed"],
      targetPatternParts: ["p", ":slug"],
      targetRouteId: "route:/p/:slug",
    };
    const routeManifest: BrowserRouteManifest = {
      graphVersion: "test",
      segmentGraph: {
        interceptions: new Map([[interception.id, interception]]),
        interceptionsBySlotId: new Map(),
        layouts: new Map(),
        rootBoundaries: new Map(),
        routes: new Map(),
        slotBindings: new Map(),
      },
    };
    const slotBindings = [
      {
        activeRouteId: "route:/about",
        ownerLayoutId: "layout:/",
        refreshPathAndSearch: "/about?tab=new",
        slotId: "slot:children:/",
        state: "active" as const,
      },
      {
        // A slug requested as %25C3%25A9: its route id is decoded once.
        activeRouteId: "route:/p/%C3%A9",
        interceptionId: interception.id,
        interceptionSourceMatchedUrl: "/feed",
        ownerLayoutId: "layout:/",
        refreshPathAndSearch: "/p/%25C3%25A9?from=feed",
        slotId: "slot:modal:/",
        state: "active" as const,
      },
    ];
    const refreshUrl = new URL("https://example.com/docs/about?tab=new");

    expect(
      resolvePersistedRefreshInterceptions({
        basePath: "/docs",
        refreshUrl,
        requestInterceptionContext: null,
        routeManifest,
        state: { interception: null, slotBindings },
      }),
    ).toEqual([
      {
        interception,
        interceptionContext: "/feed",
        slotId: "slot:modal:/",
        targetPathname: "/docs/p/%25C3%25A9?from=feed",
      },
    ]);
    expect(
      resolvePersistedSourcePageRefreshes({
        basePath: "/docs",
        refreshUrl,
        state: { previousNextUrl: null, slotBindings },
      }),
    ).toEqual(["/docs/p/%25C3%25A9?from=feed"]);
  });

  it("uses the traversed-to history entry instead of routes from the page being left", () => {
    expect(
      resolvePersistedSourcePageRefreshes({
        activeSlotPaths: historySlotPaths("/detail-page"),
        basePath: "",
        refreshUrl: new URL("https://example.com/detail-page"),
        state: {
          previousNextUrl: null,
          // These bindings belong to the intercepted page being left. A
          // cache-miss traversal must use the target history entry's paths,
          // never this navigation-initiation tree.
          slotBindings: [
            {
              activeRouteId: "route:/refreshing",
              ownerLayoutId: "layout:/",
              slotId: "slot:children:/",
              state: "active",
            },
            {
              activeRouteId: "route:/refreshing/login",
              ownerLayoutId: "layout:/",
              slotId: "slot:modal:/",
              state: "active",
            },
          ],
        },
      }),
    ).toEqual([]);
  });

  it("does not refresh a retained descendant after navigating back to its ancestor", () => {
    expect(
      resolvePersistedSourcePageRefreshes({
        basePath: "",
        refreshUrl: new URL("https://example.com/client-cache"),
        state: {
          previousNextUrl: null,
          slotBindings: [
            {
              activeRouteId: "route:/client-cache",
              ownerLayoutId: "layout:/client-cache",
              slotId: "slot:breadcrumbs:/client-cache",
              state: "active",
            },
            {
              activeRouteId: "route:/client-cache/2",
              ownerLayoutId: "layout:/client-cache",
              slotId: "slot:children:/client-cache",
              state: "active",
            },
          ],
        },
      }),
    ).toEqual([]);
  });

  it.each([
    {
      name: "a trailing-slash route",
      activeSlotPaths: historySlotPaths("/foo/bar"),
      basePath: "",
      refreshUrl: "https://example.com/foo/",
    },
    {
      name: "a trailing-slash route under basePath",
      activeSlotPaths: historySlotPaths("/foo/bar"),
      basePath: "/docs",
      refreshUrl: "https://example.com/docs/foo/",
    },
    {
      name: "an encoded Unicode route",
      activeSlotPaths: historySlotPaths("/café/bar"),
      basePath: "",
      refreshUrl: "https://example.com/caf%C3%A9",
    },
  ])("does not refresh a retained descendant of $name", (testCase) => {
    expect(
      resolvePersistedSourcePageRefreshes({
        activeSlotPaths: testCase.activeSlotPaths,
        basePath: testCase.basePath,
        refreshUrl: new URL(testCase.refreshUrl),
        state: {
          previousNextUrl: null,
          slotBindings: [],
        },
      }),
    ).toEqual([]);
  });

  // A slot records the browser URL of the navigation that rendered it. Next.js
  // refetches a reused segment at that URL, and none whose URL is the current
  // one: packages/next/src/client/components/router-reducer/ppr-navigations.ts
  // (reuseActiveSegmentInDefaultSlot, accumulateRefreshUrl).
  it.each([
    { pathname: "/p/shoe", routeId: "route:/v1/p/shoe" },
    { pathname: "/p/caf%C3%A9", routeId: "route:/v1/p/café" },
    { pathname: "/p/%25C3%25A9", routeId: "route:/v1/p/%C3%A9" },
  ])(
    "does not refresh the slots of the page that middleware rewrote from $pathname",
    ({ pathname, routeId }) => {
      expect(
        resolvePersistedSourcePageRefreshes({
          basePath: "/docs",
          refreshUrl: new URL(`https://example.com/docs${pathname}`),
          state: {
            previousNextUrl: null,
            slotBindings: [
              {
                activeRouteId: routeId,
                ownerLayoutId: "layout:/",
                refreshPathAndSearch: pathname,
                slotId: "slot:children:/",
                state: "active",
              },
              {
                // A named slot's id holds the matched path as it came.
                activeRouteId: `route:/v1${pathname}`,
                ownerLayoutId: "layout:/",
                refreshPathAndSearch: pathname,
                slotId: "slot:info:/",
                state: "active",
              },
            ],
          },
        }),
      ).toEqual([]);
    },
  );

  it("refreshes a retained slot at the URL of the page that rendered it", () => {
    expect(
      resolvePersistedSourcePageRefreshes({
        basePath: "/docs",
        refreshUrl: new URL("https://example.com/docs/blog/new?tab=1"),
        state: {
          previousNextUrl: null,
          slotBindings: [
            {
              activeRouteId: "route:/blog/new",
              ownerLayoutId: "layout:/",
              refreshPathAndSearch: "/blog/new?tab=1",
              slotId: "slot:children:/",
              state: "active",
            },
            {
              // /blog/%6Eew rendered the dynamic sibling of /blog/new. Its
              // route path names the static page, its URL the dynamic one.
              activeRouteId: "route:/blog/%6Eew",
              ownerLayoutId: "layout:/",
              refreshPathAndSearch: "/blog/%6Eew?tab=0",
              slotId: "slot:info:/",
              state: "active",
            },
            {
              // A literal percent sign stays as the URL spelled it.
              activeRouteId: "route:/v1/p/%25C3%25A9",
              ownerLayoutId: "layout:/",
              refreshPathAndSearch: "/p/%25C3%25A9",
              slotId: "slot:aside:/",
              state: "active",
            },
            {
              // The visible URL, so middleware rewrites it again, never the
              // rewritten path.
              activeRouteId: "route:/v1/feed",
              ownerLayoutId: "layout:/",
              refreshPathAndSearch: "/feed",
              slotId: "slot:feed:/",
              state: "active",
            },
          ],
        },
      }),
    ).toEqual(["/docs/blog/%6Eew?tab=0", "/docs/p/%25C3%25A9", "/docs/feed"]);
  });

  // Ported from Next.js: test/e2e/app-dir/parallel-routes-revalidation-test-utils.ts
  // ("refreshes a retained slot using its original URL after multiple navigations")
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-routes-revalidation-test-utils.ts
  // A slot kept across two navigations keeps the URL of the first route that
  // rendered it, search included, and a refresh refetches it from there.
  it("refreshes a retained slot with the search it was rendered with", () => {
    const slotBindings = [
      {
        activeRouteId: "route:/retained-search/three",
        ownerLayoutId: "layout:/retained-search",
        refreshPathAndSearch: "/retained-search/three?value=third",
        slotId: "slot:children:/retained-search",
        state: "active" as const,
      },
      {
        activeRouteId: "route:/retained-search/one",
        ownerLayoutId: "layout:/retained-search",
        refreshPathAndSearch: "/retained-search/one?value=first",
        slotId: "slot:side:/retained-search",
        state: "active" as const,
      },
    ];
    const refreshUrl = new URL("https://example.com/docs/retained-search/three?value=third");

    expect(
      resolvePersistedSourcePageRefreshes({
        basePath: "/docs",
        refreshUrl,
        state: { previousNextUrl: null, slotBindings },
      }),
    ).toEqual(["/docs/retained-search/one?value=first"]);
    // A traversal reads the same URLs from its history entry.
    expect(
      resolvePersistedSourcePageRefreshes({
        activeSlotPaths: resolveActiveSlotPaths(slotBindings),
        basePath: "/docs",
        refreshUrl,
        state: { previousNextUrl: null, slotBindings: [] },
      }),
    ).toEqual(["/docs/retained-search/one?value=first"]);
    // A slot rendered at a URL without search is refetched without one.
    expect(
      resolvePersistedSourcePageRefreshes({
        activeSlotPaths: historySlotPaths("/retained-search/one"),
        basePath: "/docs",
        refreshUrl,
        state: { previousNextUrl: null, slotBindings: [] },
      }),
    ).toEqual(["/docs/retained-search/one"]);
    expect(resolveKeptSlots(slotBindings).get("slot:side:/retained-search")).toEqual({
      intercepted: false,
      pathAndSearch: "/retained-search/one?value=first",
    });
  });

  // The refresh of the retained slot's URL renders that URL's own page in
  // children too. Only the slot kept from that URL takes its render: children
  // stays the refreshed URL's, as Next.js fills only the segments it reused.
  const retainedSearchBindings: AppElementsSlotBinding[] = [
    {
      activeRouteId: "route:/retained-search/three",
      ownerLayoutId: "layout:/retained-search",
      refreshPathAndSearch: "/retained-search/three?value=third",
      slotId: "slot:children:/retained-search",
      state: "active",
    },
    {
      activeRouteId: "route:/retained-search/one",
      ownerLayoutId: "layout:/retained-search",
      refreshPathAndSearch: "/retained-search/one?value=first",
      slotId: "slot:side:/retained-search",
      state: "active",
    },
  ];

  // A cache-miss traversal starts from another entry, so it reads the slots
  // that entry kept, each with its URL, from the entry's history state.
  it.each([
    { name: "a refresh", keptSlots: resolveKeptSlots(retainedSearchBindings) },
    {
      name: "a traversal",
      keptSlots: resolveHistoryKeptSlots(
        readHistoryStateActiveSlotPaths(
          createHistoryStateWithNavigationMetadata(null, {
            activeSlotPaths: resolveActiveSlotPaths(retainedSearchBindings),
            previousNextUrl: null,
          }),
        ),
      ),
    },
  ])(
    "takes only the slots kept from the URL a retained render was fetched from on $name",
    ({ keptSlots }) => {
      expect(keptSlots).not.toBeNull();
      const primary: AppElements = {
        ...AppElementsWire.createMetadataEntries({
          interceptionContext: null,
          layoutIds: ["layout:/", "layout:/retained-search"],
          rootLayoutTreePath: "/",
          routeId: "route:/retained-search/three",
          slotBindings: [
            {
              activeRouteId: "route:/retained-search/three",
              ownerLayoutId: "layout:/retained-search",
              slotId: "slot:children:/retained-search",
              state: "active",
            },
            {
              ownerLayoutId: "layout:/retained-search",
              slotId: "slot:side:/retained-search",
              state: "default",
            },
          ],
        }),
        "slot:children:/retained-search": "three",
        "slot:side:/retained-search": "side default",
      };
      const renderOf = (pathAndSearch: string, value: string): AppElements =>
        bindAppElementsSlotRefreshPathAndSearch(
          {
            ...AppElementsWire.createMetadataEntries({
              interceptionContext: null,
              layoutIds: ["layout:/", "layout:/retained-search"],
              rootLayoutTreePath: "/",
              routeId: "route:/retained-search/one",
              slotBindings: [
                {
                  activeRouteId: "route:/retained-search/one",
                  ownerLayoutId: "layout:/retained-search",
                  slotId: "slot:children:/retained-search",
                  state: "active",
                },
                {
                  activeRouteId: "route:/retained-search/one",
                  ownerLayoutId: "layout:/retained-search",
                  slotId: "slot:side:/retained-search",
                  state: "active",
                },
              ],
            }),
            "slot:children:/retained-search": "one",
            "slot:side:/retained-search": value,
          },
          pathAndSearch,
        );
      const refresh = createInterceptionSourceRefreshMerge({
        basePath: "/docs",
        keptSlots,
        previousNextUrl: null,
        refreshUrl: new URL("https://example.com/docs/retained-search/three?value=third"),
      });

      const merged = refresh.merge(
        primary,
        refresh.track(
          "/docs/retained-search/one?value=first",
          renderOf("/retained-search/one?value=first", "first"),
        ),
      );
      expect(merged["slot:children:/retained-search"]).toBe("three");
      expect(merged["slot:side:/retained-search"]).toBe("first");
      expect(AppElementsWire.readMetadata(merged).slotBindings).toEqual([
        expect.objectContaining({
          slotId: "slot:children:/retained-search",
          activeRouteId: "route:/retained-search/three",
        }),
        expect.objectContaining({
          slotId: "slot:side:/retained-search",
          refreshPathAndSearch: "/retained-search/one?value=first",
          state: "active",
        }),
      ]);
      // A render of the same path with another search fills no slot.
      expect(
        refresh.merge(primary, renderOf("/retained-search/one?value=third", "third"))[
          "slot:side:/retained-search"
        ],
      ).toBe("side default");
    },
  );

  it("keeps the current page's entries when a retained slot's render is of the same route", () => {
    const routeHeadId = `${APP_ROUTE_HEAD_ID_PREFIX}route:/same`;
    const renderOf = (value: string, side: string): AppElements => ({
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: ["layout:/"],
        rootLayoutTreePath: "/",
        routeId: "route:/same",
        slotBindings: [
          {
            activeRouteId: "route:/same",
            ownerLayoutId: "layout:/",
            slotId: "slot:children:/",
            state: "active",
          },
          {
            activeRouteId: "route:/same",
            ownerLayoutId: "layout:/",
            slotId: "slot:side:/",
            state: "active",
          },
        ],
      }),
      "page:/same": `page ${value}`,
      "route:/same": `route ${value}`,
      [routeHeadId]: `head ${value}`,
      "slot:children:/": `children ${value}`,
      "slot:side:/": side,
    });
    // The current URL, /same?value=new, rendered the page; the side slot was
    // kept from /same?value=old.
    const current = renderOf("new", "side old");
    const currentBindings = AppElementsWire.readMetadata(current).slotBindings.map((binding) => ({
      ...binding,
      refreshPathAndSearch:
        binding.slotId === "slot:side:/" ? "/same?value=old" : "/same?value=new",
    }));
    const currentState: AppElements = {
      ...current,
      [AppElementsWire.keys.slotBindings]: currentBindings,
    };
    const retained = bindAppElementsSlotRefreshPathAndSearch(
      renderOf("old", "side old refreshed"),
      "/same?value=old",
    );

    const merged = mergeRefreshedParallelSlot(
      currentState,
      retained,
      resolveKeptSlots(currentBindings),
    );

    expect(merged["slot:side:/"]).toBe("side old refreshed");
    expect(merged["slot:children:/"]).toBe("children new");
    expect(merged["route:/same"]).toBe("route new");
    expect(merged["page:/same"]).toBe("page new");
    expect(merged[routeHeadId]).toBe("head new");
  });

  it("refreshes the page's slots at the URL of a shallow history write", () => {
    // The page was committed at /same?value=old, with the side slot kept from
    // /other?tab=a; history.pushState then moved the URL to /same?value=new.
    const slotBindings: AppElementsSlotBinding[] = [
      {
        activeRouteId: "route:/same",
        ownerLayoutId: "layout:/",
        refreshPathAndSearch: "/same?value=old",
        slotId: "slot:children:/",
        state: "active",
      },
      {
        activeRouteId: "route:/other",
        ownerLayoutId: "layout:/",
        refreshPathAndSearch: "/other?tab=a",
        slotId: "slot:side:/",
        state: "active",
      },
    ];
    const state = {
      elements: {},
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/same?value=old",
        {},
      ),
      previousNextUrl: null,
      slotBindings,
    };
    const refreshUrl = new URL("https://example.com/same?value=new");
    const shownState = withShownUrlSlotBindings(state, refreshUrl, "");

    expect(
      resolvePersistedSourcePageRefreshes({ basePath: "", refreshUrl, state: shownState }),
    ).toEqual(["/other?tab=a"]);
    expect(resolveKeptSlots(shownState.slotBindings)).toEqual(
      new Map([
        ["slot:children:/", { intercepted: false, pathAndSearch: "/same?value=new" }],
        ["slot:side:/", { intercepted: false, pathAndSearch: "/other?tab=a" }],
      ]),
    );
    // Without the write, the state is shown at the URL it was committed at.
    expect(withShownUrlSlotBindings(state, new URL("https://example.com/same?value=old"), "")).toBe(
      state,
    );
    // A basePath is not part of a binding's URL.
    expect(
      withShownUrlSlotBindings(state, new URL("https://example.com/docs/same?value=new"), "/docs")
        .slotBindings,
    ).toEqual(shownState.slotBindings);
  });

  it("refreshes a shallow history entry's slots at the URLs of the tree it copied", () => {
    // The page was committed at /same?value=old, with the side slot kept from
    // /other?tab=a; history.pushState then moved the URL to /same?value=new.
    // The entry it creates copies the slots with their URLs and the URL their
    // page was rendered at, as Next.js copies its router tree, refresh URLs
    // included, onto it. A cache-miss traversal back to it refetches the
    // retained slot at its own URL and the page's own slots at the entry's.
    const slotBindings: AppElementsSlotBinding[] = [
      {
        activeRouteId: "route:/same",
        ownerLayoutId: "layout:/",
        refreshPathAndSearch: "/same?value=old",
        slotId: "slot:children:/",
        state: "active",
      },
      {
        activeRouteId: "route:/other",
        ownerLayoutId: "layout:/",
        refreshPathAndSearch: "/other?tab=a",
        slotId: "slot:side:/",
        state: "active",
      },
    ];
    const committedEntryState = createHistoryStateWithNavigationMetadata(null, {
      activeSlotPaths: resolveActiveSlotPaths(slotBindings),
      previousNextUrl: null,
      traversalIndex: 0,
    });
    const shallowEntryState = createExternalHistoryStatePreservingMetadata(
      null,
      committedEntryState,
      "https://example.com/same?value=old",
    );
    const entryUrl = new URL("https://example.com/same?value=new");
    const traversalSlotPaths = (
      historyState: unknown,
      url: URL = entryUrl,
      requestedUrl: URL = url,
      basePath = "",
    ) => resolveHistoryTraversalSlotPaths({ basePath, entryUrl: url, historyState, requestedUrl });
    const keptAtEntryUrl = [
      { intercepted: false, pathAndSearch: "/same?value=new", slotId: "slot:children:/" },
      { intercepted: false, pathAndSearch: "/other?tab=a", slotId: "slot:side:/" },
    ];

    expect(traversalSlotPaths(shallowEntryState)).toEqual(keptAtEntryUrl);
    expect(
      resolvePersistedSourcePageRefreshes({
        activeSlotPaths: traversalSlotPaths(shallowEntryState) ?? [],
        basePath: "",
        refreshUrl: entryUrl,
        state: { previousNextUrl: null, slotBindings: [] },
      }),
    ).toEqual(["/other?tab=a"]);
    expect(resolveHistoryKeptSlots(traversalSlotPaths(shallowEntryState))).toEqual(
      new Map([
        ["slot:children:/", { intercepted: false, pathAndSearch: "/same?value=new" }],
        ["slot:side:/", { intercepted: false, pathAndSearch: "/other?tab=a" }],
      ]),
    );

    // A write on top of that entry copies the URL it recorded: the tree is
    // still the one rendered at /same?value=old.
    const chainedEntryState = createExternalHistoryStatePreservingMetadata(
      { own: true },
      shallowEntryState,
      entryUrl.href,
    );
    const chainedUrl = new URL("https://example.com/same?value=newer");
    expect(traversalSlotPaths(chainedEntryState, chainedUrl)).toEqual([
      { intercepted: false, pathAndSearch: "/same?value=newer", slotId: "slot:children:/" },
      { intercepted: false, pathAndSearch: "/other?tab=a", slotId: "slot:side:/" },
    ]);

    // A traversal the server redirects requests the page's own slots at the
    // redirect hop's URL.
    expect(
      traversalSlotPaths(
        shallowEntryState,
        entryUrl,
        new URL("https://example.com/same?value=redirected"),
      ),
    ).toEqual([
      { intercepted: false, pathAndSearch: "/same?value=redirected", slotId: "slot:children:/" },
      { intercepted: false, pathAndSearch: "/other?tab=a", slotId: "slot:side:/" },
    ]);

    // A basePath is part of the browser URL, not of a slot's.
    expect(
      traversalSlotPaths(
        createExternalHistoryStatePreservingMetadata(
          null,
          committedEntryState,
          "https://example.com/docs/same?value=old",
        ),
        new URL("https://example.com/docs/same?value=new"),
        undefined,
        "/docs",
      ),
    ).toEqual(keptAtEntryUrl);

    // An entry the router wrote rendered its page at its own URL.
    expect(
      traversalSlotPaths(committedEntryState, new URL("https://example.com/same?value=old")),
    ).toEqual(resolveActiveSlotPaths(slotBindings));

    // History state is page-writable: a raw-write entry that doesn't name an
    // URL on this origin for its tree names no slots.
    const shallowEntryRecord = shallowEntryState as Record<string, unknown>;
    for (const copiedTreeUrl of [undefined, "//evil.example/same?value=old", "/same#hash", 1]) {
      expect(
        traversalSlotPaths({ ...shallowEntryRecord, __vinext_copiedTreeUrl: copiedTreeUrl }),
      ).toBeNull();
    }
    // Nor does a router write that makes it app-owned keep the copied URL.
    expect(createAppOwnedHistoryState(shallowEntryState)).not.toHaveProperty(
      "__vinext_copiedTreeUrl",
    );
  });

  it("never refreshes a retained path on another origin", () => {
    expect(
      resolvePersistedSourcePageRefreshes({
        activeSlotPaths: historySlotPaths("//other-origin.example/feed", "/feed"),
        basePath: "",
        refreshUrl: new URL("https://example.com/p/shoe"),
        state: { previousNextUrl: null, slotBindings: [] },
      }),
    ).toEqual(["/feed"]);
  });

  it("records a refresh path and search only on active slots that have none", () => {
    const elements: AppElements = AppElementsWire.createMetadataEntries({
      interceptionContext: null,
      layoutIds: ["layout:/"],
      rootLayoutTreePath: "/",
      routeId: "route:/p/shoe",
      slotBindings: [
        {
          activeRouteId: "route:/feed",
          ownerLayoutId: "layout:/",
          refreshPathAndSearch: "/feed",
          slotId: "slot:aside:/",
          state: "active",
        },
        {
          activeRouteId: "route:/p/shoe",
          ownerLayoutId: "layout:/",
          slotId: "slot:info:/",
          state: "active",
        },
        { ownerLayoutId: "layout:/", slotId: "slot:modal:/", state: "default" },
      ],
    });

    const bound = bindAppElementsSlotRefreshPathAndSearch(elements, "/p/shoe?color=red");
    expect(AppElementsWire.readMetadata(bound).slotBindings).toEqual([
      expect.objectContaining({ slotId: "slot:aside:/", refreshPathAndSearch: "/feed" }),
      expect.objectContaining({
        slotId: "slot:info:/",
        refreshPathAndSearch: "/p/shoe?color=red",
      }),
      expect.not.objectContaining({ refreshPathAndSearch: expect.anything() }),
    ]);
    expect(AppElementsWire.readMetadata(elements).slotBindings[1]).not.toHaveProperty(
      "refreshPathAndSearch",
    );
    for (const pathname of [
      "//other-origin.example/x",
      "/\t/x",
      "/a\\b",
      "p/shoe",
      "/p/shoe#hash",
      "/p/shoe?q=\n",
      "/p\\shoe?q=a",
    ]) {
      expect(bindAppElementsSlotRefreshPathAndSearch(elements, pathname)).toBe(elements);
    }
    // A URL parser reads a backslash as `/` in the path only: the search
    // keeps it, so a slot rendered at such a URL keeps its query.
    expect(new URL("/p/shoe?q=a\\b", "https://example.com").search).toBe("?q=a\\b");
    expect(
      AppElementsWire.readMetadata(
        bindAppElementsSlotRefreshPathAndSearch(elements, "/p/shoe?q=a\\b"),
      ).slotBindings[1],
    ).toEqual(expect.objectContaining({ refreshPathAndSearch: "/p/shoe?q=a\\b" }));
    expect(() =>
      AppElementsWire.readMetadata({
        ...elements,
        [AppElementsWire.keys.slotBindings]: [
          {
            activeRouteId: "route:/feed",
            ownerLayoutId: "layout:/",
            refreshPathAndSearch: "//other-origin.example/feed",
            slotId: "slot:aside:/",
            state: "active",
          },
        ],
      }),
    ).toThrow("expected refresh paths");
  });

  it("does not treat a shared pathname prefix as a descendant", () => {
    expect(
      resolvePersistedSourcePageRefreshes({
        activeSlotPaths: historySlotPaths("/foobar"),
        basePath: "",
        refreshUrl: new URL("https://example.com/foo"),
        state: {
          previousNextUrl: null,
          slotBindings: [],
        },
      }),
    ).toEqual(["/foobar"]);
  });

  it("merges every active slot from a supplemental route response", () => {
    const modalSegmentId = createNestedBfcacheSlotSegmentId("slot:modal:/nested", 1);
    const current: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: {
          [modalSegmentId]: "modal segment mounted",
          "slot:children:/nested": "page stale",
          "slot:modal:/nested": "modal mounted",
        },
        interceptionContext: null,
        layoutIds: ["layout:/", "layout:/nested"],
        rootLayoutTreePath: "/",
        routeId: "route:/nested/modal",
        slotBindings: [
          {
            activeRouteId: "route:/nested/modal",
            ownerLayoutId: "layout:/nested",
            slotId: "slot:modal:/nested",
            state: "active",
          },
        ],
      }),
      [modalSegmentId]: "mounted modal segment",
      "slot:children:/nested": "stale page",
      "slot:drawer:/nested": "stale drawer",
      "slot:modal:/nested": "fresh modal",
      "route:/nested": "stale page route",
      "route:/nested/drawer": "stale drawer route",
    };
    const refreshed: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        // The refreshed tree describes the modal slot by its default.
        bfcacheSegmentIdentities: {
          [modalSegmentId]: "modal segment default",
          "slot:children:/nested": "page fresh",
          "slot:drawer:/nested": "drawer fresh",
          "slot:modal:/nested": "modal default",
        },
        interceptionContext: null,
        layoutIds: ["layout:/", "layout:/nested"],
        rootLayoutTreePath: "/",
        routeId: "route:/nested/drawer",
        slotBindings: [
          {
            activeRouteId: "route:/nested",
            ownerLayoutId: "layout:/nested",
            slotId: "slot:children:/nested",
            state: "active",
          },
          {
            activeRouteId: "route:/nested/drawer",
            ownerLayoutId: "layout:/nested",
            slotId: "slot:drawer:/nested",
            state: "active",
          },
        ],
      }),
      [modalSegmentId]: "default modal segment",
      "slot:children:/nested": "fresh page",
      "slot:drawer:/nested": "fresh drawer",
      "route:/nested": "fresh page route",
      "route:/nested/drawer": "fresh drawer route",
    };

    const result = mergeRefreshedParallelSlot(current, refreshed);
    expect(result["slot:children:/nested"]).toBe("fresh page");
    expect(result["slot:drawer:/nested"]).toBe("fresh drawer");
    expect(result["slot:modal:/nested"]).toBe("fresh modal");
    expect(result[modalSegmentId]).toBe("mounted modal segment");
    // The retained modal keeps the identities it was mounted with.
    expect(AppElementsWire.readMetadata(result).bfcacheSegmentIdentities).toEqual({
      [modalSegmentId]: "modal segment mounted",
      "slot:children:/nested": "page fresh",
      "slot:drawer:/nested": "drawer fresh",
      "slot:modal:/nested": "modal mounted",
    });
    expect(result["route:/nested"]).toBe("fresh page route");
    expect(result["route:/nested/drawer"]).toBe("fresh drawer route");
    expect(AppElementsWire.readMetadata(result).routeId).toBe("route:/nested/drawer");
    expect(AppElementsWire.readMetadata(result).slotBindings).toEqual([
      expect.objectContaining({ slotId: "slot:children:/nested", state: "active" }),
      expect.objectContaining({ slotId: "slot:drawer:/nested", state: "active" }),
      expect.objectContaining({ slotId: "slot:modal:/nested", state: "active" }),
    ]);
  });

  it("takes each refreshed route's head with the route", () => {
    const metadata = (routeId: string, slotId: string, activeRouteId: string) =>
      AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: ["layout:/"],
        rootLayoutTreePath: "/",
        routeId,
        slotBindings: [{ activeRouteId, ownerLayoutId: "layout:/", slotId, state: "active" }],
      });
    const current: AppElements = {
      ...metadata("route:/", "slot:drawer:/", "route:/drawer"),
      "slot:drawer:/": "stale drawer",
      "route:/": "page route",
      "route:/drawer": "stale drawer route",
      "__vinext_route_head:route:/": "page head",
      "__vinext_route_head:route:/drawer": "stale drawer head",
      "__vinext_route_fallback:404:0:route:/drawer": "stale drawer not-found",
    };

    const drawerRefresh = mergeRefreshedParallelSlot(current, {
      ...metadata("route:/drawer", "slot:drawer:/", "route:/drawer"),
      "slot:drawer:/": "fresh drawer",
      "route:/drawer": "fresh drawer route",
      "__vinext_route_head:route:/drawer": "fresh drawer head",
      "__vinext_route_fallback:404:0:route:/drawer": "fresh drawer not-found",
    });
    expect(drawerRefresh["route:/drawer"]).toBe("fresh drawer route");
    expect(drawerRefresh["__vinext_route_head:route:/drawer"]).toBe("fresh drawer head");
    expect(drawerRefresh["__vinext_route_head:route:/"]).toBe("page head");
    // So do its boundary fallbacks.
    expect(drawerRefresh["__vinext_route_fallback:404:0:route:/drawer"]).toBe(
      "fresh drawer not-found",
    );

    // A source-tree refresh keeps the routes it does not carry, heads included.
    const sourceRefresh = mergeRefreshedParallelSlot(current, {
      ...metadata("route:/other", "slot:children:/", "route:/other"),
      "slot:children:/": "fresh page",
      "route:/other": "fresh other route",
      "__vinext_route_head:route:/other": "fresh other head",
    });
    expect(sourceRefresh["__vinext_route_head:route:/other"]).toBe("fresh other head");
    expect(sourceRefresh["route:/drawer"]).toBe("stale drawer route");
    expect(sourceRefresh["__vinext_route_head:route:/drawer"]).toBe("stale drawer head");
  });

  it("promotes a supplemental source page into the mounted nested children slot", () => {
    const primary: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: ["layout:/", "layout:/nested"],
        rootLayoutTreePath: "/",
        routeId: "route:/nested/modal",
        slotBindings: [
          {
            ownerLayoutId: "layout:/nested",
            slotId: "slot:children:/nested",
            state: "unmatched",
          },
          {
            activeRouteId: "route:/nested/modal",
            ownerLayoutId: "layout:/nested",
            slotId: "slot:modal:/nested",
            state: "active",
          },
        ],
      }),
      "slot:children:/nested": AppElementsWire.unmatchedSlotValue,
      "slot:modal:/nested": "fresh modal",
    };
    const sourcePage: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: ["layout:/", "layout:/nested"],
        rootLayoutTreePath: "/",
        routeId: "route:/nested",
        slotBindings: [
          {
            activeRouteId: "route:/nested",
            ownerLayoutId: "layout:/",
            refreshPathAndSearch: "/nested",
            slotId: "slot:children:/",
            state: "active",
          },
        ],
      }),
      "slot:children:/": "fresh parent tree",
    };
    const drawer: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: ["layout:/", "layout:/nested"],
        rootLayoutTreePath: "/",
        routeId: "route:/nested/drawer",
        slotBindings: [
          {
            ownerLayoutId: "layout:/nested",
            slotId: "slot:children:/nested",
            state: "unmatched",
          },
          {
            activeRouteId: "route:/nested/drawer",
            ownerLayoutId: "layout:/nested",
            slotId: "slot:drawer:/nested",
            state: "active",
          },
        ],
      }),
      "slot:children:/nested": AppElementsWire.unmatchedSlotValue,
      "slot:drawer:/nested": "fresh drawer",
    };

    const sourceResult = mergeRefreshedParallelSlot(primary, sourcePage);
    expect(sourceResult["slot:children:/nested"]).toBe("fresh parent tree");
    const result = mergeRefreshedParallelSlot(sourceResult, drawer);

    expect(result["slot:children:/nested"]).toBe("fresh parent tree");
    expect(result["slot:modal:/nested"]).toBe("fresh modal");
    expect(result["slot:drawer:/nested"]).toBe("fresh drawer");
    expect(AppElementsWire.readMetadata(result).slotBindings).toEqual([
      expect.objectContaining({ slotId: "slot:children:/", state: "active" }),
      // The promoted carrier is refetched where the source page came from.
      expect.objectContaining({
        refreshPathAndSearch: "/nested",
        slotId: "slot:children:/nested",
        state: "active",
      }),
      expect.objectContaining({ slotId: "slot:drawer:/nested", state: "active" }),
      expect.objectContaining({ slotId: "slot:modal:/nested", state: "active" }),
    ]);

    // A refresh or a server action's revalidation names the URL each slot was
    // kept from: the client kept the nested children slot from /nested, which
    // the source page's render carries at the root children address.
    const keptSlots = resolveKeptSlots([
      {
        activeRouteId: "route:/nested",
        ownerLayoutId: "layout:/nested",
        refreshPathAndSearch: "/nested",
        slotId: "slot:children:/nested",
        state: "active",
      },
      {
        activeRouteId: "route:/nested/modal",
        ownerLayoutId: "layout:/nested",
        refreshPathAndSearch: "/nested/modal",
        slotId: "slot:modal:/nested",
        state: "active",
      },
    ]);
    const keptResult = mergeRefreshedParallelSlot(primary, sourcePage, keptSlots);
    expect(keptResult["slot:children:/nested"]).toBe("fresh parent tree");
    expect(keptResult["slot:modal:/nested"]).toBe("fresh modal");
    expect(AppElementsWire.readMetadata(keptResult).slotBindings).toContainEqual(
      expect.objectContaining({
        refreshPathAndSearch: "/nested",
        slotId: "slot:children:/nested",
        state: "active",
      }),
    );
    // The next refresh starts from that result, which keeps both the carrier's
    // root slot and the promoted slot from /nested: the carrier still fills
    // the unmatched slot of the next payload.
    const nextResult = mergeRefreshedParallelSlot(
      primary,
      { ...sourcePage, "slot:children:/": "fresher parent tree" },
      resolveKeptSlots(AppElementsWire.readMetadata(keptResult).slotBindings),
    );
    expect(nextResult["slot:children:/nested"]).toBe("fresher parent tree");
    // A named slot the source tree renders, which the client did not keep from
    // that URL, stays as the current payload shows it, beside the carrier.
    const sideBinding = (
      state: "active" | "default",
      refreshPathAndSearch?: string,
    ): AppElementsSlotBinding => ({
      ...(state === "active" ? { activeRouteId: "route:/nested" } : {}),
      ownerLayoutId: "layout:/nested",
      ...(refreshPathAndSearch === undefined ? {} : { refreshPathAndSearch }),
      slotId: "slot:side:/nested",
      state,
    });
    const withSlot = (elements: AppElements, binding: AppElementsSlotBinding): AppElements => {
      const elementsMetadata = AppElementsWire.readMetadata(elements);
      return {
        ...elements,
        ...AppElementsWire.createMetadataEntries({
          interceptionContext: null,
          layoutIds: elementsMetadata.layoutIds,
          rootLayoutTreePath: "/",
          routeId: elementsMetadata.routeId,
          slotBindings: [...elementsMetadata.slotBindings, binding],
        }),
      };
    };
    const sideResult = mergeRefreshedParallelSlot(
      { ...withSlot(primary, sideBinding("default")), "slot:side:/nested": "current side" },
      {
        ...withSlot(sourcePage, sideBinding("active", "/nested")),
        "slot:side:/nested": "source side",
      },
      new Map([
        ...keptSlots,
        ["slot:side:/nested", { intercepted: false, pathAndSearch: "/other" }],
      ]),
    );
    expect(sideResult["slot:children:/nested"]).toBe("fresh parent tree");
    expect(sideResult["slot:side:/nested"]).toBe("current side");
    expect(AppElementsWire.readMetadata(sideResult).slotBindings).toContainEqual(
      sideBinding("default"),
    );
    // The current payload leaves out a default slot's element when the slot is
    // already mounted: its binding still stands, and the source's render of
    // that slot goes with neither its element nor its binding, so the commit
    // keeps the slot the client shows.
    const omittedSideResult = mergeRefreshedParallelSlot(
      withSlot(primary, sideBinding("default")),
      {
        ...withSlot(sourcePage, sideBinding("active", "/nested")),
        "slot:side:/nested": "source side",
        ...AppElementsWire.createMetadataEntries({
          bfcacheSegmentIdentities: { "slot:side:/nested": "source side identity" },
          interceptionContext: null,
          layoutIds: ["layout:/", "layout:/nested"],
          rootLayoutTreePath: "/",
          routeId: "route:/nested",
          slotBindings: [
            ...AppElementsWire.readMetadata(sourcePage).slotBindings,
            sideBinding("active", "/nested"),
          ],
        }),
      },
      new Map([
        ...keptSlots,
        ["slot:side:/nested", { intercepted: false, pathAndSearch: "/other" }],
      ]),
    );
    expect(omittedSideResult["slot:children:/nested"]).toBe("fresh parent tree");
    expect(Object.hasOwn(omittedSideResult, "slot:side:/nested")).toBe(false);
    expect(
      AppElementsWire.readMetadata(omittedSideResult).bfcacheSegmentIdentities,
    ).not.toHaveProperty("slot:side:/nested");
    const omittedSideBindings = AppElementsWire.readMetadata(omittedSideResult).slotBindings.filter(
      (binding) => binding.slotId === "slot:side:/nested",
    );
    expect(omittedSideBindings).toEqual([sideBinding("default")]);
    // A children slot the render fills directly is never promoted in the
    // carrier's place: the carrier fills the unmatched slot, and the other
    // slot takes its own render.
    const withOther = (elements: AppElements, otherSlot: AppElementsSlotBinding): AppElements => {
      const elementsMetadata = AppElementsWire.readMetadata(elements);
      return {
        ...elements,
        ...AppElementsWire.createMetadataEntries({
          interceptionContext: null,
          layoutIds: elementsMetadata.layoutIds,
          rootLayoutTreePath: "/",
          routeId: elementsMetadata.routeId,
          slotBindings: [...elementsMetadata.slotBindings, otherSlot],
        }),
      };
    };
    const otherBinding: AppElementsSlotBinding = {
      activeRouteId: "route:/nested",
      ownerLayoutId: "layout:/nested",
      refreshPathAndSearch: "/nested",
      slotId: "slot:children:/nested/other",
      state: "active",
    };
    const combinedResult = mergeRefreshedParallelSlot(
      { ...withOther(primary, otherBinding), "slot:children:/nested/other": "stale other" },
      { ...withOther(sourcePage, otherBinding), "slot:children:/nested/other": "fresh other" },
      new Map([
        ...keptSlots,
        [otherBinding.slotId, { intercepted: false, pathAndSearch: "/nested" }],
      ]),
    );
    expect(combinedResult["slot:children:/nested"]).toBe("fresh parent tree");
    expect(combinedResult["slot:children:/nested/other"]).toBe("fresh other");

    // A render of a URL the slot was not kept from fills nothing.
    const otherSource: AppElements = {
      ...sourcePage,
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: ["layout:/", "layout:/nested"],
        rootLayoutTreePath: "/",
        routeId: "route:/nested",
        slotBindings: [
          {
            activeRouteId: "route:/nested",
            ownerLayoutId: "layout:/",
            refreshPathAndSearch: "/nested?tab=other",
            slotId: "slot:children:/",
            state: "active",
          },
        ],
      }),
    };
    expect(
      mergeRefreshedParallelSlot(primary, otherSource, keptSlots)["slot:children:/nested"],
    ).toBe(AppElementsWire.unmatchedSlotValue);
  });

  // A payload the server did not intercept keeps its own layouts too, and a
  // layout it rendered without a segment identity takes none from the source.
  it("keeps the primary payload's own layouts when it promotes a source page", () => {
    const primary: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: { "layout:/": "primary root layout" },
        interceptionContext: null,
        layoutIds: ["layout:/", "layout:/nested"],
        rootLayoutTreePath: "/",
        routeId: "route:/nested/modal",
        slotBindings: [
          {
            ownerLayoutId: "layout:/nested",
            slotId: "slot:children:/nested",
            state: "unmatched",
          },
        ],
      }),
      "layout:/": "primary root layout",
      "layout:/nested": "primary nested layout",
      "slot:children:/nested": AppElementsWire.unmatchedSlotValue,
    };
    const sourcePage: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: {
          "layout:/": "source root layout",
          "layout:/nested": "source nested layout",
        },
        interceptionContext: null,
        layoutIds: ["layout:/", "layout:/nested"],
        rootLayoutTreePath: "/",
        routeId: "route:/nested",
        slotBindings: [
          {
            activeRouteId: "route:/nested",
            ownerLayoutId: "layout:/",
            slotId: "slot:children:/",
            state: "active",
          },
        ],
      }),
      "layout:/": "source root layout",
      "layout:/nested": "source nested layout",
      "slot:children:/": "fresh parent tree",
    };

    const result = mergeRefreshedParallelSlot(primary, sourcePage);

    expect(result["slot:children:/nested"]).toBe("fresh parent tree");
    expect(result["layout:/"]).toBe("primary root layout");
    expect(result["layout:/nested"]).toBe("primary nested layout");
    expect(AppElementsWire.readMetadata(result).bfcacheSegmentIdentities).toEqual({
      "layout:/": "primary root layout",
    });
  });

  // Ported from Next.js:
  // test/e2e/app-dir/segment-cache/refresh/segment-cache-refresh.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache/refresh/segment-cache-refresh.test.ts
  it("takes a refreshed slot's BFCache identities with its content", () => {
    const navbarSegmentId = createNestedBfcacheSlotSegmentId("slot:navbar:/dashboard", 1);
    const mainSegmentId = createNestedBfcacheSlotSegmentId("slot:main:/dashboard", 1);
    const primary: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: {
          [mainSegmentId]: "main analytics",
          [navbarSegmentId]: "navbar default",
          "slot:navbar:/dashboard": "navbar shell",
        },
        interceptionContext: null,
        layoutIds: ["layout:/", "layout:/dashboard"],
        rootLayoutTreePath: "/",
        routeId: "route:/dashboard/analytics",
        slotBindings: [
          {
            activeRouteId: "route:/dashboard/analytics",
            ownerLayoutId: "layout:/dashboard",
            slotId: "slot:main:/dashboard",
            state: "active",
          },
          {
            ownerLayoutId: "layout:/dashboard",
            slotId: "slot:navbar:/dashboard",
            state: "default",
          },
        ],
      }),
      [mainSegmentId]: null,
      [navbarSegmentId]: null,
      "slot:main:/dashboard": "fresh analytics",
    };
    const source: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: {
          [mainSegmentId]: "main dashboard",
          [navbarSegmentId]: "navbar active",
          "slot:navbar:/dashboard": "navbar shell",
        },
        interceptionContext: null,
        layoutIds: ["layout:/", "layout:/dashboard"],
        rootLayoutTreePath: "/",
        routeId: "route:/dashboard",
        slotBindings: [
          {
            activeRouteId: "route:/dashboard",
            ownerLayoutId: "layout:/dashboard",
            slotId: "slot:navbar:/dashboard",
            state: "active",
          },
        ],
      }),
      [navbarSegmentId]: null,
      "slot:navbar:/dashboard": "fresh navbar",
    };

    const result = mergeRefreshedParallelSlot(primary, source);
    expect(result["slot:navbar:/dashboard"]).toBe("fresh navbar");
    expect(Object.hasOwn(result, navbarSegmentId)).toBe(true);
    // The kept navbar's identity matches the one mounted before the refresh,
    // so its BFCache id and client state survive.
    expect(AppElementsWire.readMetadata(result).bfcacheSegmentIdentities).toEqual({
      [mainSegmentId]: "main analytics",
      [navbarSegmentId]: "navbar active",
      "slot:navbar:/dashboard": "navbar shell",
    });
  });

  it("replaces only the refreshed slot and its binding", () => {
    const current: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        interception: null,
        interceptionContext: null,
        layoutIds: ["layout:/"],
        rootLayoutTreePath: "/",
        routeId: "route:/other",
        slotBindings: [],
      }),
      "slot:children:/": "fresh other",
    };
    const refreshed: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        interception: {
          sourceMatchedUrl: "/",
          sourceRouteId: "route:/",
          slotId: "slot:modal:/",
          targetMatchedUrl: "/login",
          targetRouteId: "route:/login",
        },
        interceptionContext: "/",
        layoutIds: ["layout:/"],
        rootLayoutTreePath: "/",
        routeId: "route:/",
        slotBindings: [
          {
            activeRouteId: "route:/login",
            interceptionId: "interception:modal",
            interceptionSourceMatchedUrl: "/",
            ownerLayoutId: "layout:/",
            slotId: "slot:modal:/",
            state: "active",
          },
        ],
      }),
      "slot:modal:/": "fresh modal",
    };

    const result = mergeRefreshedParallelSlot(current, refreshed);
    expect(result["slot:children:/"]).toBe("fresh other");
    expect(result["slot:modal:/"]).toBe("fresh modal");
    expect(AppElementsWire.readMetadata(result).slotBindings).toEqual([
      expect.objectContaining({ slotId: "slot:modal:/", state: "active" }),
    ]);
  });

  it("takes an intercepted slot's BFCache identities with its content", () => {
    const modalSegmentId = createNestedBfcacheSlotSegmentId("slot:modal:/", 1);
    const staleModalSegmentId = createNestedBfcacheSlotSegmentId("slot:modal:/", 2);
    const childrenSegmentId = createNestedBfcacheSlotSegmentId("slot:children:/", 1);
    const current: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: {
          [childrenSegmentId]: "children photo",
          [modalSegmentId]: "modal default",
          [staleModalSegmentId]: "modal default nested",
          "slot:modal:/": "modal shell",
        },
        interception: null,
        interceptionContext: null,
        layoutIds: ["layout:/"],
        rootLayoutTreePath: "/",
        routeId: "route:/photo",
        slotBindings: [
          {
            ownerLayoutId: "layout:/",
            slotId: "slot:modal:/",
            state: "default",
          },
        ],
      }),
      [childrenSegmentId]: null,
      [modalSegmentId]: null,
      [staleModalSegmentId]: null,
      "slot:children:/": "fresh photo",
    };
    const refreshed: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: {
          [childrenSegmentId]: "children feed",
          [modalSegmentId]: "modal photo",
          "slot:modal:/": "modal shell",
        },
        interception: {
          sourceMatchedUrl: "/",
          sourceRouteId: "route:/",
          slotId: "slot:modal:/",
          targetMatchedUrl: "/photo",
          targetRouteId: "route:/photo",
        },
        interceptionContext: "/",
        layoutIds: ["layout:/"],
        rootLayoutTreePath: "/",
        routeId: "route:/",
        slotBindings: [
          {
            activeRouteId: "route:/photo",
            interceptionId: "interception:modal",
            interceptionSourceMatchedUrl: "/",
            ownerLayoutId: "layout:/",
            slotId: "slot:modal:/",
            state: "active",
          },
        ],
      }),
      [modalSegmentId]: null,
      "slot:modal:/": "fresh modal",
    };

    const result = mergeRefreshedParallelSlot(current, refreshed);
    expect(result["slot:modal:/"]).toBe("fresh modal");
    expect(Object.hasOwn(result, modalSegmentId)).toBe(true);
    // The default slot's deeper marker belongs to the content the refresh
    // replaced, so it leaves with it.
    expect(Object.hasOwn(result, staleModalSegmentId)).toBe(false);
    expect(Object.hasOwn(result, childrenSegmentId)).toBe(true);
    expect(AppElementsWire.readMetadata(result).bfcacheSegmentIdentities).toEqual({
      [childrenSegmentId]: "children photo",
      [modalSegmentId]: "modal photo",
      "slot:modal:/": "modal shell",
    });
  });

  it("supplies the elements an intercepted payload left for the client to keep", () => {
    const interception = {
      sourceMatchedUrl: "/members/7",
      sourceRouteId: "route:/members/7",
      slotId: "slot:modal:/members",
      targetMatchedUrl: "/photos/1",
      targetRouteId: "route:/photos/1",
    };
    const retainedElementIds = [
      "page:/members/7",
      "slot:sidebar:/members",
      "__vinext_route_head:route:/members/7",
    ];
    const sidebarSegmentId = createNestedBfcacheSlotSegmentId("slot:sidebar:/members", 1);
    const primary: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: {
          "layout:/members": "members layout",
          "page:/members/7": "member 7",
          "slot:sidebar:/members": "sidebar shell",
        },
        interception,
        interceptionContext: "/members/7",
        layoutIds: ["layout:/", "layout:/members"],
        rootLayoutTreePath: "/",
        routeId: "route:/members/7",
        slotBindings: [
          {
            activeRouteId: "route:/photos/1",
            interceptionId: "interception:modal",
            interceptionSourceMatchedUrl: "/members/7",
            ownerLayoutId: "layout:/members",
            slotId: "slot:modal:/members",
            state: "active",
          },
          { ownerLayoutId: "layout:/members", slotId: "slot:sidebar:/members", state: "default" },
        ],
      }),
      [AppElementsWire.keys.retainedElementIds]: retainedElementIds,
      "layout:/members": "members layout",
      "route:/members/7": "route",
      "slot:modal:/members": "photo modal",
    };
    const source: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: {
          [sidebarSegmentId]: "sidebar members",
          "layout:/members": "members layout",
          "page:/members/7": "member 7",
          "slot:sidebar:/members": "sidebar shell",
        },
        interceptionContext: null,
        layoutIds: ["layout:/", "layout:/members"],
        rootLayoutTreePath: "/",
        routeId: "route:/members/7",
        slotBindings: [
          { ownerLayoutId: "layout:/members", slotId: "slot:modal:/members", state: "default" },
          {
            activeRouteId: "route:/members/7",
            ownerLayoutId: "layout:/members",
            slotId: "slot:sidebar:/members",
            state: "active",
          },
        ],
      }),
      [sidebarSegmentId]: null,
      "__vinext_route_head:route:/members/7": "member head",
      "layout:/members": "source layout",
      "page:/members/7": "member page",
      "route:/members/7": "source route",
      "slot:modal:/members": "modal default",
      "slot:sidebar:/members": "member sidebar",
    };

    const result = mergeRefreshedParallelSlot(primary, source);
    expect(result["page:/members/7"]).toBe("member page");
    expect(result["__vinext_route_head:route:/members/7"]).toBe("member head");
    expect(result["slot:sidebar:/members"]).toBe("member sidebar");
    expect(Object.hasOwn(result, sidebarSegmentId)).toBe(true);
    // The intercepted payload's own render wins over the source's.
    expect(result["slot:modal:/members"]).toBe("photo modal");
    expect(result["layout:/members"]).toBe("members layout");
    const metadata = AppElementsWire.readMetadata(result);
    expect(metadata.interception).toEqual(interception);
    expect(metadata.slotBindings).toEqual([
      expect.objectContaining({ slotId: "slot:modal:/members", state: "active" }),
      expect.objectContaining({ slotId: "slot:sidebar:/members", state: "active" }),
    ]);
    expect(metadata.bfcacheSegmentIdentities[sidebarSegmentId]).toBe("sidebar members");
  });

  // A source render that refreshes the source's slots fills in only what the
  // intercepted payload left out, whichever slot it refreshes, even where it
  // matches the intercepted slot from its own URL.
  it.each(["slot:sidebar:/members", "slot:children:/members"])(
    "keeps the intercepted payload's own head, layouts and modal when a source render refreshes %s",
    (refreshedSlotId) => {
      const interception = {
        sourceMatchedUrl: "/members/7",
        sourceRouteId: "route:/members/7",
        slotId: "slot:modal:/members",
        targetMatchedUrl: "/photos/1",
        targetRouteId: "route:/photos/1",
      };
      const primary: AppElements = {
        ...AppElementsWire.createMetadataEntries({
          bfcacheSegmentIdentities: {
            "layout:/members": "members layout",
            "template:/": "root template",
          },
          interception,
          interceptionContext: "/members/7",
          layoutIds: ["layout:/", "layout:/members", "layout:/members/7"],
          rootLayoutTreePath: "/",
          routeId: "route:/members/7",
          slotBindings: [
            {
              activeRouteId: "route:/photos/1",
              interceptionId: "interception:modal",
              interceptionSourceMatchedUrl: "/members/7",
              ownerLayoutId: "layout:/members",
              slotId: "slot:modal:/members",
              state: "active",
            },
          ],
        }),
        // The segments below the slot's owner, the owner's own template
        // included, are the source's to keep.
        [AppElementsWire.keys.retainedElementIds]: [
          "page:/members/7",
          "layout:/members/7",
          "template:/members",
        ],
        "__vinext_route_head:route:/members/7": "photo head",
        "layout:/members": "members layout",
        "route:/members/7": "intercepted route",
        "slot:modal:/members": "photo modal",
        "template:/": "root template",
      };
      const source: AppElements = {
        ...AppElementsWire.createMetadataEntries({
          bfcacheSegmentIdentities: {
            "layout:/members": "source layout",
            "layout:/members/7": "member layout",
            "template:/": "source root template",
            "template:/members": "source template",
          },
          interceptionContext: null,
          layoutIds: ["layout:/", "layout:/members", "layout:/members/7"],
          rootLayoutTreePath: "/",
          routeId: "route:/members/7",
          slotBindings: [
            {
              activeRouteId: "route:/members/7",
              ownerLayoutId: "layout:/members",
              slotId: "slot:modal:/members",
              state: "active",
            },
            {
              activeRouteId: "route:/members/7",
              ownerLayoutId: "layout:/members",
              slotId: refreshedSlotId,
              state: "active",
            },
          ],
        }),
        "__vinext_route_head:route:/members/7": "member head",
        "__vinext_streaming_metadata_body:route:/members/7": "member body",
        "layout:/members": "source layout",
        "layout:/members/7": "member layout",
        "page:/members/7": "member page",
        "route:/members/7": "source route",
        "slot:modal:/members": "modal catch-all",
        "template:/": "source root template",
        "template:/members": "source template",
        [refreshedSlotId]: "member slot",
      };

      const result = mergeRefreshedParallelSlot(primary, source);
      expect(result["page:/members/7"]).toBe("member page");
      expect(result["slot:modal:/members"]).toBe("photo modal");
      expect(result["__vinext_route_head:route:/members/7"]).toBe("photo head");
      expect(Object.hasOwn(result, "__vinext_streaming_metadata_body:route:/members/7")).toBe(
        false,
      );
      expect(result["route:/members/7"]).toBe("intercepted route");
      // The layouts and templates the intercepted payload rendered from its own
      // request stay its own, as Next.js keeps each segment the refresh
      // rendered. The ones it left for the client to keep are the source's.
      expect(result["layout:/members"]).toBe("members layout");
      expect(result["template:/"]).toBe("root template");
      expect(result["layout:/members/7"]).toBe("member layout");
      expect(result["template:/members"]).toBe("source template");
      const metadata = AppElementsWire.readMetadata(result);
      expect(metadata.bfcacheSegmentIdentities).toMatchObject({
        "layout:/members": "members layout",
        "layout:/members/7": "member layout",
        "template:/": "root template",
        "template:/members": "source template",
      });
      expect(metadata.slotBindings).toContainEqual(
        expect.objectContaining({
          activeRouteId: "route:/photos/1",
          slotId: "slot:modal:/members",
        }),
      );
      expect(metadata.retainedElementIds).toEqual([
        "page:/members/7",
        "layout:/members/7",
        "template:/members",
      ]);
    },
  );

  // A source whose @modal matches a catch-all renders it active from its own
  // URL, and an intercepted payload carries its own head when its metadata
  // differs. Neither may replace the intercepted payload's own render.
  it("supplies only the retained elements from a source render", () => {
    const interception = {
      sourceMatchedUrl: "/members/7",
      sourceRouteId: "route:/members/7",
      slotId: "slot:modal:/members",
      targetMatchedUrl: "/photos/1",
      targetRouteId: "route:/photos/1",
    };
    const primary: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: { "slot:modal:/members": "photo modal" },
        interception,
        interceptionContext: "/members/7",
        layoutIds: ["layout:/", "layout:/members"],
        rootLayoutTreePath: "/",
        routeId: "route:/members/7",
        slotBindings: [
          {
            activeRouteId: "route:/photos/1",
            interceptionId: "interception:modal",
            interceptionSourceMatchedUrl: "/members/7",
            ownerLayoutId: "layout:/members",
            slotId: "slot:modal:/members",
            state: "active",
          },
        ],
      }),
      [AppElementsWire.keys.retainedElementIds]: ["page:/members/7"],
      "__vinext_route_head:route:/members/7": "photo head",
      "route:/members/7": "intercepted route",
      "slot:modal:/members": "photo modal",
    };
    const source: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: {
          "page:/members/7": "member 7",
          "slot:modal:/members": "modal catch-all",
        },
        interceptionContext: null,
        layoutIds: ["layout:/", "layout:/members"],
        rootLayoutTreePath: "/",
        routeId: "route:/members/7",
        slotBindings: [
          {
            activeRouteId: "route:/members/7",
            ownerLayoutId: "layout:/members",
            slotId: "slot:modal:/members",
            state: "active",
          },
        ],
      }),
      "__vinext_route_head:route:/members/7": "member head",
      "page:/members/7": "member page",
      "route:/members/7": "source route",
      "slot:modal:/members": "modal catch-all",
    };

    const result = supplyRetainedElements(primary, source);
    expect(result["page:/members/7"]).toBe("member page");
    expect(result["slot:modal:/members"]).toBe("photo modal");
    expect(result["__vinext_route_head:route:/members/7"]).toBe("photo head");
    expect(result["route:/members/7"]).toBe("intercepted route");
    const metadata = AppElementsWire.readMetadata(result);
    expect(metadata.interception).toEqual(interception);
    expect(metadata.slotBindings).toEqual([
      expect.objectContaining({ activeRouteId: "route:/photos/1", slotId: "slot:modal:/members" }),
    ]);
    expect(metadata.bfcacheSegmentIdentities).toEqual({
      "page:/members/7": "member 7",
      "slot:modal:/members": "photo modal",
    });
  });

  it("supplies no streamed body beside a head the intercepted payload carries", () => {
    const metadata = (interception: boolean) =>
      AppElementsWire.createMetadataEntries({
        interception: interception
          ? {
              sourceMatchedUrl: "/members/7",
              sourceRouteId: "route:/members/7",
              slotId: "slot:modal:/members",
              targetMatchedUrl: "/photos/1",
              targetRouteId: "route:/photos/1",
            }
          : null,
        interceptionContext: interception ? "/members/7" : null,
        layoutIds: ["layout:/", "layout:/members"],
        rootLayoutTreePath: "/",
        routeId: "route:/members/7",
        slotBindings: [],
      });
    const bodyId = "__vinext_streaming_metadata_body:route:/members/7";
    const source: AppElements = {
      ...metadata(false),
      "__vinext_route_head:route:/members/7": "member head",
      [bodyId]: "member tags",
      "page:/members/7": "member page",
    };

    const withHead = supplyRetainedElements(
      {
        ...metadata(true),
        [AppElementsWire.keys.retainedElementIds]: ["page:/members/7", bodyId],
        "__vinext_route_head:route:/members/7": "photo head",
      },
      source,
    );
    expect(withHead["page:/members/7"]).toBe("member page");
    expect(withHead["__vinext_route_head:route:/members/7"]).toBe("photo head");
    expect(Object.hasOwn(withHead, bodyId)).toBe(false);

    // A payload that leaves the head to the client takes the pair together.
    const withoutHead = supplyRetainedElements(
      {
        ...metadata(true),
        [AppElementsWire.keys.retainedElementIds]: [
          "page:/members/7",
          "__vinext_route_head:route:/members/7",
          bodyId,
        ],
      },
      source,
    );
    expect(withoutHead["__vinext_route_head:route:/members/7"]).toBe("member head");
    expect(withoutHead[bodyId]).toBe("member tags");
  });

  it("supplies retained elements only from a render of the same route", () => {
    const primary: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        interception: {
          sourceMatchedUrl: "/members/7",
          sourceRouteId: "route:/members/7",
          slotId: "slot:modal:/members",
          targetMatchedUrl: "/photos/1",
          targetRouteId: "route:/photos/1",
        },
        interceptionContext: "/members/7",
        layoutIds: ["layout:/", "layout:/members"],
        rootLayoutTreePath: "/",
        routeId: "route:/members/7",
        slotBindings: [],
      }),
      [AppElementsWire.keys.retainedElementIds]: ["page:/members/7"],
    };
    const other: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: ["layout:/", "layout:/members"],
        rootLayoutTreePath: "/",
        routeId: "route:/members/8",
        slotBindings: [],
      }),
      "page:/members/7": "stale member page",
    };

    expect(mergeRefreshedParallelSlot(primary, other)).toBe(primary);
  });

  describe("a traversal's render of its intercepted source page", () => {
    const interception = {
      sourceMatchedUrl: "/members/7",
      sourceRouteId: "route:/members/7",
      slotId: "slot:modal:/members",
      targetMatchedUrl: "/photos/1",
      targetRouteId: "route:/photos/1",
    };
    const source: AppElements = {
      ...AppElementsWire.createMetadataEntries({
        interceptionContext: null,
        layoutIds: ["layout:/", "layout:/members"],
        rootLayoutTreePath: "/",
        routeId: "route:/members/7",
        slotBindings: [
          {
            activeRouteId: "route:/members/7",
            ownerLayoutId: "layout:/",
            slotId: "slot:children:/",
            state: "active",
          },
          { ownerLayoutId: "layout:/members", slotId: "slot:modal:/members", state: "default" },
        ],
      }),
      "layout:/members": "members layout",
      "page:/members/7": "member page",
      "route:/members/7": "source route",
      "slot:children:/": "members children",
      "slot:modal:/members": "modal default",
    };

    function createIntercepted(overrides: Partial<typeof interception> = {}): AppElements {
      return {
        ...AppElementsWire.createMetadataEntries({
          interception: { ...interception, ...overrides },
          interceptionContext: "/members/7",
          layoutIds: ["layout:/", "layout:/members"],
          rootLayoutTreePath: "/",
          routeId: overrides.sourceRouteId ?? interception.sourceRouteId,
          slotBindings: [
            {
              activeRouteId: "route:/photos/1",
              interceptionId: "interception:modal",
              interceptionSourceMatchedUrl: "/members/7",
              ownerLayoutId: "layout:/members",
              slotId: "slot:modal:/members",
              state: "active",
            },
          ],
        }),
        [AppElementsWire.keys.retainedElementIds]: ["page:/members/7", "slot:children:/"],
        "route:/members/7": "intercepted route",
        "slot:modal:/members": "photo modal",
      };
    }

    it("goes beneath the intercept the server rendered for that source", () => {
      const result = mergeInterceptionSourceRefresh(createIntercepted(), source);

      expect(result["page:/members/7"]).toBe("member page");
      expect(result["slot:children:/"]).toBe("members children");
      expect(result["slot:modal:/members"]).toBe("photo modal");
      expect(AppElementsWire.readMetadata(result).interception).toEqual(interception);
    });

    // The source page fills the tree beneath the intercept, but a slot the
    // client kept from another URL, here an intercept kept from /items/1, stays
    // as the current payload shows it: the source's own render of that slot
    // never replaces it.
    it("leaves a slot kept from another URL to the current payload", () => {
      const drawerBinding = {
        activeRouteId: "route:/items/1",
        interceptionId: "interception:drawer",
        interceptionSourceMatchedUrl: "/members/7",
        ownerLayoutId: "layout:/members",
        refreshPathAndSearch: "/items/1",
        slotId: "slot:drawer:/members",
        state: "active",
      } satisfies AppElementsSlotBinding;
      const intercepted = createIntercepted();
      const primary: AppElements = {
        ...intercepted,
        ...AppElementsWire.createMetadataEntries({
          bfcacheSegmentIdentities: { "slot:drawer:/members": "items drawer identity" },
          interception,
          interceptionContext: "/members/7",
          layoutIds: ["layout:/", "layout:/members"],
          rootLayoutTreePath: "/",
          routeId: interception.sourceRouteId,
          slotBindings: [...AppElementsWire.readMetadata(intercepted).slotBindings, drawerBinding],
        }),
        [AppElementsWire.keys.retainedElementIds]: ["page:/members/7", "slot:children:/"],
        "slot:drawer:/members": "items drawer",
      };
      const sourceDrawerBinding = {
        activeRouteId: "route:/members/7",
        ownerLayoutId: "layout:/members",
        refreshPathAndSearch: "/members/7",
        slotId: "slot:drawer:/members",
        state: "active",
      } satisfies AppElementsSlotBinding;
      const sourceWithDrawer: AppElements = {
        ...source,
        ...AppElementsWire.createMetadataEntries({
          bfcacheSegmentIdentities: { "slot:drawer:/members": "source drawer identity" },
          interceptionContext: null,
          layoutIds: ["layout:/", "layout:/members"],
          rootLayoutTreePath: "/",
          routeId: "route:/members/7",
          slotBindings: [...AppElementsWire.readMetadata(source).slotBindings, sourceDrawerBinding],
        }),
        "slot:drawer:/members": "source drawer",
      };
      const keptSlots = resolveKeptSlots(AppElementsWire.readMetadata(primary).slotBindings);

      const result = mergeInterceptionSourceRefresh(primary, sourceWithDrawer, keptSlots);

      expect(result["page:/members/7"]).toBe("member page");
      expect(result["slot:children:/"]).toBe("members children");
      expect(result["slot:modal:/members"]).toBe("photo modal");
      expect(result["slot:drawer:/members"]).toBe("items drawer");
      const resultMetadata = AppElementsWire.readMetadata(result);
      expect(resultMetadata.bfcacheSegmentIdentities["slot:drawer:/members"]).toBe(
        "items drawer identity",
      );
      expect(
        resultMetadata.slotBindings.filter((binding) => binding.slotId === "slot:drawer:/members"),
      ).toEqual([drawerBinding]);
      // A slot the client kept from the source's URL takes the source's render.
      const sourceKeptResult = mergeInterceptionSourceRefresh(
        primary,
        sourceWithDrawer,
        new Map([
          ...keptSlots,
          ["slot:drawer:/members", { intercepted: false, pathAndSearch: "/members/7" }],
        ]),
      );
      expect(sourceKeptResult["slot:drawer:/members"]).toBe("source drawer");
    });

    // A decoded source render names the URL it was fetched from on each of its
    // active bindings.
    function sourceWith(
      extraBindings: AppElementsSlotBinding[],
      extraElements: Record<string, string>,
    ): AppElements {
      return {
        ...source,
        ...AppElementsWire.createMetadataEntries({
          interceptionContext: null,
          layoutIds: ["layout:/", "layout:/members"],
          rootLayoutTreePath: "/",
          routeId: "route:/members/7",
          slotBindings: [
            ...AppElementsWire.readMetadata(source).slotBindings.map((binding) =>
              binding.state === "active"
                ? { ...binding, refreshPathAndSearch: "/members/7" }
                : binding,
            ),
            ...extraBindings,
          ],
        }),
        ...extraElements,
      };
    }

    function interceptedWith(
      extraBindings: AppElementsSlotBinding[],
      extraElements: Record<string, string>,
    ): AppElements {
      const intercepted = createIntercepted();
      return {
        ...intercepted,
        ...AppElementsWire.createMetadataEntries({
          interception,
          interceptionContext: "/members/7",
          layoutIds: ["layout:/", "layout:/members"],
          rootLayoutTreePath: "/",
          routeId: interception.sourceRouteId,
          slotBindings: [
            ...AppElementsWire.readMetadata(intercepted).slotBindings,
            ...extraBindings,
          ],
        }),
        [AppElementsWire.keys.retainedElementIds]: ["page:/members/7", "slot:children:/"],
        ...extraElements,
      };
    }

    // A traversal's entry can name a slot as kept from another URL while the
    // payload shows it as a default it left out, the slot being mounted
    // already: the slot keeps its binding, and the source's render of it goes
    // with neither its element nor its binding.
    it("keeps a default binding the current payload shows for a slot kept elsewhere", () => {
      const defaultDrawer = {
        ownerLayoutId: "layout:/members",
        slotId: "slot:drawer:/members",
        state: "default",
      } satisfies AppElementsSlotBinding;
      const primary = interceptedWith([defaultDrawer], {});
      const sourceRender = sourceWith(
        [
          {
            activeRouteId: "route:/members/7",
            ownerLayoutId: "layout:/members",
            refreshPathAndSearch: "/members/7",
            slotId: "slot:drawer:/members",
            state: "active",
          },
        ],
        { "slot:drawer:/members": "source drawer" },
      );
      const keptSlots = new Map([
        ["slot:modal:/members", { intercepted: true, pathAndSearch: "/photos/1" }],
        ["slot:drawer:/members", { intercepted: true, pathAndSearch: "/items/1" }],
      ]);

      const result = mergeInterceptionSourceRefresh(primary, sourceRender, keptSlots);

      expect(result["slot:children:/"]).toBe("members children");
      expect(result["page:/members/7"]).toBe("member page");
      expect(result["slot:modal:/members"]).toBe("photo modal");
      expect(Object.hasOwn(result, "slot:drawer:/members")).toBe(false);
      expect(
        AppElementsWire.readMetadata(result).slotBindings.filter(
          (binding) => binding.slotId === "slot:drawer:/members",
        ),
      ).toEqual([defaultDrawer]);
    });

    // The source's root children carrier fills the source tree beneath the
    // intercept, and is promoted into the current render's one unmatched
    // children slot only when the client kept that slot from the source's URL,
    // or the state names no URL for it.
    it("promotes the source's carrier only into a slot kept from its URL", () => {
      const unmatchedChildren = {
        ownerLayoutId: "layout:/members",
        slotId: "slot:children:/members",
        state: "unmatched",
      } satisfies AppElementsSlotBinding;
      const primary = interceptedWith([unmatchedChildren], {
        "slot:children:/members": AppElementsWire.unmatchedSlotValue,
      });
      const sourceRender = sourceWith([], {});
      const modalKept: [string, { intercepted: boolean; pathAndSearch: string }] = [
        "slot:modal:/members",
        { intercepted: true, pathAndSearch: "/photos/1" },
      ];
      const keptAt = (pathAndSearch: string) =>
        new Map([modalKept, ["slot:children:/members", { intercepted: false, pathAndSearch }]]);

      const elsewhere = mergeInterceptionSourceRefresh(primary, sourceRender, keptAt("/other"));
      expect(elsewhere["slot:children:/"]).toBe("members children");
      expect(elsewhere["slot:children:/members"]).toBe(AppElementsWire.unmatchedSlotValue);
      expect(
        AppElementsWire.readMetadata(elsewhere).slotBindings.filter(
          (binding) => binding.slotId === "slot:children:/members",
        ),
      ).toEqual([unmatchedChildren]);

      const fromSource = mergeInterceptionSourceRefresh(
        primary,
        sourceRender,
        keptAt("/members/7"),
      );
      expect(fromSource["slot:children:/members"]).toBe("members children");

      const unnamed = mergeInterceptionSourceRefresh(primary, sourceRender, new Map([modalKept]));
      expect(unnamed["slot:children:/members"]).toBe("members children");
    });

    // The server renders the target whole when it doesn't intercept it from
    // the entry's source, as when the history entry names another source.
    it("leaves a payload the server rendered without the intercept as it was", () => {
      const primary: AppElements = {
        ...AppElementsWire.createMetadataEntries({
          interceptionContext: null,
          layoutIds: ["layout:/"],
          rootLayoutTreePath: "/",
          routeId: "route:/photos/1",
          slotBindings: [
            {
              activeRouteId: "route:/photos/1",
              ownerLayoutId: "layout:/",
              slotId: "slot:children:/",
              state: "active",
            },
          ],
        }),
        "page:/photos/1": "photo page",
        "route:/photos/1": "photo route",
        "slot:children:/": "photo children",
      };

      expect(mergeInterceptionSourceRefresh(primary, source)).toBe(primary);
    });

    it("leaves an intercept proved for another source as it was", () => {
      const primary = createIntercepted({
        sourceMatchedUrl: "/members/8",
        sourceRouteId: "route:/members/8",
      });

      expect(mergeInterceptionSourceRefresh(primary, source)).toBe(primary);
    });

    // A refresh, a server action's re-render and a traversal each fan out to
    // the source page an intercepted state names, its previousNextUrl.
    describe("in a refresh fan-out", () => {
      const refreshUrl = new URL("https://example.com/photos/1");
      const photoPage: AppElements = {
        ...AppElementsWire.createMetadataEntries({
          interceptionContext: null,
          layoutIds: ["layout:/"],
          rootLayoutTreePath: "/",
          routeId: "route:/photos/1",
          slotBindings: [
            {
              activeRouteId: "route:/photos/1",
              ownerLayoutId: "layout:/",
              slotId: "slot:children:/",
              state: "active",
            },
          ],
        }),
        "page:/photos/1": "photo page",
        "route:/photos/1": "photo route",
        "slot:children:/": "photo children",
      };

      it("puts the source page beneath the intercept the server rendered for it", () => {
        const fanOut = createInterceptionSourceRefreshMerge({
          previousNextUrl: "/members/7",
          refreshUrl,
        });

        const result = fanOut.merge(createIntercepted(), fanOut.track("/members/7", source));

        expect(result["page:/members/7"]).toBe("member page");
        expect(result["slot:modal:/members"]).toBe("photo modal");
      });

      it.each([
        ["the server didn't intercept", () => photoPage],
        [
          "the server intercepted from another source",
          () =>
            createIntercepted({
              sourceMatchedUrl: "/members/8",
              sourceRouteId: "route:/members/8",
            }),
        ],
      ])("leaves the payload as it was when %s", (_case, createPrimary) => {
        const fanOut = createInterceptionSourceRefreshMerge({
          previousNextUrl: "/members/7",
          refreshUrl,
        });
        const primary = createPrimary();

        expect(fanOut.merge(primary, fanOut.track("/members/7", source))).toBe(primary);
      });

      it("merges the other branches it keeps as before", () => {
        const fanOut = createInterceptionSourceRefreshMerge({
          previousNextUrl: "/members/7",
          refreshUrl,
        });
        const branch = fanOut.track("/members/7/sidebar", source);

        expect(fanOut.merge(photoPage, branch)).toEqual(
          mergeRefreshedParallelSlot(photoPage, branch),
        );
      });

      // A sibling intercept renders the intercepting route's own page, with no
      // interception proof, so its entry's source page is never fetched for a
      // refresh, and a traversal back to it neither waits for nor fails with
      // one it started.
      it("takes no source page for a sibling intercept's payload", () => {
        const sibling: AppElements = {
          ...AppElementsWire.createMetadataEntries({
            interceptionContext: "/members/7",
            layoutIds: ["layout:/"],
            rootLayoutTreePath: "/",
            routeId: "route:/photos/1",
            sourcePage: "/members/(..)photos/[id]/page",
          }),
          "page:/photos/1": "photo modal page",
        };
        const state = { previousNextUrl: "/members/7", slotBindings: [] };
        expect(
          resolvePersistedSourcePageRefreshes({
            basePath: "",
            refreshUrl,
            state: { ...state, elements: sibling },
          }),
        ).toEqual([]);
        expect(
          resolvePersistedSourcePageRefreshes({
            basePath: "",
            refreshUrl,
            state: { ...state, elements: createIntercepted() },
          }),
        ).toEqual(["/members/7"]);

        const fanOut = createInterceptionSourceRefreshMerge({
          previousNextUrl: "/members/7",
          refreshUrl,
        });
        expect(fanOut.takes("/members/7", sibling)).toBe(false);
        expect(fanOut.takes("/members/7", createIntercepted())).toBe(true);
        expect(fanOut.takes("/members/7/sidebar", sibling)).toBe(true);
        expect(fanOut.merge(sibling, fanOut.track("/members/7", sibling))).toBe(sibling);
      });

      // The source page is fetched beside the payload. A payload that doesn't
      // take it, as a sibling intercept's, cancels that request rather than
      // leaving it running past the navigation.
      it("cancels the source page's request for a payload that doesn't take it", async () => {
        const sibling: AppElements = {
          ...AppElementsWire.createMetadataEntries({
            interceptionContext: "/members/7",
            layoutIds: ["layout:/"],
            rootLayoutTreePath: "/",
            routeId: "route:/photos/1",
            sourcePage: "/members/(..)photos/[id]/page",
          }),
        };
        const fanOut = createInterceptionSourceRefreshMerge({
          previousNextUrl: "/members/7",
          refreshUrl,
        });
        const start = (primary: Promise<AppElements>, response: Promise<AppElements>) => {
          const signals: AbortSignal[] = [];
          const navigation = new AbortController();
          const loaded = fanOut.load("/members/7", primary, (signal) => {
            signals.push(signal);
            return response;
          })(navigation.signal);
          return { loaded, navigation, signals };
        };

        // Fetched at once, before the payload arrives.
        let resolvePrimary!: (elements: AppElements) => void;
        const hanging = new Promise<AppElements>(() => {});
        const skipped = start(
          new Promise((resolve) => {
            resolvePrimary = resolve;
          }),
          hanging,
        );
        expect(skipped.signals).toHaveLength(1);
        resolvePrimary(sibling);
        const skippedRender = await skipped.loaded;
        expect(skipped.signals[0].aborted).toBe(true);
        expect(fanOut.merge(sibling, skippedRender)).toBe(sibling);

        // A payload with the intercept waits for it, and a later navigation
        // still cancels it.
        const intercepted = start(Promise.resolve(createIntercepted()), Promise.resolve(source));
        expect(fanOut.merge(createIntercepted(), await intercepted.loaded)["page:/members/7"]).toBe(
          "member page",
        );
        expect(intercepted.signals[0].aborted).toBe(false);
        const pending = start(Promise.resolve(createIntercepted()), hanging);
        pending.navigation.abort();
        expect(pending.signals[0].aborted).toBe(true);

        // A payload that fails cancels it too.
        const failed = start(Promise.reject(new Error("payload failed")), hanging);
        await expect(failed.loaded).rejects.toThrow("payload failed");
        expect(failed.signals[0].aborted).toBe(true);
      });
    });
  });

  describe("an intercepted payload's own source tree", () => {
    function createPayload(options: {
      elements?: AppElements;
      skippedLayoutIds?: readonly string[];
    }): AppElements {
      return {
        ...AppElementsWire.createMetadataEntries({
          interception: {
            sourceMatchedUrl: "/feed",
            sourceRouteId: "route:/feed",
            slotId: "slot:modal:/feed",
            targetMatchedUrl: "/photos/42",
            targetRouteId: "route:/photos/42",
          },
          interceptionContext: "/feed",
          layoutIds: ["layout:/", "layout:/feed"],
          rootLayoutTreePath: "/",
          routeId: "route:/feed",
          slotBindings: [
            {
              activeRouteId: "route:/photos/42",
              ownerLayoutId: "layout:/feed",
              slotId: "slot:modal:/feed",
              state: "active",
            },
          ],
        }),
        [AppElementsWire.keys.retainedElementIds]: ["page:/feed"],
        [AppElementsWire.keys.skippedLayoutIds]: options.skippedLayoutIds ?? [],
        "route:/feed": "intercepted route",
        "slot:modal:/feed": "photo modal",
        ...options.elements,
      };
    }

    it("is held once the payload carries the slot's layout and every retained element", () => {
      expect(
        holdsInterceptionSourceTree(
          createPayload({ elements: { "layout:/feed": "feed layout", "page:/feed": "feed" } }),
        ),
      ).toBe(true);
    });

    it.each([
      ["a retained element", { elements: { "layout:/feed": "feed layout" } }],
      ["the slot's layout", { elements: { "page:/feed": "feed" } }],
      [
        "a skipped layout",
        {
          elements: { "layout:/feed": "feed layout", "page:/feed": "feed" },
          skippedLayoutIds: ["layout:/"],
        },
      ],
    ])("is not held without %s", (_missing, options) => {
      expect(holdsInterceptionSourceTree(createPayload(options))).toBe(false);
    });
  });

  it("merges all successful active branches", async () => {
    await expect(
      resolveSupplementalRefreshes({
        merge: (current, supplemental) => [...current, ...supplemental],
        primary: Promise.resolve(["children"]),
        signal: new AbortController().signal,
        supplemental: [async () => ["modal"], async () => ["drawer"]],
      }),
    ).resolves.toEqual({
      degraded: false,
      value: ["children", "modal", "drawer"],
    });
  });

  it("keeps the primary payload atomically when one branch fails", async () => {
    await expect(
      resolveSupplementalRefreshes({
        merge: (current, supplemental) => [...current, ...supplemental],
        primary: Promise.resolve(["children"]),
        signal: new AbortController().signal,
        supplemental: [
          async () => ["modal"],
          async () => {
            throw new Error("drawer failed");
          },
        ],
      }),
    ).resolves.toEqual({ degraded: true, reason: "failed", value: ["children"] });
  });

  it("times out supplemental work without exposing a partial merge", async () => {
    vi.useFakeTimers();
    const result = resolveSupplementalRefreshes({
      merge: (current, supplemental) => [...current, ...supplemental],
      primary: Promise.resolve(["children"]),
      signal: new AbortController().signal,
      supplemental: [
        (signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      ],
      timeoutMs: 5,
    });

    await vi.advanceTimersByTimeAsync(5);
    await expect(result).resolves.toEqual({
      degraded: true,
      reason: "timeout",
      value: ["children"],
    });
  });

  it("aborts supplemental work when a newer navigation wins", async () => {
    const coordinator = createSupplementalRefreshCoordinator();
    const refresh = coordinator.begin({ activeNavigationId: 4, startedNavigationId: 4 });
    const result = resolveSupplementalRefreshes({
      merge: (current, supplemental) => current + supplemental,
      primary: Promise.resolve("children"),
      signal: refresh.signal,
      supplemental: [
        (signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      ],
    });

    coordinator.abortAll();
    await expect(result).resolves.toEqual({
      degraded: true,
      reason: "aborted",
      value: "children",
    });
    refresh.finish();
  });

  it("rejects degraded router refreshes so recovery stays atomic", () => {
    for (const reason of ["failed", "timeout"] as const) {
      expect(() =>
        requireCompleteSupplementalRefresh({ degraded: true, reason, value: "children" }),
      ).toThrow(expect.objectContaining<Partial<SupplementalRefreshError>>({ reason }));
    }

    expect(requireCompleteSupplementalRefresh({ degraded: false, value: "children+modal" })).toBe(
      "children+modal",
    );
  });

  it("keeps the complete current tree and retries failed server-action fan-out", () => {
    expect(
      resolveServerActionSupplementalRefresh(
        { degraded: true, reason: "failed", value: "partial-primary" },
        "complete-current-tree",
      ),
    ).toEqual({ retry: true, value: "complete-current-tree" });
    expect(
      resolveServerActionSupplementalRefresh(
        { degraded: true, reason: "timeout", value: "partial-primary" },
        "complete-current-tree",
      ),
    ).toEqual({ retry: true, value: "complete-current-tree" });
  });

  it("does not retry a server-action fan-out cancelled by newer navigation", () => {
    expect(
      resolveServerActionSupplementalRefresh(
        { degraded: true, reason: "aborted", value: "partial-primary" },
        "complete-current-tree",
      ),
    ).toEqual({ retry: false, value: "complete-current-tree" });
    expect(
      resolveServerActionSupplementalRefresh(
        { degraded: false, value: "complete-refreshed-tree" },
        "complete-current-tree",
      ),
    ).toEqual({ retry: false, value: "complete-refreshed-tree" });
  });
});
