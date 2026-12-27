import path from "node:path";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-als-registry-reload");

// A dev program reload re-evaluates the server modules. The ALS registry on
// `globalThis` outlives it, so a module that enrols a fresh store on every
// evaluation grows it without bound, and `runOutsideRequestScopes` nests one
// `als.exit()` per entry until the stack overflows.
describe("dev program reloads and the ALS scope-exit registry", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  async function registrySize(): Promise<number> {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const match = /<p id="registry-size">(\d+)<\/p>/.exec(html);
    expect(match, html.slice(0, 500)).not.toBeNull();
    return Number(match![1]);
  }

  it("does not grow the registry on each program reload", async () => {
    // Some stores are first created late in the first request, after the page
    // has read the size, so measure from the second request on.
    await registrySize();
    const before = await registrySize();

    const reloads = 10;
    for (let i = 0; i < reloads; i++) {
      // What Vite sends the server environment on a program reload (for
      // example a file added to or removed from public/).
      server.environments.rsc.hot.send({ type: "full-reload" });
      await registrySize();
    }

    const after = await registrySize();
    expect(after).toBe(before);
  }, 120_000);
});
