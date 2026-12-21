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
