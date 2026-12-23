/**
 * Next.js (vercel/next.js#97108, #97184) only gives a layout a `children`
 * branch when an ordinary filesystem branch reaches a page or default
 * (`experimental.explicitParallelRouteChildren`, on by default). A named-only
 * layout whose only ordinary descendant is a layout keeps routing through its
 * slot, and a real children branch whose route targets sit below named slots
 * is still found, with the ancestor's slot filled too.
 *
 * Ported from Next.js:
 * test/e2e/app-dir/explicit-parallel-route-children-detection
 * https://github.com/vercel/next.js/tree/v16.6.0-canary.26/test/e2e/app-dir/explicit-parallel-route-children-detection
 */
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { ViteDevServer } from "vite-plus";
import { fetchRsc, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-explicit-parallel-children");

describe("explicit parallel-route children detection", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
  });

  it("does not infer children from a layout-only descendant", async () => {
    const res = await fetch(`${baseUrl}/layout-only/anything`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('id="layout-only-slot"');
  });

  it("finds route targets nested beneath an ordinary children branch", async () => {
    const res = await fetch(`${baseUrl}/nested/content/anything`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('id="nested-sidebar"');
    expect(html).toContain('id="nested-left"');
    expect(html).toContain('id="nested-right"');
    // As in Next.js, a slot param named like a route param takes the route's
    // value (interpolateParallelRouteParams only fills params the route
    // doesn't have, in packages/next/src/shared/lib/router/utils/get-dynamic-param.ts).
    expect(html).toMatch(/<span id="nested-sidebar-slug">anything<\/span>/);
  });

  it("fills an ancestor slot's catch-all whose base path is only below the parent of a slot route", async () => {
    // @sidebar/content/[...slug] covers no URL until content/@left/foo and
    // content/@right/foo make /nested-suffix/content/foo. Next.js's
    // normalizeCatchAllRoutes adds it to that matcher, its base path
    // /nested-suffix/content being a prefix.
    const res = await fetch(`${baseUrl}/nested-suffix/content/foo`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('id="nested-suffix-left"');
    expect(html).toContain('id="nested-suffix-right"');
    expect(html).toMatch(/<span id="nested-suffix-sidebar-slug">foo<\/span>/);
  });

  it("fills a nested-only sibling slot's catch-all on a route made from another slot's page", async () => {
    // @sidebar/content/[...slug] covers no URL of the /same-owner page route,
    // but its base path /same-owner/content is a prefix of
    // /same-owner/content/foo, made by the sibling @left/content/foo.
    const res = await fetch(`${baseUrl}/same-owner/content/foo`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('id="same-owner-default"');
    expect(html).toContain('id="same-owner-left"');
    expect(html).toMatch(/<span id="same-owner-sidebar-slug">foo<\/span>/);
  });

  // Ported from Next.js:
  // test/e2e/app-dir/parallel-routes-pruned-matchers ("keeps a broad matcher composed entirely from named slots")
  // https://github.com/vercel/next.js/tree/v16.6.0-canary.26/test/e2e/app-dir/parallel-routes-pruned-matchers
  it("renders a route with only named slots", async () => {
    const res = await fetch(`${baseUrl}/named-only/anything`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('id="named-only-left"');
    expect(html).toContain('id="named-only-right"');
  });

  // Ported from Next.js:
  // test/e2e/app-dir/parallel-routes-pruned-matchers ("keeps a named-only matcher when every declared slot matches")
  it("fills a sibling slot's catch-all on a route made from another slot's page", async () => {
    const res = await fetch(`${baseUrl}/named-catchall/foo`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('id="named-catchall-page"');
    expect(html).toContain('id="named-specific-page"');

    const rsc = await fetchRsc(baseUrl, "/named-catchall/foo");
    const payload = await rsc.text();
    expect(rsc.status).toBe(200);
    expect(payload).toContain("named catch-all");
    expect(payload).toContain("named specific page");
  });

  it("leaves an outer catch-all out when an inner same-named slot has the page", async () => {
    const res = await fetch(`${baseUrl}/same-name-slots/settings/member`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('id="same-name-inner-member"');
    expect(html).toContain('id="same-name-outer-default"');
    expect(html).not.toContain('id="same-name-outer-catchall"');
  });

  it("breaks a tie between equally deep catch-alls by app path order", async () => {
    const res = await fetch(`${baseUrl}/tie/a/foo`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('id="tie-left-foo"');
    expect(html).toContain('id="tie-inner-catchall"');
    expect(html).toContain('id="tie-outer-default"');
    expect(html).not.toContain('id="tie-outer-catchall"');
  });

  it("fills a sibling slot with its catch-all at the deepest file path", async () => {
    // Next.js tries catch-alls deepest app path first, route groups included.
    const res = await fetch(`${baseUrl}/grouped-catchall/a/foo`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('id="grouped-catchall-left"');
    expect(html).toContain('id="grouped-catchall-broad"');
    expect(html).not.toContain('id="grouped-catchall-narrow"');
  });

  it("breaks a tie between equally deep catch-alls of one slot by app path order", async () => {
    // Next.js's sorted scan puts @right/(g)/[...slug] before
    // @right/@children/[...slug], so (g) fills @right at /catchall-order/foo.
    const res = await fetch(`${baseUrl}/catchall-order/foo`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('id="catchall-order-left"');
    expect(html).toContain('id="catchall-order-right-group"');
    expect(html).not.toContain('id="catchall-order-right-children"');
  });

  it("renders the same slots for a soft navigation to the nested route", async () => {
    const res = await fetchRsc(baseUrl, "/nested/content/anything");
    const payload = await res.text();
    expect(res.status).toBe(200);
    expect(payload).toContain("nested sidebar");
    expect(payload).toContain("nested left");
    expect(payload).toContain("nested right");
  });
});
