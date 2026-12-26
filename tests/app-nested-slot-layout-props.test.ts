/**
 * A layout inside a parallel slot can declare its own `@slot`s, and each one
 * reaches that layout as a named prop. Next.js builds a recursive loader tree,
 * and createComponentTree walks every segment's parallel routes, slot segments
 * included.
 *
 * Ported from Next.js:
 * - test/e2e/app-dir/parallel-routes-and-interception/parallel-routes-and-interception.test.ts
 *   ("should match parallel routes")
 *   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-routes-and-interception-utils.ts
 * - test/e2e/app-dir/parallel-routes-pruned-matchers/parallel-routes-pruned-matchers.test.ts
 *   ("keeps a complete nested parallel route matcher")
 *   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-routes-pruned-matchers/parallel-routes-pruned-matchers.test.ts
 */
import fs from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import type { ViteDevServer } from "vite-plus";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { classifyAppPageRouteStaticEligibility } from "../packages/vinext/src/build/app-page-static-eligibility.js";
import { fontRouteFiles } from "../packages/vinext/src/build/font-owner-manifest.js";
import { appRouter, invalidateAppRouteCache } from "../packages/vinext/src/routing/app-router.js";
import {
  buildAppFixture,
  createIsolatedFixture,
  fetchHtml,
  fetchRsc,
  removeIsolatedFixture,
  startFixtureServer,
} from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-nested-slot-layout-props");

function defineNestedSlotTests(getBaseUrl: () => string): void {
  it("passes a slot layout's own @a/@b pages as props (/parallel/nested)", async () => {
    const { res, html } = await fetchHtml(getBaseUrl(), "/parallel/nested");
    expect(res.status).toBe(200);
    expect(html).toContain("parallel/@foo/nested/layout");
    expect(html).toContain("parallel/@bar/nested/layout");
    expect(html).toContain("parallel/@foo/nested/@a/page");
    expect(html).toContain("parallel/@foo/nested/@b/page");
    expect(html).toContain("parallel/@bar/nested/@a/page");
    expect(html).toContain("parallel/@bar/nested/@b/page");
    expect(html).toContain("parallel/nested/page");
    // The nested slots' pages fill their own props, not the slot's children.
    expect(html).not.toContain("default parallel/@foo/nested/@a");
  });

  it("sends the nested slots' pages in a soft navigation's payload", async () => {
    const res = await fetchRsc(getBaseUrl(), "/parallel/nested");
    expect(res.status).toBe(200);
    const payload = await res.text();
    expect(payload).toContain("parallel/@foo/nested/@a/page");
    expect(payload).toContain("parallel/@bar/nested/@b/page");
  });

  it("renders @outer/@inner/specific in @outer's inner prop (/nested-parallel/specific)", async () => {
    const { res, html } = await fetchHtml(getBaseUrl(), "/nested-parallel/specific");
    expect(res.status).toBe(200);
    expect(html).toContain("nested specific page");
    expect(html).toContain("nested outer specific page");
    expect(html).toContain("nested inner specific page");
    // @outer/layout reads its own `inner` slot's segment.
    expect(html).toMatch(/inner segment: (?:<!-- -->)?specific/);
  });

  // A soft navigation from / to /test-nested is intercepted by
  // @modal/(.)test-nested, whose layout renders only its `sidebar` and `panel`
  // props. The browser sends the source route as the interception context.
  it("passes an intercepting layout's @sidebar page and @panel default as props", async () => {
    const res = await fetchRsc(getBaseUrl(), "/test-nested", {
      headers: { "X-Vinext-Interception-Context": "/" },
    });
    expect(res.status).toBe(200);
    const payload = await res.text();
    expect(payload).toContain("intercepting-layout");
    expect(payload).not.toContain("Actual test-nested page");
    expect(payload).toContain("Intercepted test-nested sidebar");
    expect(payload).toContain("Intercepted panel default");
    // @modal's root layout renders around the intercepting route, with its
    // own @aside slot's default.
    expect(payload).toContain("modal-root-layout");
    expect(payload).toContain("Modal aside default");
  });

  it("matches each of an intercepting layout's slots for a deeper URL", async () => {
    const res = await fetchRsc(getBaseUrl(), "/test-nested/deeper", {
      headers: { "X-Vinext-Interception-Context": "/" },
    });
    expect(res.status).toBe(200);
    const payload = await res.text();
    expect(payload).toContain("intercepting-layout");
    expect(payload).not.toContain("Actual test-nested deeper page");
    expect(payload).toContain("Intercepted test-nested sidebar/deeper");
    expect(payload).toContain("Panel at deeper level (deeper than marker)");
  });

  it("passes a sibling intercepting layout's own slots as props", async () => {
    const res = await fetchRsc(getBaseUrl(), "/photo", {
      headers: { "X-Vinext-Interception-Context": "/gallery" },
    });
    expect(res.status).toBe(200);
    const payload = await res.text();
    expect(payload).toContain("intercepting-photo-layout");
    expect(payload).not.toContain("Actual photo page");
    expect(payload).toContain("Intercepted photo info");
    expect(payload).toContain("Intercepted photo extra default");
    // (..)photo/loading.tsx wraps each of its layout's parallel routes: the
    // page in `info` and the nested slot in `extra`.
    expect(payload.split('["$","p",null,{"children":"Intercepted photo loading"}').length - 1).toBe(
      2,
    );
  });

  // (..)photo has both more/page.tsx and @info/more/page.tsx: one intercepting
  // route, with the first as the layout's children and the second as `info`.
  it("renders an intercepting branch's ordinary page and its slot page for the same URL", async () => {
    const res = await fetchRsc(getBaseUrl(), "/photo/more", {
      headers: { "X-Vinext-Interception-Context": "/gallery" },
    });
    expect(res.status).toBe(200);
    const payload = await res.text();
    expect(payload).toContain("intercepting-photo-layout");
    expect(payload).not.toContain("Actual photo more page");
    expect(payload).toContain("Intercepted photo more page");
    expect(payload).toContain("Intercepted photo info more");
    expect(payload).toContain("Intercepted photo extra default");
  });

  // (..)album/@outer has both more/page.tsx and @info/more/page.tsx: the
  // first fills `outer`, and @outer/layout gets the second as `info`.
  it("renders a slot page and its layout's nested slot page for the same intercepted URL", async () => {
    const res = await fetchRsc(getBaseUrl(), "/album/more", {
      headers: { "X-Vinext-Interception-Context": "/gallery" },
    });
    expect(res.status).toBe(200);
    const payload = await res.text();
    expect(payload).toContain("intercepting-album-outer-layout");
    expect(payload).not.toContain("Actual album more page");
    expect(payload).toContain("Intercepted album outer more");
    expect(payload).toContain("Intercepted album outer info more");
  });

  it("still renders the intercepted routes themselves on a document request", async () => {
    const testNested = await fetchHtml(getBaseUrl(), "/test-nested");
    expect(testNested.res.status).toBe(200);
    expect(testNested.html).toContain("Actual test-nested page");
    expect(testNested.html).toContain("Actual test-nested sidebar");
    expect(testNested.html).not.toContain("intercepting-layout");
    const photo = await fetchHtml(getBaseUrl(), "/photo");
    expect(photo.res.status).toBe(200);
    expect(photo.html).toContain("Actual photo page");
  });

  // Next.js's createComponentTree reports a page module without a default
  // export as an error, never the slot's default, inside an intercepting
  // branch too.
  it("answers an intercepting layout's matched slot page without a default export as a page without one", async () => {
    const sibling = await fetchRsc(getBaseUrl(), "/broken", {
      headers: { "X-Vinext-Interception-Context": "/gallery" },
    });
    expect(sibling.status).toBe(500);
    expect(await sibling.text()).not.toContain("Intercepted broken info default");
    const slot = await fetchRsc(getBaseUrl(), "/modal-broken", {
      headers: { "X-Vinext-Interception-Context": "/" },
    });
    expect(slot.status).toBe(500);
    expect(await slot.text()).not.toContain("Intercepted modal-broken sidebar default");
    // The intercepted routes themselves still render.
    const actual = await fetchHtml(getBaseUrl(), "/broken");
    expect(actual.res.status).toBe(200);
    expect(actual.html).toContain("Actual broken page");
  });

  it("renders @outer's layout around its default when only @outer/@inner matches (/nested-parallel/other)", async () => {
    const { res, html } = await fetchHtml(getBaseUrl(), "/nested-parallel/other");
    expect(res.status).toBe(200);
    expect(html).toContain("nested other page");
    expect(html).toContain('id="nested-outer-layout"');
    expect(html).toContain("nested outer default");
    expect(html).toContain("nested inner other page");
    expect(html).toMatch(/inner segment: (?:<!-- -->)?other/);
  });

  it("lets a nested slot folder's @children page replace its own page (/nested-parallel/replaced)", async () => {
    const { res, html } = await fetchHtml(getBaseUrl(), "/nested-parallel/replaced");
    expect(res.status).toBe(200);
    expect(html).toContain("nested outer replaced page");
    expect(html).toContain("nested inner replaced children page");
    expect(html).not.toContain("nested inner replaced directory page");
  });

  it("matches a nested slot's catch-all page and passes it its own params (/nested-parallel/deep)", async () => {
    const { res, html } = await fetchHtml(getBaseUrl(), "/nested-parallel/deep");
    expect(res.status).toBe(200);
    expect(html).toContain("nested outer deep page");
    expect(html).toMatch(/nested inner catch-all: (?:<!-- -->)?deep/);
    expect(html).not.toContain("nested inner default");
  });

  it("answers a matched nested slot page without a default export as a page without one (/nested-no-export)", async () => {
    // Next.js's createComponentTree reports a page module without a default
    // export as an error, never the slot's default: in dev, its own error
    // (see app-segment-default-export.ts); in production, the 500 a route's
    // own page without one answers.
    const { res, html } = await fetchHtml(getBaseUrl(), "/nested-no-export");
    expect(res.status).toBe(500);
    expect(html.replace(/&quot;|&#34;|\\"/g, '"')).toMatch(
      /Page has no default export|The default export is not a React Component in "\/nested-no-export\/page"/,
    );
    expect(html).not.toContain("nested no-export inner default");
    const rsc = await fetchRsc(getBaseUrl(), "/nested-no-export");
    expect(rsc.status).toBe(500);
    expect(await rsc.text()).not.toContain("nested no-export inner default");
  });

  it("reads a nested slot page's segment config (/nested-parallel/forced)", async () => {
    const { res, html } = await fetchHtml(getBaseUrl(), "/nested-parallel/forced");
    expect(res.status).toBe(200);
    expect(html).toContain("nested outer forced page");
    expect(html).toContain("nested inner forced page");
    // `dynamic = "force-dynamic"` in @outer/@inner/forced/page makes the route dynamic.
    expect(res.headers.get("cache-control")).toContain("no-store");
  });

  it("reads a nested slot page's runtime for static generation (/nested-parallel/edge)", async () => {
    const { res, html } = await fetchHtml(getBaseUrl(), "/nested-parallel/edge");
    expect(res.status).toBe(200);
    expect(html).toContain("nested inner edge page");
    // `runtime = "edge"` in @outer/@inner/edge/page keeps the route out of static generation.
    expect(res.headers.get("cache-control")).toContain("no-store");
  });

  it("reads a nested slot page's unstable_dynamicStaleTime (/nested-parallel/stale)", async () => {
    const res = await fetchRsc(getBaseUrl(), "/nested-parallel/stale");
    expect(res.status).toBe(200);
    const payload = await res.text();
    expect(payload).toContain("nested inner stale page");
    expect(payload).toContain('"__dynamicStaleTime":37');
  });

  it("picks the nested slot page whose leading segments are most specific (/nested-parallel/ranked/leaf)", async () => {
    const { res, html } = await fetchHtml(getBaseUrl(), "/nested-parallel/ranked/leaf");
    expect(res.status).toBe(200);
    // ranked/[...rest] beats [a]/[b]: its first segment is a literal.
    expect(html).toMatch(/nested inner ranked rest: (?:<!-- -->)?leaf/);
    expect(html).not.toContain("nested inner dynamic pair page");
  });

  it("doesn't count a nested slot's generator, which isn't run, under dynamicParams = false (/nested-params/x)", async () => {
    const { res, html } = await fetchHtml(getBaseUrl(), "/nested-params/x");
    expect(res.status).toBe(200);
    expect(html).toMatch(/nested params page: (?:<!-- -->)?x/);
  });

  it("passes a nested slot page only the params above its owner (/nested-params/x)", async () => {
    const { res, html } = await fetchHtml(getBaseUrl(), "/nested-params/x");
    expect(res.status).toBe(200);
    // @outer/[id] binds `id` in @outer's children, a sibling of @outer/@inner.
    expect(html).toMatch(/nested params outer: (?:<!-- -->)?\{&quot;id&quot;:&quot;x&quot;\}/);
    expect(html).toMatch(/nested params inner: (?:<!-- -->)?\{&quot;slug&quot;:&quot;x&quot;\}/);
  });

  it("matches a slot inside a nested slot's default layout against the URL (/nested-deep/x)", async () => {
    const { res, html } = await fetchHtml(getBaseUrl(), "/nested-deep/x");
    expect(res.status).toBe(200);
    // @outer/@inner shows its default inside its layout, as @inner/@leaf/[key] matches.
    expect(html).toContain("nested deep inner default");
    expect(html).toMatch(/nested deep leaf: (?:<!-- -->)?\{&quot;key&quot;:&quot;x&quot;\}/);
  });

  it("keeps the route's own params out of a nested slot under a default (/nested-leak/x)", async () => {
    const { res, html } = await fetchHtml(getBaseUrl(), "/nested-leak/x");
    expect(res.status).toBe(200);
    expect(html).toContain("nested leak outer default");
    // `id` belongs to the route's children, a sibling of @outer.
    expect(html).toMatch(/nested leak inner: (?:<!-- -->)?\{&quot;rest&quot;:\[&quot;x&quot;\]\}/);
  });

  it("keys a nested slot page by its dynamic segments, so a new param remounts it", async () => {
    const [first, second] = await Promise.all(
      ["/nested-params/x", "/nested-params/y"].map(async (pathname) => {
        const res = await fetchRsc(getBaseUrl(), pathname);
        expect(res.status).toBe(200);
        return res.text();
      }),
    );
    expect(first).toContain(JSON.stringify(JSON.stringify(["slug|x|d"])));
    expect(second).toContain(JSON.stringify(JSON.stringify(["slug|y|d"])));
  });

  it("lets a nested slot page's notFound() pass its owner's not-found boundary (/nested-boundary/missing)", async () => {
    const { res, html } = await fetchHtml(getBaseUrl(), "/nested-boundary/missing");
    expect(res.status).toBe(404);
    // Next.js gives @outer/not-found.tsx only to @outer/layout's `children`,
    // not to its named `inner` prop, so the signal reaches a boundary above
    // the layout rendering @outer: here the root's.
    expect(html).not.toContain('<div id="nested-boundary-outer-layout">');
    expect(html).not.toContain('<p id="nested-boundary-outer-not-found">');
    expect(html).toMatch(/<h1 class="next-error-h1"[^>]*>404<\/h1>/);
  });

  it("gives a layout inside a nested slot the segments below its own folder (/nested-parallel/section/details)", async () => {
    const { res, html } = await fetchHtml(getBaseUrl(), "/nested-parallel/section/details");
    expect(res.status).toBe(200);
    expect(html).toContain("nested outer section details page");
    expect(html).toContain("nested inner section details page");
    expect(html).toMatch(/section segment: (?:<!-- -->)?details/);
  });
}

describe("nested parallel slots below a slot: route graph", () => {
  it("resolves each slot layout's own slots for the URL below it", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(path.join(FIXTURE_DIR, "app"));
    const fooSlot = routes
      .find((route) => route.pattern === "/parallel/nested")
      ?.parallelSlots.find((slot) => slot.name === "foo");
    expect(
      fooSlot?.nestedSlots?.map((nested) => ({
        name: nested.name,
        ownerTreePosition: nested.ownerTreePosition,
        page: nested.pagePath && path.relative(FIXTURE_DIR, nested.pagePath),
      })),
    ).toEqual([
      { name: "a", ownerTreePosition: 1, page: "app/parallel/@foo/nested/@a/page.tsx" },
      { name: "b", ownerTreePosition: 1, page: "app/parallel/@foo/nested/@b/page.tsx" },
    ]);

    // /parallel shows @foo/page.tsx, so the nested layout isn't on its branch.
    const parallelFooSlot = routes
      .find((route) => route.pattern === "/parallel")
      ?.parallelSlots.find((slot) => slot.name === "foo");
    expect(parallelFooSlot?.nestedSlots).toEqual([]);

    const outerSlot = (pattern: string) =>
      routes
        .find((route) => route.pattern === pattern)
        ?.parallelSlots.find((slot) => slot.name === "outer");
    const innerSlot = (pattern: string) =>
      outerSlot(pattern)?.nestedSlots?.find((nested) => nested.name === "inner");

    // @outer has no other/page, so it shows its default, inside its layout,
    // since @outer/@inner/other matches.
    expect(outerSlot("/nested-parallel/other")?.pagePath).toBeNull();
    expect(innerSlot("/nested-parallel/other")?.pagePath).toBe(
      path.join(FIXTURE_DIR, "app/nested-parallel/@outer/@inner/other/page.tsx"),
    );

    // A nested page's folder depth below its slot's root, for segment config.
    expect(innerSlot("/nested-parallel/specific")?.pageTreePosition).toBe(1);
    expect(fooSlot?.nestedSlots?.map((nested) => nested.pageTreePosition)).toEqual([0, 0]);

    // @outer/@inner/replaced/@children replaces @outer/@inner/replaced/page.
    expect(innerSlot("/nested-parallel/replaced")).toMatchObject({
      pagePath: path.join(
        FIXTURE_DIR,
        "app/nested-parallel/@outer/@inner/replaced/@children/page.tsx",
      ),
      patternParts: null,
      routeSegments: ["replaced", "(__SLOT__)"],
    });

    // @outer/@inner/[...slug] covers /nested-parallel/deep, with its own params.
    expect(innerSlot("/nested-parallel/deep")).toMatchObject({
      pagePath: path.join(FIXTURE_DIR, "app/nested-parallel/@outer/@inner/[...slug]/page.tsx"),
      patternParts: [":slug+"],
      ownerUrlParts: ["deep"],
    });
  });

  it("gives an intercepting layout its own slots, and its page the slot it lives in", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(path.join(FIXTURE_DIR, "app"));
    const intercept = routes
      .find((route) => route.pattern === "/")
      ?.parallelSlots.find((slot) => slot.name === "modal")
      ?.interceptingRoutes.find((entry) => entry.targetPattern === "/test-nested");
    expect(intercept && path.relative(FIXTURE_DIR, intercept.pagePath)).toBe(
      "app/@modal/(.)test-nested/@sidebar/page.tsx",
    );
    expect(intercept?.branchSlots?.pageSlots).toEqual([{ name: "sidebar", ownerTreePosition: 1 }]);
    expect(
      intercept?.branchSlots?.nestedSlots.map((nested) => ({
        name: nested.name,
        ownerTreePosition: nested.ownerTreePosition,
        page: nested.pagePath,
        default: nested.defaultPath && path.relative(FIXTURE_DIR, nested.defaultPath),
      })),
    ).toEqual([
      // @modal's root layout renders around the intercepting route too.
      {
        name: "aside",
        ownerTreePosition: 0,
        page: null,
        default: "app/@modal/@aside/default.tsx",
      },
      {
        name: "panel",
        ownerTreePosition: 1,
        page: null,
        default: "app/@modal/(.)test-nested/@panel/default.tsx",
      },
    ]);
  });

  it("keeps one intercept for a URL that an ordinary page and a slot page of its branch share", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(path.join(FIXTURE_DIR, "app"));
    const intercepts = routes
      .find((route) => route.pattern === "/gallery")
      ?.siblingIntercepts.filter((entry) => entry.targetPattern === "/photo/more");
    expect(intercepts?.map((entry) => path.relative(FIXTURE_DIR, entry.pagePath))).toEqual([
      "app/gallery/(..)photo/more/page.tsx",
    ]);
    expect(
      intercepts?.[0]?.branchSlots?.nestedSlots.map((nested) => ({
        name: nested.name,
        page: nested.pagePath && path.relative(FIXTURE_DIR, nested.pagePath),
      })),
    ).toEqual([
      { name: "extra", page: null },
      { name: "info", page: "app/gallery/(..)photo/@info/more/page.tsx" },
    ]);
  });

  it("keeps the intercept filling fewer slots when a deeper slot page shares its URL", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(path.join(FIXTURE_DIR, "app"));
    const intercepts = routes
      .find((route) => route.pattern === "/gallery")
      ?.siblingIntercepts.filter((entry) => entry.targetPattern === "/album/more");
    expect(intercepts?.map((entry) => path.relative(FIXTURE_DIR, entry.pagePath))).toEqual([
      "app/gallery/(..)album/@outer/more/page.tsx",
    ]);
    expect(intercepts?.[0]?.branchSlots?.pageSlots).toEqual([
      { name: "outer", ownerTreePosition: 1 },
    ]);
    expect(
      intercepts?.[0]?.branchSlots?.nestedSlots.map((nested) => ({
        name: nested.name,
        page: nested.pagePath && path.relative(FIXTURE_DIR, nested.pagePath),
      })),
    ).toEqual([{ name: "info", page: "app/gallery/(..)album/@outer/@info/more/page.tsx" }]);
  });

  it("doesn't let a nested slot's generator, which isn't run, keep a route from every-param", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(path.join(FIXTURE_DIR, "app"));
    const route = routes.find((candidate) => candidate.pattern === "/nested-params/:id");
    // Only @outer/@inner/[slug] has a generator; the route sets dynamicParams = false.
    const outerSlot = route?.parallelSlots.find((slot) => slot.name === "outer");
    expect(outerSlot?.nestedSlots?.[0]?.pagePath).toBe(
      path.join(FIXTURE_DIR, "app/nested-params/@outer/@inner/[slug]/page.tsx"),
    );
    expect(classifyAppPageRouteStaticEligibility(route!, null)).toBe("every-param");
  });

  it("doesn't read a nested slot's default when its page matches (/nested-mdx-default)", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(path.join(FIXTURE_DIR, "app"), [
      "tsx",
      "ts",
      "jsx",
      "js",
      "mdx",
    ]);
    const route = routes.find((candidate) => candidate.pattern === "/nested-mdx-default");
    const innerSlot = route?.parallelSlots.find((slot) => slot.name === "outer")?.nestedSlots?.[0];
    expect(innerSlot?.defaultPath).toBe(
      path.join(FIXTURE_DIR, "app/nested-mdx-default/@outer/@inner/default.mdx"),
    );
    // Without the MDX parser, reading the default would make the route
    // unreadable, though only @inner/page renders, as in the manifest.
    expect(classifyAppPageRouteStaticEligibility(route!, null)).toBe("eligible");
  });

  it("counts a slot's root layout for its fonts when it wraps the slot's default", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(path.join(FIXTURE_DIR, "app"));
    const route = routes.find((candidate) => candidate.pattern === "/nested-parallel/other");
    // @outer has no other/page, but @outer/@inner/other matches, so @outer/layout renders.
    const files = fontRouteFiles(route!).map((file) => path.relative(FIXTURE_DIR, file));
    expect(files).toContain("app/nested-parallel/@outer/layout.tsx");
    expect(files).toContain("app/nested-parallel/@outer/default.tsx");
    expect(files).toContain("app/nested-parallel/@outer/@inner/other/page.tsx");
  });
});

describe("nested parallel slots below a slot (dev)", () => {
  let fixtureRoot = "";
  let server: ViteDevServer | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(FIXTURE_DIR, "vinext-app-nested-slot-layout-props-");
    ({ server, baseUrl } = await startFixtureServer(fixtureRoot, { appDir: fixtureRoot }));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await removeIsolatedFixture(fixtureRoot);
  });

  defineNestedSlotTests(() => baseUrl);
});

// With PPR, Next.js's route-tree and loading-shell prefetches reach the page
// (both bailouts are gated on !isRoutePPREnabled), so a matched nested slot
// page without a default export fails them, as the route's own page does (see
// tests/app-prefetch-no-default-export.test.ts).
describe("nested parallel slots below a slot (dev, cacheComponents)", () => {
  let fixtureRoot = "";
  let server: ViteDevServer | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(
      FIXTURE_DIR,
      "vinext-app-nested-slot-layout-props-cc-",
    );
    ({ server, baseUrl } = await startFixtureServer(fixtureRoot, {
      appDir: fixtureRoot,
      nextConfig: { cacheComponents: true },
    }));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await removeIsolatedFixture(fixtureRoot);
  });

  it.each(["prefetch-empty", "prefetch-loading-shell"])(
    "fails a %s request that reaches a nested slot page without a default export",
    async (renderMode) => {
      const res = await fetch(`${baseUrl}/nested-no-export`, {
        headers: {
          RSC: "1",
          "Next-Router-Prefetch": "1",
          "x-vinext-rsc-render-mode": renderMode,
        },
      });
      const body = await res.text();
      expect(res.status, body.slice(0, 300)).toBe(500);
      expect(body).not.toContain("nested no-export inner default");
    },
  );
});

describe("nested parallel slots below a slot (production)", () => {
  let server: http.Server | undefined;
  let outDir = "";
  let baseUrl = "";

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
    await new Promise((resolve) => server?.close(resolve));
    if (outDir) await fs.rm(outDir, { recursive: true, force: true });
  });

  defineNestedSlotTests(() => baseUrl);
});
