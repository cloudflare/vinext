/**
 * Ported from Next.js: packages/next/src/server/app-render/create-component-tree.tsx
 * (errorMissingDefaultExport and its isValidElementType checks)
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
 */
import React from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  assertAppPageSegmentDefaultExports,
  createAppPageSegmentPagePath,
  createMissingDefaultExportError,
  createMissingDefaultExportPrerenderResponse,
  isMissingDefaultExportError,
  isValidElementType,
} from "../packages/vinext/src/server/app-segment-default-export.js";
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
  const assertThrowsWith = (
    files: Files,
    options?: Parameters<typeof assertAppPageSegmentDefaultExports>[2],
  ) => {
    try {
      assertAppPageSegmentDefaultExports("/blog", files, options);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    return null;
  };
  const assertThrows = (files: Files) => assertThrowsWith(files);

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
    // So does a production render of a page that may be stored, which the
    // builder marks as prerendering.
    expect(assertThrowsWith(files, { bailsOutOfDynamicSegments: true })).toBeNull();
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
