/**
 * #1126: in dev, a `"use cache"` fill stuck on a promise from a module-scoped
 * dedupe `Map` fails with Next.js's `UseCacheDeadlockError` once it has been
 * idle for ten seconds, instead of waiting out `useCacheTimeout`. The dev
 * server runs the same call again in a fresh module scope (a new ModuleRunner),
 * where it completes, which is how the hang is attributed to shared state.
 *
 * Ported from Next.js 16.4.6: test/e2e/app-dir/use-cache-hanging-inputs
 * (the module-scoped dedupe case) and server/use-cache/use-cache-probe-scheduler.ts.
 */
import path from "node:path";
import fs from "node:fs/promises";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { getUseCacheProbe } from "../packages/vinext/src/shims/internal/use-cache-probe.js";
import { createIsolatedFixture, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-use-cache-deadlock");
const USE_CACHE_TIMEOUT_SECONDS = 40;

describe('"use cache" deadlock probe in dev (#1126)', () => {
  let root: string | undefined;

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it("fails a fill blocked by a module-scoped dedupe Map with UseCacheDeadlockError", async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-use-cache-deadlock-");
    const { server, baseUrl } = await startFixtureServer(root, {
      appRouter: true,
      nextConfig: {
        cacheComponents: true,
        experimental: { useCacheTimeout: USE_CACHE_TIMEOUT_SECONDS },
      },
    });
    try {
      expect(getUseCacheProbe()).toBeTypeOf("function");
      const startedAt = performance.now();
      const response = await fetch(`${baseUrl}/deadlock`);
      const text = await response.text();
      const elapsed = performance.now() - startedAt;
      expect(response.status).toBe(500);
      expect(text).toContain("is awaiting a promise created outside it");
      // The probe decided it, well before the fill timeout would have.
      expect(elapsed).toBeLessThan((USE_CACHE_TIMEOUT_SECONDS - 10) * 1000);
    } finally {
      await server.close();
    }
    expect(getUseCacheProbe()).toBeUndefined();
  }, 120_000);
});
