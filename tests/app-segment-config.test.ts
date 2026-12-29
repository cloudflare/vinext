import { describe, expect, it } from "vite-plus/test";
import {
  collectAppPageStaticGenerationRuntimes,
  collectAppPageStaticParamsWalkSegments,
  hasAppPageGenerateStaticParamsAtLastDynamicSegment,
  isAppPageStaticEligible,
  isEdgeRuntime,
  lastDynamicSegmentHasGenerateStaticParams,
  resolveAppPageDynamicConfig,
  resolveAppPageFetchCacheMode,
  resolveAppPageSegmentConfig,
  resolveAppPageStaticGenerationRuntime,
  resolveAppRouteHandlerFetchCacheMode,
} from "../packages/vinext/src/server/app-segment-config.js";

describe("resolveAppPageSegmentConfig", () => {
  it("resolves the dynamic mode shared by build-time discovery and rendering", () => {
    // Next.js applies these values while walking the component tree, where the
    // nested-most main-chain config wins and force-dynamic remains sticky.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
    expect(
      resolveAppPageDynamicConfig({
        layouts: [{ dynamic: "force-static" }],
        page: { dynamic: "auto" },
      }),
    ).toBe("auto");
    expect(
      resolveAppPageDynamicConfig({
        page: { dynamic: "auto" },
        parallelSegments: [{ dynamic: "force-static" }, { dynamic: "force-dynamic" }],
      }),
    ).toBe("force-dynamic");
  });

  it("returns defaults when no segment config is present", () => {
    expect(resolveAppPageSegmentConfig({})).toEqual({
      revalidateSeconds: null,
    });
  });

  it("merges route segment config from layouts and the page", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [
          { revalidate: 120, dynamicParams: false, fetchCache: "default-cache" },
          { dynamic: "error", revalidate: 60 },
        ],
        page: { dynamic: "force-static", revalidate: 300 },
      }),
    ).toEqual({
      dynamicConfig: "force-static",
      dynamicParamsConfig: false,
      fetchCache: "default-cache",
      revalidateSeconds: 60,
    });
  });

  it("treats force-dynamic from any effective segment as revalidate zero", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ revalidate: 60 }],
        page: { dynamic: "force-dynamic" },
      }),
    ).toEqual({
      dynamicConfig: "force-dynamic",
      revalidateSeconds: 0,
    });
  });

  it("keeps ancestor force-dynamic sticky across child dynamic overrides", () => {
    // Next.js create-component-tree.tsx sets workStore.forceDynamic and never
    // clears it when a deeper segment selects auto/error/force-static.
    for (const childDynamic of ["auto", "error", "force-static"] as const) {
      expect(
        resolveAppPageSegmentConfig({
          layouts: [{ dynamic: "force-dynamic" }],
          page: { dynamic: childDynamic },
        }),
      ).toEqual({
        dynamicConfig: "force-dynamic",
        revalidateSeconds: 0,
      });
    }
  });

  it("derives fetchCache from static-only dynamic modes", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ dynamic: "error" }],
        page: {},
      }),
    ).toEqual({
      dynamicConfig: "error",
      fetchCache: "only-cache",
      revalidateSeconds: null,
    });
  });

  it("lets explicit fetchCache override the dynamic mode default", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ dynamic: "error" }],
        page: { fetchCache: "default-cache" },
      }),
    ).toEqual({
      dynamicConfig: "error",
      fetchCache: "default-cache",
      revalidateSeconds: null,
    });
  });

  it("resolves fetchCache force modes with route-level precedence", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ fetchCache: "only-cache" }],
        page: { fetchCache: "force-cache" },
      }).fetchCache,
    ).toBe("force-cache");

    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ fetchCache: "force-no-store" }],
        page: { fetchCache: "only-no-store" },
      }).fetchCache,
    ).toBe("force-no-store");
  });

  it("rejects incompatible cross-segment fetchCache modes", () => {
    expect(() =>
      resolveAppPageSegmentConfig({
        layouts: [{ fetchCache: "only-cache" }],
        page: { fetchCache: "only-no-store" },
      }),
    ).toThrow(/incompatible fetchCache/);

    expect(() =>
      resolveAppPageSegmentConfig({
        layouts: [{ fetchCache: "force-cache" }],
        page: { fetchCache: "force-no-store" },
      }),
    ).toThrow(/incompatible fetchCache/);

    expect(() =>
      resolveAppPageSegmentConfig({
        layouts: [{ fetchCache: "default-no-store" }],
        page: { fetchCache: "auto" },
      }),
    ).toThrow(/incompatible fetchCache/);
  });

  it("ignores unknown dynamic values", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ dynamic: "sometimes" }],
        page: { dynamic: "force-static" },
      }),
    ).toEqual({
      dynamicConfig: "force-static",
      revalidateSeconds: null,
    });
  });

  it("keeps implicit dynamicParams separate from static render modes", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ dynamic: "error" }],
        page: {},
      }),
    ).toEqual({
      dynamicConfig: "error",
      fetchCache: "only-cache",
      revalidateSeconds: null,
    });

    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ dynamic: "force-static" }],
        page: {},
      }),
    ).toEqual({
      dynamicConfig: "force-static",
      revalidateSeconds: null,
    });
  });

  it("lets explicit dynamicParams override static-only dynamic defaults", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ dynamic: "error" }],
        page: { dynamicParams: true },
      }),
    ).toEqual({
      dynamicConfig: "error",
      dynamicParamsConfig: true,
      fetchCache: "only-cache",
      revalidateSeconds: null,
    });
  });

  it("uses the child route runtime when segment runtimes differ", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ runtime: "edge" }],
        page: { runtime: "nodejs" },
      }).runtime,
    ).toBe("nodejs");
  });

  it("ignores unknown runtime values", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ runtime: "bun" }],
        page: {},
      }),
    ).toEqual({
      revalidateSeconds: null,
    });
  });

  it("keeps explicit dynamicParams false sticky across child segments", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ dynamicParams: false }],
        page: { dynamicParams: true },
      }),
    ).toEqual({
      dynamicParamsConfig: false,
      revalidateSeconds: null,
    });
  });

  it("reports an ancestor's dynamicParams=false above an ungenerated dynamic child", () => {
    // Whether it enforces depends on the generators' rows, which
    // validateAppPageRouteDynamicParams checks.
    const tree = {
      layouts: [{ dynamicParams: false, generateStaticParams() {} }, {}],
      layoutTreePositions: [1, 2],
      page: {},
      routeSegments: ["[locale]", "no-gsp", "stories", "[slug]"],
    };
    expect(resolveAppPageSegmentConfig(tree).dynamicParamsConfig).toBe(false);
    expect(hasAppPageGenerateStaticParamsAtLastDynamicSegment(tree)).toBe(false);
  });

  it("enforces ancestor dynamicParams=false when the dynamic child generates params", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ dynamicParams: false, generateStaticParams() {} }, {}],
        layoutTreePositions: [1, 2],
        page: { generateStaticParams() {} },
        routeSegments: ["[locale]", "gsp", "stories", "[slug]"],
      }).dynamicParamsConfig,
    ).toBe(false);
  });

  it("ignores route groups when assigning layout config to a dynamic segment", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{}, { dynamicParams: false, generateStaticParams: () => [{ region: "SE" }] }],
        layoutTreePositions: [0, 2],
        page: { dynamic: "force-dynamic" },
        routeSegments: ["[region]", "(default)", "static-prefetch"],
      }),
    ).toEqual({
      dynamicConfig: "force-dynamic",
      dynamicParamsConfig: false,
      revalidateSeconds: 0,
    });
  });

  it("resolves revalidate = false as Infinity (cache indefinitely)", () => {
    expect(
      resolveAppPageSegmentConfig({
        page: { revalidate: false },
      }),
    ).toEqual({
      revalidateSeconds: Infinity,
    });
  });

  it("resolves shortest-wins: finite revalidate beats false (Infinity)", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ revalidate: 60 }],
        page: { revalidate: false },
      }).revalidateSeconds,
    ).toBe(60);
  });

  it("resolves shortest-wins: false (Infinity) loses to any finite value", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ revalidate: false }],
        page: { revalidate: 60 },
      }).revalidateSeconds,
    ).toBe(60);
  });

  it("reads unstable_dynamicStaleTime only from page modules", () => {
    // Ported from Next.js: test/e2e/app-dir/segment-cache/staleness/segment-cache-per-page-dynamic-stale-time.test.ts
    // See also: packages/next/src/server/app-render/app-render.tsx#getDynamicStaleTime
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ unstable_dynamicStaleTime: 5 }],
        page: { unstable_dynamicStaleTime: 60 },
      }),
    ).toEqual({
      dynamicStaleTimeSeconds: 60,
      revalidateSeconds: null,
    });
  });

  it("uses the shortest unstable_dynamicStaleTime across active page slots", () => {
    // Ported from Next.js: test/e2e/app-dir/segment-cache/staleness/segment-cache-per-page-dynamic-stale-time.test.ts
    expect(
      resolveAppPageSegmentConfig({
        page: { unstable_dynamicStaleTime: 60 },
        parallelPages: [
          { unstable_dynamicStaleTime: 15 },
          { unstable_dynamicStaleTime: 30 },
          { unstable_dynamicStaleTime: "not-a-number" },
        ],
      }),
    ).toEqual({
      dynamicStaleTimeSeconds: 15,
      revalidateSeconds: null,
    });
  });

  it("includes active parallel route segments in effective route config", () => {
    // Ported from Next.js: packages/next/src/build/segment-config/app/app-segments.ts
    // collectAppPageSegments() breadth-first traverses every parallel route before reduceAppConfig().
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ revalidate: 300 }],
        page: { dynamic: "auto", runtime: "nodejs" },
        parallelSegments: [
          { fetchCache: "only-cache", revalidate: 60, runtime: "edge" },
          { dynamic: "force-dynamic", revalidate: 120 },
        ],
      }),
    ).toEqual({
      dynamicConfig: "force-dynamic",
      fetchCache: "only-cache",
      revalidateSeconds: 0,
      runtime: "nodejs",
    });
  });

  it("keeps dynamicParams=false active when a parallel layout generates the leaf param", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ dynamicParams: false, generateStaticParams: () => [{ locale: "en" }] }],
        layoutTreePositions: [1],
        parallelBranches: [
          {
            configLayouts: [{ generateStaticParams: () => [{ slug: "static-123" }] }],
            configLayoutTreePositions: [2],
            routeSegments: ["stories", "[slug]"],
          },
        ],
        routeSegments: ["[locale]", "gsp", "stories", "[slug]"],
      }).dynamicParamsConfig,
    ).toBe(false);
  });

  it("does not count parallel generateStaticParams owned by a parent dynamic segment", () => {
    const tree = {
      layouts: [{ dynamicParams: false, generateStaticParams: () => [{ locale: "en" }] }],
      layoutTreePositions: [1],
      parallelBranches: [
        {
          configLayouts: [{ generateStaticParams: () => [{ locale: "en" }] }],
          configLayoutTreePositions: [1],
          routeSegments: ["[locale]", "no-gsp", "stories", "[slug]"],
        },
      ],
      routeSegments: ["[locale]", "no-gsp", "stories", "[slug]"],
    };
    expect(resolveAppPageSegmentConfig(tree).dynamicParamsConfig).toBe(false);
    expect(hasAppPageGenerateStaticParamsAtLastDynamicSegment(tree)).toBe(false);
  });

  it("reports parallel dynamicParams=false owned by a parent dynamic segment", () => {
    expect(
      resolveAppPageSegmentConfig({
        parallelBranches: [
          {
            configLayouts: [{ dynamicParams: false }],
            configLayoutTreePositions: [1],
            routeSegments: ["[locale]", "no-gsp", "stories", "[slug]"],
          },
        ],
        routeSegments: ["[locale]", "no-gsp", "stories", "[slug]"],
      }).dynamicParamsConfig,
    ).toBe(false);
  });

  it("enforces parallel dynamicParams=false owned by the leaf dynamic segment", () => {
    expect(
      resolveAppPageSegmentConfig({
        parallelBranches: [
          {
            configLayouts: [{ dynamicParams: false }],
            configLayoutTreePositions: [2],
            routeSegments: ["stories", "[slug]"],
          },
        ],
        routeSegments: ["[locale]", "no-gsp", "stories", "[slug]"],
      }).dynamicParamsConfig,
    ).toBe(false);
  });

  it("reads a slot's default at its owner's segment", () => {
    // app/club/[slug]/@side/default.tsx beside app/club/[slug]/pics/[id]/page.tsx
    // and app/club/[slug]/page.tsx.
    const sideDefault = (ownerTreePosition: number, routeSegments: string[]) =>
      hasAppPageGenerateStaticParamsAtLastDynamicSegment({
        parallelBranches: [
          {
            isDefault: true,
            name: "side",
            ownerTreePosition,
            page: { dynamicParams: false, generateStaticParams: () => [{ slug: "acme" }] },
            routeSegments: [],
          },
        ],
        routeSegments,
      });

    expect(sideDefault(2, ["club", "[slug]", "pics", "[id]"])).toBe(false);
    expect(sideDefault(2, ["club", "[slug]"])).toBe(true);
    // app/club/@side/default.tsx follows app/club/[slug], the owner's child.
    expect(sideDefault(1, ["club", "[slug]"])).toBe(true);
    expect(sideDefault(1, ["club", "[slug]", "[id]"])).toBe(false);
  });

  it("uses slot-only route config values", () => {
    // Next.js collectAppPageSegments() includes parallel route layouts/pages
    // before reduceAppConfig() selects the route-level config.
    expect(
      resolveAppPageSegmentConfig({
        parallelSegments: [
          {
            dynamic: "error",
            dynamicParams: false,
            fetchCache: "default-cache",
            runtime: "edge",
          },
        ],
      }),
    ).toEqual({
      dynamicConfig: "error",
      dynamicParamsConfig: false,
      fetchCache: "default-cache",
      revalidateSeconds: null,
      runtime: "edge",
    });
  });

  it("does not invent last-wins ordering for ambiguous parallel branch configs", () => {
    expect(
      resolveAppPageSegmentConfig({
        page: { dynamic: "error", runtime: "nodejs" },
        parallelSegments: [{ dynamic: "force-static", runtime: "edge" }],
      }),
    ).toEqual({
      dynamicConfig: "error",
      fetchCache: "only-cache",
      revalidateSeconds: null,
      runtime: "nodejs",
    });

    expect(
      resolveAppPageSegmentConfig({
        page: { fetchCache: "default-cache" },
        parallelSegments: [{ fetchCache: "default-no-store" }],
      }).fetchCache,
    ).toBe("default-cache");
  });

  it("rejects fetchCache conflicts from active parallel route segments", () => {
    expect(() =>
      resolveAppPageSegmentConfig({
        page: { fetchCache: "only-cache" },
        parallelSegments: [{ fetchCache: "only-no-store" }],
      }),
    ).toThrow(/incompatible fetchCache/);
  });

  it("lets force fetchCache modes override opposing only modes", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ fetchCache: "only-cache" }],
        page: { fetchCache: "force-no-store" },
      }).fetchCache,
    ).toBe("force-no-store");
    expect(
      resolveAppPageSegmentConfig({
        page: { fetchCache: "only-no-store" },
        parallelSegments: [{ fetchCache: "force-cache" }],
      }).fetchCache,
    ).toBe("force-cache");
  });

  it("lets a force fetchCache mode after opposing only modes override them", () => {
    // A force mode anywhere in the route suppresses only-mode errors, so the
    // conflict is checked once every segment has been read.
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ fetchCache: "only-cache" }, { fetchCache: "only-no-store" }],
        page: { fetchCache: "force-cache" },
      }).fetchCache,
    ).toBe("force-cache");
    // In a slot's subtree, `@outer/layout` and `@outer/leaf/page` set opposing
    // only modes, and `@outer/@inner/leaf/deeper/page`, below them, forces.
    expect(
      resolveAppPageSegmentConfig({
        page: {},
        parallelBranches: [
          {
            layout: { fetchCache: "only-cache" },
            name: "outer",
            nestedSlots: [
              {
                name: "inner",
                ownerTreePosition: 0,
                page: { fetchCache: "force-cache" },
                pageTreePosition: 2,
                routeSegments: ["leaf", "deeper"],
              },
            ],
            page: { fetchCache: "only-no-store" },
            pageTreePosition: 1,
            routeSegments: ["leaf"],
          },
        ],
      }).fetchCache,
    ).toBe("force-cache");
    // Without a force mode, the opposing only modes still conflict.
    expect(() =>
      resolveAppPageSegmentConfig({
        layouts: [{ fetchCache: "only-cache" }, { fetchCache: "only-no-store" }],
        page: { fetchCache: "default-cache" },
      }),
    ).toThrow(/incompatible fetchCache values including "only-no-store"/);
  });

  it("resolves just the fetchCache mode for route-specific render scopes", () => {
    expect(
      resolveAppPageFetchCacheMode({
        layouts: [{ fetchCache: "only-cache" }],
        page: {},
      }),
    ).toBe("only-cache");

    expect(
      resolveAppPageFetchCacheMode({
        layouts: [{ revalidate: 60 }],
        page: {},
      }),
    ).toBeNull();
  });

  it("captures the runtime export and lets child segments override parents", () => {
    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ runtime: "nodejs" }],
        page: { runtime: "edge" },
      }).runtime,
    ).toBe("edge");

    expect(
      resolveAppPageSegmentConfig({
        layouts: [{ runtime: "edge" }],
        page: {},
      }).runtime,
    ).toBe("edge");

    expect(resolveAppPageSegmentConfig({ page: {} }).runtime).toBeUndefined();
  });

  it("lets a nested slot's page override its layouts' dynamic and runtime", () => {
    // Next.js's reduceAppConfig overwrites both as it visits deeper segments,
    // so within a nested slot's branch the page wins over its layouts.
    const withNestedSlot = (
      layout: { dynamic?: string; runtime?: string },
      page: { dynamic?: string; runtime?: string },
    ) => ({
      page: {},
      parallelBranches: [
        {
          layout: {},
          name: "outer",
          nestedSlots: [
            {
              layouts: [layout],
              layoutTreePositions: [1],
              name: "inner",
              ownerTreePosition: 0,
              page,
              routeSegments: ["leaf"],
            },
          ],
          page: {},
          routeSegments: ["leaf"],
        },
      ],
    });

    const overridden = withNestedSlot(
      { dynamic: "force-static", runtime: "edge" },
      { dynamic: "auto", runtime: "nodejs" },
    );
    expect(resolveAppPageDynamicConfig(overridden)).toBe("auto");
    expect(resolveAppPageSegmentConfig(overridden)).toMatchObject({
      dynamicConfig: "auto",
      runtime: "nodejs",
    });
    // A layout's value still applies when its page sets none, and
    // `force-dynamic` sticks, as on the main chain.
    expect(
      resolveAppPageSegmentConfig(withNestedSlot({ dynamic: "force-static", runtime: "edge" }, {})),
    ).toMatchObject({ dynamicConfig: "force-static", runtime: "edge" });
    expect(
      resolveAppPageDynamicConfig(
        withNestedSlot({ dynamic: "force-dynamic" }, { dynamic: "auto" }),
      ),
    ).toBe("force-dynamic");
  });

  it("lets a nested slot's page override its layouts' fetchCache", () => {
    // Next.js's reduceAppConfig overwrites `fetchCache` as it visits deeper
    // segments, so a nested page's `auto` wins over its layout's
    // `default-cache`. A slot without nested slots keeps the first value.
    const withNestedSlot = (layout: { fetchCache?: string }, page: { fetchCache?: string }) => ({
      page: {},
      parallelBranches: [
        {
          layout: {},
          name: "outer",
          nestedSlots: [
            {
              layouts: [layout],
              layoutTreePositions: [1],
              name: "inner",
              ownerTreePosition: 0,
              page,
              routeSegments: ["leaf"],
            },
          ],
          page: {},
          routeSegments: ["leaf"],
        },
      ],
    });

    expect(
      resolveAppPageSegmentConfig(
        withNestedSlot({ fetchCache: "default-cache" }, { fetchCache: "auto" }),
      ).fetchCache,
    ).toBe("auto");
    // The owning slot layout sits above the nested page, so the page wins too.
    expect(
      resolveAppPageSegmentConfig({
        page: {},
        parallelBranches: [
          {
            layout: { fetchCache: "default-cache" },
            name: "outer",
            nestedSlots: [
              {
                name: "inner",
                ownerTreePosition: 0,
                page: { fetchCache: "auto" },
                routeSegments: ["leaf"],
              },
            ],
            page: {},
            routeSegments: ["leaf"],
          },
        ],
      }).fetchCache,
    ).toBe("auto");
    // A layout's value applies when its page sets none.
    expect(
      resolveAppPageSegmentConfig(withNestedSlot({ fetchCache: "default-cache" }, {})).fetchCache,
    ).toBe("default-cache");
    // Force and only modes still take route-level precedence.
    expect(
      resolveAppPageSegmentConfig(
        withNestedSlot({ fetchCache: "force-no-store" }, { fetchCache: "default-cache" }),
      ).fetchCache,
    ).toBe("force-no-store");
    // The main chain's value stays authoritative over a slot's.
    expect(
      resolveAppPageSegmentConfig({
        ...withNestedSlot({ fetchCache: "default-cache" }, { fetchCache: "auto" }),
        page: { fetchCache: "default-cache" },
      }).fetchCache,
    ).toBe("default-cache");
  });

  it("lets a slot inside a nested slot's layout override that layout's dynamic and runtime", () => {
    // `@outer/@inner/layout` is force-static on the edge and `@inner/default`
    // sets nothing, while `@inner/@leaf/page` sets auto on Node.js. The leaf
    // sits below the layout in the loader tree, so its values win.
    const options = {
      page: {},
      parallelBranches: [
        {
          layout: {},
          name: "outer",
          nestedSlots: [
            {
              default: {},
              layouts: [{ dynamic: "force-static", runtime: "edge" }],
              layoutTreePositions: [0],
              name: "inner",
              nestedSlots: [
                {
                  name: "leaf",
                  ownerTreePosition: 0,
                  page: { dynamic: "auto", runtime: "nodejs" },
                  routeSegments: [],
                },
              ],
              ownerTreePosition: 0,
              page: null,
            },
          ],
          page: {},
          routeSegments: [],
        },
      ],
    };
    expect(resolveAppPageSegmentConfig(options)).toMatchObject({
      dynamicConfig: "auto",
      runtime: "nodejs",
    });
  });

  it("lets a nested slot's page override the slot layout that owns it", () => {
    // `@outer/layout` is force-static on the edge and owns `@inner`, whose
    // page sets auto on Node.js. The page sits below the layout in the loader
    // tree, so its values win.
    const withOuterLayout = (innerPage: { dynamic?: string; runtime?: string }) => ({
      page: {},
      parallelBranches: [
        {
          layout: { dynamic: "force-static", runtime: "edge" },
          name: "outer",
          nestedSlots: [
            {
              name: "inner",
              ownerTreePosition: 0,
              page: innerPage,
              routeSegments: ["leaf"],
            },
          ],
          page: {},
          routeSegments: ["leaf"],
        },
      ],
    });
    expect(
      resolveAppPageSegmentConfig(withOuterLayout({ dynamic: "auto", runtime: "nodejs" })),
    ).toMatchObject({ dynamicConfig: "auto", runtime: "nodejs" });
    // The slot layout's values still apply when nothing below it sets any.
    expect(resolveAppPageSegmentConfig(withOuterLayout({}))).toMatchObject({
      dynamicConfig: "force-static",
      runtime: "edge",
    });
  });

  it("reduces a slot's subtree in the loader tree's breadth-first order", () => {
    // `@outer/section/@beta/page` and `@outer/@alpha/section/page` are both
    // three levels below @outer's root. Breadth-first, children before slots,
    // @outer/section's @beta is reached before @alpha's section folder, so
    // @alpha's page is visited last and its values win.
    const options = {
      page: {},
      parallelBranches: [
        {
          configLayouts: [{}],
          configLayoutTreePositions: [1],
          layout: {},
          name: "outer",
          nestedSlots: [
            {
              name: "alpha",
              ownerTreePosition: 0,
              page: { dynamic: "force-static", runtime: "edge" },
              pageTreePosition: 1,
              routeSegments: ["section"],
            },
            {
              name: "beta",
              ownerTreePosition: 1,
              page: { dynamic: "auto", runtime: "nodejs" },
              pageTreePosition: 0,
              routeSegments: [],
            },
          ],
          page: {},
          pageTreePosition: 1,
          routeSegments: ["section"],
        },
      ],
    };
    expect(resolveAppPageSegmentConfig(options)).toMatchObject({
      dynamicConfig: "force-static",
      runtime: "edge",
    });
  });

  it("counts a slot page's route-group folders when ordering its subtree", () => {
    // `@outer/(a)/(b)/page` sets auto on Node.js, and `@outer/@inner/page`
    // force-static on the edge. The groups are loader-tree segments, so the
    // outer page sits below the inner one and its values win, though its
    // `routeSegments` are empty.
    const options = {
      page: {},
      parallelBranches: [
        {
          layout: {},
          name: "outer",
          nestedSlots: [
            {
              name: "inner",
              ownerTreePosition: 0,
              page: { dynamic: "force-static", runtime: "edge" },
              pageTreePosition: 0,
              routeSegments: [],
            },
          ],
          page: { dynamic: "auto", runtime: "nodejs" },
          pageTreePosition: 2,
          routeSegments: [],
        },
      ],
    };
    expect(resolveAppPageSegmentConfig(options)).toMatchObject({
      dynamicConfig: "auto",
      runtime: "nodejs",
    });
    // A nested page in route groups is deeper than the outer page beside them.
    expect(
      resolveAppPageSegmentConfig({
        ...options,
        parallelBranches: [
          {
            ...options.parallelBranches[0],
            nestedSlots: [{ ...options.parallelBranches[0].nestedSlots[0], pageTreePosition: 3 }],
          },
        ],
      }),
    ).toMatchObject({ dynamicConfig: "force-static", runtime: "edge" });
  });
});

describe("resolveAppRouteHandlerFetchCacheMode", () => {
  it("returns the handler module's fetchCache export when valid", () => {
    expect(resolveAppRouteHandlerFetchCacheMode({ fetchCache: "force-cache" })).toBe("force-cache");
    expect(resolveAppRouteHandlerFetchCacheMode({ fetchCache: "default-no-store" })).toBe(
      "default-no-store",
    );
  });

  it("returns null for missing or invalid fetchCache values", () => {
    expect(resolveAppRouteHandlerFetchCacheMode({})).toBeNull();
    expect(resolveAppRouteHandlerFetchCacheMode({ fetchCache: "bogus" })).toBeNull();
    expect(resolveAppRouteHandlerFetchCacheMode({ fetchCache: 42 })).toBeNull();
  });
});

describe("isEdgeRuntime", () => {
  it("matches Next.js' edge-runtime values", () => {
    expect(isEdgeRuntime("edge")).toBe(true);
    expect(isEdgeRuntime("experimental-edge")).toBe(true);
    expect(isEdgeRuntime("nodejs")).toBe(false);
    expect(isEdgeRuntime(undefined)).toBe(false);
  });
});

describe("resolveAppPageStaticGenerationRuntime", () => {
  // Next.js reads runtime from the page and its parent layouts, the page
  // winning, then the nearest layout.
  // https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/build/get-static-info-including-layouts.ts
  it("lets the page win, then the nearest layout", () => {
    expect(resolveAppPageStaticGenerationRuntime(["nodejs", "edge", undefined])).toBe("edge");
    expect(resolveAppPageStaticGenerationRuntime(["edge", undefined, "nodejs"])).toBe("nodejs");
    expect(resolveAppPageStaticGenerationRuntime(["edge", "bogus"])).toBe("edge");
    expect(resolveAppPageStaticGenerationRuntime([undefined, undefined])).toBeUndefined();
  });
});

describe("collectAppPageStaticGenerationRuntimes", () => {
  const resolve = (options: Parameters<typeof collectAppPageStaticGenerationRuntimes>[0]) =>
    resolveAppPageStaticGenerationRuntime(collectAppPageStaticGenerationRuntimes(options));

  it("reads the page and its layouts", () => {
    expect(
      resolve({
        layouts: [{ runtime: "edge" }, {}],
        layoutTreePositions: [0, 1],
        page: {},
        routeSegments: ["blog"],
      }),
    ).toBe("edge");
    expect(
      resolve({
        layouts: [{ runtime: "edge" }, {}],
        layoutTreePositions: [0, 1],
        page: { runtime: "nodejs" },
        routeSegments: ["blog"],
      }),
    ).toBe("nodejs");
  });

  it("merges a slot page's runtime into a route with its own page", () => {
    // app/page.tsx and app/@panel/page.tsx exporting runtime = "edge": Next.js
    // merges every parallel branch, so / is edge.
    expect(
      resolve({
        childrenSlot: { ownerTreePath: "/", state: "active" },
        layouts: [{}],
        layoutTreePositions: [0],
        page: {},
        parallelBranches: [
          { name: "panel", ownerTreePosition: 0, page: { runtime: "edge" }, routeSegments: [] },
        ],
        routeSegments: [],
      }),
    ).toBe("edge");
  });

  it("merges a slot's default module runtime", () => {
    // app/@panel/default.tsx exports runtime = "edge".
    expect(
      resolve({
        layouts: [{}],
        layoutTreePositions: [0],
        page: {},
        parallelBranches: [
          { isDefault: true, name: "panel", ownerTreePosition: 0, page: { runtime: "edge" } },
        ],
        routeSegments: [],
      }),
    ).toBe("edge");
  });

  it("reads the slot page of a route that only a slot page materializes", () => {
    // app/@feed/foo/page.tsx with no app/foo/page.tsx: children renders the
    // root default, and the slot page supplies the runtime.
    expect(
      resolve({
        childrenSlot: { ownerTreePath: "/", state: "default" },
        layouts: [{ runtime: "nodejs" }],
        layoutTreePositions: [0],
        page: {},
        parallelBranches: [
          {
            configLayouts: [{ runtime: "nodejs" }],
            configLayoutTreePositions: [1],
            layout: {},
            name: "feed",
            ownerTreePosition: 0,
            page: { runtime: "edge" },
            routeSegments: ["foo"],
          },
        ],
        routeSegments: ["foo"],
      }),
    ).toBe("edge");
  });

  it("makes the route edge when any sibling slot page is edge", () => {
    // app/@alpha/page.tsx (Node) and app/@zeta/page.tsx (edge) with no
    // app/page.tsx: / is edge even though @alpha sorts first.
    expect(
      resolve({
        childrenSlot: { ownerTreePath: "/", state: "default" },
        layouts: [{}],
        layoutTreePositions: [0],
        page: null,
        parallelBranches: [
          { name: "alpha", ownerTreePosition: 0, page: {}, routeSegments: [] },
          { name: "zeta", ownerTreePosition: 0, page: { runtime: "edge" }, routeSegments: [] },
        ],
        routeSegments: [],
      }),
    ).toBe("edge");
  });

  it("lets a branch's runtime win over an enclosing layout's", () => {
    // app/layout.tsx sets runtime = "edge" and app/@alpha/page.tsx sets
    // "nodejs": the merged branch value is set, so the root layout doesn't
    // override it.
    expect(
      resolve({
        childrenSlot: { ownerTreePath: "/", state: "default" },
        layouts: [{ runtime: "edge" }],
        layoutTreePositions: [0],
        page: null,
        parallelBranches: [
          { name: "alpha", ownerTreePosition: 0, page: { runtime: "nodejs" }, routeSegments: [] },
          { name: "zeta", ownerTreePosition: 0, page: {}, routeSegments: [] },
        ],
        routeSegments: [],
      }),
    ).toBe("nodejs");
  });

  it("reads the main-branch layouts of a page-less route", () => {
    // app/layout.tsx sets runtime = "edge", app/dashboard/layout.tsx sets
    // "nodejs", app/dashboard/@panel/default.tsx makes /dashboard a route, and
    // app/@feed/dashboard/page.tsx matches it. The dashboard layout is in the
    // children branch, whose value the root layout doesn't override.
    expect(
      resolve({
        layouts: [{ runtime: "edge" }, { runtime: "nodejs" }],
        layoutTreePositions: [0, 1],
        page: null,
        parallelBranches: [
          {
            layout: {},
            name: "feed",
            ownerTreePosition: 0,
            page: {},
            routeSegments: ["dashboard"],
          },
          { isDefault: true, name: "panel", ownerTreePosition: 1, page: {} },
        ],
        routeSegments: ["dashboard"],
      }),
    ).toBe("nodejs");
  });

  it("stops the main branch at the folder whose default children renders", () => {
    // app/dashboard/layout.tsx sets runtime = "edge", app/dashboard/settings/
    // layout.tsx sets "nodejs", and app/dashboard/@feed/settings/page.tsx
    // materializes /dashboard/settings. Children renders the dashboard default,
    // so the settings layout isn't in the tree.
    expect(
      resolve({
        childrenSlot: { ownerTreePath: "/dashboard", state: "default" },
        layouts: [{}, { runtime: "edge" }, { runtime: "nodejs" }],
        layoutTreePositions: [0, 1, 2],
        page: {},
        parallelBranches: [
          { name: "feed", ownerTreePosition: 1, page: {}, routeSegments: ["settings"] },
        ],
        routeSegments: ["dashboard", "settings"],
      }),
    ).toBe("edge");
  });
});

describe("hasAppPageGenerateStaticParamsAtLastDynamicSegment", () => {
  const generateStaticParams = () => [];

  it("counts generateStaticParams on the page below the last dynamic segment", () => {
    // app/[slug]/page.tsx
    expect(
      hasAppPageGenerateStaticParamsAtLastDynamicSegment({
        layouts: [{}],
        layoutTreePositions: [0],
        page: { generateStaticParams },
        routeSegments: ["[slug]"],
      }),
    ).toBe(true);
    // app/[locale]/about/page.tsx
    expect(
      hasAppPageGenerateStaticParamsAtLastDynamicSegment({
        layouts: [{}],
        layoutTreePositions: [0],
        page: { generateStaticParams },
        routeSegments: ["[locale]", "about"],
      }),
    ).toBe(true);
  });

  it("counts the last dynamic segment's layout and deeper layouts", () => {
    // app/[slug]/layout.tsx exports it, app/[slug]/details/page.tsx does not.
    expect(
      hasAppPageGenerateStaticParamsAtLastDynamicSegment({
        layouts: [{}, { generateStaticParams }],
        layoutTreePositions: [0, 1],
        page: {},
        routeSegments: ["[slug]", "details"],
      }),
    ).toBe(true);
    // app/[slug]/(group)/layout.tsx
    expect(
      hasAppPageGenerateStaticParamsAtLastDynamicSegment({
        layouts: [{}, { generateStaticParams }],
        layoutTreePositions: [0, 2],
        page: {},
        routeSegments: ["[slug]", "(group)"],
      }),
    ).toBe(true);
  });

  it("does not count generateStaticParams above the last dynamic segment", () => {
    // app/[a]/layout.tsx exports it; app/[a]/[b]/page.tsx does not (Next.js: ƒ).
    expect(
      hasAppPageGenerateStaticParamsAtLastDynamicSegment({
        layouts: [{}, { generateStaticParams }],
        layoutTreePositions: [0, 1],
        page: {},
        routeSegments: ["[a]", "[b]"],
      }),
    ).toBe(false);
    // The root layout's generateStaticParams sits above every dynamic segment.
    expect(
      hasAppPageGenerateStaticParamsAtLastDynamicSegment({
        layouts: [{ generateStaticParams }],
        layoutTreePositions: [0],
        page: {},
        routeSegments: ["[slug]"],
      }),
    ).toBe(false);
  });

  it("does not use a sibling page's generateStaticParams", () => {
    // app/[slug]/page.tsx exports it, but /[slug]/details has its own page.
    expect(
      hasAppPageGenerateStaticParamsAtLastDynamicSegment({
        layouts: [{}],
        layoutTreePositions: [0],
        page: {},
        routeSegments: ["[slug]", "details"],
      }),
    ).toBe(false);
  });

  it("counts parallel slot pages, and visits a layout-less slot folder that repeats the main tree once", () => {
    // app/[id]/page.tsx has no generateStaticParams, app/@modal/[id]/page.tsx does.
    expect(
      hasAppPageGenerateStaticParamsAtLastDynamicSegment({
        layouts: [{}],
        layoutTreePositions: [0],
        page: {},
        parallelBranches: [{ page: { generateStaticParams }, routeSegments: ["[id]"] }],
        routeSegments: ["[id]"],
      }),
    ).toBe(true);
    // app/[id]/page.tsx exports it. The slot's layout-less [id] folder is the
    // same segment to Next.js, so it does not clear the flag again.
    expect(
      hasAppPageGenerateStaticParamsAtLastDynamicSegment({
        layouts: [{}],
        layoutTreePositions: [0],
        page: { generateStaticParams },
        parallelBranches: [{ page: {}, routeSegments: ["[id]"] }],
        routeSegments: ["[id]"],
      }),
    ).toBe(true);
  });

  // Next.js's default build (Turbopack) puts `children` first at each level,
  // so the main-tree segment is visited before a slot segment at the same
  // depth.
  // https://github.com/vercel/next.js/blob/v16.2.7/crates/next-core/src/app_structure.rs#L1504-L1511
  it("visits the main tree before a matched slot at the same depth", () => {
    // app/[id]/page.tsx exports it; app/@modal/[id]/layout.tsx does not. The
    // slot's [id] is a separate segment, visited after the main page.
    expect(
      hasAppPageGenerateStaticParamsAtLastDynamicSegment({
        layouts: [{}],
        layoutTreePositions: [0],
        page: { generateStaticParams },
        parallelBranches: [
          {
            configLayouts: [{}],
            configLayoutTreePositions: [1],
            name: "modal",
            ownerTreePosition: 0,
            page: {},
            routeSegments: ["[id]"],
          },
        ],
        routeSegments: ["[id]"],
      }),
    ).toBe(false);
  });

  it("places a slot page below its route-group folders, after a shallower nested slot's dynamic segment", () => {
    // app/[id]/page.tsx and app/@outer/[id]/(a)/(b)/page.tsx export it; the
    // root-owned nested slot app/@outer/@inner/[slug]/page.tsx doesn't. The
    // groups are loader-tree segments, so the outer page is visited after
    // @inner's [slug], and its generator is the last word.
    const walk = (pageTreePosition: number | undefined) =>
      lastDynamicSegmentHasGenerateStaticParams(
        collectAppPageStaticParamsWalkSegments({
          layouts: [{}],
          layoutTreePositions: [0],
          page: { generateStaticParams: () => [] },
          parallelBranches: [
            {
              layout: {},
              name: "outer",
              nestedSlots: [
                {
                  name: "inner",
                  ownerTreePosition: 0,
                  page: {},
                  pageTreePosition: 1,
                  routeSegments: ["[slug]"],
                },
              ],
              ownerTreePosition: 0,
              page: { generateStaticParams: () => [] },
              pageTreePosition,
              routeSegments: ["[id]"],
            },
          ],
          routeSegments: ["[id]"],
        }),
      );
    expect(walk(3)).toBe(true);
    // Without route groups, the outer page sits beside [slug], and comes first.
    expect(walk(1)).toBe(false);
  });

  it("orders slot folder names by UTF-8 bytes", () => {
    // @豈 (U+F900) sorts before @𐀀 (U+10000) by UTF-8 bytes, but after it by
    // UTF-16 code units.
    const segments = collectAppPageStaticParamsWalkSegments({
      layouts: [{}],
      layoutTreePositions: [0],
      page: {},
      parallelBranches: [
        { name: "\u{10000}", ownerTreePosition: 0, page: {}, routeSegments: [] },
        { name: "\u{F900}", ownerTreePosition: 0, page: {}, routeSegments: [] },
      ],
      routeSegments: [],
    });
    expect(
      segments
        .filter((segment) => segment.treePath.length === 1 && segment.treePath[0] > 0)
        .map((segment) => segment.identity[0]),
    ).toEqual(["@\u{F900}", "@\u{10000}"]);
  });

  it("orders slots by folder name, whether they matched a page or render default", () => {
    const segments = collectAppPageStaticParamsWalkSegments({
      layouts: [{}],
      layoutTreePositions: [0],
      page: {},
      parallelBranches: [
        { name: "zeta", ownerTreePosition: 0, page: {}, routeSegments: [] },
        { isDefault: true, name: "alpha", ownerTreePosition: 0, page: {} },
      ],
      routeSegments: [],
    });
    expect(segments.map((segment) => [segment.identity[0], segment.treePath])).toEqual([
      ["", []],
      ["__DEFAULT__", [1]],
      ["@zeta", [2]],
      ["__PAGE__", [2, 0]],
      ["__PAGE__", [0]],
    ]);
  });

  it("places a slot under the folder that owns it, not by its segment count", () => {
    // app/(main)/[id]/page.tsx exports it; the root slot app/@panel/[id]/page.tsx
    // does not. The slot's [id] sits one level above the main page.
    expect(
      hasAppPageGenerateStaticParamsAtLastDynamicSegment({
        layouts: [{}],
        layoutTreePositions: [0],
        page: { generateStaticParams },
        parallelBranches: [
          { name: "panel", ownerTreePosition: 0, page: {}, routeSegments: ["[id]"] },
        ],
        routeSegments: ["(main)", "[id]"],
      }),
    ).toBe(true);
  });

  it("reads only the default module of a slot that renders its default", () => {
    // A default slot is a single `__DEFAULT__` segment; the slot's own layout
    // is not part of the loader tree.
    expect(
      hasAppPageGenerateStaticParamsAtLastDynamicSegment({
        layouts: [{}],
        layoutTreePositions: [0],
        page: {},
        parallelBranches: [
          {
            isDefault: true,
            layout: { generateStaticParams },
            name: "modal",
            ownerTreePosition: 0,
            page: {},
            routeSegments: [],
          },
        ],
        routeSegments: ["[id]"],
      }),
    ).toBe(false);
  });

  it("places the children default of a route that only a slot page materializes under its owner", () => {
    // app/default.tsx exports it; app/@feed/[id]/page.tsx does not. Next.js's
    // loader tree puts `__DEFAULT__` directly under the root, so the slot's
    // deeper [id] is visited last and clears the flag.
    expect(
      hasAppPageGenerateStaticParamsAtLastDynamicSegment({
        childrenSlot: { ownerTreePath: "/", state: "default" },
        layouts: [{}],
        layoutTreePositions: [0],
        page: { generateStaticParams },
        parallelBranches: [
          { name: "feed", ownerTreePosition: 0, page: {}, routeSegments: ["[id]"] },
        ],
        routeSegments: ["[id]"],
      }),
    ).toBe(false);
  });

  it("reads a route-group layout of a slot page that has no URL segments", () => {
    // app/[id]/@details/(variant)/layout.tsx exports it, below the [id]
    // segment it follows.
    expect(
      hasAppPageGenerateStaticParamsAtLastDynamicSegment({
        layouts: [{}],
        layoutTreePositions: [0],
        page: {},
        parallelBranches: [
          {
            configLayouts: [{ generateStaticParams }],
            configLayoutTreePositions: [1],
            name: "details",
            ownerTreePosition: 1,
            page: {},
            routeSegments: [],
          },
        ],
        routeSegments: ["[id]"],
      }),
    ).toBe(true);
  });

  it("walks segments breadth-first in loader tree order", () => {
    expect(
      lastDynamicSegmentHasGenerateStaticParams([
        {
          dynamic: false,
          generateStaticParams: true,
          identity: ["__PAGE__", "page"],
          treePath: [1, 0],
        },
        {
          dynamic: true,
          generateStaticParams: false,
          identity: ["[slug]", undefined],
          treePath: [1],
        },
        {
          dynamic: true,
          generateStaticParams: false,
          identity: ["[id]", "slot"],
          treePath: [0, 0],
        },
      ]),
    ).toBe(true);
    expect(lastDynamicSegmentHasGenerateStaticParams([])).toBe(false);
  });
});

describe("isAppPageStaticEligible", () => {
  const base = {
    hasGenerateStaticParams: false,
    isDynamicRoute: false,
    isStaticGenerationEdgeRuntime: false,
    revalidateSeconds: null,
  };

  it("treats routes without dynamic segments as static", () => {
    expect(isAppPageStaticEligible(base)).toBe(true);
    expect(isAppPageStaticEligible({ ...base, revalidateSeconds: 60 })).toBe(true);
  });

  it("treats dynamic-segment routes as SSG only with generateStaticParams at the last dynamic segment", () => {
    expect(isAppPageStaticEligible({ ...base, isDynamicRoute: true })).toBe(false);
    // revalidate never makes a dynamic route static in Next.js.
    expect(isAppPageStaticEligible({ ...base, isDynamicRoute: true, revalidateSeconds: 60 })).toBe(
      false,
    );
    expect(
      isAppPageStaticEligible({ ...base, hasGenerateStaticParams: true, isDynamicRoute: true }),
    ).toBe(true);
  });

  it("treats force-static and dynamic = error as static", () => {
    expect(
      isAppPageStaticEligible({ ...base, dynamicConfig: "force-static", isDynamicRoute: true }),
    ).toBe(true);
    expect(isAppPageStaticEligible({ ...base, dynamicConfig: "error", isDynamicRoute: true })).toBe(
      true,
    );
  });

  it("excludes force-dynamic, revalidate = 0 and the edge runtime", () => {
    expect(isAppPageStaticEligible({ ...base, dynamicConfig: "force-dynamic" })).toBe(false);
    expect(isAppPageStaticEligible({ ...base, revalidateSeconds: 0 })).toBe(false);
    for (const config of [
      {},
      { revalidateSeconds: 60 },
      { hasGenerateStaticParams: true, isDynamicRoute: true },
      { dynamicConfig: "force-static" },
    ]) {
      expect(
        isAppPageStaticEligible({ ...base, ...config, isStaticGenerationEdgeRuntime: true }),
      ).toBe(false);
    }
  });
});
