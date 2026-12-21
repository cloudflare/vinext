// A `dynamicParams = false` route that does not list the requested params
// declines the request, and routing goes on to the next matching dynamic route
// (here a catch-all), as in Next.js: the page and route templates throw
// `NoFallbackError`, and the router server resumes without the tried route.
// Ported from Next.js: test/e2e/app-dir/dynamic-params-request-modes/dynamic-params-request-modes.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/dynamic-params-request-modes/dynamic-params-request-modes.test.ts
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-utils/resolve-routes.ts
import type http from "node:http";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixture, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-dynamic-params-overlap");

type Target = { baseUrl: string; close: () => Promise<void> };

const targets: Array<[string, () => Promise<Target>]> = [
  [
    "dev",
    async () => {
      const root = await createIsolatedFixture(FIXTURE_DIR, "vinext-dynamic-params-overlap-dev-");
      const { server, baseUrl } = await startFixtureServer(root, { appRouter: true });
      return {
        baseUrl,
        async close() {
          await server.close();
          await removeIsolatedFixture(root);
        },
      };
    },
  ],
  [
    "production",
    async () => {
      const root = await createIsolatedFixture(FIXTURE_DIR, "vinext-dynamic-params-overlap-prod-");
      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [vinext({ appDir: root })],
        logLevel: "silent",
      });
      await builder.buildApp();
      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const { server } = await startProdServer({
        host: "127.0.0.1",
        port: 0,
        outDir: path.join(root, "dist"),
        noCompression: true,
      });
      const address = (server as http.Server).address();
      if (!address || typeof address === "string") throw new Error("Server did not bind");
      return {
        baseUrl: `http://127.0.0.1:${address.port}`,
        async close() {
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await removeIsolatedFixture(root);
        },
      };
    },
  ],
];

describe.each(targets)("dynamicParams = false overlap (%s)", (_name, start) => {
  let target: Target;

  beforeAll(async () => {
    target = await start();
  }, 180_000);

  afterAll(async () => {
    await target?.close();
  });

  it("renders a listed path with the closed route", async () => {
    const response = await fetch(`${target.baseUrl}/overlap/known`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<p id="specific">Specific route</p>');
  });

  it("renders an unlisted path with the less specific catch-all", async () => {
    const response = await fetch(`${target.baseUrl}/overlap/unlisted`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<p id="catch-all">unlisted</p>');
  });

  it("answers an unlisted RSC request with the less specific catch-all", async () => {
    const response = await fetch(`${target.baseUrl}/overlap/unlisted`, { headers: { RSC: "1" } });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("catch-all");
  });

  it("answers an unlisted path with the less specific Route Handler", async () => {
    const known = await fetch(`${target.baseUrl}/api-overlap/known`);
    expect(known.status).toBe(200);
    await expect(known.json()).resolves.toEqual({ route: "specific" });

    const unlisted = await fetch(`${target.baseUrl}/api-overlap/unlisted`);
    expect(unlisted.status).toBe(200);
    await expect(unlisted.json()).resolves.toEqual({ route: "catch-all", rest: ["unlisted"] });
  });

  it("answers an unlisted form POST with the less specific Route Handler", async () => {
    // A form POST may be a server action, which routing matches on the raw
    // pathname: that match skips the rejected route too.
    const body = new FormData();
    body.set("field", "value");
    const response = await fetch(`${target.baseUrl}/api-overlap/unlisted`, {
      method: "POST",
      body,
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ route: "catch-all", rest: ["unlisted"] });
  });

  it("answers an unlisted route-tree prefetch with the less specific catch-all's tree", async () => {
    const headers = {
      RSC: "1",
      "Next-Router-Prefetch": "1",
      "Next-Router-Segment-Prefetch": "/_tree",
    };
    const known = await fetch(`${target.baseUrl}/overlap/known`, { headers });
    expect(known.status).toBe(200);
    const knownTree = await known.text();
    expect(knownTree).toContain("slug");
    expect(knownTree).not.toContain("rest");

    const unlisted = await fetch(`${target.baseUrl}/overlap/unlisted`, { headers });
    expect(unlisted.status).toBe(200);
    const unlistedTree = await unlisted.text();
    expect(unlistedTree).toContain("rest");
    expect(unlistedTree).not.toContain("slug");
  });
});
