/**
 * Ported from Next.js: test/e2e/app-dir/app-invalid-revalidate/app-invalid-revalidate.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/app-invalid-revalidate/app-invalid-revalidate.test.ts
 *
 * `next build` (webpack and Turbopack) fails while collecting page data when a
 * layout or page exports an invalid `revalidate`, using the message from
 * parseAppSegmentConfig in build/segment-config/app/app-segment-config.ts.
 */
import path from "node:path";
import { toSlash } from "pathslash";
import { describe, expect, it } from "vite-plus/test";
import {
  appSegmentRoute,
  collectAppDefaultSegmentPaths,
  findInvalidRevalidateValue,
  invalidRevalidateMessage,
  isAppSegmentConfigFile,
} from "../packages/vinext/src/plugins/app-segment-revalidate-validation.js";
import { appRouter } from "../packages/vinext/src/routing/app-router.js";
import { createValidFileMatcher } from "../packages/vinext/src/routing/file-matcher.js";
import { buildAppFixture, startFixtureServer } from "./helpers.js";

function fixtureDir(name: string): string {
  return path.resolve(import.meta.dirname, "fixtures", name);
}

describe("app segment revalidate validation", () => {
  it.each([
    ["a string", 'export const revalidate = "1"', "1"],
    ["a template string", "export const revalidate = `60`", "60"],
    ["true", "export const revalidate = true", true],
    ["null", "export const revalidate = null", null],
    ["a negative number", "export const revalidate = -1", -1],
    ["minus Infinity", "export const revalidate = -Infinity", -Infinity],
    ["NaN", "export const revalidate = NaN", NaN],
    ["an empty array", "export const revalidate = []", []],
    ["an array of literals", 'export const revalidate = [1, "2"]', [1, "2"]],
    ["an object", "export const revalidate = { seconds: 60 }", { seconds: 60 }],
    ["a regular expression", "export const revalidate = /x/", /x/],
    ["a string with a type assertion", 'export const revalidate = "1" as unknown as number', "1"],
    ["a const holding a string", 'const value = "1"; export const revalidate = value', "1"],
    ["a chain of consts", 'const a = "1"; const b = a; export const revalidate = b', "1"],
    ["an export specifier", 'const value = "1"; export { value as revalidate }', "1"],
    ["a local export specifier", 'const revalidate = "1"; export { revalidate }', "1"],
    ["an array holding a const", 'const s = "1"; export const revalidate = [s]', ["1"]],
  ])("reports %s in build and dev", (_name, source, value) => {
    expect(findInvalidRevalidateValue(source, "/app/page.tsx", "build")).toEqual({ value });
    expect(findInvalidRevalidateValue(source, "/app/page.tsx", "dev")).toEqual({ value });
  });

  // zod's int().nonnegative() rejects these in `next build`; the dev
  // server's validateRevalidate() accepts them.
  it.each([
    ["Infinity", "export const revalidate = Infinity", Infinity],
    ["a fraction", "export const revalidate = 1.5", 1.5],
    ["a number between -1 and 0", "export const revalidate = -0.5", -0.5],
  ])("reports %s only in a build", (_name, source, value) => {
    expect(findInvalidRevalidateValue(source, "/app/page.tsx", "build")).toEqual({ value });
    expect(findInvalidRevalidateValue(source, "/app/page.tsx", "dev")).toBeNull();
  });

  it.each([
    ["a number", "export const revalidate = 60"],
    ["zero", "export const revalidate = 0"],
    ["minus zero", "export const revalidate = -0"],
    ["false", "export const revalidate = false"],
    ["a const holding a number", "const seconds = 60; export const revalidate = seconds"],
    ["a local named NaN", "const NaN = 60; export const revalidate = NaN"],
    ["an imported Infinity", 'import { Infinity } from "./x"; export const revalidate = -Infinity'],
    ["a let binding", 'let value = "1"; export const revalidate = value'],
    ["a function binding", "function value() {} export const revalidate = value"],
    ["a computed value", "export const revalidate = 60 * 60"],
    ["a re-export", 'export { revalidate } from "./config"'],
    ["no export", 'const revalidate = "1"'],
    ["a let export", 'export let revalidate = "1"'],
    // Type-only exports are erased, so the module exports no runtime value.
    [
      "a type-only export specifier",
      'type Value = string; const Value = "1"; export { type Value as revalidate }',
    ],
    [
      "a type-only export statement",
      'type Value = string; const Value = "1"; export type { Value as revalidate }',
    ],
  ])("leaves %s alone", (_name, source) => {
    expect(findInvalidRevalidateValue(source, "/app/page.tsx", "build")).toBeNull();
    expect(findInvalidRevalidateValue(source, "/app/page.tsx", "dev")).toBeNull();
  });

  it("reads compiled MDX as JavaScript", () => {
    const compiled =
      'import { jsx as _jsx } from "react/jsx-runtime";\nexport const revalidate = "1";';
    expect(findInvalidRevalidateValue(compiled, "/app/page.mdx", "build")).toEqual({ value: "1" });
  });

  it("uses each check's message", () => {
    expect(invalidRevalidateMessage("1", "/", "dev")).toBe(
      'Invalid revalidate value "1" on "/", must be a non-negative number or false',
    );
    expect(invalidRevalidateMessage("1", "/", "build")).toBe(
      'Invalid segment configuration options detected for "/". Read more at https://nextjs.org/docs/app/api-reference/file-conventions/route-segment-config: Invalid revalidate value "1" on "/", must be a non-negative number or false at "revalidate"',
    );
    // Matches next@16's zod output: JSON prints Infinity as null, and -0.5
    // fails both int() and nonnegative().
    expect(invalidRevalidateMessage(Infinity, "/", "build")).toContain(
      'Invalid revalidate value null on "/"',
    );
    expect(invalidRevalidateMessage(-0.5, "/", "build").split("; ")).toHaveLength(2);
  });

  it("names the segment's route without groups or slots", () => {
    expect(appSegmentRoute("/root/app", "/root/app/page.tsx")).toBe("/");
    expect(appSegmentRoute("/root/app", "/root/app/(shop)/blog/[slug]/page.tsx")).toBe(
      "/blog/[slug]",
    );
    expect(appSegmentRoute("/root/app", "/root/app/dashboard/@team/layout.tsx")).toBe("/dashboard");
  });

  it("checks only app layouts, pages and route handlers with a page extension", () => {
    const matcher = createValidFileMatcher();
    const isConfigFile = (file: string) => isAppSegmentConfigFile("/root/app", file, matcher);
    expect(isConfigFile("/root/app/layout.tsx")).toBe(true);
    expect(isConfigFile("/root/app/blog/page.js")).toBe(true);
    expect(isConfigFile("/root/app/api/route.ts")).toBe(true);
    expect(isConfigFile("/root/app/blog/utils.ts")).toBe(false);
    expect(isConfigFile("/root/app/blog/page.client.tsx")).toBe(false);
    expect(isConfigFile("/root/app/layout.test.js")).toBe(false);
    expect(isConfigFile("/root/pages/page.tsx")).toBe(false);
    // Private folders aren't route segments in Next (collectAppFiles).
    expect(isConfigFile("/root/app/_archive/page.tsx")).toBe(false);
    expect(isConfigFile("/root/app/blog/_drafts/layout.tsx")).toBe(false);
    expect(isConfigFile("/root/app/(group)/@modal/page.tsx")).toBe(true);
    // A `default` file is checked only where the route graph renders it.
    expect(isConfigFile("/root/app/@modal/default.tsx")).toBe(false);
    const customMatcher = createValidFileMatcher(["page.tsx"]);
    expect(isAppSegmentConfigFile("/root/app", "/root/app/page.page.tsx", customMatcher)).toBe(
      true,
    );
    expect(isAppSegmentConfigFile("/root/app", "/root/app/page.tsx", customMatcher)).toBe(false);
  });

  // Next loads a `default` only on a `__DEFAULT__` branch
  // (collectAppPageSegments), so a component named `default` isn't a segment.
  it("treats only the route graph's fallback defaults as segments", async () => {
    const appDir = path.join(fixtureDir("app-revalidate-imported-default"), "app");
    const matcher = createValidFileMatcher();
    const defaults = collectAppDefaultSegmentPaths(await appRouter(appDir), (file) =>
      matcher.isAppDefaultFile(file),
    );
    // The `modal` slot's default (unmatched on `/`), the children default of
    // the `/photo` slot sub-route and the default children of the layout-only
    // `/settings` route.
    // `components/default.tsx` is an imported component, and every route
    // matches `@side`'s page, so neither is rendered as a fallback.
    expect([...defaults].sort()).toEqual(
      [
        path.join(appDir, "@modal", "default.tsx"),
        path.join(appDir, "default.tsx"),
        path.join(appDir, "settings", "default.tsx"),
      ].map(toSlash),
    );
  });

  it("adds a slot intercept's owner default, but not matched slots' or route handlers' defaults", () => {
    const defaults = collectAppDefaultSegmentPaths(
      [
        {
          pagePath: null,
          routePath: "/root/app/api/route.ts",
          parallelSlots: [
            {
              pagePath: null,
              defaultPath: "/root/app/api/@modal/default.tsx",
              interceptingRoutes: [],
            },
          ],
        },
        {
          pagePath: "/root/app/feed/page.tsx",
          routePath: null,
          parallelSlots: [
            {
              pagePath: null,
              defaultPath: null,
              interceptingRoutes: [{ ownerDefaultPath: "/root/app/feed/default.tsx" }],
            },
            {
              pagePath: "/root/app/feed/@side/page.tsx",
              defaultPath: "/root/app/feed/@side/default.tsx",
              interceptingRoutes: [],
            },
          ],
        },
      ],
      (file) => file.endsWith("/default.tsx"),
    );
    expect([...defaults]).toEqual(["/root/app/feed/default.tsx"]);
  });

  // Also a route handler's slot default, and `robots`/`manifest` files inside
  // a route group or slot, none of which Next checks.
  it("builds when only files Next doesn't check have an invalid revalidate", async () => {
    await expect(
      buildAppFixture(fixtureDir("app-revalidate-imported-default")),
    ).resolves.toBeTypeOf("string");
  }, 60_000);

  it("fails the build for an invalid page revalidate", async () => {
    await expect(buildAppFixture(fixtureDir("app-invalid-revalidate-page"))).rejects.toThrow(
      'Invalid revalidate value "1" on "/", must be a non-negative number or false',
    );
  }, 60_000);

  it("fails the build for an invalid layout revalidate", async () => {
    await expect(buildAppFixture(fixtureDir("app-invalid-revalidate-layout"))).rejects.toThrow(
      'Invalid revalidate value "1" on "/", must be a non-negative number or false',
    );
  }, 60_000);

  it("fails the build for an invalid MDX page revalidate", async () => {
    await expect(buildAppFixture(fixtureDir("app-invalid-revalidate-mdx"))).rejects.toThrow(
      'Invalid revalidate value "1" on "/", must be a non-negative number or false',
    );
  }, 60_000);

  // Next's metadata route loader re-exports the config into an App Route,
  // whose segment is named by its pathname (collectAppRouteSegments).
  it("fails the build for an invalid dynamic metadata route revalidate", async () => {
    await expect(buildAppFixture(fixtureDir("app-invalid-revalidate-sitemap"))).rejects.toThrow(
      'Invalid revalidate value "1" on "/sitemap.xml", must be a non-negative number or false',
    );
  }, 60_000);

  it("reports the dev message when the dev server loads the page", async () => {
    const root = fixtureDir("app-invalid-revalidate-page");
    const { server } = await startFixtureServer(root, { listen: false });
    try {
      await expect(
        server.environments.rsc.transformRequest(path.join(root, "app", "page.tsx")),
      ).rejects.toThrow(
        /^Invalid revalidate value "1" on "\/", must be a non-negative number or false$/,
      );
    } finally {
      await server.close();
    }
  }, 60_000);
});
