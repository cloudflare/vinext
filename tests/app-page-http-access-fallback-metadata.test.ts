import { describe, expect, it, vi } from "vite-plus/test";
import {
  createHttpAccessFallbackMetadataPlan,
  createRouteNotFoundHeadPlanOptions,
  resolveHttpAccessFallbackMetadata,
  resolveHttpAccessFallbackViewport,
} from "../packages/vinext/src/server/app-page-http-access-fallback-metadata.js";
import { unauthorized } from "../packages/vinext/src/shims/navigation-errors.js";

describe("HTTP-access fallback metadata planning", () => {
  it.each([
    { convention: "not-found" as const, expected: "/docs/not-found" },
    { convention: "forbidden" as const, expected: "/docs/forbidden" },
    { convention: "unauthorized" as const, expected: "/docs/unauthorized" },
  ])("uses the $convention convention and module owner route", ({ convention, expected }) => {
    const rootLayout = {};
    const nestedLayout = {};
    const boundary = {};
    const plan = createHttpAccessFallbackMetadataPlan({
      boundaryModule: boundary,
      boundaryParams: {},
      boundaryRouteSegments: ["docs"],
      errorConvention: convention,
      layoutModules: [rootLayout, nestedLayout],
      layoutTreePositions: [0, 1],
      params: {},
      routeSegments: ["docs", "missing"],
    });

    expect(plan.map(({ moduleRoute }) => moduleRoute)).toEqual([
      `/${convention}`,
      `/docs/${convention}`,
      expected,
    ]);
  });

  it("places the fallback convention at every active leaf in owner order", () => {
    const rootLayout = {};
    const nestedLayout = {};
    const boundary = {};
    const rootSlotLayout = {};
    const nestedSlotLayout = {};
    const slotBoundary = {};

    const plan = createHttpAccessFallbackMetadataPlan({
      boundaryModule: boundary,
      boundaryParams: { locale: "en" },
      errorConvention: "not-found",
      layoutModules: [rootLayout, nestedLayout],
      layoutTreePositions: [0, 1],
      parallelBranches: [
        {
          head: {
            layoutModules: [rootSlotLayout],
            layoutParams: [{}],
            pageModule: {},
            routeSegments: ["[locale]", "posts", "[slug]"],
          },
          ownerTreePosition: 0,
        },
        {
          head: {
            layoutModules: [nestedSlotLayout],
            layoutParams: [{ locale: "en" }],
            pageModule: {},
            routeSegments: ["[locale]", "posts", "[slug]"],
          },
          notFoundModule: slotBoundary,
          notFoundParams: { locale: "en", slug: "hello" },
          ownerTreePosition: 1,
        },
      ],
      params: { locale: "en", slug: "hello" },
      routeSegments: ["[locale]", "posts", "[slug]"],
    });

    expect(plan.map((source) => source.module)).toEqual([
      rootLayout,
      nestedLayout,
      slotBoundary,
      nestedSlotLayout,
      slotBoundary,
      rootSlotLayout,
      slotBoundary,
    ]);
    expect(
      plan.filter((source) => source.module === slotBoundary).map((source) => source.params),
    ).toEqual([
      { locale: "en", slug: "hello" },
      { locale: "en", slug: "hello" },
      { locale: "en", slug: "hello" },
    ]);
    expect(
      plan.filter((source) => source.module === slotBoundary).map((source) => source.routeSegments),
    ).toEqual([
      ["[locale]", "posts", "[slug]"],
      ["[locale]", "posts", "[slug]"],
      ["[locale]", "posts", "[slug]"],
    ]);
    expect(plan.every((source) => source.includeWhenEmpty)).toBe(true);
  });

  it("snapshots the active viewport convention at each fallback leaf", async () => {
    const boundary = { viewport: { width: "primary-only" } };
    const seenParams: unknown[] = [];
    const seenParents: unknown[] = [];
    const slotBoundary = {
      async generateViewport({ params }: { params: Promise<unknown> }, parent: Promise<unknown>) {
        seenParams.push(params);
        seenParents.push(await parent);
        return { themeColor: "slot" };
      },
    };

    const viewport = await resolveHttpAccessFallbackViewport<Record<string, unknown>>({
      boundaryModule: boundary,
      boundaryParams: { locale: "en" },
      errorConvention: "not-found",
      layoutModules: [],
      parallelBranches: [
        {
          head: { routeSegments: ["[locale]", "posts", "[slug]"] },
          notFoundModule: slotBoundary,
          notFoundParams: { locale: "en", slug: "hello" },
          ownerTreePosition: 1,
        },
      ],
      params: { locale: "en", slug: "hello" },
      routeSegments: ["[locale]", "posts"],
    });

    expect(viewport.themeColor).toEqual([{ color: "slot" }]);
    expect(viewport.width).toBe("primary-only");
    expect(await Promise.all(seenParams)).toEqual([{ locale: "en", slug: "hello" }]);
    expect(seenParents).toEqual([
      {
        colorScheme: null,
        initialScale: 1,
        themeColor: null,
        width: "primary-only",
      },
    ]);
  });

  it("uses a sibling intercept as the primary leaf without inventing another leaf", () => {
    const rootLayout = {};
    const boundary = {};
    const interceptLayout = {};
    const slotLayout = {};

    const plan = createHttpAccessFallbackMetadataPlan({
      boundaryModule: boundary,
      boundaryParams: {},
      errorConvention: "not-found",
      layoutModules: [rootLayout],
      layoutTreePositions: [0],
      parallelBranches: [
        {
          head: {
            layoutModules: [slotLayout],
            pageModule: {},
            routeSegments: ["feed"],
          },
          ownerTreePosition: 0,
        },
      ],
      params: {},
      primaryParallelBranch: {
        head: {
          layoutModules: [interceptLayout],
          pageModule: {},
          routeSegments: ["feed", "(..)photo", "[id]"],
        },
        ownerTreePosition: 1,
      },
      routeSegments: ["feed"],
    });

    expect(plan.map((source) => source.module)).toEqual([
      rootLayout,
      interceptLayout,
      boundary,
      slotLayout,
      boundary,
    ]);
  });

  it("starts generators eagerly while exposing accumulated metadata as parent", async () => {
    const started: string[] = [];
    const boundaryParents: unknown[] = [];
    let releaseRoot!: () => void;
    const rootGate = new Promise<void>((resolve) => {
      releaseRoot = resolve;
    });
    const rootLayout = {
      async generateMetadata() {
        started.push("root");
        await rootGate;
        return { description: "Root description" };
      },
    };
    const boundary = {
      async generateMetadata(_props: unknown, parent: Promise<{ description?: unknown }>) {
        started.push("boundary");
        boundaryParents.push((await parent).description);
        return { title: "Not found" };
      },
    };

    const metadataPromise = resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      boundaryModule: boundary,
      boundaryParams: {},
      errorConvention: "not-found",
      layoutModules: [rootLayout],
      metadataRoutes: [],
      params: {},
      routePath: "/missing",
      routeSegments: ["missing"],
    });

    await vi.waitFor(() => expect(started).toEqual(["root", "boundary"]));
    releaseRoot();

    await expect(metadataPromise).resolves.toMatchObject({
      description: "Root description",
      title: "Not found",
    });
    expect(boundaryParents).toEqual(["Root description"]);
  });

  // Ported from Next.js: test/e2e/app-dir/unauthorized/default/unauthorized-default.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/unauthorized/default/unauthorized-default.test.ts
  // ("should be able to navigate to page with calling unauthorized in metadata").
  // The default boundary has no generateMetadata(), so it never reads the
  // parent that the layout's failure rejected. That parent must not surface
  // as an unhandled rejection, which crashes a prerender worker.
  it("doesn't leak the parent of a source that never reads it", async () => {
    const unhandledRejections: unknown[] = [];
    const captureUnhandledRejection = (error: unknown) => {
      unhandledRejections.push(error);
    };
    process.on("unhandledRejection", captureUnhandledRejection);

    try {
      const metadataPromise = resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
        boundaryModule: { default: () => null },
        boundaryParams: {},
        errorConvention: "unauthorized",
        layoutModules: [
          {},
          {
            async generateMetadata() {
              unauthorized();
            },
          },
        ],
        layoutTreePositions: [0, 1],
        metadataRoutes: [],
        params: {},
        routePath: "/metadata-layout-unauthorized",
        routeSegments: ["metadata-layout-unauthorized"],
      });

      await expect(metadataPromise).rejects.toMatchObject({
        digest: "NEXT_HTTP_ERROR_FALLBACK;401",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", captureUnhandledRejection);
    }
  });

  describe("the not-found head a route falls back to", () => {
    const rootLayout = {};
    const manifestRootNotFound = {};
    const planOptions = (segmentNotFoundTreePositions?: number[]) =>
      createRouteNotFoundHeadPlanOptions({
        parallelBranches: [],
        params: {},
        primaryParallelBranch: null,
        rootNotFoundModule: manifestRootNotFound,
        route: {
          layouts: [rootLayout],
          layoutTreePositions: [1],
          notFound: null,
          notFounds: [null],
          routeSegments: ["studio", "[[...tool]]"],
          ...(segmentNotFoundTreePositions ? { segmentNotFoundTreePositions } : {}),
        },
      });

    // With several root layouts, the manifest's root not-found can belong to
    // another root layout's tree (issue #4304).
    it("ignores the manifest's root not-found for a route with segment data", () => {
      expect(planOptions([]).boundaryModule).toBeNull();
    });

    it("uses the manifest's root not-found for a route without segment data", () => {
      expect(planOptions().boundaryModule).toBe(manifestRootNotFound);
    });
  });
});
