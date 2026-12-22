/**
 * Next.js strict route matching (on by default; `deprecated.looseRouteMatching`
 * turns it off) omits App Router matchers that can't construct a complete
 * parallel route tree: a slot with neither a page for the URL nor a
 * default.tsx. The URL then falls through to the root not-found, for direct
 * requests and client navigations alike. Complete matchers stay.
 *
 * Ported from Next.js:
 * test/e2e/app-dir/parallel-routes-pruned-matchers
 * https://github.com/vercel/next.js/tree/v16.6.0-canary.26/test/e2e/app-dir/parallel-routes-pruned-matchers
 */
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { ViteDevServer } from "vite-plus";
import { fetchRsc, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-strict-route-matching");

const prunedRoutes: Array<[pathname: string, layoutId: string]> = [
  ["/named-catchall/anything", "named-catchall-layout"],
  ["/split-matcher/anything", "split-matcher-layout"],
  // specific/page and @slot/[id]/page are separate matchers in Next.js, each
  // missing its other slot, though @slot/[id] could render at /specific.
  // Next.js canary fails the build for this app ("Parallel route slots cannot
  // render the same URLs"); vinext doesn't report that error and only prunes
  // both matchers.
  ["/literal-dynamic/specific", "literal-dynamic-layout"],
  // A deeper default, or a page in an interception folder, in the children
  // branch gives the layout a children slot with nothing for these URLs.
  ["/deep-default/anything", "deep-default-layout"],
  ["/intercepted-children/anything", "intercepted-children-layout"],
];

describe("strict route matching", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
  });

  async function render(pathname: string): Promise<{ status: number; html: string }> {
    const res = await fetch(`${baseUrl}${pathname}`);
    return { status: res.status, html: await res.text() };
  }

  it.each(prunedRoutes)(
    "omits the permanently-not-found matcher for %s",
    async (pathname, layoutId) => {
      const { status, html } = await render(pathname);
      expect(status).toBe(404);
      expect(html).toContain('id="root-not-found"');
      expect(html).not.toContain(`id="${layoutId}"`);
    },
  );

  // The RSC transport only; the browser commit of the destination 404 is in
  // tests/e2e/app-strict-route-matching/client-navigation.spec.ts.
  it.each(prunedRoutes)(
    "answers the RSC request for %s with the same 404",
    async (pathname, layoutId) => {
      const res = await fetchRsc(baseUrl, pathname);
      const payload = await res.text();
      expect(res.status).toBe(404);
      expect(payload).not.toContain(layoutId);
    },
  );

  it("keeps a named-only matcher when every declared slot matches", async () => {
    const { status, html } = await render("/named-catchall/foo");
    expect(status).toBe(200);
    expect(html).toContain('id="named-catchall-page"');
    expect(html).toContain('id="named-specific-page"');
  });

  it("keeps a broad matcher composed entirely from named slots", async () => {
    const { status, html } = await render("/named-only-catchalls/anything");
    expect(status).toBe(200);
    expect(html).toContain('id="named-only-left-catchall"');
    expect(html).toContain('id="named-only-right-catchall"');

    const rsc = await fetchRsc(baseUrl, "/named-only-catchalls/anything");
    const payload = await rsc.text();
    expect(rsc.status).toBe(200);
    expect(payload).toContain("left catch-all");
    expect(payload).toContain("right catch-all");
  });

  it("keeps a named catch-all when children has an explicit default", async () => {
    const { status, html } = await render("/children-default/anything");
    expect(status).toBe(200);
    expect(html).toContain('id="children-default"');
    expect(html).toContain('id="children-default-slot-catchall"');
  });

  it("keeps a catch-all matcher when every slot has catch-all coverage", async () => {
    const { status, html } = await render("/complete-catchalls/anything");
    expect(status).toBe(200);
    expect(html).toContain('id="complete-children-catchall"');
    expect(html).toContain('id="complete-slot-catchall"');
  });

  it("keeps a catch-all matcher when the sibling slot has a default", async () => {
    const { status, html } = await render("/valid/foo");
    expect(status).toBe(200);
    expect(html).toContain('id="valid-catchall-page"');
    expect(html).toContain('id="valid-slot-default"');
  });

  it("keeps a catch-all matcher when every sibling slot matches", async () => {
    const { status, html } = await render("/valid/special");
    expect(status).toBe(200);
    expect(html).toContain('id="valid-catchall-page"');
    expect(html).toContain('id="valid-slot-page"');
  });

  it("keeps a complete specific matcher", async () => {
    const { status, html } = await render("/optional-children-catchall/specific");
    expect(status).toBe(200);
    expect(html).toContain('id="optional-specific-page"');
    expect(html).toContain('id="optional-slot-page"');
  });

  it.each(["foo", "bar"])(
    "keeps /split-matcher/%s while pruning the broader matcher",
    async (segment) => {
      const { status, html } = await render(`/split-matcher/${segment}`);
      expect(status).toBe(200);
      expect(html).toContain(`id="split-${segment}-page"`);
      expect(html).toContain('id="split-slot-catchall"');
    },
  );

  it("keeps a matcher when an explicit default calls notFound", async () => {
    const { status } = await render("/default-not-found/anything");
    expect(status).toBe(404);
  });

  it("keeps a complete nested parallel route matcher", async () => {
    // Next.js also renders @outer's own @inner slot here, which vinext's
    // route graph doesn't model yet. The matcher itself must stay.
    const { status, html } = await render("/nested-parallel/specific");
    expect(status).toBe(200);
    expect(html).toContain('id="nested-specific-page"');
    expect(html).toContain('id="nested-outer-specific-page"');
  });

  // Ported from Next.js normalize-catchall-routes.test.ts ("prunes every
  // incomplete matcher inside an interception subtree").
  it("omits an interception matcher missing a slot below its marker", async () => {
    const res = await fetchRsc(baseUrl, "/intercept-subtree/photo/anything", {
      headers: { "X-Vinext-Interception-Context": "/intercept-subtree" },
    });
    const payload = await res.text();
    expect(res.status).toBe(200);
    expect(payload).toContain("intercept-subtree-photo");
    expect(payload).not.toContain("intercept-subtree-modal-catchall");
  });

  it("keeps an interception matcher with no slots below its marker", async () => {
    const res = await fetchRsc(baseUrl, "/intercept-subtree/kept/1", {
      headers: { "X-Vinext-Interception-Context": "/intercept-subtree" },
    });
    const payload = await res.text();
    expect(res.status).toBe(200);
    expect(payload).toContain("intercept-subtree-modal-kept");
  });

  it("keeps a complete matcher through a route group", async () => {
    const { status, html } = await render("/grouped/specific");
    expect(status).toBe(200);
    expect(html).toContain('id="grouped-specific-page"');
    expect(html).toContain('id="grouped-slot-page"');
  });
});

describe("loose route matching", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, {
      nextConfig: { deprecated: { looseRouteMatching: true } },
    }));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
  });

  // The route segment config check covers the segment files of the routes
  // the app is served with, so it must scan them with the same matching.
  it("checks the segment config of a page only loose matching keeps", async () => {
    const res = await fetch(`${baseUrl}/loose-segment-config/specific`);
    const body = await res.text();
    expect(res.status).toBe(500);
    expect(body).toContain(
      JSON.stringify(
        'Invalid prefetch value "not-a-prefetch-value" on "/loose-segment-config/specific"',
      ).slice(1, -1),
    );
  });
});
