// Ported from Next.js: test/e2e/app-dir/proxy-headers-live-view/proxy-headers-live-view.test.ts
// (vercel/next.js#97166). `headers()` must be a live view of the incoming
// request: writes a proxy makes to `request.headers` show through it, while
// internal headers stay hidden from it on read.
//
// Next.js runs every Proxy with a request store built from its NextRequest
// (server/web/adapter.ts), whichever router the app uses, so the same proxy
// runs against an App Router and a Pages Router fixture.
import fs from "node:fs/promises";
import path from "node:path";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createIsolatedFixture, startFixtureServer } from "./helpers.js";

const FIXTURES = [
  { name: "App Router", dir: "app-proxy-headers-live-view" },
  { name: "Pages Router", dir: "pages-proxy-headers-live-view" },
];

describe.each(FIXTURES)("proxy-headers-live-view ($name dev)", ({ dir }) => {
  let fixtureRoot = "";
  let server: ViteDevServer | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(
      path.resolve(import.meta.dirname, "./fixtures", dir),
      `vinext-${dir}-`,
    );
    ({ server, baseUrl } = await startFixtureServer(fixtureRoot, { appDir: fixtureRoot }));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
  });

  it("should observe writes to NextRequest.headers in headers()", async () => {
    const res = await fetch(`${baseUrl}/probe`);
    expect(res.status).toBe(200);

    await expect(res.json()).resolves.toEqual({
      valueBeforeMutation: null,
      valueOnRequest: "set-during-proxy",
      valueOnFirstView: "set-during-proxy",
      valueOnSecondView: "set-during-proxy",
      sameView: true,
      // Internal headers stay on the request for framework plumbing, and stay
      // hidden from userland `headers()`, even when they are written after the
      // first `headers()` call.
      internalHeaderOnRequest: "set-during-proxy",
      internalHeaderOnView: null,
      internalHeaderIsIterated: false,
    });
  });

  it("should render pages that Proxy passes through", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<p>hello world</p>");
  });
});
