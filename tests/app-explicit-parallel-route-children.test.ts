/**
 * `experimental.explicitParallelRouteChildren` (on by default in Next.js
 * 16.4) only gives a layout a `children` slot when ordinary route content
 * declares it. When `children` exists but nothing matches it, it renders
 * Next.js's built-in parallel route default, which calls notFound(). Setting
 * the flag to `false` restores the implicit `children` slot on every layout.
 *
 * Ported from Next.js:
 * test/e2e/app-dir/explicit-parallel-route-children-legacy/explicit-parallel-route-children-legacy.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/explicit-parallel-route-children-legacy/explicit-parallel-route-children-legacy.test.ts
 * and the `explicitParallelRouteChildren` semantics of
 * https://github.com/vercel/next.js/pull/97184
 */
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { ViteDevServer } from "vite-plus";
import { startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-explicit-parallel-children");

const RSC_HEADERS = { Accept: "text/x-component", RSC: "1" };

describe("explicitParallelRouteChildren (default)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appRouter: true }));
  }, 30000);

  afterAll(async () => {
    await server?.close();
  });

  it("renders a named-only layout's slots without a children fallback", async () => {
    const res = await fetch(`${baseUrl}/named-only/anything`);
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain('id="left"');
    expect(html).toContain('id="right"');
    expect(html).not.toContain('id="children-not-found"');
  });

  // Next.js gives a segment's not-found, forbidden and unauthorized files to
  // its `children` alone, so a layout without `children` renders none of them.
  // Ported from Next.js:
  // test/e2e/app-dir/explicit-parallel-route-children-known-limitations/explicit-parallel-route-children-known-limitations.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/explicit-parallel-route-children-known-limitations/explicit-parallel-route-children-known-limitations.test.ts
  it("leaves a named-only segment's access files out of its document and payload", async () => {
    const html = await (await fetch(`${baseUrl}/named-access/anything`)).text();
    const rsc = await (
      await fetch(`${baseUrl}/named-access/anything`, { headers: RSC_HEADERS })
    ).text();

    expect(html).toContain('id="panel"');
    expect(rsc).toContain("panel");
    for (const text of ["named-access not found", "named-access forbidden"]) {
      expect(html).not.toContain(text);
      expect(rsc).not.toContain(text);
    }
  });

  // A slot's signal escapes the layout without `children` and is caught by
  // the boundary above it: the root not-found, and the built-in forbidden page.
  it.each([
    { signal: "missing", status: 404, caught: 'id="children-not-found"' },
    { signal: "denied", status: 403, caught: "403" },
  ])(
    "catches a named-only segment's $signal slot signal above its layout",
    async ({ caught, signal, status }) => {
      const res = await fetch(`${baseUrl}/named-access/${signal}`);
      const html = await res.text();

      expect(res.status).toBe(status);
      expect(html).toContain(caught);
      expect(html).not.toContain("named-access not found");
      expect(html).not.toContain("named-access forbidden");
    },
  );

  // A layout with no page beside its slot has no `children` either, so its
  // access files are left out the same way.
  it("leaves a layout-only segment's access files out of its document and payload", async () => {
    const html = await (await fetch(`${baseUrl}/layout-access`)).text();
    const rsc = await (await fetch(`${baseUrl}/layout-access`, { headers: RSC_HEADERS })).text();

    expect(html).toContain('id="layout-access-panel"');
    expect(rsc).toContain("layout-access panel");
    for (const text of ["layout-access not found", "layout-access forbidden"]) {
      expect(html).not.toContain(text);
      expect(rsc).not.toContain(text);
    }
  });

  // A client component's signal is thrown during SSR, with no slot tag.
  it.each([
    { signal: "missing", status: 404, caught: 'id="children-not-found"' },
    { signal: "denied", status: 403, caught: "403" },
    { signal: "client-missing", status: 404, caught: 'id="children-not-found"' },
    { signal: "client-denied", status: 403, caught: "403" },
  ])(
    "catches a layout-only segment's $signal slot signal above its layout",
    async ({ caught, signal, status }) => {
      const res = await fetch(`${baseUrl}/layout-access?signal=${signal}`);
      const html = await res.text();

      expect(res.status).toBe(status);
      expect(html).toContain(caught);
      expect(html).not.toContain("layout-access not found");
      expect(html).not.toContain("layout-access forbidden");
    },
  );

  // The layout renders `children`, but Next.js gives it none, so the metadata
  // outlet that only `children` carries never renders.
  it.each(["metadata-missing", "metadata-redirect"])(
    "keeps a layout-only segment's slot when its metadata signals %s",
    async (signal) => {
      const res = await fetch(`${baseUrl}/layout-access?signal=${signal}`, { redirect: "manual" });
      const html = await res.text();

      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
      expect(html).toContain('id="layout-access-panel"');
      expect(html).not.toContain("layout-access not found");
    },
  );

  // Next.js hands the metadata outlet to `children` alone, so a full render of
  // a route below a layout without `children` never throws its metadata's
  // signal (explicit-parallel-route-children-known-limitations).
  it("keeps a named-only segment's slot when its metadata calls notFound()", async () => {
    const res = await fetch(`${baseUrl}/named-access/metadata-missing`);
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain('id="panel"');
    expect(html).not.toContain("named-access not found");
  });

  it("renders not-found for a declared children slot that nothing matches", async () => {
    const res = await fetch(`${baseUrl}/declared/anything`);
    const html = await res.text();

    expect(res.status).toBe(404);
    expect(html).toContain('id="children-not-found"');
    expect(html).not.toContain('id="sidebar"');
  });

  // A layout whose slot page matches its own URL, with no page of its own.
  it("renders an undeclared layout-only route's slot page without a children fallback", async () => {
    const res = await fetch(`${baseUrl}/layout-only`);
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain('id="layout-only-panel"');
    expect(html).not.toContain('id="children-not-found"');
  });

  // Strict route matching makes its children slot render a default.tsx there,
  // which calls notFound() as Next.js's built-in default does.
  it("renders not-found for a layout-only route whose children slot is declared", async () => {
    const res = await fetch(`${baseUrl}/layout-declared`);
    const html = await res.text();

    expect(res.status).toBe(404);
    expect(html).toContain('id="children-not-found"');
    expect(html).not.toContain('id="layout-declared-panel"');

    const other = await fetch(`${baseUrl}/layout-declared/other`);
    expect(other.status).toBe(200);
    expect(await other.text()).toContain('id="layout-declared-other"');
  });

  it("still renders a declared children slot's own page", async () => {
    const res = await fetch(`${baseUrl}/declared/other`);
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain('id="other"');
    expect(html).toContain('id="sidebar"');
  });
});

describe("explicitParallelRouteChildren: false", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, {
      appRouter: true,
      nextConfig: { experimental: { explicitParallelRouteChildren: false } },
    }));
  }, 30000);

  afterAll(async () => {
    await server?.close();
  });

  it("keeps the legacy missing-children fallback", async () => {
    const res = await fetch(`${baseUrl}/named-only/anything`);
    const html = await res.text();

    expect(res.status).toBe(404);
    expect(html).toContain('id="children-not-found"');
    expect(html).not.toContain('id="left"');
    expect(html).not.toContain('id="right"');
  });

  // Next.js 16.2 gives every layout `children`, so a layout-only route renders
  // the built-in default too (resolveAdjacentParallelSegments).
  it("keeps the legacy missing-children fallback for a layout-only route", async () => {
    const res = await fetch(`${baseUrl}/layout-only`);
    const html = await res.text();

    expect(res.status).toBe(404);
    expect(html).toContain('id="children-not-found"');
    expect(html).not.toContain('id="layout-only-panel"');
  });
});
