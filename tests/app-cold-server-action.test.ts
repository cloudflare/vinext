/**
 * #994: a Server Action called before the RSC environment has transformed its
 * module must still run in dev. The action lives in a file that only a client
 * component imports, and the request arrives on a fresh dev server before any
 * page render, as after a dev-server restart with a stale browser tab.
 * @vitejs/plugin-rsc validates the reference by transforming the module on a
 * miss (vinext's validation normalizer falls through to that path), so the
 * action no longer fails with "[vite-rsc] invalid server reference".
 */
import path from "node:path";
import fs from "node:fs/promises";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { createIsolatedFixture, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-cold-server-action");

describe("Server Action on a cold dev server (#994)", () => {
  let root: string | undefined;

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it("runs an action whose module no render has transformed yet", async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-cold-action-");
    const { server, baseUrl } = await startFixtureServer(root, { appRouter: true });
    try {
      const response = await fetch(`${baseUrl}/`, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          "x-rsc-action": "/lib/actions.ts#ping",
        },
        body: JSON.stringify(["cold"]),
      });
      const text = await response.text();
      expect(text).not.toContain("invalid server reference");
      expect(response.status).toBe(200);
      expect(text).toContain("pong:cold");
    } finally {
      await server.close();
    }
  }, 120_000);
});
