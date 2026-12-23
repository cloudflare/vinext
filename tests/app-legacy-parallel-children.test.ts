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

const HEAD_INLINED_INTO_SELF = 0b10000000;

type TreePrefetch = {
  name: string;
  prefetchHints: number;
  slots: null | Record<string, TreePrefetch>;
};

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

  // The built-in default fills the children slot of a layout-only route. It
  // is a `__DEFAULT__` node in Next.js's loader tree, never a page, so it
  // takes no head. (Vinext names every children-slot default `__PAGE__` for
  // now, so the name isn't asserted.)
  it("prefetches a layout-only route's children as a default", async () => {
    const res = await fetch(`${baseUrl}/layout-only`, {
      headers: {
        RSC: "1",
        "Next-Router-Prefetch": "1",
        "Next-Router-Segment-Prefetch": "/_tree",
      },
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    const { tree } = JSON.parse(text.slice(text.indexOf(":") + 1)) as { tree: TreePrefetch };

    const layout = tree.slots?.children;
    const children = layout?.slots?.children;
    expect(layout?.name).toBe("layout-only");
    expect(children).toBeDefined();
    expect(children!.prefetchHints & HEAD_INLINED_INTO_SELF).toBe(0);
  });

  // Next.js's client heads the render with the first leaf of a children-first
  // walk that skips `default` segments. The layout-only route's children is
  // the built-in default, so the walk reaches the @panel intercept, and the
  // intercepting render's head wins over the source route's.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/router-reducer/reducers/find-head-in-cache.ts
  it("heads a slot interception from a layout-only route with the intercepting page", async () => {
    const res = await fetchRsc(baseUrl, "/layout-only/photo", {
      headers: { "X-Vinext-Interception-Context": "/layout-only" },
    });
    expect(res.status).toBe(200);
    const payload = await res.text();
    expect(payload).toContain("intercepted-photo");
    expect(payload).toContain("Intercepted photo");
  });
});
