// A local next/image source with a query string, when images.localPatterns is
// unset.
//
// Ported from Next.js:
// test/e2e/next-image-src-with-query-without-local-patterns/next-image-src-with-query-without-local-patterns.test.ts
// test/e2e/app-dir/next-image-src-with-query-without-local-patterns/next-image-src-with-query-without-local-patterns.test.ts
// test/e2e/next-image-legacy-src-with-query-without-local-patterns/next-image-legacy-src-with-query-without-local-patterns.test.ts
// test/e2e/app-dir/next-image-legacy-src-with-query-without-local-patterns/next-image-legacy-src-with-query-without-local-patterns.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/next-image-src-with-query-without-local-patterns/next-image-src-with-query-without-local-patterns.test.ts
//
// Next.js's default loader (shared/lib/image-loader.ts, and the legacy
// loader in client/legacy/image.tsx) throws while rendering, in every mode,
// when images.localPatterns is unset. `next build` fails only because it
// prerenders the page.

import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { createBuilder } from "vite";
import type { ViteDevServer } from "vite-plus";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { NextConfigInput } from "../packages/vinext/src/config/next-config.js";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/image-src-query");

const ERROR_MESSAGE =
  'Image with src "/test.png?v=1" is using a query string which is not configured in images.localPatterns.\nRead more: https://nextjs.org/docs/messages/next-image-unconfigured-localpatterns';

const PAGES = [
  ["next/image", "App Router", "/image-query"],
  ["next/legacy/image", "App Router", "/legacy-image-query"],
  ["next/image", "Pages Router", "/pages-image-query"],
  ["next/legacy/image", "Pages Router", "/pages-legacy-image-query"],
] as const;

// getImageProps in a Server Component.
const GET_IMAGE_PROPS_PAGE = "/get-image-props-query";

/** Requests `url` and returns its status and the messages of logged errors. */
async function fetchLoggingErrors(url: string): Promise<{ status: number; logged: string[] }> {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const res = await fetch(url);
    await res.text();
    const logged = errors.mock.calls.flatMap((args) =>
      args.map((arg) => (arg instanceof Error ? arg.message : String(arg))),
    );
    return { status: res.status, logged };
  } finally {
    errors.mockRestore();
  }
}

describe("next/image source with a query string, images.localPatterns unset (dev)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appRouter: true }));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  }, 30_000);

  it.each(PAGES)("%s in the %s throws Next.js's error", async (_module, _router, pathname) => {
    const { status, logged } = await fetchLoggingErrors(`${baseUrl}${pathname}`);
    expect(status).toBe(500);
    expect(logged).toContain(ERROR_MESSAGE);
  });

  it("getImageProps throws Next.js's error", async () => {
    const { status, logged } = await fetchLoggingErrors(`${baseUrl}${GET_IMAGE_PROPS_PAGE}`);
    expect(status).toBe(500);
    expect(logged).toContain(ERROR_MESSAGE);
  });
});

describe("next/image source with a query string, images.localPatterns unset (production)", () => {
  let fixtureDir = "";
  let server: Server | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    fixtureDir = await createIsolatedFixture(FIXTURE_DIR, "vinext-image-src-query-");
    fs.writeFileSync(path.join(fixtureDir, "package.json"), '{"private":true,"type":"module"}');
    const builder = await createBuilder({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      logLevel: "silent",
    });
    await builder.buildApp();
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir: path.join(fixtureDir, "dist"),
      noCompression: true,
    }));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 120_000);

  afterAll(() => {
    server?.close();
    if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  it.each(PAGES)("%s in the %s throws Next.js's error", async (_module, _router, pathname) => {
    const { status, logged } = await fetchLoggingErrors(`${baseUrl}${pathname}`);
    expect(status).toBe(500);
    expect(logged).toContain(ERROR_MESSAGE);
  });

  // Production getImageProps reads only the inlined image options, which omit
  // localPatterns (getImageConfig in Next.js's build/define-env.ts).
  it("getImageProps renders the image", async () => {
    const res = await fetch(`${baseUrl}${GET_IMAGE_PROPS_PAGE}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("/_next/image?url=%2Ftest.png%3Fv%3D1&amp;w=");
  });
});

describe("next/image source with a query string, images.localPatterns set (dev)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, {
      appRouter: true,
      nextConfig: { images: { localPatterns: [{ pathname: "/test.png", search: "?v=1" }] } },
    }));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  }, 30_000);

  it.each(PAGES)("%s in the %s renders the image", async (_module, _router, pathname) => {
    const res = await fetch(`${baseUrl}${pathname}`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("/_next/image?url=%2Ftest.png%3Fv%3D1&amp;w=");
    expect(html).not.toContain(ERROR_MESSAGE);
  });
});

// A loader file replaces next/image's default loader, and next/legacy/image
// builds a built-in loader's URLs with its own loaders, so Next.js's check
// never runs. Only those combinations are asserted: vinext ignores
// images.loader and loaderFile, and on main renders next/legacy/image through
// next/image, so it skips the check for the other two as well.
describe.each([
  ["next/image", "images.loaderFile", { images: { loaderFile: "./image-loader.js" } }],
  [
    "next/legacy/image",
    'images.loader "imgix"',
    { images: { loader: "imgix", path: "https://example.imgix.net/" } },
  ],
] as const)("%s source with a query string, %s set (dev)", (module, _setting, nextConfig) => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, {
      appRouter: true,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- vinext does not type images.loader or loaderFile yet
      nextConfig: nextConfig as NextConfigInput,
    }));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  }, 30_000);

  it.each(PAGES.filter(([pageModule]) => pageModule === module))(
    "%s in the %s renders the image",
    async (_module, _router, pathname) => {
      const { status, logged } = await fetchLoggingErrors(`${baseUrl}${pathname}`);
      expect(status).toBe(200);
      expect(logged).not.toContain(ERROR_MESSAGE);
    },
  );
});
