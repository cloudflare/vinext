/**
 * experimental.parallelRouteMetadata, in dev and in a production build.
 *
 * Ported from Next.js (vercel/next.js#97345):
 * test/e2e/app-dir/metadata-streaming-parallel-routes/metadata-streaming-parallel-routes.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-streaming-parallel-routes/metadata-streaming-parallel-routes.test.ts
 * test/e2e/app-dir/parallel-route-not-found/parallel-route-not-found.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-route-not-found/parallel-route-not-found.test.ts
 *
 * With the flag, Next.js resolves metadata and viewport on their own for each
 * parallel-route branch and heads the document with one selected branch
 * (lib/metadata/resolve-metadata-parallel.ts). Which boundary a slot's head
 * error reaches is covered in the browser, in
 * tests/e2e/app-router/parallel-route-metadata.browser.spec.ts.
 */
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { createBuilder, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { NextConfigInput } from "../packages/vinext/src/config/next-config.js";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-parallel-route-metadata");

function titles(html: string): string[] {
  return [...html.matchAll(/<title>([^<]*)<\/title>/g)].map((match) => match[1]);
}

function metaContent(html: string, name: string): string | undefined {
  return html.match(new RegExp(`<meta name="${name}" content="([^"]*)"`))?.[1];
}

type Target = {
  baseUrl: string;
  close: () => Promise<void>;
};

async function startDev(): Promise<Target> {
  const { server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appRouter: true });
  return { baseUrl, close: () => server.close() };
}

/** A production build of a copy of the fixture, which the caller removes. */
async function buildFixture(nextConfig?: NextConfigInput): Promise<string> {
  const fixtureDir = await createIsolatedFixture(FIXTURE_DIR, "vinext-parallel-route-metadata-");
  fs.writeFileSync(path.join(fixtureDir, "package.json"), '{"private":true,"type":"module"}');
  try {
    const builder = await createBuilder({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir, nextConfig })],
      logLevel: "silent",
    });
    await builder.buildApp();
  } catch (error) {
    removeIsolatedFixtureSync(fixtureDir);
    throw error;
  }
  return fixtureDir;
}

async function startProduction(): Promise<Target> {
  const fixtureDir = await buildFixture();
  let server: Server | undefined;
  try {
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      outDir: path.join(fixtureDir, "dist"),
      noCompression: true,
    }));
  } catch (error) {
    removeIsolatedFixtureSync(fixtureDir);
    throw error;
  }
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      removeIsolatedFixtureSync(fixtureDir);
    },
  };
}

describe.each([
  ["dev", startDev],
  ["production", startProduction],
] as const)("App Router experimental.parallelRouteMetadata (%s)", (_mode, start) => {
  let target: Target;

  async function render(pathname: string): Promise<string> {
    const response = await fetch(`${target.baseUrl}${pathname}`);
    expect(response.status, pathname).toBe(200);
    return response.text();
  }

  beforeAll(async () => {
    target = await start();
  }, 180_000);

  afterAll(async () => {
    await target?.close();
  }, 60_000);

  it("inserts the metadata once when every slot matches", async () => {
    const html = await render("/parallel-routes");
    expect(titles(html)).toEqual(["parallel title"]);
  }, 60_000);

  it("keeps the layout's metadata when `children` renders its default", async () => {
    const html = await render("/parallel-routes-default");
    expect(new Set(titles(html))).toEqual(new Set(["parallel-routes-default layout title"]));
  }, 60_000);

  it("prefers `children` when it defines metadata", async () => {
    const html = await render("/parallel-routes/metadata-conflict");
    expect(html).toContain('id="foo-conflict-page"');
    expect(html).toContain('id="bar-conflict-page"');
    expect(new Set(titles(html))).toEqual(new Set(["children title"]));
  }, 60_000);

  it("prefers a named slot's metadata files when `children` defines none", async () => {
    const html = await render("/parallel-routes/metadata-slot-only");
    const icons = [...html.matchAll(/<link rel="icon" href="([^"]*)"/g)].map((match) => match[1]);
    expect(icons).toContainEqual(
      expect.stringContaining("/parallel-routes/metadata-slot-only/icon"),
    );
  }, 60_000);

  it("prefers the deeper named slot's metadata", async () => {
    const html = await render("/metadata-selection/deepest");
    expect(new Set(titles(html))).toEqual(new Set(["foo deeper title"]));
  }, 60_000);

  it("breaks a depth tie by the lexical slot order", async () => {
    const html = await render("/metadata-selection/lexical");
    expect(new Set(titles(html))).toEqual(new Set(["bar lexical title"]));
  }, 60_000);

  it("prefers a real named slot over the built-in `children` default", async () => {
    expect(new Set(titles(await render("/parallel-routes-no-children/first")))).toEqual(
      new Set(["first page - @bar"]),
    );
    expect(new Set(titles(await render("/parallel-routes-no-children/second")))).toEqual(
      new Set(["second page - @bar"]),
    );
  }, 60_000);

  it("heads the route with the metadata of a slot's default.tsx", async () => {
    // Next.js counts an unmatched slot's default.tsx as its `__DEFAULT__`
    // leaf's page (getLayoutOrPageModule), so it defines head data below the
    // fork, where `children` defines none.
    const html = await render("/default-slot");
    expect(html).toContain("default slot default");
    expect(new Set(titles(html))).toEqual(new Set(["default slot title"]));
    expect(metaContent(html, "theme-color")).toBe("#00ff00");
  }, 60_000);

  it("ignores the head errors of slots the layout doesn't render", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const html = await render("/conditional-slot");
      expect(new Set(titles(html))).toEqual(new Set(["conditional children title"]));
      expect(html).toContain('<div id="conditional-children">conditional children</div>');
      // Each unrendered slot's own error is still reported, as Next.js's
      // server logs it while it serializes that slot's outlet.
      await vi.waitFor(() => {
        const output = error.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
        expect(output).toContain("unrendered slot metadata error");
        expect(output).toContain("unrendered slot image metadata error");
        expect(output).toContain("unrendered slot viewport error");
      });
    } finally {
      error.mockRestore();
    }
  }, 60_000);

  it("starts the generators of every branch before their parent resolves", async () => {
    const html = await render("/eager-generation");
    expect(new Set(titles(html))).toEqual(new Set(["eager children title"]));
    expect(metaContent(html, "description")).toBe("parallel generators started eagerly");
    expect(metaContent(html, "color-scheme")).toBe("dark");
    expect(html).toContain('<div id="eager-children">eager children</div>');
    expect(html).toContain('<div id="eager-slot">eager slot</div>');
  }, 60_000);

  it("heads the route without waiting for an unselected slot's metadata", async () => {
    // The slot's generateMetadata() never settles, and its generateViewport()
    // fails: neither holds or fails the `children` head.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const html = await render("/independent-outlet-errors");
      expect(new Set(titles(html))).toEqual(new Set(["independent outlet errors"]));
      expect(html).toContain("children page");
    } finally {
      error.mockRestore();
    }
  }, 60_000);

  it("keeps the `children` head when a rendered slot's metadata calls notFound()", async () => {
    const html = await render("/slot-not-found/not-found-metadata/slot-error");
    expect(new Set(titles(html))).toEqual(new Set(["Create Next App"]));
  }, 60_000);

  it("starts a segment's image files before its generateMetadata() settles", async () => {
    const html = await render("/eager-files");
    expect(html).toContain('<div id="eager-files-children">eager files children</div>');
    expect(new Set(titles(html))).toEqual(new Set(["image metadata started eagerly"]));
  }, 60_000);

  it("heads a page a component's signal renders with one branch", async () => {
    // A layout below the fork throws notFound(). Next.js's
    // metadata-parallel.tsx resolves the errored render with its error
    // convention appended at each leaf, and walkMetadataTree selects
    // `children`, whose not-found.tsx defines a title, without merging the
    // slot layout's description. An HTML-limited bot reads that head.
    const response = await fetch(`${target.baseUrl}/signal-not-found/inner`, {
      headers: { "user-agent": "Twitterbot" },
    });
    expect(response.status).toBe(404);
    const html = await response.text();
    expect(html).toContain('id="signal-not-found"');
    expect(titles(html)).toContain("signal not found title");
    expect(metaContent(html, "description")).toBeUndefined();
  }, 60_000);

  it("recovers a selected slot's not-found head from a convention above its fork", async () => {
    // The route's nearest not-found.tsx is on `children`'s side, below the
    // fork; the slot's branch reaches the one above it, in a folder without a
    // layout.
    const html = await render("/fork-not-found/fork/child");
    expect(titles(html)).toContain("segment not found title");
    expect(titles(html)).not.toContain("children not found title");
  }, 60_000);
});

describe("App Router metadata without experimental.parallelRouteMetadata", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // The inline config replaces the fixture's next.config.mjs, which sets the flag.
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, {
      appRouter: true,
      nextConfig: {},
    }));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    vi.restoreAllMocks();
  }, 60_000);

  it("still merges every slot into one head, the last slot's title winning", async () => {
    const conflict = await (await fetch(`${baseUrl}/parallel-routes/metadata-conflict`)).text();
    expect(new Set(titles(conflict))).toEqual(new Set(["foo slot title"]));
    const lexical = await (await fetch(`${baseUrl}/metadata-selection/lexical`)).text();
    expect(new Set(titles(lexical))).toEqual(new Set(["foo lexical title"]));
  }, 60_000);

  it("still merges every slot into the head of a page a component's signal renders", async () => {
    const response = await fetch(`${baseUrl}/signal-not-found/inner`, {
      headers: { "user-agent": "Twitterbot" },
    });
    expect(response.status).toBe(404);
    const html = await response.text();
    expect(titles(html)).toContain("signal not found title");
    expect(metaContent(html, "description")).toBe("signal slot layout description");
  }, 60_000);
});

// Ported from Next.js: test/e2e/app-dir/metadata-streaming-parallel-routes/metadata-streaming-parallel-routes.test.ts
// ("should only bundle the selected metadata resolution implementation"). Its
// lib/metadata/index.ts picks one resolver behind the flag's define, and vinext
// loads app-page-parallel-head.ts behind the same define.
describe.each([false, true])(
  "the server bundle with experimental.parallelRouteMetadata: %s",
  (parallelRouteMetadata) => {
    // What only each implementation's code holds, and minifying keeps: the
    // parallel resolver's error for a fork without branches, and a property
    // of the merged walk's result (walkAppPageHead).
    const parallelMetadataBundleMarker = "Expected at least one metadata branch";
    const legacyMetadataBundleMarker = "deferredErrors";
    // A property only the flag's code reads, which minifying keeps: the
    // shared element builder and boundary render leave the flag's branch
    // selection to the parallel resolver's module.
    const parallelOnlyBundleMarker = "selectedParallelRouteIndex";

    function directoryContains(directory: string, expected: string): boolean {
      return fs
        .readdirSync(directory, { recursive: true, withFileTypes: true })
        .some(
          (entry) =>
            entry.isFile() &&
            (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) &&
            fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8").includes(expected),
        );
    }

    it("only bundles the selected metadata resolution implementation", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const fixtureDir = await buildFixture({ experimental: { parallelRouteMetadata } });
      try {
        const serverDirectory = path.join(fixtureDir, "dist", "server");
        expect(directoryContains(serverDirectory, parallelMetadataBundleMarker)).toBe(
          parallelRouteMetadata,
        );
        expect(directoryContains(serverDirectory, legacyMetadataBundleMarker)).toBe(
          !parallelRouteMetadata,
        );
        expect(directoryContains(serverDirectory, parallelOnlyBundleMarker)).toBe(
          parallelRouteMetadata,
        );
      } finally {
        removeIsolatedFixtureSync(fixtureDir);
        vi.restoreAllMocks();
      }
    }, 180_000);
  },
);
