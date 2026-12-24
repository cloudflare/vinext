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
import { glob } from "node:fs/promises";
import http, { type IncomingHttpHeaders } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { readPrerenderSecret } from "../packages/vinext/src/build/server-manifest.js";
import vinext from "../packages/vinext/src/index.js";
import { VINEXT_CACHEABILITY_PROBE_HEADER } from "../packages/vinext/src/server/headers.js";
import { VINEXT_PRERENDER_SECRET_HEADER } from "../packages/vinext/src/utils/protocol-headers.js";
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
): { baseUrl: () => string; root: () => string } {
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

  return { baseUrl: () => worker!.baseUrl, root: () => root };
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
  expect(await html.text()).toBe("The requested resource isn't a valid image.");
}

async function expectEmptyRefused(baseUrl: string, source: string) {
  for (const status of [200, 204, 205]) {
    const res = await fetch(imageUrl(baseUrl, `${source}/${status}`));
    expect(res.status, String(status)).toBe(400);
    expect(await res.text(), String(status)).toBe(
      '"url" parameter is valid but internal response is invalid',
    );
  }
}

// fetch() adds `Cache-Control: no-cache` to a conditional request, which
// forces a full response, so revalidate over raw HTTP like a browser does.
function revalidate(
  url: string,
  headers: Record<string, string>,
): Promise<{ status?: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, { headers }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("end", () =>
          resolve({ status: response.statusCode, headers: response.headers, body }),
        );
      })
      .on("error", reject);
  });
}

// Next.js' sendEtagResponse answers the image's ETag with a 304.
async function expectNotModified(url: string, etag: string | null): Promise<void> {
  expect(etag).toBeTruthy();
  const revalidated = await revalidate(url, { "If-None-Match": etag! });
  expect(revalidated.status).toBe(304);
  expect(revalidated.headers.etag).toBe(etag);
  expect(revalidated.headers["x-nextjs-cache"]).toBeUndefined();
  expect(revalidated.body).toBe("");
}

describe("/_next/image with a route-served source on the Workers runtime (App Router)", () => {
  const { baseUrl } = useWorkerdFixture(CF_APP_FIXTURE_DIR, {
    name: "rsc",
    childEnvironments: ["ssr"],
  });

  it("serves a source an App Router Route Handler sends", async () => {
    const url = imageUrl(baseUrl(), `/pixel/${randomUUID()}`, 640);
    const res = await fetch(url);
    const etag = res.headers.get("etag");
    await expectPng(res);
    await expectNotModified(url, etag);
  });

  // Next.js serves an image as-is with its source's ETag, base64url-encoded
  // (extractEtag in packages/next/src/server/image-optimizer.ts), and answers
  // it with a 304 (sendEtagResponse), for a public file as for a route.
  it("answers a public file's ETag with 304", async () => {
    const url = imageUrl(baseUrl(), "/vinext-image.png");
    const res = await fetch(url);
    const etag = res.headers.get("etag");
    await expectPng(res);
    expect(etag).toMatch(/^[\w-]+$/);
    await expectNotModified(url, etag);
  });

  // Next.js' fetchInternalImage runs the source with the image request's
  // method, HEAD as GET, and without the image request's body. The fixture's
  // HEAD and bodyless POST answer an image, and its GET does not.
  it("runs the source with the image request's method", async () => {
    const url = imageUrl(baseUrl(), "/image-route-source/method");
    await expectPng(await fetch(url, { method: "POST", body: "ignored" }));
    for (const method of ["GET", "HEAD"]) {
      const res = await fetch(url, { method });
      expect(res.status, method).toBe(400);
      await res.arrayBuffer();
    }

    // Next.js serves a static file to GET and HEAD only (router-server.ts
    // answers 405), so a POST's public file source is refused with that
    // status, like any other non-2xx source, not a 500.
    const publicFile = await fetch(imageUrl(baseUrl(), "/vinext-image.png"), { method: "POST" });
    expect(publicFile.status).toBe(405);
    expect(await publicFile.text()).toBe(
      '"url" parameter is valid but internal response is invalid',
    );
  });

  // Next.js' fetchInternalImage reads any 2xx source, and refuses one with no
  // body as an invalid internal response.
  it("refuses a Route Handler's empty success as an invalid internal response", async () => {
    await expectEmptyRefused(baseUrl(), "/image-route-source/empty");
  });

  it("refuses a Route Handler's SVG and a page's HTML", async () => {
    await expectRefused(baseUrl(), "/image-route-source/svg", "/about");
  });

  // Ported from Next.js: test/e2e/image-optimizer/util.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/image-optimizer/util.ts
  // ("should error if the resource isn't a valid image").
  it("refuses a public file that is no image as an invalid image", async () => {
    const res = await fetch(imageUrl(baseUrl(), "/dev-module-urls.js"));
    expect(res.status).toBe(400);
    expect(await res.text()).toBe("The requested resource isn't a valid image.");
  });
});

describe("/_next/image with a route-served source on the Workers runtime (Pages Router)", () => {
  const { baseUrl, root } = useWorkerdFixture(CF_PAGES_FIXTURE_DIR, { name: "ssr" });

  it("serves a source an API route sends, without the route's cookie", async () => {
    const url = imageUrl(baseUrl(), `/api/pixel/${randomUUID()}`, 640);
    const res = await fetch(url);
    expect(res.headers.get("set-cookie")).toBeNull();
    const etag = res.headers.get("etag");
    await expectPng(res);
    await expectNotModified(url, etag);
  });

  // Next.js runs the image handler after middleware, so its ETag check reads
  // the request headers after middleware's overrides: a validator the
  // fixture's middleware removes yields a 200.
  it("checks an API route source's ETag against middleware's request headers", async () => {
    const url = imageUrl(baseUrl(), `/api/pixel/${randomUUID()}`, 640);
    const res = await fetch(url);
    const etag = res.headers.get("etag");
    await expectPng(res);
    const revalidated = await revalidate(url, {
      "If-None-Match": etag!,
      "x-mw-drop-if-none-match": "1",
    });
    expect(revalidated.status).toBe(200);
    expect(revalidated.headers["content-type"]).toBe("image/png");
  });

  // The App Router renders a source outside the image request's cacheability
  // probe too. The image request resolves no page route of its own, so its
  // probe never reports the source's API route as the route it classified.
  it("keeps an API route source out of the image request's cacheability probe", async () => {
    const serverManifest = (await glob("**/vinext-server.json", { cwd: root() }).next()).value;
    expect(serverManifest).toBeTruthy();
    const secret = readPrerenderSecret(path.dirname(path.join(root(), serverManifest!)));
    expect(secret).toBeTruthy();
    const res = await fetch(imageUrl(baseUrl(), `/api/pixel/${randomUUID()}`, 640), {
      headers: {
        [VINEXT_CACHEABILITY_PROBE_HEADER]: "identity",
        [VINEXT_PRERENDER_SECRET_HEADER]: secret!,
      },
    });
    const probe = (await res.json()) as { kind?: string; pattern?: string; state: string };
    expect(probe).toMatchObject({ state: "probe-failed" });
    expect(probe.kind).toBeUndefined();
    expect(probe.pattern).toBeUndefined();
  });

  // Next.js' fetchInternalImage runs the source with the image request's
  // method, and HEAD as GET.
  it("runs an API route source with the image request's method", async () => {
    const url = imageUrl(baseUrl(), "/api/image-route-source/method");
    await expectPng(await fetch(url, { method: "POST", body: "ignored" }));
    for (const method of ["GET", "HEAD"]) {
      const res = await fetch(url, { method });
      expect(res.status, method).toBe(400);
      await res.arrayBuffer();
    }
  });

  // Next.js' fetchInternalImage reads any 2xx source, and refuses one with no
  // body as an invalid internal response.
  it("refuses an API route's empty success as an invalid internal response", async () => {
    await expectEmptyRefused(baseUrl(), "/api/image-route-source-empty");
  });

  it("refuses an API route's SVG and a page's HTML", async () => {
    await expectRefused(baseUrl(), "/api/image-route-source/svg", "/");
  });
});
