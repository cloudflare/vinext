/**
 * Ported from Next.js: test/e2e/import-meta-env/import-meta-env.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/import-meta-env/import-meta-env.test.ts
 *
 * Turbopack folds `import.meta.env.{DEV,PROD,MODE,BASE_URL,SSR}` as
 * compile-time constants, so a `require()` in a branch they make unreachable
 * is never resolved and `next build` succeeds. vinext must do the same, and
 * the page must see Next.js's values (`BASE_URL` is `basePath + "/"`).
 * The client values are asserted in tests/e2e/app-router-import-meta-env.
 */
import fs from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { ViteDevServer } from "vite";
import { buildAppFixture, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-import-meta-env");

function decodeHtml(text: string): string {
  return text
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

/** The `<dd>` texts of the server-rendered `#server-env` list. */
function serverEnvValues(html: string): string[] {
  const list = /<dl id="server-env">([\s\S]*?)<\/dl>/.exec(html);
  expect(list).not.toBeNull();
  return [...list![1].matchAll(/<dd>([\s\S]*?)<\/dd>/g)].map((match) =>
    decodeHtml(match[1].replaceAll("<!-- -->", "")),
  );
}

/**
 * `pathname` is the basePath root. In dev, Vite answers `/docs` itself with a
 * hint to visit its `base`, `/docs/`, before vinext sees the request.
 */
function defineServerEnvTests(getBaseUrl: () => string, pathname: string, isDev: boolean) {
  const expectedMode = isDev ? "development" : "production";

  it("exposes built-in environment values on the server", async () => {
    const res = await fetch(`${getBaseUrl()}${pathname}`);
    expect(res.status).toBe(200);
    const [env] = serverEnvValues(await res.text());
    expect(JSON.parse(env)).toEqual({
      DEV: isDev,
      PROD: !isDev,
      MODE: expectedMode,
      BASE_URL: "/docs/",
      SSR: true,
    });
  });

  it("supports static bracket access and unknown properties on the server", async () => {
    const res = await fetch(`${getBaseUrl()}${pathname}`);
    const [, bracketMode, unknown] = serverEnvValues(await res.text());
    expect(bracketMode).toBe(expectedMode);
    expect(unknown).toBe("undefined");
  });
}

describe("import.meta.env (dev)", () => {
  let server: ViteDevServer | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appRouter: true }));
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  // The dev server folds the same conditions before require() hoisting, so
  // app/page.tsx's unreachable requires are never resolved there either.
  defineServerEnvTests(() => baseUrl, "/docs/", true);
});

describe("import.meta.env (production build)", () => {
  let outDir: string | undefined;
  let server: http.Server | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    // Builds although app/page.tsx requires missing packages under
    // `!import.meta.env.SSR` and `import.meta.env.DEV && import.meta.env.PROD`.
    outDir = path.dirname(path.dirname(await buildAppFixture(FIXTURE_DIR)));
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir,
      noCompression: true,
    }));
    const addr = server.address();
    if (addr && typeof addr === "object") baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 180_000);
  afterAll(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    if (outDir) await fs.rm(outDir, { recursive: true, force: true });
  });

  defineServerEnvTests(() => baseUrl, "/docs", false);
});
