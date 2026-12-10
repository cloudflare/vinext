import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createFromFetch } from "@vitejs/plugin-rsc/browser";
import { createClientNavigationRenderSnapshot } from "../packages/vinext/src/shims/navigation.js";
import { createServerActionInitiationSnapshot } from "../packages/vinext/src/server/app-browser-action-result.js";
import { invokeClientServerAction } from "../packages/vinext/src/server/app-browser-server-action-client.js";
import type { AppRouterState } from "../packages/vinext/src/server/app-browser-state.js";
import {
  AppElementsWire,
  normalizeAppElements,
} from "../packages/vinext/src/server/app-elements.js";
import { VINEXT_RSC_COMPATIBILITY_ID_HEADER } from "../packages/vinext/src/server/app-rsc-cache-busting.js";
import {
  ACTION_REDIRECT_HEADER,
  ACTION_REDIRECT_STATUS_HEADER,
  ACTION_REVALIDATED_HEADER,
  VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
} from "../packages/vinext/src/server/headers.js";
import { navigationPlanner } from "../packages/vinext/src/server/navigation-planner.js";

vi.mock("@vitejs/plugin-rsc/browser", () => ({
  createFromFetch: vi.fn(),
  createTemporaryReferenceSet: vi.fn(() => new Map()),
  encodeReply: vi.fn(async () => "encoded-action-args"),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("app browser server action client", () => {
  // A "/.//" target names a "//" pathname on the app origin, so the thrown
  // redirect digest keeps its "/." prefix rather than a protocol-relative URL.
  it.each([
    ["/target", "https://example.com/target", "/target"],
    [
      "/.//other.invalid/landing",
      "https://example.com//other.invalid/landing",
      "/.//other.invalid/landing",
    ],
  ])(
    "commits a raw full-tree Flight payload from an internal action redirect to %s",
    async (target, href, digestUrl) => {
      const wireElements = AppElementsWire.createMetadataEntries({
        interception: null,
        interceptionContext: null,
        layoutIds: [AppElementsWire.encodeLayoutId("/")],
        rootLayoutTreePath: "/",
        routeId: AppElementsWire.encodeRouteId("/target", null),
        slotBindings: [],
      });
      const elements = normalizeAppElements(wireElements);
      const routerState: AppRouterState = {
        activeOperation: null,
        bfcacheIds: {},
        elements,
        interception: null,
        interceptionContext: null,
        layoutIds: [AppElementsWire.encodeLayoutId("/")],
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/source", {}),
        previousNextUrl: null,
        renderId: 0,
        rootLayoutTreePath: "/",
        routeId: AppElementsWire.encodeRouteId("/source", null),
        slotBindings: [],
        visibleCommitVersion: 0,
      };
      vi.stubGlobal("window", {
        location: { href: "https://example.com/source", origin: "https://example.com" },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response("flight", {
            status: 303,
            headers: {
              [ACTION_REDIRECT_HEADER]: target,
              // The target's render, rewritten from /target to /page?q=rewritten.
              [VINEXT_RENDERED_PATH_AND_SEARCH_HEADER]: encodeURIComponent("/page?q=rewritten"),
              "content-type": "text/x-component",
            },
          }),
        ),
      );
      vi.mocked(createFromFetch).mockResolvedValueOnce(wireElements);
      const renderRedirectPayload = vi.fn();
      const performHardNavigation = vi.fn();

      await expect(
        invokeClientServerAction(
          "action-id",
          [],
          createServerActionInitiationSnapshot({
            href: "https://example.com/source",
            navigationId: 1,
            routerState,
          }),
          {
            basePath: "",
            clearClientNavigationCaches: vi.fn(),
            clearDynamicClientNavigationCaches: vi.fn(),
            clientRscCompatibilityId: null,
            commitSameUrlNavigatePayload: vi.fn(),
            navigationPlanner,
            notifyDiscardedServerActionRevalidation: vi.fn(),
            ownsRouterForServerAction: () => true,
            performHardNavigation,
            renderRedirectPayload,
            syncCurrentHistoryState: vi.fn(),
            syncServerActionHttpFallbackHead: vi.fn(),
          },
        ),
      ).rejects.toMatchObject({ digest: `NEXT_REDIRECT;push;${digestUrl};307;`, handled: true });

      expect(renderRedirectPayload).toHaveBeenCalledWith(
        normalizeAppElements(wireElements),
        // Client pages in the target read the query it rendered with.
        expect.objectContaining({
          href,
          renderedPathAndSearch: "/page?q=rewritten",
        }),
        expect.any(Object),
        "none",
      );
      expect(performHardNavigation).not.toHaveBeenCalled();
    },
  );

  // A queued action runs on a navigation's destination before its URL commits,
  // so a relative redirect resolves against the destination, as Next.js
  // resolves it against the action queue state's canonicalUrl.
  it("resolves a relative action redirect against the URL the action was posted from", async () => {
    const wireElements = AppElementsWire.createMetadataEntries({
      interception: null,
      interceptionContext: null,
      layoutIds: [AppElementsWire.encodeLayoutId("/")],
      rootLayoutTreePath: "/",
      routeId: AppElementsWire.encodeRouteId("/destination/subpage", null),
      slotBindings: [],
    });
    const elements = normalizeAppElements(wireElements);
    const routerState: AppRouterState = {
      activeOperation: null,
      bfcacheIds: {},
      elements,
      interception: null,
      interceptionContext: null,
      layoutIds: [AppElementsWire.encodeLayoutId("/")],
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/destination",
        {},
      ),
      previousNextUrl: null,
      renderId: 0,
      rootLayoutTreePath: "/",
      routeId: AppElementsWire.encodeRouteId("/destination", null),
      slotBindings: [],
      visibleCommitVersion: 0,
    };
    // The navigation to /destination has not committed its URL yet.
    vi.stubGlobal("window", {
      location: { href: "https://example.com/source", origin: "https://example.com" },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("flight", {
          status: 303,
          headers: {
            [ACTION_REDIRECT_HEADER]: "./subpage",
            "content-type": "text/x-component",
          },
        }),
      ),
    );
    vi.mocked(createFromFetch).mockResolvedValueOnce(wireElements);
    const renderRedirectPayload = vi.fn();

    await expect(
      invokeClientServerAction(
        "action-id",
        [],
        createServerActionInitiationSnapshot({
          href: "https://example.com/destination",
          navigationId: 1,
          routerState,
        }),
        {
          basePath: "",
          clearClientNavigationCaches: vi.fn(),
          clearDynamicClientNavigationCaches: vi.fn(),
          clientRscCompatibilityId: null,
          commitSameUrlNavigatePayload: vi.fn(),
          navigationPlanner,
          notifyDiscardedServerActionRevalidation: vi.fn(),
          ownsRouterForServerAction: () => true,
          performHardNavigation: vi.fn(),
          renderRedirectPayload,
          syncCurrentHistoryState: vi.fn(),
          syncServerActionHttpFallbackHead: vi.fn(),
        },
      ),
    ).rejects.toMatchObject({ digest: "NEXT_REDIRECT;push;/destination/subpage;307;" });

    expect(renderRedirectPayload).toHaveBeenCalledWith(
      elements,
      expect.objectContaining({ href: "https://example.com/destination/subpage" }),
      expect.any(Object),
      "none",
    );
  });

  // The browser would resolve the raw header against the visible URL.
  it("loads a relative document redirect at the URL it resolved against the action's URL", async () => {
    vi.stubGlobal("window", {
      location: {
        href: "https://example.com/app/deep/deeper/source",
        origin: "https://example.com",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(null, {
          status: 303,
          headers: { [ACTION_REDIRECT_HEADER]: "../../outside", "content-type": "text/plain" },
        }),
      ),
    );
    const performHardNavigation = vi.fn();

    await expect(
      invokeClientServerAction(
        "action-id",
        [],
        createServerActionInitiationSnapshot({
          href: "https://example.com/app/dest",
          navigationId: 1,
          routerState: createActionTestRouterState(),
        }),
        {
          basePath: "/app",
          clearClientNavigationCaches: vi.fn(),
          clearDynamicClientNavigationCaches: vi.fn(),
          clientRscCompatibilityId: null,
          commitSameUrlNavigatePayload: vi.fn(),
          navigationPlanner,
          notifyDiscardedServerActionRevalidation: vi.fn(),
          ownsRouterForServerAction: () => true,
          performHardNavigation,
          renderRedirectPayload: vi.fn(),
          syncCurrentHistoryState: vi.fn(),
          syncServerActionHttpFallbackHead: vi.fn(),
        },
      ),
    ).rejects.toMatchObject({ digest: "NEXT_REDIRECT;push;/outside;307;", handled: true });

    expect(performHardNavigation).toHaveBeenCalledWith("https://example.com/outside");
  });

  it("uses action state captured before the lazy client loads", async () => {
    const elements = normalizeAppElements(
      AppElementsWire.createMetadataEntries({
        interception: null,
        interceptionContext: null,
        layoutIds: [AppElementsWire.encodeLayoutId("/")],
        rootLayoutTreePath: "/",
        routeId: "route:/original",
        slotBindings: [],
      }),
    );
    const routerState: AppRouterState = {
      activeOperation: null,
      bfcacheIds: {},
      elements,
      interception: null,
      interceptionContext: null,
      layoutIds: [AppElementsWire.encodeLayoutId("/")],
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/original", {}),
      previousNextUrl: null,
      renderId: 0,
      rootLayoutTreePath: "/",
      routeId: "route:/original",
      slotBindings: [],
      visibleCommitVersion: 0,
    };
    const actionInitiation = createServerActionInitiationSnapshot({
      href: "https://example.com/original?tab=1",
      navigationId: 42,
      routerState,
    });
    vi.stubGlobal("window", {
      location: {
        href: "https://example.com/newer",
        origin: "https://example.com",
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 303,
        headers: {
          [ACTION_REDIRECT_HEADER]: "/target",
          "content-type": "text/plain",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      invokeClientServerAction("action-id", [], actionInitiation, {
        basePath: "",
        clearClientNavigationCaches: vi.fn(),
        clearDynamicClientNavigationCaches: vi.fn(),
        clientRscCompatibilityId: null,
        commitSameUrlNavigatePayload: vi.fn(),
        navigationPlanner,
        notifyDiscardedServerActionRevalidation: vi.fn(),
        ownsRouterForServerAction: () => true,
        performHardNavigation: vi.fn(),
        renderRedirectPayload: vi.fn(),
        syncCurrentHistoryState: vi.fn(),
        syncServerActionHttpFallbackHead: vi.fn(),
      }),
    ).rejects.toMatchObject({ digest: "NEXT_REDIRECT;push;/target;307;" });

    expect(fetchMock).toHaveBeenCalledWith(
      "/original?tab=1",
      expect.objectContaining({ method: "POST" }),
    );
  });

  // Ported from Next.js: test/e2e/app-dir/app-basepath/index.test.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/app-basepath/index.test.ts
  it.each([
    "https://example.com/outsideBasePath",
    // A same-origin target is followed with its canonical pathname.
    "/%6FutsideBasePath",
  ])("hard navigates for same-origin action redirects outside basePath (%s)", async (target) => {
    const elements = normalizeAppElements(
      AppElementsWire.createMetadataEntries({
        interception: null,
        interceptionContext: null,
        layoutIds: [AppElementsWire.encodeLayoutId("/")],
        rootLayoutTreePath: "/",
        routeId: "route:/client",
        slotBindings: [],
      }),
    );
    const routerState: AppRouterState = {
      activeOperation: null,
      bfcacheIds: {},
      elements,
      interception: null,
      interceptionContext: null,
      layoutIds: [AppElementsWire.encodeLayoutId("/")],
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/base/client",
        {},
      ),
      previousNextUrl: null,
      renderId: 0,
      rootLayoutTreePath: "/",
      routeId: "route:/client",
      slotBindings: [],
      visibleCommitVersion: 0,
    };
    const actionInitiation = createServerActionInitiationSnapshot({
      href: "https://example.com/base/client",
      navigationId: 1,
      routerState,
    });
    vi.stubGlobal("window", {
      location: {
        href: "https://example.com/base/client",
        origin: "https://example.com",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(null, {
          status: 303,
          headers: {
            [ACTION_REDIRECT_HEADER]: target,
            "content-type": "text/plain",
          },
        }),
      ),
    );
    const performHardNavigation = vi.fn();
    const renderRedirectPayload = vi.fn();

    await expect(
      invokeClientServerAction("action-id", [], actionInitiation, {
        basePath: "/base",
        clearClientNavigationCaches: vi.fn(),
        clearDynamicClientNavigationCaches: vi.fn(),
        clientRscCompatibilityId: null,
        commitSameUrlNavigatePayload: vi.fn(),
        navigationPlanner,
        notifyDiscardedServerActionRevalidation: vi.fn(),
        ownsRouterForServerAction: () => true,
        performHardNavigation,
        renderRedirectPayload,
        syncCurrentHistoryState: vi.fn(),
        syncServerActionHttpFallbackHead: vi.fn(),
      }),
    ).rejects.toMatchObject({
      digest: "NEXT_REDIRECT;push;/outsideBasePath;307;",
      handled: true,
    });

    // The document loads the resolved, canonical URL.
    expect(performHardNavigation).toHaveBeenCalledWith("https://example.com/outsideBasePath");
    expect(renderRedirectPayload).not.toHaveBeenCalled();
  });

  // Next.js parity contract: a fetch action that neither revalidates nor
  // redirects gets an empty Flight payload — the client resolves the action
  // value without committing a visible router update. The server omits `root`
  // for these responses (packages/vinext/src/server/app-server-action-execution.ts,
  // shouldSkipPageRendering), mirroring Next.js' skip-page-rendering decision:
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/action-handler.ts
  // and its client-side bail-out:
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/router-reducer/reducers/server-action-reducer.ts
  it("returns the action value without committing when the server omits the tree", async () => {
    const routerState = createActionTestRouterState();
    const actionInitiation = createServerActionInitiationSnapshot({
      href: "https://example.com/source",
      navigationId: 1,
      routerState,
    });
    vi.stubGlobal("window", {
      location: { href: "https://example.com/source", origin: "https://example.com" },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("flight", {
          status: 200,
          headers: { "content-type": "text/x-component" },
        }),
      ),
    );
    vi.mocked(createFromFetch).mockResolvedValueOnce({
      returnValue: { ok: true, data: "latest-form-state" },
    });
    const commitSameUrlNavigatePayload = vi.fn();
    const clearClientNavigationCaches = vi.fn();

    await expect(
      invokeClientServerAction("action-id", [], actionInitiation, {
        basePath: "",
        clearClientNavigationCaches,
        clearDynamicClientNavigationCaches: vi.fn(),
        clientRscCompatibilityId: null,
        commitSameUrlNavigatePayload,
        navigationPlanner,
        notifyDiscardedServerActionRevalidation: vi.fn(),
        ownsRouterForServerAction: () => true,
        performHardNavigation: vi.fn(),
        renderRedirectPayload: vi.fn(),
        syncCurrentHistoryState: vi.fn(),
        syncServerActionHttpFallbackHead: vi.fn(),
      }),
    ).resolves.toBe("latest-form-state");

    expect(commitSameUrlNavigatePayload).not.toHaveBeenCalled();
    expect(clearClientNavigationCaches).not.toHaveBeenCalled();
  });

  describe("compatible revalidating action responses without a tree", () => {
    function setUpForwardedResponse(ownsRouter: boolean) {
      vi.stubGlobal("window", {
        location: { href: "https://example.com/source?tab=billing", origin: "https://example.com" },
      });
      // A forwarded action revalidates but skips page rendering: the response
      // carries only its value, with the client's own compatibility id.
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response("flight", {
              status: 200,
              headers: {
                "content-type": "text/x-component",
                [VINEXT_RSC_COMPATIBILITY_ID_HEADER]: "current-deployment",
                [ACTION_REVALIDATED_HEADER]: "2",
              },
            }),
        ),
      );
      vi.mocked(createFromFetch).mockResolvedValueOnce({
        returnValue: { ok: true, data: "saved" },
      });
      const actionInitiation = createServerActionInitiationSnapshot({
        href: "https://example.com/source?tab=profile",
        navigationId: 1,
        routerState: createActionTestRouterState(),
      });
      const deps = {
        basePath: "",
        clearClientNavigationCaches: vi.fn(),
        clearDynamicClientNavigationCaches: vi.fn(),
        clientRscCompatibilityId: "current-deployment",
        commitSameUrlNavigatePayload: vi.fn(),
        navigationPlanner,
        notifyDiscardedServerActionRevalidation: vi.fn(),
        ownsRouterForServerAction: vi.fn(() => ownsRouter),
        performHardNavigation: vi.fn(),
        renderRedirectPayload: vi.fn(),
        syncCurrentHistoryState: vi.fn(),
        syncServerActionHttpFallbackHead: vi.fn(),
      };
      return { actionInitiation, deps };
    }

    it("refreshes what the action revalidated when a navigation superseded it", async () => {
      const { actionInitiation, deps } = setUpForwardedResponse(false);

      await expect(invokeClientServerAction("action-id", [], actionInitiation, deps)).resolves.toBe(
        "saved",
      );
      expect(deps.performHardNavigation).not.toHaveBeenCalled();
      expect(deps.commitSameUrlNavigatePayload).not.toHaveBeenCalled();
      expect(deps.clearDynamicClientNavigationCaches).toHaveBeenCalledTimes(1);
      expect(deps.notifyDiscardedServerActionRevalidation).toHaveBeenCalledWith("dynamicOnly");
    });

    it("refreshes what the action revalidated while the action owns the router", async () => {
      // Next.js navigates to the current URL for a revalidating response that
      // carries no Flight data.
      const { actionInitiation, deps } = setUpForwardedResponse(true);

      await expect(invokeClientServerAction("action-id", [], actionInitiation, deps)).resolves.toBe(
        "saved",
      );
      expect(deps.performHardNavigation).not.toHaveBeenCalled();
      expect(deps.commitSameUrlNavigatePayload).not.toHaveBeenCalled();
      expect(deps.notifyDiscardedServerActionRevalidation).toHaveBeenCalledWith("dynamicOnly");
    });
  });

  // Next.js marks a revalidating action before handling its redirect, and
  // refreshes once the queue discards it.
  it("discards a superseded compatible redirect and refreshes what the action revalidated", async () => {
    vi.stubGlobal("window", {
      location: { href: "https://example.com/source", origin: "https://example.com" },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("flight", {
            status: 303,
            headers: {
              "content-type": "text/x-component",
              [ACTION_REDIRECT_HEADER]: "/target",
              [ACTION_REVALIDATED_HEADER]: "1",
              [VINEXT_RSC_COMPATIBILITY_ID_HEADER]: "current-deployment",
            },
          }),
      ),
    );
    const deps = {
      basePath: "",
      clearClientNavigationCaches: vi.fn(),
      clearDynamicClientNavigationCaches: vi.fn(),
      clientRscCompatibilityId: "current-deployment",
      commitSameUrlNavigatePayload: vi.fn(),
      navigationPlanner,
      notifyDiscardedServerActionRevalidation: vi.fn(),
      ownsRouterForServerAction: vi.fn(() => false),
      performHardNavigation: vi.fn(),
      renderRedirectPayload: vi.fn(),
      syncCurrentHistoryState: vi.fn(),
      syncServerActionHttpFallbackHead: vi.fn(),
    };

    await expect(
      invokeClientServerAction(
        "action-id",
        [],
        createServerActionInitiationSnapshot({
          href: "https://example.com/source",
          navigationId: 1,
          routerState: createActionTestRouterState(),
        }),
        deps,
      ),
    ).rejects.toMatchObject({ digest: "NEXT_REDIRECT;push;/target;307;", handled: true });
    // The redirect's tree is never read, let alone rendered.
    expect(createFromFetch).not.toHaveBeenCalled();
    expect(deps.renderRedirectPayload).not.toHaveBeenCalled();
    expect(deps.performHardNavigation).not.toHaveBeenCalled();
    expect(deps.clearClientNavigationCaches).toHaveBeenCalledTimes(1);
    expect(deps.notifyDiscardedServerActionRevalidation).toHaveBeenCalledWith("staticAndDynamic");
  });

  describe("redirects of an action a navigation superseded", () => {
    function setUpRedirect(
      redirectHeaders: Record<string, string>,
      options: { basePath?: string; ownsRouter?: () => boolean } = {},
    ) {
      vi.stubGlobal("window", {
        location: { href: "https://example.com/source", origin: "https://example.com" },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response("flight", {
              status: 303,
              headers: {
                "content-type": "text/x-component",
                [ACTION_REVALIDATED_HEADER]: "2",
                [VINEXT_RSC_COMPATIBILITY_ID_HEADER]: "current-deployment",
                ...redirectHeaders,
              },
            }),
        ),
      );
      const deps = {
        basePath: options.basePath ?? "",
        clearClientNavigationCaches: vi.fn(),
        clearDynamicClientNavigationCaches: vi.fn(),
        clientRscCompatibilityId: "current-deployment",
        commitSameUrlNavigatePayload: vi.fn(),
        navigationPlanner,
        notifyDiscardedServerActionRevalidation: vi.fn(),
        ownsRouterForServerAction: vi.fn(options.ownsRouter ?? (() => false)),
        performHardNavigation: vi.fn(),
        renderRedirectPayload: vi.fn(),
        syncCurrentHistoryState: vi.fn(),
        syncServerActionHttpFallbackHead: vi.fn(),
      };
      const actionInitiation = createServerActionInitiationSnapshot({
        href: "https://example.com/source",
        navigationId: 1,
        routerState: createActionTestRouterState(),
      });
      return { actionInitiation, deps };
    }

    it.each([
      ["another origin", "https://other.example/landing", "", "https://other.example/landing"],
      ["outside the base path", "/elsewhere", "/app", "/elsewhere"],
    ])("does not load a redirect target on %s", async (_name, target, basePath, errorHref) => {
      const { actionInitiation, deps } = setUpRedirect(
        { [ACTION_REDIRECT_HEADER]: target },
        { basePath },
      );

      // As in Next.js, the caller still gets the handled redirect error.
      await expect(
        invokeClientServerAction("action-id", [], actionInitiation, deps),
      ).rejects.toMatchObject({ digest: `NEXT_REDIRECT;push;${errorHref};307;`, handled: true });
      expect(deps.performHardNavigation).not.toHaveBeenCalled();
      expect(deps.clearDynamicClientNavigationCaches).toHaveBeenCalledTimes(1);
      expect(deps.notifyDiscardedServerActionRevalidation).toHaveBeenCalledWith("dynamicOnly");
    });

    it.each([
      ["with", true],
      ["without", false],
    ])(
      "discards a redirect %s a tree when a navigation starts while its Flight body decodes",
      async (_name, withTree) => {
        let ownsRouter = true;
        const { actionInitiation, deps } = setUpRedirect(
          { [ACTION_REDIRECT_HEADER]: "/target" },
          { ownsRouter: () => ownsRouter },
        );
        vi.mocked(createFromFetch).mockImplementationOnce(async () => {
          ownsRouter = false;
          return withTree
            ? AppElementsWire.createMetadataEntries({
                interception: null,
                interceptionContext: null,
                layoutIds: [AppElementsWire.encodeLayoutId("/")],
                rootLayoutTreePath: "/",
                routeId: AppElementsWire.encodeRouteId("/target", null),
                slotBindings: [],
              })
            : { returnValue: { ok: true, data: null } };
        });

        await expect(
          invokeClientServerAction("action-id", [], actionInitiation, deps),
        ).rejects.toMatchObject({ digest: "NEXT_REDIRECT;push;/target;307;", handled: true });
        expect(deps.renderRedirectPayload).not.toHaveBeenCalled();
        expect(deps.performHardNavigation).not.toHaveBeenCalled();
        expect(deps.notifyDiscardedServerActionRevalidation).toHaveBeenCalledWith("dynamicOnly");
      },
    );
  });

  describe("incompatible action responses", () => {
    const sourceHref = "https://example.com/source?tab=profile";

    function setUpIncompatibleResponse(headers: Record<string, string> = {}) {
      vi.stubGlobal("window", {
        location: { href: "https://example.com/source?tab=billing", origin: "https://example.com" },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response("flight", {
              status: 200,
              headers: {
                "content-type": "text/x-component",
                [VINEXT_RSC_COMPATIBILITY_ID_HEADER]: "next-deployment",
                ...headers,
              },
            }),
        ),
      );
      const actionInitiation = createServerActionInitiationSnapshot({
        href: sourceHref,
        navigationId: 1,
        routerState: createActionTestRouterState(),
      });
      const deps = {
        basePath: "",
        clearClientNavigationCaches: vi.fn(),
        clearDynamicClientNavigationCaches: vi.fn(),
        clientRscCompatibilityId: "current-deployment",
        commitSameUrlNavigatePayload: vi.fn(),
        navigationPlanner,
        notifyDiscardedServerActionRevalidation: vi.fn(),
        // A navigation superseded the action: it owns what loads next, so the
        // action must not reload the page it came from.
        ownsRouterForServerAction: vi.fn(() => false),
        performHardNavigation: vi.fn(),
        renderRedirectPayload: vi.fn(),
        syncCurrentHistoryState: vi.fn(),
        syncServerActionHttpFallbackHead: vi.fn(),
      };
      return { actionInitiation, deps };
    }

    it("resolves a discarded action's value and hands its tree to the commit's ownership check", async () => {
      const { actionInitiation, deps } = setUpIncompatibleResponse({
        [ACTION_REVALIDATED_HEADER]: "1",
      });
      const wireElements = AppElementsWire.createMetadataEntries({
        interception: null,
        interceptionContext: null,
        layoutIds: [AppElementsWire.encodeLayoutId("/")],
        rootLayoutTreePath: "/",
        routeId: AppElementsWire.encodeRouteId("/source", null),
        slotBindings: [],
      });
      vi.mocked(createFromFetch).mockResolvedValueOnce({
        root: wireElements,
        returnValue: { ok: true, data: "saved" },
      });
      // The commit discards a tree the action does not own and resolves its value.
      deps.commitSameUrlNavigatePayload.mockImplementation(
        async (_elements: unknown, _initiation: unknown, returnValue?: { data: unknown }) =>
          returnValue?.data,
      );

      await expect(invokeClientServerAction("action-id", [], actionInitiation, deps)).resolves.toBe(
        "saved",
      );
      expect(deps.ownsRouterForServerAction).toHaveBeenCalledWith(actionInitiation);
      expect(deps.performHardNavigation).not.toHaveBeenCalled();
      expect(deps.clearClientNavigationCaches).toHaveBeenCalledTimes(1);
      expect(deps.commitSameUrlNavigatePayload).toHaveBeenCalledTimes(1);
      const [elementsArg, initiationArg, returnValueArg, revalidationArg] =
        deps.commitSameUrlNavigatePayload.mock.calls[0];
      await expect(elementsArg).resolves.toEqual(normalizeAppElements(wireElements));
      expect(initiationArg).toBe(actionInitiation);
      expect(returnValueArg).toEqual({ ok: true, data: "saved" });
      expect(revalidationArg).toBe("staticAndDynamic");
    });

    it("rejects with a discarded action's error", async () => {
      const { actionInitiation, deps } = setUpIncompatibleResponse({
        [ACTION_REVALIDATED_HEADER]: "2",
      });
      const thrown = new Error("action failed");
      vi.mocked(createFromFetch).mockResolvedValueOnce({
        returnValue: { ok: false, data: thrown },
      });

      await expect(invokeClientServerAction("action-id", [], actionInitiation, deps)).rejects.toBe(
        thrown,
      );
      expect(deps.performHardNavigation).not.toHaveBeenCalled();
      expect(deps.commitSameUrlNavigatePayload).not.toHaveBeenCalled();
      expect(deps.notifyDiscardedServerActionRevalidation).toHaveBeenCalledWith("dynamicOnly");
    });

    it("refreshes what a discarded forwarded action revalidated without a tree", async () => {
      // A forwarded action revalidates but skips page rendering: the response
      // carries only its value.
      const { actionInitiation, deps } = setUpIncompatibleResponse({
        [ACTION_REVALIDATED_HEADER]: "1",
      });
      vi.mocked(createFromFetch).mockResolvedValueOnce({
        returnValue: { ok: true, data: "saved" },
      });

      await expect(invokeClientServerAction("action-id", [], actionInitiation, deps)).resolves.toBe(
        "saved",
      );
      expect(deps.performHardNavigation).not.toHaveBeenCalled();
      expect(deps.commitSameUrlNavigatePayload).not.toHaveBeenCalled();
      expect(deps.clearClientNavigationCaches).toHaveBeenCalledTimes(1);
      expect(deps.notifyDiscardedServerActionRevalidation).toHaveBeenCalledWith("staticAndDynamic");
    });

    it("discards an incompatible redirect and refreshes what the action revalidated", async () => {
      const { actionInitiation, deps } = setUpIncompatibleResponse({
        [ACTION_REDIRECT_HEADER]: "/target",
        [ACTION_REVALIDATED_HEADER]: "1",
      });

      // As in Next.js, the caller still gets the handled redirect error.
      await expect(
        invokeClientServerAction("action-id", [], actionInitiation, deps),
      ).rejects.toMatchObject({
        digest: "NEXT_REDIRECT;push;/target;307;",
        handled: true,
      });
      expect(deps.performHardNavigation).not.toHaveBeenCalled();
      expect(deps.commitSameUrlNavigatePayload).not.toHaveBeenCalled();
      expect(createFromFetch).not.toHaveBeenCalled();
      expect(deps.clearClientNavigationCaches).toHaveBeenCalledTimes(1);
      expect(deps.notifyDiscardedServerActionRevalidation).toHaveBeenCalledWith("staticAndDynamic");
    });

    it("reloads the page the action was posted from while the action owns the router", async () => {
      const { actionInitiation, deps } = setUpIncompatibleResponse({
        [ACTION_REVALIDATED_HEADER]: "1",
      });
      deps.ownsRouterForServerAction.mockReturnValue(true);

      await expect(
        invokeClientServerAction("action-id", [], actionInitiation, deps),
      ).resolves.toBeUndefined();
      expect(deps.performHardNavigation).toHaveBeenCalledWith(sourceHref, undefined);
      // The caller gets the action's value; the newer build's tree is dropped.
      expect(createFromFetch).toHaveBeenCalledTimes(1);
      expect(deps.commitSameUrlNavigatePayload).not.toHaveBeenCalled();
      expect(deps.notifyDiscardedServerActionRevalidation).not.toHaveBeenCalled();
    });

    it("does not reload the page when a navigation supersedes the action while its body decodes", async () => {
      const { actionInitiation, deps } = setUpIncompatibleResponse({
        [ACTION_REVALIDATED_HEADER]: "1",
      });
      deps.ownsRouterForServerAction.mockReturnValue(true);
      let finishDecode: (value: unknown) => void = () => {};
      vi.mocked(createFromFetch).mockReturnValueOnce(
        new Promise((resolve) => {
          finishDecode = resolve;
        }) as ReturnType<typeof createFromFetch>,
      );

      const result = invokeClientServerAction("action-id", [], actionInitiation, deps);
      await vi.waitFor(() => expect(createFromFetch).toHaveBeenCalledTimes(1));
      // A navigation starts while a Flight chunk is still pending.
      deps.ownsRouterForServerAction.mockReturnValue(false);
      finishDecode({ returnValue: { ok: true, data: "saved" } });

      await expect(result).resolves.toBe("saved");
      expect(deps.performHardNavigation).not.toHaveBeenCalled();
      expect(deps.commitSameUrlNavigatePayload).not.toHaveBeenCalled();
      expect(deps.clearClientNavigationCaches).toHaveBeenCalledTimes(1);
      expect(deps.notifyDiscardedServerActionRevalidation).toHaveBeenCalledWith("staticAndDynamic");
    });
  });

  it("throws the action error without committing when the action failed", async () => {
    const routerState = createActionTestRouterState();
    const actionInitiation = createServerActionInitiationSnapshot({
      href: "https://example.com/source",
      navigationId: 1,
      routerState,
    });
    vi.stubGlobal("window", {
      location: { href: "https://example.com/source", origin: "https://example.com" },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("flight", {
          status: 200,
          headers: { "content-type": "text/x-component" },
        }),
      ),
    );
    vi.mocked(createFromFetch).mockResolvedValueOnce({
      returnValue: { ok: false, data: new Error("action boom") },
    });
    const commitSameUrlNavigatePayload = vi.fn();

    await expect(
      invokeClientServerAction("action-id", [], actionInitiation, {
        basePath: "",
        clearClientNavigationCaches: vi.fn(),
        clearDynamicClientNavigationCaches: vi.fn(),
        clientRscCompatibilityId: null,
        commitSameUrlNavigatePayload,
        navigationPlanner,
        notifyDiscardedServerActionRevalidation: vi.fn(),
        ownsRouterForServerAction: () => true,
        performHardNavigation: vi.fn(),
        renderRedirectPayload: vi.fn(),
        syncCurrentHistoryState: vi.fn(),
        syncServerActionHttpFallbackHead: vi.fn(),
      }),
    ).rejects.toMatchObject({ message: "action boom" });

    expect(commitSameUrlNavigatePayload).not.toHaveBeenCalled();
  });

  it("commits the RSC tree of a failed action without waiting for its rejection", async () => {
    const wireElements = AppElementsWire.createMetadataEntries({
      interception: null,
      interceptionContext: null,
      layoutIds: [AppElementsWire.encodeLayoutId("/")],
      rootLayoutTreePath: "/",
      routeId: AppElementsWire.encodeRouteId("/source", null),
      slotBindings: [],
    });
    const actionInitiation = createServerActionInitiationSnapshot({
      href: "https://example.com/source",
      navigationId: 1,
      routerState: createActionTestRouterState(),
    });
    vi.stubGlobal("window", {
      location: { href: "https://example.com/source", origin: "https://example.com" },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("flight", {
          status: 500,
          headers: { "content-type": "text/x-component", [ACTION_REVALIDATED_HEADER]: "2" },
        }),
      ),
    );
    // The action's rejection arrives in a later Flight chunk than the tree.
    const thrown = new Error("action failed after revalidating");
    let rejectActionResult: (error: unknown) => void = () => {};
    const actionResult = new Promise<never>((_resolve, reject) => {
      rejectActionResult = reject;
    });
    vi.mocked(createFromFetch).mockResolvedValueOnce({
      root: wireElements,
      returnValue: { ok: false, data: actionResult },
    });
    const commitSameUrlNavigatePayload = vi.fn(
      async (_elements: unknown, _initiation: unknown, returnValue?: { data: unknown }) => {
        throw await returnValue?.data;
      },
    );

    const result = invokeClientServerAction("action-id", [], actionInitiation, {
      basePath: "",
      clearClientNavigationCaches: vi.fn(),
      clearDynamicClientNavigationCaches: vi.fn(),
      clientRscCompatibilityId: null,
      commitSameUrlNavigatePayload,
      navigationPlanner,
      notifyDiscardedServerActionRevalidation: vi.fn(),
      ownsRouterForServerAction: () => true,
      performHardNavigation: vi.fn(),
      renderRedirectPayload: vi.fn(),
      syncCurrentHistoryState: vi.fn(),
      syncServerActionHttpFallbackHead: vi.fn(),
    });
    const rejection = expect(result).rejects.toBe(thrown);

    await vi.waitFor(() => {
      expect(commitSameUrlNavigatePayload).toHaveBeenCalledOnce();
    });
    rejectActionResult(thrown);
    await rejection;
  });

  it("commits the RSC tree for revalidated actions and returns the action value", async () => {
    const wireElements = AppElementsWire.createMetadataEntries({
      interception: null,
      interceptionContext: null,
      layoutIds: [AppElementsWire.encodeLayoutId("/")],
      rootLayoutTreePath: "/",
      routeId: AppElementsWire.encodeRouteId("/source", null),
      slotBindings: [],
    });
    const routerState = createActionTestRouterState();
    const actionInitiation = createServerActionInitiationSnapshot({
      href: "https://example.com/source",
      navigationId: 1,
      routerState,
    });
    vi.stubGlobal("window", {
      location: { href: "https://example.com/source", origin: "https://example.com" },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("flight", {
          status: 200,
          headers: {
            "content-type": "text/x-component",
            [ACTION_REVALIDATED_HEADER]: "2",
            // A rewrite on the POST re-rendered the page with another query.
            [VINEXT_RENDERED_PATH_AND_SEARCH_HEADER]: encodeURIComponent("/source?q=rewritten"),
          },
        }),
      ),
    );
    vi.mocked(createFromFetch).mockResolvedValueOnce({
      root: wireElements,
      returnValue: { ok: true, data: "value-after-revalidation" },
    });
    const commitSameUrlNavigatePayload = vi.fn();
    const clearClientNavigationCaches = vi.fn();
    const clearDynamicClientNavigationCaches = vi.fn();

    await invokeClientServerAction("action-id", [], actionInitiation, {
      basePath: "",
      clearClientNavigationCaches,
      clearDynamicClientNavigationCaches,
      clientRscCompatibilityId: null,
      commitSameUrlNavigatePayload,
      navigationPlanner,
      notifyDiscardedServerActionRevalidation: vi.fn(),
      ownsRouterForServerAction: () => true,
      performHardNavigation: vi.fn(),
      renderRedirectPayload: vi.fn(),
      syncCurrentHistoryState: vi.fn(),
      syncServerActionHttpFallbackHead: vi.fn(),
    });

    // Like Next.js, `refresh()` alone keeps the static prefetches.
    expect(clearClientNavigationCaches).not.toHaveBeenCalled();
    expect(clearDynamicClientNavigationCaches).toHaveBeenCalledTimes(1);
    expect(commitSameUrlNavigatePayload).toHaveBeenCalledTimes(1);
    const [elementsArg, , returnValueArg, revalidationArg, renderedPathAndSearchArg] =
      commitSameUrlNavigatePayload.mock.calls[0];
    await expect(elementsArg).resolves.toEqual(normalizeAppElements(wireElements));
    expect(returnValueArg).toEqual({ ok: true, data: "value-after-revalidation" });
    expect(revalidationArg).toBe("dynamicOnly");
    expect(renderedPathAndSearchArg).toBe("/source?q=rewritten");
  });

  it("commits the RSC tree for revalidated void actions with no return value", async () => {
    const wireElements = AppElementsWire.createMetadataEntries({
      interception: null,
      interceptionContext: null,
      layoutIds: [AppElementsWire.encodeLayoutId("/")],
      rootLayoutTreePath: "/",
      routeId: AppElementsWire.encodeRouteId("/source", null),
      slotBindings: [],
    });
    const routerState = createActionTestRouterState();
    const actionInitiation = createServerActionInitiationSnapshot({
      href: "https://example.com/source",
      navigationId: 1,
      routerState,
    });
    vi.stubGlobal("window", {
      location: { href: "https://example.com/source", origin: "https://example.com" },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("flight", {
          status: 200,
          headers: {
            "content-type": "text/x-component",
            [ACTION_REVALIDATED_HEADER]: "1",
          },
        }),
      ),
    );
    // The server always pairs a re-rendered root with a returnValue record —
    // void actions come back as `{ ok: true, data: undefined }`, which Flight
    // serializes as `$undefined` and decodes to a truthy object, never an
    // omitted key (app-server-action-execution.ts renderToReadableStream).
    vi.mocked(createFromFetch).mockResolvedValueOnce({
      root: wireElements,
      returnValue: { ok: true, data: undefined },
    });
    const commitSameUrlNavigatePayload = vi.fn();
    const clearClientNavigationCaches = vi.fn();

    await expect(
      invokeClientServerAction("action-id", [], actionInitiation, {
        basePath: "",
        clearClientNavigationCaches,
        clearDynamicClientNavigationCaches: vi.fn(),
        clientRscCompatibilityId: null,
        commitSameUrlNavigatePayload,
        navigationPlanner,
        notifyDiscardedServerActionRevalidation: vi.fn(),
        ownsRouterForServerAction: () => true,
        performHardNavigation: vi.fn(),
        renderRedirectPayload: vi.fn(),
        syncCurrentHistoryState: vi.fn(),
        syncServerActionHttpFallbackHead: vi.fn(),
      }),
    ).resolves.toBeUndefined();

    expect(clearClientNavigationCaches).toHaveBeenCalledTimes(1);
    expect(commitSameUrlNavigatePayload).toHaveBeenCalledTimes(1);
    const [elementsArg, , returnValueArg, revalidationArg] =
      commitSameUrlNavigatePayload.mock.calls[0];
    await expect(elementsArg).resolves.toEqual(normalizeAppElements(wireElements));
    expect(returnValueArg).toEqual({ ok: true, data: undefined });
    expect(revalidationArg).toBe("staticAndDynamic");
  });

  it("commits a raw full-tree payload from a non-action RSC response", async () => {
    const wireElements = AppElementsWire.createMetadataEntries({
      interception: null,
      interceptionContext: null,
      layoutIds: [AppElementsWire.encodeLayoutId("/")],
      rootLayoutTreePath: "/",
      routeId: AppElementsWire.encodeRouteId("/source", null),
      slotBindings: [],
    });
    const routerState = createActionTestRouterState();
    const actionInitiation = createServerActionInitiationSnapshot({
      href: "https://example.com/source",
      navigationId: 1,
      routerState,
    });
    vi.stubGlobal("window", {
      location: { href: "https://example.com/source", origin: "https://example.com" },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("flight", {
          status: 200,
          headers: { "content-type": "text/x-component" },
        }),
      ),
    );
    vi.mocked(createFromFetch).mockResolvedValueOnce(wireElements);
    const commitSameUrlNavigatePayload = vi.fn();
    const clearClientNavigationCaches = vi.fn();

    await invokeClientServerAction("action-id", [], actionInitiation, {
      basePath: "",
      clearClientNavigationCaches,
      clearDynamicClientNavigationCaches: vi.fn(),
      clientRscCompatibilityId: null,
      commitSameUrlNavigatePayload,
      navigationPlanner,
      notifyDiscardedServerActionRevalidation: vi.fn(),
      ownsRouterForServerAction: () => true,
      performHardNavigation: vi.fn(),
      renderRedirectPayload: vi.fn(),
      syncCurrentHistoryState: vi.fn(),
      syncServerActionHttpFallbackHead: vi.fn(),
    });

    expect(clearClientNavigationCaches).toHaveBeenCalledTimes(1);
    expect(commitSameUrlNavigatePayload).toHaveBeenCalledTimes(1);
    const [elementsArg, , returnValueArg, revalidationArg] =
      commitSameUrlNavigatePayload.mock.calls[0];
    await expect(elementsArg).resolves.toEqual(normalizeAppElements(wireElements));
    expect(returnValueArg).toBeUndefined();
    expect(revalidationArg).toBe("none");
  });

  // Issue #4836. When a response hands the page to a hard navigation, the
  // caller still gets the action's outcome, as in Next.js 16.2.7's
  // server-action-reducer.ts: a build ID mismatch only discards the flight
  // data and resolves with the action result; a redirect rejects with the
  // redirect error, external ones keeping their full URL.
  describe("when the response hard-navigates", () => {
    function invokeWithResponse(
      response: Response,
      options: { basePath?: string; clientRscCompatibilityId?: string | null } = {},
    ) {
      vi.stubGlobal("window", {
        location: { href: "https://example.com/source?tab=1", origin: "https://example.com" },
      });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      const deps = {
        basePath: options.basePath ?? "",
        clearClientNavigationCaches: vi.fn(),
        clearDynamicClientNavigationCaches: vi.fn(),
        clientRscCompatibilityId: options.clientRscCompatibilityId ?? null,
        commitSameUrlNavigatePayload: vi.fn(),
        navigationPlanner,
        notifyDiscardedServerActionRevalidation: vi.fn(),
        ownsRouterForServerAction: () => true,
        performHardNavigation: vi.fn(),
        renderRedirectPayload: vi.fn(),
        syncCurrentHistoryState: vi.fn(),
        syncServerActionHttpFallbackHead: vi.fn(),
      };
      const result = invokeClientServerAction(
        "action-id",
        [],
        createServerActionInitiationSnapshot({
          href: "https://example.com/source?tab=1",
          navigationId: 1,
          routerState: createActionTestRouterState(),
        }),
        deps,
      );
      return { deps, result };
    }

    function skewedResponse(headers: Record<string, string> = {}, status = 200) {
      return new Response("flight", {
        status,
        headers: {
          "content-type": "text/x-component",
          [VINEXT_RSC_COMPATIBILITY_ID_HEADER]: "newer-build",
          ...headers,
        },
      });
    }

    it("resolves with the action value on a compatibility-id mismatch", async () => {
      vi.mocked(createFromFetch).mockResolvedValueOnce({
        root: AppElementsWire.createMetadataEntries({
          interception: null,
          interceptionContext: null,
          layoutIds: [AppElementsWire.encodeLayoutId("/")],
          rootLayoutTreePath: "/",
          routeId: "route:/source",
          slotBindings: [],
        }),
        returnValue: { ok: true, data: { ok: true } },
      });
      const { deps, result } = invokeWithResponse(
        skewedResponse({ [ACTION_REVALIDATED_HEADER]: "1" }),
        { clientRscCompatibilityId: "older-build" },
      );

      await expect(result).resolves.toEqual({ ok: true });
      expect(deps.performHardNavigation).toHaveBeenCalledWith(
        "https://example.com/source?tab=1",
        undefined,
      );
      // The newer build's tree is discarded, not committed.
      expect(deps.commitSameUrlNavigatePayload).not.toHaveBeenCalled();
    });

    it("rejects with the action's error on a compatibility-id mismatch", async () => {
      const thrown = new Error("save failed");
      const rejection = Promise.reject(thrown);
      rejection.catch(() => {});
      vi.mocked(createFromFetch).mockResolvedValueOnce({
        returnValue: { ok: false, data: rejection },
      });
      const { deps, result } = invokeWithResponse(skewedResponse({}, 500), {
        clientRscCompatibilityId: "older-build",
      });

      await expect(result).rejects.toBe(thrown);
      expect(deps.performHardNavigation).toHaveBeenCalledTimes(1);
    });

    it("rejects with the redirect error on a mismatched action redirect", async () => {
      const { deps, result } = invokeWithResponse(
        skewedResponse({ [ACTION_REDIRECT_HEADER]: "/target" }, 303),
        { clientRscCompatibilityId: "older-build" },
      );

      await expect(result).rejects.toMatchObject({
        digest: "NEXT_REDIRECT;push;/target;307;",
        handled: true,
      });
      expect(deps.performHardNavigation).toHaveBeenCalledWith(
        "https://example.com/target",
        "assign",
      );
      expect(createFromFetch).not.toHaveBeenCalled();
    });

    // Next.js removes basePath from internal action redirect errors.
    it("rejects with a basePath-less redirect error on a mismatched redirect under basePath", async () => {
      const { deps, result } = invokeWithResponse(
        skewedResponse({ [ACTION_REDIRECT_HEADER]: "/base/target?step=2" }, 303),
        { basePath: "/base", clientRscCompatibilityId: "older-build" },
      );

      await expect(result).rejects.toMatchObject({
        digest: "NEXT_REDIRECT;push;/target?step=2;307;",
      });
      // The document still loads the browser URL, with its basePath.
      expect(deps.performHardNavigation).toHaveBeenCalledWith(
        "https://example.com/base/target?step=2",
        "assign",
      );
    });

    // Next.js' createRedirectErrorForAction uses getRedirectError's default
    // 307: only the HTTP response carries permanentRedirect()'s 308.
    it.each([
      ["a mismatched", "text/x-component", "older-build"],
      ["a non-RSC", "text/plain", null],
    ])(
      "rejects with a 307 redirect error for %s permanent redirect",
      async (_label, contentType, clientRscCompatibilityId) => {
        const { deps, result } = invokeWithResponse(
          skewedResponse(
            {
              [ACTION_REDIRECT_HEADER]: "/target",
              [ACTION_REDIRECT_STATUS_HEADER]: "308",
              "content-type": contentType,
            },
            303,
          ),
          { clientRscCompatibilityId },
        );

        await expect(result).rejects.toMatchObject({
          digest: "NEXT_REDIRECT;push;/target;307;",
        });
        expect(deps.performHardNavigation).toHaveBeenCalledTimes(1);
      },
    );

    it("rejects with the full-URL redirect error on a cross-origin action redirect", async () => {
      const { deps, result } = invokeWithResponse(
        new Response(null, {
          status: 303,
          headers: {
            [ACTION_REDIRECT_HEADER]: "https://other.example/landing",
            "content-type": "text/plain",
          },
        }),
      );

      await expect(result).rejects.toMatchObject({
        digest: "NEXT_REDIRECT;push;https://other.example/landing;307;",
        handled: true,
      });
      expect(deps.performHardNavigation).toHaveBeenCalledWith("https://other.example/landing");
    });

    it("rejects with the redirect error on a non-RSC same-origin action redirect", async () => {
      const { deps, result } = invokeWithResponse(
        new Response(null, {
          status: 303,
          headers: { [ACTION_REDIRECT_HEADER]: "/target", "content-type": "text/plain" },
        }),
      );

      await expect(result).rejects.toMatchObject({
        digest: "NEXT_REDIRECT;push;/target;307;",
      });
      expect(deps.performHardNavigation).toHaveBeenCalledWith("https://example.com/target");
    });

    it("rejects with the redirect error on an RSC action redirect without a tree", async () => {
      vi.mocked(createFromFetch).mockResolvedValueOnce({
        returnValue: { ok: true, data: undefined },
      });
      const { deps, result } = invokeWithResponse(
        new Response("flight", {
          status: 303,
          headers: { [ACTION_REDIRECT_HEADER]: "/target", "content-type": "text/x-component" },
        }),
      );

      await expect(result).rejects.toMatchObject({
        digest: "NEXT_REDIRECT;push;/target;307;",
      });
      expect(deps.performHardNavigation).toHaveBeenCalledWith("https://example.com/target");
      expect(deps.renderRedirectPayload).not.toHaveBeenCalled();
    });
  });
});

function createActionTestRouterState(): AppRouterState {
  const elements = normalizeAppElements(
    AppElementsWire.createMetadataEntries({
      interception: null,
      interceptionContext: null,
      layoutIds: [AppElementsWire.encodeLayoutId("/")],
      rootLayoutTreePath: "/",
      routeId: "route:/source",
      slotBindings: [],
    }),
  );
  return {
    activeOperation: null,
    bfcacheIds: {},
    elements,
    interception: null,
    interceptionContext: null,
    layoutIds: [AppElementsWire.encodeLayoutId("/")],
    navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/source", {}),
    previousNextUrl: null,
    renderId: 0,
    rootLayoutTreePath: "/",
    routeId: "route:/source",
    slotBindings: [],
    visibleCommitVersion: 0,
  };
}
