import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { appRouter, invalidateAppRouteCache } from "../packages/vinext/src/routing/app-router.js";
import { invalidateRouteCache, pagesRouter } from "../packages/vinext/src/routing/pages-router.js";

const mocks = vi.hoisted(() => ({
  buildAppRouteGraph: vi.fn(),
  glob: vi.fn(),
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  glob: mocks.glob,
}));

vi.mock("../packages/vinext/src/routing/app-route-graph.js", () => ({
  buildAppRouteGraph: mocks.buildAppRouteGraph,
  computeAppRouteStaticSiblings: vi.fn(),
  computeRootParamNames: vi.fn(),
  convertSegmentsToRouteParts: vi.fn(),
}));

beforeEach(() => {
  mocks.buildAppRouteGraph.mockReset();
  mocks.glob.mockReset();
  invalidateAppRouteCache();
  invalidateRouteCache("/virtual/pages");
});

describe("route cache invalidation", () => {
  it("retries an App Router scan invalidated while it is in flight", async () => {
    let markStarted!: () => void;
    let releaseScan!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const scanReleased = new Promise<void>((resolve) => (releaseScan = resolve));

    mocks.buildAppRouteGraph
      .mockImplementationOnce(async () => {
        markStarted();
        await scanReleased;
        return { routes: [{ pattern: "/old" }], routeManifest: {} };
      })
      .mockResolvedValueOnce({ routes: [{ pattern: "/new" }], routeManifest: {} });

    const routesPromise = appRouter("/virtual/app");
    await started;
    invalidateAppRouteCache();
    releaseScan();

    await expect(routesPromise).resolves.toEqual([{ pattern: "/new" }]);
    expect(mocks.buildAppRouteGraph).toHaveBeenCalledTimes(2);
  });

  // Each new Vite server or builder invalidates the shared cache in its config
  // hook. A caller that rescanned until no invalidation arrived never settled
  // while builds kept starting in the same process.
  it("rescans an invalidated App Router scan once, not until invalidations stop", async () => {
    let markFirstStarted!: () => void;
    let releaseFirst!: () => void;
    let markSecondStarted!: () => void;
    let releaseSecond!: () => void;
    const firstStarted = new Promise<void>((resolve) => (markFirstStarted = resolve));
    const firstReleased = new Promise<void>((resolve) => (releaseFirst = resolve));
    const secondStarted = new Promise<void>((resolve) => (markSecondStarted = resolve));
    const secondReleased = new Promise<void>((resolve) => (releaseSecond = resolve));

    mocks.buildAppRouteGraph
      .mockImplementationOnce(async () => {
        markFirstStarted();
        await firstReleased;
        return { routes: [{ pattern: "/old" }], routeManifest: {} };
      })
      .mockImplementationOnce(async () => {
        markSecondStarted();
        await secondReleased;
        return { routes: [{ pattern: "/new" }], routeManifest: {} };
      })
      .mockResolvedValueOnce({ routes: [{ pattern: "/newest" }], routeManifest: {} });

    const routesPromise = appRouter("/virtual/app");
    await firstStarted;
    invalidateAppRouteCache();
    releaseFirst();
    await secondStarted;
    invalidateAppRouteCache();
    releaseSecond();

    await expect(routesPromise).resolves.toEqual([{ pattern: "/new" }]);
    expect(mocks.buildAppRouteGraph).toHaveBeenCalledTimes(2);
    // The graph the second invalidation made obsolete was not cached: the
    // next caller reads the current generation.
    await expect(appRouter("/virtual/app")).resolves.toEqual([{ pattern: "/newest" }]);
    expect(mocks.buildAppRouteGraph).toHaveBeenCalledTimes(3);
  });

  it("hands no App Router caller after an invalidation the scan it made obsolete", async () => {
    let markStarted!: () => void;
    let releaseScan!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const scanReleased = new Promise<void>((resolve) => (releaseScan = resolve));

    mocks.buildAppRouteGraph
      .mockImplementationOnce(async () => {
        markStarted();
        await scanReleased;
        return { routes: [{ pattern: "/old" }], routeManifest: {} };
      })
      .mockResolvedValueOnce({ routes: [{ pattern: "/new" }], routeManifest: {} });

    const firstPromise = appRouter("/virtual/app");
    await started;
    invalidateAppRouteCache();
    const laterPromise = appRouter("/virtual/app");
    releaseScan();

    await expect(laterPromise).resolves.toEqual([{ pattern: "/new" }]);
    await expect(firstPromise).resolves.toEqual([{ pattern: "/new" }]);
    expect(mocks.buildAppRouteGraph).toHaveBeenCalledTimes(2);
  });

  it("rescans an invalidated Pages Router scan once, not until invalidations stop", async () => {
    let markFirstStarted!: () => void;
    let releaseFirst!: () => void;
    let markSecondStarted!: () => void;
    let releaseSecond!: () => void;
    const firstStarted = new Promise<void>((resolve) => (markFirstStarted = resolve));
    const firstReleased = new Promise<void>((resolve) => (releaseFirst = resolve));
    const secondStarted = new Promise<void>((resolve) => (markSecondStarted = resolve));
    const secondReleased = new Promise<void>((resolve) => (releaseSecond = resolve));

    mocks.glob
      .mockImplementationOnce(async function* () {
        yield "index.tsx";
        markFirstStarted();
        await firstReleased;
      })
      .mockImplementationOnce(async function* () {
        yield "index.tsx";
        yield "new.tsx";
        markSecondStarted();
        await secondReleased;
      })
      .mockImplementationOnce(async function* () {
        yield "index.tsx";
        yield "newest.tsx";
      });

    const routesPromise = pagesRouter("/virtual/pages");
    await firstStarted;
    invalidateRouteCache("/virtual/pages");
    releaseFirst();
    await secondStarted;
    invalidateRouteCache("/virtual/pages");
    releaseSecond();

    await expect(routesPromise).resolves.toEqual([
      expect.objectContaining({ pattern: "/" }),
      expect.objectContaining({ pattern: "/new" }),
    ]);
    expect(mocks.glob).toHaveBeenCalledTimes(2);
    await expect(pagesRouter("/virtual/pages")).resolves.toEqual([
      expect.objectContaining({ pattern: "/" }),
      expect.objectContaining({ pattern: "/newest" }),
    ]);
    expect(mocks.glob).toHaveBeenCalledTimes(3);
  });

  it("rescans a Pages Router scan once when another pages directory is invalidated", async () => {
    let markStarted!: () => void;
    let releaseScan!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const scanReleased = new Promise<void>((resolve) => (releaseScan = resolve));

    mocks.glob
      .mockImplementationOnce(async function* () {
        yield "index.tsx";
        markStarted();
        await scanReleased;
      })
      .mockImplementationOnce(async function* () {
        yield "index.tsx";
      });

    const routesPromise = pagesRouter("/virtual/pages");
    await started;
    // The generation is shared, so this one still counts for /virtual/pages,
    // whose own cache entry stays in place.
    invalidateRouteCache("/virtual/other-pages");
    releaseScan();

    await expect(routesPromise).resolves.toEqual([expect.objectContaining({ pattern: "/" })]);
    expect(mocks.glob).toHaveBeenCalledTimes(2);
  });

  it("retries a Pages Router scan invalidated while it is in flight", async () => {
    let markStarted!: () => void;
    let releaseScan!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const scanReleased = new Promise<void>((resolve) => (releaseScan = resolve));

    mocks.glob
      .mockImplementationOnce(async function* () {
        yield "index.tsx";
        markStarted();
        await scanReleased;
      })
      .mockImplementationOnce(async function* () {
        yield "index.tsx";
        yield "new.tsx";
      });

    const routesPromise = pagesRouter("/virtual/pages");
    await started;
    const concurrentRoutesPromise = pagesRouter("/virtual/pages");
    invalidateRouteCache("/virtual/pages");
    releaseScan();

    const expectedRoutes = [
      expect.objectContaining({ pattern: "/" }),
      expect.objectContaining({ pattern: "/new" }),
    ];
    await expect(routesPromise).resolves.toEqual(expectedRoutes);
    await expect(concurrentRoutesPromise).resolves.toEqual(expectedRoutes);
    expect(mocks.glob).toHaveBeenCalledTimes(2);
  });
});
