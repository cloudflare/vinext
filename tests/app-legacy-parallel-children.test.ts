/**
 * `experimental.explicitParallelRouteChildren: false` is Next.js's temporary
 * escape hatch back to the legacy implicit `children` slot: every layout with
 * parallel slots has one, and where no page or default fills it, the built-in
 * default renders not-found. A layout with only named slots then shows the
 * not-found UI instead of its slots.
 *
 * Ported from Next.js:
 * test/e2e/app-dir/explicit-parallel-route-children-legacy
 * https://github.com/vercel/next.js/tree/v16.6.0-canary.26/test/e2e/app-dir/explicit-parallel-route-children-legacy
 */
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { ViteDevServer } from "vite-plus";
import { fetchRsc, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-legacy-parallel-children");

describe("legacy implicit parallel-route children", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
  });

  it("keeps the legacy missing-children fallback when explicitly disabled", async () => {
    const res = await fetch(`${baseUrl}/named-only/anything`);
    const html = await res.text();
    expect(html).toContain('id="legacy-children-not-found"');
    expect(html).not.toContain('id="left"');
    expect(html).not.toContain('id="right"');
  });

  it("throws the same notFound() for a client navigation", async () => {
    // The children slot's built-in default throws notFound(), which the
    // client's not-found boundary renders.
    const res = await fetchRsc(baseUrl, "/named-only/anything");
    expect(await res.text()).toContain("NEXT_HTTP_ERROR_FALLBACK;404");
  });
});
