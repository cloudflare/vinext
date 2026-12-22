/**
 * Ported from Next.js: packages/next/src/server/app-render/create-component-tree.tsx
 * (errorMissingDefaultExport and its isValidElementType checks)
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
 */
import React from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  assertAppPageSegmentDefaultExports,
  collectAppPageSegmentFiles,
  createAppPageSegmentPagePath,
  createMissingDefaultExportError,
  createMissingDefaultExportPrerenderResponse,
  isMissingDefaultExportError,
  isValidElementType,
} from "../packages/vinext/src/server/app-segment-default-export.js";
import { SIBLING_PAGE_INTERCEPT_SLOT_KEY } from "../packages/vinext/src/server/app-rsc-route-matching.js";
import { VINEXT_PRERENDER_RENDER_ERROR_HEADER } from "../packages/vinext/src/server/headers.js";

const Component = () => null;
const valid = { default: Component };

describe("isValidElementType", () => {
  it("accepts what React renders as an element type", () => {
    const Context = React.createContext(null);
    for (const type of [
      "div",
      Component,
      class extends React.Component {},
      React.memo(Component),
      React.forwardRef(() => null),
      React.lazy(async () => ({ default: Component })),
      Context,
      Context.Consumer,
      React.Fragment,
      React.Suspense,
      React.StrictMode,
      React.Profiler,
      { $$typeof: Symbol.for("react.client.reference") },
      { getModuleId: () => "id" },
    ]) {
      expect(isValidElementType(type)).toBe(true);
    }
  });

  it("rejects anything else", () => {
    for (const type of [undefined, null, 123, true, {}, [], { a: 123 }, Symbol("x")]) {
      expect(isValidElementType(type)).toBe(false);
    }
  });
});

describe("createAppPageSegmentPagePath", () => {
  it("leaves out route groups and parallel slots, as Next.js's normalizeAppPath does", () => {
    expect(createAppPageSegmentPagePath(["(group)", "specific-path", "1"])).toBe(
      "/specific-path/1",
    );
    expect(createAppPageSegmentPagePath(["blog", "@modal", "[slug]"])).toBe("/blog/[slug]");
    expect(createAppPageSegmentPagePath([])).toBe("/");
  });
});

describe("createMissingDefaultExportError", () => {
  it("names the page path and convention as Next.js does", () => {
    expect(createMissingDefaultExportError("/specific-path/2", "layout").message).toBe(
      'The default export is not a React Component in "/specific-path/2/layout"',
    );
    // The root page path is left out.
    expect(createMissingDefaultExportError("/", "page").message).toBe(
      'The default export is not a React Component in "/page"',
    );
  });

  it("is recognized, unlike other errors", () => {
    expect(isMissingDefaultExportError(createMissingDefaultExportError("/", "page"))).toBe(true);
    expect(
      isMissingDefaultExportError(
        new Error('The default export is not a React Component in "/page"'),
      ),
    ).toBe(false);
  });
});

describe("assertAppPageSegmentDefaultExports", () => {
  type Files = Parameters<typeof assertAppPageSegmentDefaultExports>[1];
  const assertThrows = (files: Files) => {
    try {
      assertAppPageSegmentDefaultExports("/blog", files);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    return null;
  };

  it("passes when every segment file default-exports a component, or is absent", () => {
    expect(
      assertThrows([
        { module: valid, convention: "layout", depth: 0 },
        { module: null, convention: "error", depth: 0 },
        { module: undefined, convention: "loading", depth: 1 },
        { module: valid, convention: "page", depth: 2 },
      ]),
    ).toBeNull();
  });

  it.each([
    "page",
    "layout",
    "error",
    "loading",
    "not-found",
    "forbidden",
    "unauthorized",
  ] as const)("throws for an invalid %s file", (convention) => {
    expect(assertThrows([{ module: { Component }, convention, depth: 0 }])).toBe(
      `The default export is not a React Component in "/blog/${convention}"`,
    );
  });

  it("throws for a default export that isn't a component", () => {
    expect(assertThrows([{ module: { default: 123 }, convention: "page", depth: 1 }])).toBe(
      'The default export is not a React Component in "/blog/page"',
    );
  });

  // Next.js's createComponentTreeInternal checks a segment's files before it
  // renders the segments below it.
  it("checks a segment's files before those of the segments below it", () => {
    expect(
      assertThrows([
        { module: {}, convention: "layout", depth: 1 },
        { module: {}, convention: "page", depth: 2 },
        { module: {}, convention: "error", depth: 0 },
      ]),
    ).toContain('"/blog/error"');
  });

  it("checks a segment's layout, then its error, loading and access boundaries", () => {
    const files: Files = [
      { module: { a: 1 }, convention: "unauthorized", depth: 0 },
      { module: { a: 2 }, convention: "forbidden", depth: 0 },
      { module: { a: 3 }, convention: "not-found", depth: 0 },
      { module: { a: 4 }, convention: "loading", depth: 0 },
      { module: { a: 5 }, convention: "error", depth: 0 },
      { module: { a: 6 }, convention: "layout", depth: 0 },
    ];
    expect(assertThrows(files)).toContain('"/blog/layout"');
    expect(assertThrows(files.slice(0, 5))).toContain('"/blog/error"');
    expect(assertThrows(files.slice(0, 4))).toContain('"/blog/loading"');
    expect(assertThrows(files.slice(0, 3))).toContain('"/blog/not-found"');
    expect(assertThrows(files.slice(0, 2))).toContain('"/blog/forbidden"');
  });

  // While prerendering, createComponentTreeInternal bails out of a
  // force-dynamic segment before it checks that segment's files, so the files
  // below it aren't checked either. The segments above it are. Dev checks all.
  it("stops at a force-dynamic segment while prerendering", () => {
    const forceDynamicLayout = { dynamic: "force-dynamic" };
    const files: Files = [
      { module: forceDynamicLayout, convention: "layout", depth: 1 },
      { module: {}, convention: "error", depth: 1 },
      { module: {}, convention: "page", depth: 2 },
    ];
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      expect(assertThrows(files)).toBeNull();
      expect(assertThrows([{ module: {}, convention: "error", depth: 0 }, ...files])).toContain(
        '"/blog/error"',
      );
    } finally {
      vi.unstubAllEnvs();
    }
    expect(assertThrows(files)).toContain('"/blog/layout"');
    // A static export throws Next.js's export error at that segment instead,
    // before checking its files, in dev too.
    vi.stubEnv("__NEXT_CONFIG_OUTPUT", "export");
    try {
      expect(assertThrows(files)).toContain(
        'Page with `dynamic = "force-dynamic"` couldn\'t be exported.',
      );
      vi.stubEnv("VINEXT_PRERENDER", "1");
      expect(assertThrows(files)).toBe(
        'Page with `dynamic = "force-dynamic"` couldn\'t be exported. `output: "export"` requires all pages be renderable statically because there is no runtime server to dynamically render routes in this output format. Learn more: https://nextjs.org/docs/app/building-your-application/deploying/static-exports',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // It bails out for `revalidate = 0` too, unless force-static is in effect:
  // each segment that sets `dynamic` decides that from there down.
  it("stops at a revalidate = 0 segment while prerendering, unless force-static is in effect", () => {
    const page: Files[number] = { module: { revalidate: 0 }, convention: "page", depth: 2 };
    vi.stubEnv("VINEXT_PRERENDER", "1");
    try {
      expect(assertThrows([page])).toBeNull();
      expect(
        assertThrows([
          {
            module: { dynamic: "force-static", default: Component },
            convention: "layout",
            depth: 0,
          },
          page,
        ]),
      ).toContain('"/blog/page"');
      expect(
        assertThrows([
          {
            module: { dynamic: "force-static", default: Component },
            convention: "layout",
            depth: 0,
          },
          { module: { dynamic: "auto", default: Component }, convention: "layout", depth: 1 },
          page,
        ]),
      ).toBeNull();
      // `dynamic = "error"` keeps the force-static it inherits.
      expect(
        assertThrows([
          {
            module: { dynamic: "force-static", default: Component },
            convention: "layout",
            depth: 0,
          },
          { module: { dynamic: "error", revalidate: 0 }, convention: "page", depth: 2 },
        ]),
      ).toContain('"/blog/page"');
    } finally {
      vi.unstubAllEnvs();
    }
    expect(assertThrows([page])).toContain('"/blog/page"');

    // A static export reads a segment without `dynamic`, or with "auto", as
    // "error", which keeps the force-static it inherits. It still bails out
    // of a revalidate = 0 segment without force-static.
    vi.stubEnv("VINEXT_PRERENDER", "1");
    vi.stubEnv("__NEXT_CONFIG_OUTPUT", "export");
    try {
      expect(assertThrows([page])).toBeNull();
      expect(
        assertThrows([
          {
            module: { dynamic: "force-static", default: Component },
            convention: "layout",
            depth: 0,
          },
          { module: { dynamic: "auto", default: Component }, convention: "layout", depth: 1 },
          page,
        ]),
      ).toContain('"/blog/page"');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("collectAppPageSegmentFiles", () => {
  const invalid = () => ({ Component });
  const assertRender = (options: Parameters<typeof collectAppPageSegmentFiles>[0]) => {
    const { pagePath, files } = collectAppPageSegmentFiles(options);
    try {
      assertAppPageSegmentDefaultExports(pagePath, files);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    return null;
  };

  it("names the render by the route's App path", () => {
    expect(
      assertRender({
        route: { layouts: [valid], layoutTreePositions: [0], routeSegments: ["(group)", "blog"] },
        page: invalid(),
      }),
    ).toBe('The default export is not a React Component in "/blog/page"');
  });

  it("checks an ancestor's boundary before a descendant's layout", () => {
    expect(
      assertRender({
        route: {
          layouts: [valid, invalid()],
          layoutTreePositions: [0, 1],
          errors: [invalid()],
          errorTreePositions: [0],
          routeSegments: ["blog"],
        },
        page: invalid(),
      }),
    ).toContain('"/blog/error"');
  });

  it("checks the root boundaries, and a slot's page, or its default when it has no page", () => {
    const route = { layouts: [valid], layoutTreePositions: [0], routeSegments: ["blog"] };
    expect(
      assertRender({ route, page: valid, rootForbidden: invalid(), authInterrupts: true }),
    ).toContain('"/blog/forbidden"');
    for (const slot of [{ page: invalid() }, { default: invalid() }]) {
      expect(
        assertRender({
          route: {
            ...route,
            slots: { "modal@app/@modal": { name: "modal", layoutIndex: 0, ...slot } },
          },
          page: valid,
        }),
      ).toContain('"/blog/page"');
    }
  });

  // The route wiring reads the root segment's files from the route's segment
  // data when it has them, and leaves the root module out. Without an
  // app/layout, the root module can be another route group's.
  it("leaves out a root file the route's segment data stands in for", () => {
    const route = {
      layouts: [valid],
      layoutTreePositions: [1],
      routeSegments: ["(shop)", "cart"],
      segmentNotFounds: [valid],
      segmentNotFoundTreePositions: [1],
      segmentForbiddens: [],
      segmentForbiddenTreePositions: [],
      segmentUnauthorizeds: [],
      segmentUnauthorizedTreePositions: [],
    };
    expect(
      assertRender({
        route,
        page: valid,
        rootNotFound: invalid(),
        rootForbidden: invalid(),
        rootUnauthorized: invalid(),
        authInterrupts: true,
      }),
    ).toBeNull();
    const { segmentNotFoundTreePositions: _, ...withoutSegmentData } = route;
    expect(assertRender({ route: withoutSegmentData, page: valid, rootNotFound: invalid() })).toBe(
      'The default export is not a React Component in "/cart/not-found"',
    );
  });

  // Next.js renders an unmatched slot as a `__DEFAULT__` segment holding only
  // its default page (next-app-loader's setSyntheticDefault).
  it("checks only the default of a slot without a page", () => {
    const route = { layouts: [valid], layoutTreePositions: [0], routeSegments: ["blog"] };
    const unmatched = {
      name: "modal",
      layoutIndex: 0,
      default: valid,
      layout: invalid(),
      configLayouts: [invalid()],
      configLayoutTreePositions: [1],
      errors: [invalid()],
      errorTreePositions: [1],
      loadings: [invalid()],
      loadingTreePositions: [1],
      notFound: invalid(),
      notFounds: [invalid()],
      notFoundTreePositions: [1],
    };
    expect(
      assertRender({ route: { ...route, slots: { "modal@app/@modal": unmatched } }, page: valid }),
    ).toBeNull();
    // With a page, the slot's branch renders, and its files count.
    expect(
      assertRender({
        route: { ...route, slots: { "modal@app/@modal": { ...unmatched, page: valid } } },
        page: valid,
      }),
    ).toContain('"/blog/layout"');
  });

  // Next.js loads forbidden and unauthorized files only with
  // `experimental.authInterrupts` (createComponentTreeInternal).
  it("checks the forbidden and unauthorized files only with authInterrupts", () => {
    const options = {
      route: {
        layouts: [valid, valid],
        layoutTreePositions: [0, 1],
        routeSegments: ["feed"],
        forbiddens: [null, invalid()],
        segmentUnauthorizeds: [invalid()],
        segmentUnauthorizedTreePositions: [1],
        slots: {
          "modal@app/feed/@modal": { name: "modal", layoutIndex: 1, page: valid },
        },
      },
      page: valid,
      rootForbidden: invalid(),
      rootUnauthorized: invalid(),
      intercept: {
        interceptSlotKey: "modal@app/feed/@modal",
        interceptPage: valid,
        interceptSourcePageSegments: ["feed", "@modal", "(.)photo", "[id]"],
        interceptBranchSegments: ["(.)photo", "[id]"],
        interceptForbiddens: [invalid()],
        interceptForbiddenTreePositions: [1],
        interceptUnauthorizeds: [invalid()],
        interceptUnauthorizedTreePositions: [2],
      },
    };
    expect(assertRender(options)).toBeNull();
    expect(assertRender({ ...options, authInterrupts: true })).toBe(
      'The default export is not a React Component in "/feed/(.)photo/[id]/forbidden"',
    );
  });

  // A synthetic slot-only route has no per-segment error files, and the route
  // wiring attaches its layout-aligned error files to the layouts instead.
  it("checks the layout-aligned error files of a route without per-segment ones", () => {
    expect(
      assertRender({
        route: {
          layouts: [valid, valid],
          layoutTreePositions: [0, 1],
          routeSegments: ["dashboard"],
          errors: [null, invalid()],
          errorPaths: [],
          errorTreePositions: null,
        },
        page: valid,
      }),
    ).toBe('The default export is not a React Component in "/dashboard/error"');
  });

  // A route group is a loader-tree segment of its own, which Next.js checks
  // before it descends to the page inside it.
  it("places a slot's page below the route groups it sits in", () => {
    expect(
      assertRender({
        route: {
          layouts: [valid],
          layoutTreePositions: [0],
          routeSegments: ["blog"],
          slots: {
            "modal@app/@modal": {
              name: "modal",
              layoutIndex: 0,
              page: invalid(),
              routeSegments: [],
              pageTreePosition: 1,
              errors: [invalid()],
              errorTreePositions: [1],
            },
          },
        },
        page: valid,
      }),
    ).toBe('The default export is not a React Component in "/blog/error"');
  });

  describe("an interception", () => {
    const slotRoute = {
      layouts: [valid, valid],
      layoutTreePositions: [0, 1],
      routeSegments: ["feed"],
      slots: {
        "modal@app/feed/@modal": {
          name: "modal",
          layoutIndex: 1,
          layout: valid,
          page: invalid(),
          default: invalid(),
          configLayouts: [invalid()],
          configLayoutTreePositions: [1],
        },
      },
    };
    const intercept = {
      interceptSlotKey: "modal@app/feed/@modal",
      interceptPage: valid,
      interceptSourcePageSegments: ["feed", "@modal", "(.)photo", "[id]"],
      interceptBranchSegments: ["(.)photo", "[id]"],
    };

    // Next.js renders the intercepting route's tree, where the slot holds
    // the intercepting branch instead of its own.
    it("doesn't check the files its slot no longer renders", () => {
      expect(assertRender({ route: slotRoute, page: valid, intercept })).toBeNull();
    });

    it("still checks the slot's own layout", () => {
      const route = {
        ...slotRoute,
        slots: {
          "modal@app/feed/@modal": {
            ...slotRoute.slots["modal@app/feed/@modal"],
            layout: invalid(),
          },
        },
      };
      expect(assertRender({ route, page: valid, intercept })).toContain(
        '"/feed/(.)photo/[id]/layout"',
      );
    });

    it("checks its own files, named by the intercepting route's App path", () => {
      expect(
        assertRender({
          route: slotRoute,
          page: valid,
          intercept: { ...intercept, interceptPage: invalid() },
        }),
      ).toBe('The default export is not a React Component in "/feed/(.)photo/[id]/page"');
      expect(
        assertRender({
          route: slotRoute,
          page: valid,
          intercept: {
            ...intercept,
            interceptLayouts: [invalid()],
            interceptLayoutSegments: [["(.)photo"]],
          },
        }),
      ).toContain('"/feed/(.)photo/[id]/layout"');
    });

    it("leaves other slots checked", () => {
      const route = {
        ...slotRoute,
        slots: {
          ...slotRoute.slots,
          "side@app/feed/@side": { name: "side", layoutIndex: 1, page: invalid() },
        },
      };
      expect(assertRender({ route, page: valid, intercept })).toContain(
        '"/feed/(.)photo/[id]/page"',
      );
    });

    // Beneath its source, the client keeps the source page, its segments below
    // the slot's owner and its other slots; Next.js renders the intercepting
    // route's tree, which stops at the owner, with a default in other slots.
    it("beneath its source, checks only the segments down to the slot's owner and its branch", () => {
      const route = {
        layouts: [valid, valid, invalid()],
        layoutTreePositions: [0, 1, 2],
        errors: [valid, valid, invalid()],
        errorTreePositions: [0, 1, 2],
        routeSegments: ["feed", "list"],
        slots: {
          "modal@app/feed/@modal": {
            name: "modal",
            layoutIndex: 1,
            ownerTreePosition: 1,
            layout: valid,
            page: invalid(),
          },
          "side@app/feed/@side": { name: "side", layoutIndex: 1, page: invalid() },
        },
      };
      const options = { route, page: invalid(), intercept, retainsInterceptionSource: true };
      expect(assertRender(options)).toBeNull();
      // The source's own render checks them.
      expect(assertRender({ ...options, retainsInterceptionSource: false })).toContain(
        '"/feed/(.)photo/[id]/layout"',
      );
      // The owner's files, the slot's own layout and the intercepting branch's.
      for (const changed of [
        { route: { ...route, layouts: [valid, invalid(), invalid()] } },
        { route: { ...route, errors: [valid, invalid(), invalid()] } },
        {
          route: {
            ...route,
            slots: {
              ...route.slots,
              "modal@app/feed/@modal": {
                ...route.slots["modal@app/feed/@modal"],
                layout: invalid(),
              },
            },
          },
        },
        { intercept: { ...intercept, interceptPage: invalid() } },
      ]) {
        expect(assertRender({ ...options, ...changed })).toMatch(
          /^The default export is not a React Component in "\/feed\/\(\.\)photo\/\[id\]\//,
        );
      }
    });

    it("checks a sibling interception's page in place of the route's", () => {
      const sibling = {
        interceptSlotKey: SIBLING_PAGE_INTERCEPT_SLOT_KEY,
        interceptPage: invalid(),
        interceptSourcePageSegments: ["feed", "(..)photo", "[id]"],
        interceptBranchSegments: ["(..)photo", "[id]"],
      };
      expect(
        assertRender({
          route: { layouts: [valid], layoutTreePositions: [0], routeSegments: ["feed"] },
          page: sibling.interceptPage,
          intercept: sibling,
        }),
      ).toBe('The default export is not a React Component in "/feed/(..)photo/[id]/page"');
    });
  });
});

describe("createMissingDefaultExportPrerenderResponse", () => {
  it("answers the error with a 500 the build reads as a render error", async () => {
    const response = createMissingDefaultExportPrerenderResponse(
      createMissingDefaultExportError("/will-not-found", "not-found"),
    );
    expect(response?.status).toBe(500);
    expect(response?.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");
    await expect(response?.text()).resolves.toBe(
      'Error: The default export is not a React Component in "/will-not-found/not-found"',
    );
  });

  it("leaves other errors alone", () => {
    expect(createMissingDefaultExportPrerenderResponse(new Error("boom"))).toBeNull();
  });
});
