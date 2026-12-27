import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { APP_FIXTURE_DIR, startFixtureServer } from "./helpers.js";

// Next.js 16.2.7 (webpack and Turbopack) puts a bare
// ['__DEFAULT__', {}, { defaultPage }] node in the loader tree for a parallel
// slot that has no page for the URL (next-app-loader, adjacentParallelSegments).
// That node carries none of the slot directory's modules, so the slot's
// layout.tsx metadata and viewport take no part in the head.
describe("unmatched parallel slot layout metadata", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(APP_FIXTURE_DIR, { appRouter: true }));
  }, 60000);

  afterAll(async () => {
    await server?.close();
  }, 60000);

  it("applies the slot layout's metadata and viewport when the slot is matched", async () => {
    const res = await fetch(`${baseUrl}/unmatched-slot-metadata`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-testid="alpha-slot-page"');
    expect(html).toContain('<meta name="description" content="alpha-slot-layout-description"/>');
    expect(html).toContain('<meta name="theme-color" content="#a1a1a1"/>');
  }, 60000);

  it("leaves the unmatched slot's layout metadata and viewport out of the head", async () => {
    const res = await fetch(`${baseUrl}/unmatched-slot-metadata/settings`);
    expect(res.status).toBe(200);
    const html = await res.text();
    // The slot renders default.tsx without its layout.
    expect(html).toContain('data-testid="alpha-slot-default"');
    expect(html).not.toContain('data-testid="alpha-slot-layout"');
    expect(html).toContain("<title>Settings</title>");
    expect(html).not.toContain("AlphaLayout");
    expect(html).not.toContain("alpha-slot-layout-description");
    expect(html).not.toContain("#a1a1a1");
  }, 60000);

  it("leaves the unmatched slot's layout metadata and viewport out of a not-found head", async () => {
    const res = await fetch(`${baseUrl}/unmatched-slot-metadata/missing`);
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain("404 - Page Not Found");
    expect(html).not.toContain("AlphaLayout");
    expect(html).not.toContain("alpha-slot-layout-description");
    expect(html).not.toContain("#a1a1a1");
  }, 60000);
});
