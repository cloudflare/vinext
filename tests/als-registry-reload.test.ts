import path from "node:path";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-als-registry-reload");

// A dev program reload re-evaluates the server modules. The ALS registry on
// `globalThis` outlives it, so a module that enrols a fresh store on every
// evaluation grew it without bound, and `runOutsideRequestScopes` nested one
// `als.exit()` per entry until the stack overflowed.
describe("dev program reloads and the ALS scope-exit registry", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  async function measure(): Promise<{ registrySize: number; exitNesting: number }> {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const size = /<p id="registry-size">(\d+)<\/p>/.exec(html);
    const nesting = /<p id="exit-nesting">(-?\d+)<\/p>/.exec(html);
    expect(size, html.slice(0, 500)).not.toBeNull();
    expect(nesting, html.slice(0, 500)).not.toBeNull();
    return { registrySize: Number(size![1]), exitNesting: Number(nesting![1]) };
  }

  it("keeps the registry and the scope-exit nesting the same across program reloads", async () => {
    // Some stores are first created late in the first request, after the page
    // has measured, so measure from the second request on.
    await measure();
    const before = await measure();

    const reloads = 10;
    for (let i = 0; i < reloads; i++) {
      // What Vite sends the server environment on a program reload (for
      // example a file added to or removed from public/).
      server.environments.rsc.hot.send({ type: "full-reload" });
      await measure();
    }

    const after = await measure();
    expect(after).toEqual(before);
  }, 120_000);

  it("keeps the registry and the scope-exit nesting the same across dev server restarts", async () => {
    await measure();
    const before = await measure();

    // A restart (for example after a config change) replaces the module
    // runners, but the process and its `globalThis` registry live on.
    for (let i = 0; i < 3; i++) {
      await server.restart();
      await measure();
    }

    const after = await measure();
    expect(after).toEqual(before);
  }, 120_000);
});
