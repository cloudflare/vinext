// experimental.useOffline replays a Server Action whose fetch lost the network,
// as Next.js's server-action-reducer does:
// packages/next/src/client/components/router-reducer/reducers/server-action-reducer.ts
// (the `checkOfflineError` branch of `fetchServerAction`).
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createFromFetch } from "@vitejs/plugin-rsc/browser";
import { createClientNavigationRenderSnapshot } from "../packages/vinext/src/shims/navigation.js";
import { createServerActionInitiationSnapshot } from "../packages/vinext/src/server/app-browser-action-result.js";
import { invokeClientServerAction } from "../packages/vinext/src/server/app-browser-server-action-client.js";
import type { AppRouterState } from "../packages/vinext/src/server/app-browser-state.js";
import {
  AppElementsWire,
  normalizeAppElements,
} from "../packages/vinext/src/server/app-elements.js";
import { navigationPlanner } from "../packages/vinext/src/server/navigation-planner.js";
import {
  _resetOfflineStateForTests,
  getOffline,
} from "../packages/vinext/src/shims/internal/offline.js";

vi.mock("@vitejs/plugin-rsc/browser", () => ({
  createFromFetch: vi.fn(),
  createTemporaryReferenceSet: vi.fn(() => new Map()),
  encodeReply: vi.fn(async () => "encoded-action-args"),
}));

function createRouterState(): AppRouterState {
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

function invoke() {
  return invokeClientServerAction(
    "action-id",
    [],
    createServerActionInitiationSnapshot({
      href: "https://example.com/source",
      navigationId: 1,
      routerState: createRouterState(),
    }),
    {
      basePath: "",
      clearClientNavigationCaches: vi.fn(),
      clearDynamicClientNavigationCaches: vi.fn(),
      clientRscCompatibilityId: null,
      commitSameUrlNavigatePayload: vi.fn(),
      navigationPlanner,
      performHardNavigation: vi.fn(),
      renderRedirectPayload: vi.fn(),
      syncCurrentHistoryState: vi.fn(),
      syncServerActionHttpFallbackHead: vi.fn(),
    },
  );
}

const flightResponse = () =>
  new Response("flight", { status: 200, headers: { "content-type": "text/x-component" } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", {
    location: { href: "https://example.com/source", origin: "https://example.com" },
  });
  vi.stubGlobal("location", { href: "https://example.com/source" });
});

afterEach(() => {
  _resetOfflineStateForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("Server Action offline replay", () => {
  it("replays an action whose fetch lost the network once the connection returns", async () => {
    vi.stubEnv("__NEXT_USE_OFFLINE", "true");
    const actionPosts: string[] = [];
    let actionAttempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        if (init?.method === "HEAD") {
          // The connectivity check: the network is back.
          return Promise.resolve(new Response(null));
        }
        actionPosts.push(String(init?.method));
        actionAttempts += 1;
        return actionAttempts === 1
          ? Promise.reject(new TypeError("Failed to fetch"))
          : Promise.resolve(flightResponse());
      }),
    );
    vi.mocked(createFromFetch).mockResolvedValueOnce({
      returnValue: { ok: true, data: "saved" },
    });

    const result = invoke();
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(result).resolves.toBe("saved");
    expect(actionPosts).toEqual(["POST", "POST"]);
    expect(getOffline()).toBeNull();
  });

  it("rejects an action whose fetch lost the network without experimental.useOffline", async () => {
    const networkError = new TypeError("Failed to fetch");
    const fetchMock = vi.fn(() => Promise.reject(networkError));
    vi.stubGlobal("fetch", fetchMock);

    await expect(invoke()).rejects.toBe(networkError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getOffline()).toBeNull();
  });
});
