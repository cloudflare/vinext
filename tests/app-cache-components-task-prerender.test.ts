/**
 * With `cacheComponents: true`, Next.js prerenders a page for one task: work
 * still pending after it (a Server Component awaiting a `setTimeout`) is
 * aborted and left to render on every request. Work that only waits on
 * microtasks stays in the static page.
 *
 * Ported from Next.js: test/e2e/app-dir/cache-components/cache-components.test.ts
 * ("can prerender pages with parallel routes that resolve in a microtask",
 *  "does not prerender pages with parallel routes that resolve in a task")
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/cache-components/cache-components.test.ts
 *
 * Unlike Next.js, vinext leaves the whole page to runtime, as it has no
 * shell with holes yet, so the layout and children render at runtime too.
 */
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-cache-components-task-prerender",
);

function text(html: string, id: string): string | undefined {
  return html.match(new RegExp(`<div id="${id}">([^<]*)</div>`))?.[1];
}

describe("cacheComponents prerender bounded by a task", () => {
  let root: string;
  let server: import("node:http").Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-cc-task-prerender-");
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
    });
    await builder.buildApp();
    const { runPrerender } = await import("../packages/vinext/src/build/run-prerender.js");
    await runPrerender({ root, concurrency: 1 });
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      outDir: path.join(root, "dist"),
      noCompression: true,
    }));
    const addr = server.address();
    baseUrl = `http://localhost:${typeof addr === "object" && addr ? addr.port : 0}`;
  }, 180_000);

  afterAll(() => {
    server?.close();
    if (root) removeIsolatedFixtureSync(root);
  });

  it("can prerender pages with parallel routes that resolve in a microtask", async () => {
    const html = await (await fetch(`${baseUrl}/cases/parallel/microtask`)).text();
    expect(text(html, "layout")).toBe("at buildtime");
    expect(text(html, "page-slot")).toBe("at buildtime");
    expect(text(html, "page-children")).toBe("at buildtime");
  });

  it("does not prerender pages with parallel routes that resolve in a task", async () => {
    const html = await (await fetch(`${baseUrl}/cases/parallel/task`)).text();
    expect(text(html, "page-slot")).toBe("at runtime");
    // Known gap with Next.js, which keeps these "at buildtime" in a shell with
    // holes: vinext renders the whole page at runtime until holey shells land
    // (#4404-#4408).
    expect(text(html, "layout")).toBe("at runtime");
    expect(text(html, "page-children")).toBe("at runtime");
  });

  it("keeps a page whose only wait is a use cache read static", async () => {
    const html = await (await fetch(`${baseUrl}/cases/cached`)).text();
    expect(text(html, "cached")).toBe("at buildtime");
  });
});
