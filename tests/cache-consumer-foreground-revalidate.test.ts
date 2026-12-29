// Like Next.js (vercel/next.js#96731, `willConsumerServerCache`): a stale entry
// whose consumer will persist it in a server cache (an outer "use cache") is
// regenerated in the foreground, even during a dynamic request, so the outer
// cache doesn't extend the stale value's lifetime. Next.js applies this to
// unstable_cache, nested "use cache" and fetch entries alike.
// Ported from Next.js: test/e2e/app-dir/use-cache-test-utils.ts
// "should refresh a stale cache before storing it in an outer cache"
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-test-utils.ts

import fs from "node:fs";
import path from "node:path";
import { createBuilder, preview } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";

const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/app-cache-consumer-foreground-revalidate",
);

describe("stale entry consumed by an outer use cache in a dynamic request", () => {
  let previewServer: Awaited<ReturnType<typeof preview>>;
  let baseUrl: string;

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
      preview: { port: 0, host: "127.0.0.1" },
      logLevel: "silent",
    });
    const address = previewServer.httpServer.address();
    baseUrl = address && typeof address === "object" ? `http://127.0.0.1:${address.port}` : "";
  }, 120_000);

  afterAll(() => {
    previewServer?.httpServer.close();
    fs.rmSync(path.join(FIXTURE_DIR, "dist"), { recursive: true, force: true });
  });

  async function innerValue(pathname: string): Promise<string | undefined> {
    const response = await fetch(`${baseUrl}${pathname}`);
    expect(response.status).toBe(200);
    const html = await response.text();
    return html.match(/<p id="inner-value">(.*?)<\/p>/s)?.[1];
  }

  it.each([
    ["unstable_cache", "/unstable-cache", "cache-consumer-foreground-revalidate-inner"],
    ['"use cache"', "/use-cache", "cache-consumer-foreground-revalidate-use-cache"],
    ["fetch", "/fetch", "cache-consumer-foreground-revalidate-fetch"],
  ])(
    "refreshes a stale %s entry before storing it in an outer cache",
    async (_kind, prefix, tag) => {
      const firstValue = await innerValue(`${prefix}/first`);
      expect(firstValue).toMatch(/^\d+$/);

      const response = await fetch(`${baseUrl}/api/revalidate?tag=${encodeURIComponent(tag)}`, {
        method: "POST",
      });
      expect(response.status).toBe(204);

      // A different outer key forces an outer cache miss. Because that outer
      // scope caches what it consumes, it must wait for the stale inner entry
      // to revalidate instead of persisting the stale value.
      const secondValue = await innerValue(`${prefix}/second`);
      expect(secondValue).toMatch(/^\d+$/);
      expect(secondValue).not.toBe(firstValue);
    },
  );
});
