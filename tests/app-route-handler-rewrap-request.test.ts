import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { APP_FIXTURE_DIR, startFixtureServer } from "./helpers.js";

// Issue #2557: the request a route handler receives must stay a real Request
// so `new Request(request, init)` works, as it does in Next.js on the edge
// runtime (and on Node.js 20/22).
describe("route handler request re-wrapped with new Request()", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(APP_FIXTURE_DIR, { appRouter: true }));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  it.each(["rewrap-request", "rewrap-request-force-dynamic"])(
    "returns the original URL, method and body (/api/%s)",
    async (route) => {
      const res = await fetch(`${baseUrl}/api/${route}?x=1`, {
        method: "POST",
        body: "hello",
      });
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(JSON.parse(text)).toEqual({
        url: `${baseUrl}/api/${route}?x=1`,
        method: "POST",
        body: "hello",
      });
    },
    60_000,
  );
});
