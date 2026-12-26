/**
 * A prefetch that stops short of the page never renders it, so a page module
 * without a default export doesn't fail it. Next.js answers a route-tree
 * (empty) prefetch with the router state only, and a pre-PPR prefetch renders
 * down to the nearest loading boundary (walk-tree-with-flight-router-state.tsx,
 * create-component-tree.tsx in packages/next/src/server/app-render/). Only the
 * navigation that follows reaches the page.
 */
import fs from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { ViteDevServer } from "vite-plus";
import {
  buildAppFixture,
  createIsolatedFixture,
  removeIsolatedFixtureSync,
  startFixtureServer,
} from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-prefetch-no-default-export");

// A loading-shell prefetch of a route without a loading boundary is the
// counterpart of Next.js's pre-PPR no-loading prefetch: router state only.
const PREFETCHES = [
  ["/named-only", "prefetch-empty"],
  ["/named-only", "prefetch-loading-shell"],
  ["/with-loading", "prefetch-empty"],
  ["/with-loading", "prefetch-loading-shell"],
] as const;

function definePrefetchTests(getBaseUrl: () => string) {
  it.each(PREFETCHES)(
    "answers a %s %s request without the missing-page 500",
    async (pathname, renderMode) => {
      const res = await fetch(`${getBaseUrl()}${pathname}`, {
        headers: {
          RSC: "1",
          "Next-Router-Prefetch": "1",
          "x-vinext-rsc-render-mode": renderMode,
        },
      });
      const body = await res.text();
      expect(body).not.toContain("Page has no default export");
      expect(body).not.toContain("The default export is not a React Component");
      expect(res.status, body.slice(0, 300)).toBe(200);
      if (pathname === "/with-loading" && renderMode === "prefetch-loading-shell") {
        expect(body).toContain("loading shell");
      }
    },
    60_000,
  );

  // The navigation that follows reaches the page, and still fails on it.
  it.each(["/named-only", "/with-loading"])(
    "still fails a %s navigation that reaches the page",
    async (pathname) => {
      const res = await fetch(`${getBaseUrl()}${pathname}`, { headers: { RSC: "1" } });
      await res.text();
      expect(res.status).toBe(500);
    },
    60_000,
  );
}

describe("prefetch of a page without a default export (dev)", () => {
  let root: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-prefetch-no-default-export-");
    ({ server, baseUrl } = await startFixtureServer(root));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    if (root) removeIsolatedFixtureSync(root);
  });

  definePrefetchTests(() => baseUrl);
});

// With PPR, Next.js takes neither bailout: both are gated on
// !experimental.isRoutePPREnabled (walk-tree-with-flight-router-state.tsx,
// create-component-tree.tsx), so the prefetch reaches the page and fails on
// it, as the navigation does.
describe("prefetch of a page without a default export (dev, cacheComponents)", () => {
  let root: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-prefetch-no-default-export-cc-");
    ({ server, baseUrl } = await startFixtureServer(root, {
      nextConfig: { cacheComponents: true },
    }));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    if (root) removeIsolatedFixtureSync(root);
  });

  it.each(PREFETCHES)(
    "still fails a %s %s request that reaches the page",
    async (pathname, renderMode) => {
      const res = await fetch(`${baseUrl}${pathname}`, {
        headers: {
          RSC: "1",
          "Next-Router-Prefetch": "1",
          "x-vinext-rsc-render-mode": renderMode,
        },
      });
      const body = await res.text();
      // Only the status: canary's body here is its own dev error
      // ("The default export is not a React Component", create-component-tree.tsx),
      // which Vinext's message doesn't match.
      expect(res.status, body.slice(0, 300)).toBe(500);
    },
    60_000,
  );
});

describe("prefetch of a page without a default export (production)", () => {
  let server: http.Server | undefined;
  let outDir: string;
  let baseUrl: string;

  beforeAll(async () => {
    outDir = path.dirname(path.dirname(await buildAppFixture(FIXTURE_DIR)));
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir,
      noCompression: true,
    }));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  }, 180_000);

  afterAll(async () => {
    const s = server;
    if (s) await new Promise((resolve) => s.close(resolve));
    if (outDir) await fs.rm(outDir, { recursive: true, force: true });
  });

  definePrefetchTests(() => baseUrl);
});
