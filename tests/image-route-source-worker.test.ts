/**
 * `/_next/image` with a local source that a route serves instead of a file,
 * on the Cloudflare Workers runtime (via wrangler's workerd).
 *
 * Ported from Next.js: test/e2e/og-api/index.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/og-api/index.test.ts
 * ("should work in app route in node runtime after image optimization").
 * Next.js runs a local source through its own request handler
 * (fetchInternalImage in packages/next/src/server/image-optimizer.ts), so the
 * body a Route Handler or API route sends is optimized like a file, typed by
 * its content.
 *
 * The worker bundles vinext's `dist`, so rebuild it after changing the source.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  createIsolatedFixture,
  startWorkerdWorker,
  type WorkerdWorker,
  removeIsolatedFixture,
} from "./helpers.js";

const CF_APP_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/cf-app-basic");
const CF_PAGES_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/cf-pages-image-route-source",
);
const CLOUDFLARE_NODE_MODULES = path.join(CF_APP_FIXTURE_DIR, "node_modules");

type ViteEnvironmentOption = { name: string; childEnvironments?: string[] };
type CloudflarePluginFactory = (options: {
  viteEnvironment: ViteEnvironmentOption;
}) => import("vite").Plugin;

/** Build a copy of a Cloudflare fixture and serve it with workerd. */
function useWorkerdFixture(
  fixtureDir: string,
  viteEnvironment: ViteEnvironmentOption,
): () => string {
  let root = "";
  let worker: WorkerdWorker | undefined;

  beforeAll(async () => {
    root = await createIsolatedFixture(
      fixtureDir,
      "vinext-image-route-source-worker-",
      undefined,
      CLOUDFLARE_NODE_MODULES,
    );
    const cloudflarePluginPath = path.join(
      root,
      "node_modules/@cloudflare/vite-plugin/dist/index.mjs",
    );
    const { cloudflare } = (await import(pathToFileURL(cloudflarePluginPath).href)) as {
      cloudflare: CloudflarePluginFactory;
    };
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root }), cloudflare({ viteEnvironment })],
      logLevel: "silent",
    });
    await builder.buildApp();

    // The Worker's environment writes its wrangler.json next to its bundle.
    const workerOutDir = builder.environments[viteEnvironment.name].config.build.outDir;
    worker = await startWorkerdWorker(root, path.resolve(root, workerOutDir, "wrangler.json"));
  }, 180_000);

  afterAll(async () => {
    await worker?.teardown();
    if (root) await removeIsolatedFixture(root);
  });

  return () => worker!.baseUrl;
}

function imageUrl(baseUrl: string, source: string, width = 64): string {
  return `${baseUrl}/_next/image?url=${encodeURIComponent(source)}&w=${width}&q=75`;
}

async function expectPng(res: Response): Promise<void> {
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/png");
  expect(res.headers.get("x-nextjs-cache")).toBe("MISS");
  const body = Buffer.from(await res.arrayBuffer());
  expect(body.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
}

async function expectRefused(baseUrl: string, svgSource: string, htmlSource: string) {
  const svg = await fetch(imageUrl(baseUrl, svgSource));
  expect(svg.status).toBe(400);
  expect(await svg.text()).toBe('"url" parameter is valid but image type is not allowed');

  const html = await fetch(imageUrl(baseUrl, htmlSource));
  expect(html.status).toBe(400);
  expect(html.headers.get("content-type") ?? "").not.toContain("text/html");
  await html.arrayBuffer();
}

describe("/_next/image with a route-served source on the Workers runtime (App Router)", () => {
  const baseUrl = useWorkerdFixture(CF_APP_FIXTURE_DIR, {
    name: "rsc",
    childEnvironments: ["ssr"],
  });

  it("serves a source an App Router Route Handler sends", async () => {
    await expectPng(await fetch(imageUrl(baseUrl(), `/pixel/${randomUUID()}`, 640)));
  });

  it("refuses a Route Handler's SVG and a page's HTML", async () => {
    await expectRefused(baseUrl(), "/image-route-source/svg", "/about");
  });
});

describe("/_next/image with a route-served source on the Workers runtime (Pages Router)", () => {
  const baseUrl = useWorkerdFixture(CF_PAGES_FIXTURE_DIR, { name: "ssr" });

  it("serves a source an API route sends, without the route's cookie", async () => {
    const res = await fetch(imageUrl(baseUrl(), `/api/pixel/${randomUUID()}`, 640));
    expect(res.headers.get("set-cookie")).toBeNull();
    await expectPng(res);
  });

  // Next.js' fetchInternalImage runs the source with the image request's
  // method, and HEAD as GET.
  it("runs an API route source with the image request's method", async () => {
    const url = imageUrl(baseUrl(), "/api/image-route-source/method");
    const post = await fetch(url, { method: "POST" });
    await expectPng(post);
    for (const method of ["GET", "HEAD"]) {
      const res = await fetch(url, { method });
      expect(res.status, method).toBe(400);
      await res.arrayBuffer();
    }
  });

  it("refuses an API route's SVG and a page's HTML", async () => {
    await expectRefused(baseUrl(), "/api/image-route-source/svg", "/");
  });
});
