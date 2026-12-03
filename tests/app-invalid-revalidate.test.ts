/**
 * Ported from Next.js: test/e2e/app-dir/app-invalid-revalidate/app-invalid-revalidate.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/app-invalid-revalidate/app-invalid-revalidate.test.ts
 *
 * `next build` (webpack and Turbopack) fails while collecting page data when a
 * layout or page exports an invalid `revalidate`, using the message from
 * parseAppSegmentConfig in build/segment-config/app/app-segment-config.ts.
 */
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  appSegmentRoute,
  findInvalidRevalidateValue,
  isAppSegmentConfigFile,
} from "../packages/vinext/src/plugins/app-segment-revalidate-validation.js";
import { createValidFileMatcher } from "../packages/vinext/src/routing/file-matcher.js";
import { buildAppFixture } from "./helpers.js";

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
    ["a regular expression", "export const revalidate = /x/", {}],
    ["a string with a type assertion", 'export const revalidate = "1" as unknown as number', "1"],
  ])("reports %s", (_name, source, value) => {
    expect(findInvalidRevalidateValue(source, "/app/page.tsx")).toEqual({ value });
  });

  it.each([
    ["a number", "export const revalidate = 60"],
    ["zero", "export const revalidate = 0"],
    ["false", "export const revalidate = false"],
    ["Infinity", "export const revalidate = Infinity"],
    ["a fraction", "export const revalidate = 1.5"],
    ["a number between -1 and 0", "export const revalidate = -0.5"],
    ["an array with a computed element", "const s = 1; export const revalidate = [s]"],
    ["a computed value", "const seconds = 60; export const revalidate = seconds"],
    ["no export", 'const revalidate = "1"'],
    ["a let export", 'export let revalidate = "1"'],
  ])("leaves %s alone", (_name, source) => {
    expect(findInvalidRevalidateValue(source, "/app/page.tsx")).toBeNull();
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
    const customMatcher = createValidFileMatcher(["page.tsx"]);
    expect(isAppSegmentConfigFile("/root/app", "/root/app/page.page.tsx", customMatcher)).toBe(
      true,
    );
    expect(isAppSegmentConfigFile("/root/app", "/root/app/page.tsx", customMatcher)).toBe(false);
  });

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
});
