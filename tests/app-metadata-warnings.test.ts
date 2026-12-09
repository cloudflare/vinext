/**
 * Ported from Next.js: test/e2e/app-dir/metadata-warnings/metadata-warnings-with-metadatabase.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/metadata-warnings/metadata-warnings-with-metadatabase.test.ts
 *
 * Next.js warns, without failing, about viewport fields in `metadata` and
 * deprecated `other` fields while it merges a route's metadata
 * (lib/metadata/metadata-resolution-primitives.ts).
 */
import path from "node:path";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createAppMetadataWarnings } from "../packages/vinext/src/server/app-metadata-warnings.js";
import {
  prepareAppPageHead,
  resolveActiveParallelRouteHeadInputs,
} from "../packages/vinext/src/server/app-page-head.js";
import { mergeMetadataEntries } from "../packages/vinext/src/shims/metadata.js";
import { startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-metadata-warnings");

// A route's first request compiles it in the dev server.
describe("App Router metadata warnings", { timeout: 60_000 }, () => {
  let server: ViteDevServer;
  let baseUrl: string;
  const warn = vi.spyOn(console, "warn");

  beforeAll(async () => {
    warn.mockImplementation(() => {});
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appRouter: true }));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    warn.mockRestore();
  });

  beforeEach(() => {
    warn.mockClear();
  });

  async function warningsFor(pathname: string): Promise<string> {
    const response = await fetch(`${baseUrl}${pathname}`);
    expect(response.status).toBe(200);
    await response.text();
    return warn.mock.calls.map((call) => String(call[0])).join("\n");
  }

  it("warns for unsupported metadata properties", async () => {
    const output = await warningsFor("/unsupported-metadata");
    expect(output).toContain(
      "Unsupported metadata themeColor is configured in metadata export in /unsupported-metadata. Please move it to viewport export instead.\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-viewport",
    );
  });

  it("warns for deprecated fields in other", async () => {
    const output = await warningsFor("/deprecated-other-fields");
    expect(output).toContain(
      "Use appleWebApp instead\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-metadata",
    );
    expect(output).toContain(
      "Use icons.apple instead\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-metadata",
    );
  });

  it("doesn't warn when generateMetadata spreads its parent", async () => {
    const output = await warningsFor("/merge");
    expect(output).not.toContain("Unsupported metadata");
  });

  it("doesn't warn for a viewport export", async () => {
    const output = await warningsFor("/viewport-export");
    expect(output).not.toContain("Unsupported metadata");
  });
});

describe("createAppMetadataWarnings", () => {
  const viewportWarning = (route: string) =>
    `Unsupported metadata colorScheme is configured in metadata export in ${route}. Please move it to viewport export instead.\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-viewport`;

  it("names the route in Next's format and logs each warning once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const warnings = createAppMetadataWarnings("/blog/:slug");
      warnings.collect("colorScheme", "dark");
      warnings.collect("colorScheme", "dark");
      warnings.log();
      warnings.collect("themeColor", null);
      warnings.collect("apple-touch-fullscreen", "yes");
      warnings.log();
      expect(warn.mock.calls.map((call) => call[0])).toEqual([
        `[vinext] ${viewportWarning("/blog/[slug]")}`,
        "[vinext] Use appleWebApp instead\nRead more: https://nextjs.org/docs/app/api-reference/functions/generate-metadata",
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("collects from the values the merge reads, once each", () => {
    // Next collects its warnings inside mergeMetadata's own pass over each
    // segment's keys, so a getter is read once.
    let reads = 0;
    const metadata = {
      get colorScheme() {
        reads++;
        if (reads > 1) throw new Error("read twice");
        return "dark";
      },
    };
    const keys: string[] = [];
    mergeMetadataEntries(
      [
        { metadata: { colorScheme: "light" } as never, resolved: true },
        { metadata: metadata as never },
      ],
      {},
      (key) => keys.push(key),
    );
    expect(reads).toBe(1);
    // An already-resolved entry isn't the user's metadata, so it isn't reported.
    expect(keys).toEqual(["colorScheme"]);
  });

  it("warns for a hidden branch's metadata", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const prepared = prepareAppPageHead<Record<string, unknown>>({
        hiddenParallelRoutes: [
          {
            parallelRouteIndex: 0,
            route: {
              layoutModules: [],
              layoutParams: [],
              pageModule: { generateMetadata: async () => ({ colorScheme: "dark" }) },
            },
            sharedLayoutCount: 0,
          },
        ],
        layoutModules: [{ metadata: { title: "Root" } }],
        layoutTreePositions: [0],
        metadataRoutes: [],
        pageModule: { metadata: { title: "Feed" } },
        parallelRoutes: [{ layoutModules: [], layoutParams: [], pageModule: {} }],
        params: {},
        routePath: "/feed",
        routeSegments: ["feed"],
      });
      await prepared.metadata;
      await expect(prepared.hiddenErrors).resolves.toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(warn.mock.calls.map((call) => call[0])).toEqual([
        `[vinext] ${viewportWarning("/feed")}`,
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("logs nothing when a hidden branch's metadata fails, like Next", async () => {
    // Next's accumulateMetadata() logs after its whole merge loop, so a
    // failing metadata item drops the route's warnings.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const prepared = prepareAppPageHead<Record<string, unknown>>({
        hiddenParallelRoutes: [
          {
            parallelRouteIndex: 0,
            route: {
              layoutModules: [{ metadata: { colorScheme: "dark" } }],
              layoutParams: [{}],
              pageModule: {
                generateMetadata: async () => {
                  throw new Error("hidden metadata failed");
                },
              },
            },
            sharedLayoutCount: 0,
          },
        ],
        layoutModules: [{ metadata: { title: "Root" } }],
        layoutTreePositions: [0],
        metadataRoutes: [],
        pageModule: { metadata: { themeColor: "red" } },
        parallelRoutes: [{ layoutModules: [], layoutParams: [], pageModule: {} }],
        params: {},
        routePath: "/feed",
        routeSegments: ["feed"],
      });
      await prepared.metadata;
      await prepared.hiddenErrors.catch(() => null);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(warn.mock.calls).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("logs only the shown branch's warnings with parallelRouteMetadata", async () => {
    // Next.js 16.4 gives each parallel branch its own warning set, cloned at
    // the fork, and logs the selected branch's once it resolves.
    // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/metadata/resolve-metadata-parallel.ts
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("__NEXT_PARALLEL_ROUTE_METADATA", "true");
    let themeColorReads = 0;
    try {
      const prepared = prepareAppPageHead<Record<string, unknown>>({
        layoutModules: [{ metadata: { title: "Root" } }],
        layoutTreePositions: [0],
        metadataRoutes: [],
        pageModule: {
          metadata: {
            get themeColor() {
              themeColorReads += 1;
              return "red";
            },
            title: "Feed",
          },
        },
        parallelRouteMetadata: true,
        parallelRoutes: resolveActiveParallelRouteHeadInputs<Record<string, unknown>>({
          layoutTreePositions: [0],
          params: {},
          routeSegments: ["feed"],
          slots: {
            side: {
              layoutIndex: 0,
              name: "side",
              ownerTreePosition: 0,
              page: { metadata: { colorScheme: "dark", title: "Slot" } },
              pageTreePosition: 0,
              routeSegments: [],
            },
          },
        }).map((input) => input.head),
        params: {},
        routePath: "/feed",
        routeSegments: ["feed"],
      });
      await expect(prepared.metadata).resolves.toMatchObject({ title: "Feed" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringContaining("Unsupported metadata themeColor"),
      ]);
      // The merge reads each value once; the warnings reuse what it read.
      expect(themeColorReads).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
  });
});
