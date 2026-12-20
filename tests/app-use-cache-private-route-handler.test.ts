// "use cache: private" in an App Router route handler, ported from Next.js
// test/e2e/app-dir/use-cache-private/use-cache-private.test.ts
// ("dedupes private caches within a route handler request",
//  "does not share a route handler private cache entry across requests",
//  with its dev branch),
// added in vercel/next.js 40188b5.
import fs from "node:fs";
import path from "node:path";
import { createBuilder, createServer, preview, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";

const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/app-use-cache-private-route-handler",
);

type Body = {
  concurrentA?: string;
  concurrentB?: string;
  sequential?: string;
  invocations?: number;
  error?: string;
};

async function get(baseUrl: string, pathname: string, headers?: Record<string, string>) {
  const response = await fetch(`${baseUrl}${pathname}`, { headers });
  const text = await response.text();
  let body: Body;
  try {
    body = JSON.parse(text) as Body;
  } catch {
    body = { error: `non-JSON ${response.status}: ${text.slice(0, 500)}` };
  }
  return { status: response.status, body };
}

function sharedCases(base: () => string) {
  it("dedupes private caches within a route handler request", async () => {
    const { status, body } = await get(base(), "/route-handler?id=dedupe", {
      cookie: "use-cache-private-test=from-cookie",
    });
    expect(body.error).toBeUndefined();
    expect(status).toBe(200);

    // The cache function read the request's cookie.
    expect(body.concurrentA).toMatch(/^dedupe:from-cookie:/);
    // A later call in the same request is served the retained entry.
    expect([body.concurrentA, body.concurrentB]).toContain(body.sequential);
    // Two concurrent calls join a single in-flight invocation.
    expect(body.concurrentB).toBe(body.concurrentA);
    expect(body.invocations).toBe(1);
  });
}

describe('"use cache: private" in a route handler (production)', () => {
  let previewServer: Awaited<ReturnType<typeof preview>>;
  let baseUrl = "";

  beforeAll(async () => {
    const builder = await createBuilder({
      root: FIXTURE_DIR,
      plugins: [vinext({ appDir: FIXTURE_DIR })],
      logLevel: "silent",
    });
    await builder.buildApp();
    previewServer = await preview({
      root: FIXTURE_DIR,
      plugins: [vinext({ appDir: FIXTURE_DIR })],
      preview: { port: 0 },
      logLevel: "silent",
    });
    const address = previewServer.httpServer.address();
    baseUrl = address && typeof address === "object" ? `http://localhost:${address.port}` : "";
  }, 120_000);

  afterAll(() => {
    previewServer?.httpServer.close();
    fs.rmSync(path.join(FIXTURE_DIR, "dist"), { recursive: true, force: true });
  });

  sharedCases(() => baseUrl);

  it("does not share a route handler private cache entry across requests", async () => {
    const first = await get(baseUrl, "/route-handler?id=cross-request");
    const second = await get(baseUrl, "/route-handler?id=cross-request");
    expect(first.body.error).toBeUndefined();
    expect(second.body.error).toBeUndefined();
    expect(first.body.concurrentA).toMatch(/^cross-request:<empty>:/);
    expect(second.body.concurrentA).not.toBe(first.body.concurrentA);
  });
});

describe('"use cache: private" in a route handler (dev)', () => {
  let server: ViteDevServer;
  let baseUrl = "";

  beforeAll(async () => {
    server = await createServer({
      root: FIXTURE_DIR,
      configFile: false,
      plugins: [vinext({ appDir: FIXTURE_DIR })],
      server: { port: 0 },
      logLevel: "silent",
    });
    await server.listen();
    const address = server.httpServer?.address();
    baseUrl = address && typeof address === "object" ? `http://localhost:${address.port}` : "";
  }, 120_000);

  afterAll(async () => {
    await server?.close();
  });

  sharedCases(() => baseUrl);

  it("serves a route handler's persisted private entry stale, then the warmed one", async () => {
    const fetchValue = async () => {
      const { body } = await get(baseUrl, "/route-handler?id=cross-request-dev");
      expect(body.error).toBeUndefined();
      return body.concurrentA;
    };

    const initialValue = await fetchValue();
    expect(initialValue).toMatch(/^cross-request-dev:<empty>:/);

    // In dev the private entry is persisted and forced to `revalidate: 0`, so
    // it is always stale and served immediately on the next request while a
    // fresh entry warms in the background.
    expect(await fetchValue()).toBe(initialValue);

    // A subsequent request reflects the freshly warmed value.
    await vi.waitFor(
      async () => {
        expect(await fetchValue()).not.toBe(initialValue);
      },
      { timeout: 10_000, interval: 250 },
    );
  });

  // Like Next.js's `shouldForceRevalidate`, a dev request sent with
  // `cache-control: no-cache` bypasses completed entries, but concurrent calls
  // still join the in-flight invocation.
  for (const draft of [false, true]) {
    it(`joins concurrent private calls in a no-cache dev request${draft ? " in draft mode" : ""}`, async () => {
      const { status, body } = await get(
        baseUrl,
        `/route-handler?id=no-cache-${draft ? "draft" : "public"}${draft ? "&draft=1" : ""}`,
        { cookie: "use-cache-private-test=from-cookie", "cache-control": "no-cache" },
      );
      expect(body.error).toBeUndefined();
      expect(status).toBe(200);
      expect(body.concurrentA).toMatch(/:from-cookie:/);
      expect(body.concurrentB).toBe(body.concurrentA);
      // The later call bypasses the completed entry and runs again.
      expect(body.sequential).not.toBe(body.concurrentA);
      expect(body.invocations).toBe(2);
    });
  }
});
