/**
 * Ported from Next.js: packages/next/src/server/app-render/create-component-tree.tsx
 * (errorMissingDefaultExport and its isValidElementType checks)
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-component-tree.tsx
 */
import React from "react";
import { describe, expect, it } from "vite-plus/test";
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
  const assertThrows = (modules: Parameters<typeof assertAppPageSegmentDefaultExports>[1]) => {
    try {
      assertAppPageSegmentDefaultExports("/blog", modules);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    return null;
  };

  it("passes when every segment file default-exports a component, or is absent", () => {
    expect(
      assertThrows({
        pages: [valid],
        layouts: [valid, null, undefined],
        errors: [valid],
        loadings: [null],
        notFounds: [valid],
        forbiddens: [],
        unauthorizeds: null,
        slots: { modal: { page: valid, default: { a: 1 }, layout: valid } },
      }),
    ).toBeNull();
  });

  it.each([
    ["pages", "page"],
    ["layouts", "layout"],
    ["errors", "error"],
    ["loadings", "loading"],
    ["notFounds", "not-found"],
    ["forbiddens", "forbidden"],
    ["unauthorizeds", "unauthorized"],
  ] as const)("throws for an invalid file in %s, named %s", (field, convention) => {
    expect(assertThrows({ [field]: [valid, { Component }] })).toBe(
      `The default export is not a React Component in "/blog/${convention}"`,
    );
  });

  it("throws for a default export that isn't a component", () => {
    expect(assertThrows({ pages: [{ default: 123 }] })).toBe(
      'The default export is not a React Component in "/blog/page"',
    );
  });

  it("checks a slot's page, its default when it has no page, and its boundaries", () => {
    expect(assertThrows({ slots: { modal: { page: { a: 1 } } } })).toContain('"/blog/page"');
    expect(assertThrows({ slots: { modal: { default: { a: 1 } } } })).toContain('"/blog/page"');
    expect(assertThrows({ slots: { modal: { page: valid, layout: { a: 1 } } } })).toContain(
      '"/blog/layout"',
    );
    expect(assertThrows({ slots: { modal: { page: valid, notFounds: [{ a: 1 }] } } })).toContain(
      '"/blog/not-found"',
    );
  });

  it("checks a segment's layout before its page, as Next.js does", () => {
    expect(assertThrows({ pages: [{}], layouts: [{}] })).toContain('"/blog/layout"');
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
