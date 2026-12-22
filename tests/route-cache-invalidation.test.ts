import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  appRouteGraph,
  appRouter,
  invalidateAppRouteCache,
} from "../packages/vinext/src/routing/app-router.js";
import { invalidateRouteCache, pagesRouter } from "../packages/vinext/src/routing/pages-router.js";

const mocks = vi.hoisted(() => ({
  scanAppRouteGraph: vi.fn(),
  finishAppRouteGraph: vi.fn(),
  glob: vi.fn(),
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  glob: mocks.glob,
}));

vi.mock("../packages/vinext/src/routing/app-route-graph.js", () => ({
  scanAppRouteGraph: mocks.scanAppRouteGraph,
  finishAppRouteGraph: mocks.finishAppRouteGraph,
  computeAppRouteStaticSiblings: vi.fn(),
  computeRootParamNames: vi.fn(),
  convertSegmentsToRouteParts: vi.fn(),
}));

beforeEach(() => {
  mocks.scanAppRouteGraph.mockReset();
  mocks.finishAppRouteGraph.mockReset();
  // A graph of the scan's routes, tagged with the matching mode.
  mocks.finishAppRouteGraph.mockImplementation(
    async (scan: { routes: unknown[] }, options: { strictRouteMatching: boolean }) => ({
      routes: scan.routes,
      routeManifest: {},
      strict: options.strictRouteMatching,
    }),
  );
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

    mocks.scanAppRouteGraph
      .mockImplementationOnce(async () => {
        markStarted();
        await scanReleased;
        return { routes: [{ pattern: "/old" }] };
      })
      .mockResolvedValueOnce({ routes: [{ pattern: "/new" }] });

    const routesPromise = appRouter("/virtual/app");
    await started;
    invalidateAppRouteCache();
    releaseScan();

    await expect(routesPromise).resolves.toEqual([{ pattern: "/new" }]);
    expect(mocks.scanAppRouteGraph).toHaveBeenCalledTimes(2);
  });

  // The plugin serves the strict graph while typegen reads the loose one.
  // Neither may evict the other, and both come from one scan of app/.
  it("keeps the strict and loose App Router graphs of one scan", async () => {
    mocks.scanAppRouteGraph.mockResolvedValue({ routes: [{ pattern: "/" }] });

    const strict = await appRouteGraph("/virtual/app");
    const loose = await appRouteGraph("/virtual/app", undefined, undefined, {
      strictRouteMatching: false,
    });
    expect(strict).toMatchObject({ strict: true });
    expect(loose).toMatchObject({ strict: false });
    await expect(appRouteGraph("/virtual/app")).resolves.toBe(strict);
    await expect(
      appRouteGraph("/virtual/app", undefined, undefined, { strictRouteMatching: false }),
    ).resolves.toBe(loose);
    expect(mocks.scanAppRouteGraph).toHaveBeenCalledTimes(1);
    expect(mocks.finishAppRouteGraph).toHaveBeenCalledTimes(2);

    invalidateAppRouteCache();
    await appRouteGraph("/virtual/app");
    expect(mocks.scanAppRouteGraph).toHaveBeenCalledTimes(2);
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
