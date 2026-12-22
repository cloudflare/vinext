/**
 * `/_next/image` with a local source that a route serves instead of a file,
 * on the Cloudflare Workers runtime (via wrangler's workerd).
 *
 * Ported from Next.js: test/e2e/og-api/index.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/og-api/index.test.ts
 * ("should work in app route in node runtime after image optimization").
 * Next.js runs a local source through its own request handler
 * (fetchInternalImage in packages/next/src/server/image-optimizer.ts), so the
 * body a Route Handler sends is optimized like a file, typed by its content.
 *
 * The worker bundles vinext's `dist`, so rebuild it after changing the source.
 */
import { randomUUID } from "node:crypto";
import http, { type IncomingHttpHeaders } from "node:http";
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
const CLOUDFLARE_NODE_MODULES = path.join(CF_APP_FIXTURE_DIR, "node_modules");

type CloudflarePluginFactory = (options: {
  viteEnvironment: { name: string; childEnvironments: string[] };
}) => import("vite").Plugin;

describe("/_next/image with a route-served source on the Cloudflare Workers runtime", () => {
  let root = "";
  let worker: WorkerdWorker | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    root = await createIsolatedFixture(
      CF_APP_FIXTURE_DIR,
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
      plugins: [
        vinext({ appDir: root }),
        cloudflare({ viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] } }),
      ],
      logLevel: "silent",
    });
    await builder.buildApp();

    worker = await startWorkerdWorker(root, path.join(root, "dist/server/wrangler.json"));
    baseUrl = worker.baseUrl;
  }, 180_000);

  afterAll(async () => {
    await worker?.teardown();
    if (root) await removeIsolatedFixture(root);
  });

  it("serves a source an App Router Route Handler sends", async () => {
    const imageUrl = `${baseUrl}/_next/image?url=${encodeURIComponent(`/pixel/${randomUUID()}`)}&w=640&q=75`;
    const res = await fetch(imageUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-nextjs-cache")).toBe("MISS");
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    // Next.js' sendEtagResponse answers the image's ETag with a 304. fetch()
    // adds `Cache-Control: no-cache` to a conditional request, which forces a
    // full response, so revalidate over raw HTTP like a browser does.
    const etag = res.headers.get("etag");
    expect(etag).toBeTruthy();
    const revalidated = await new Promise<{
      status?: number;
      headers: IncomingHttpHeaders;
      body: string;
    }>((resolve, reject) => {
      http
        .get(imageUrl, { headers: { "If-None-Match": etag! } }, (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => (body += chunk));
          response.on("end", () =>
            resolve({ status: response.statusCode, headers: response.headers, body }),
          );
        })
        .on("error", reject);
    });
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.etag).toBe(etag);
    expect(revalidated.headers["x-nextjs-cache"]).toBeUndefined();
    expect(revalidated.body).toBe("");
  });

  // Next.js' fetchInternalImage runs the source with the image request's
  // method, HEAD as GET, and without the image request's body. The fixture's
  // HEAD and bodyless POST answer an image, and its GET does not.
  it("runs the source with the image request's method", async () => {
    const imageUrl = `${baseUrl}/_next/image?url=%2Fimage-route-source%2Fmethod&w=64&q=75`;
    const post = await fetch(imageUrl, { method: "POST", body: "ignored" });
    expect(post.status).toBe(200);
    expect(post.headers.get("content-type")).toBe("image/png");
    await post.arrayBuffer();
    for (const method of ["GET", "HEAD"]) {
      const res = await fetch(imageUrl, { method });
      expect(res.status, method).toBe(400);
      await res.arrayBuffer();
    }

    // Next.js serves a static file to GET and HEAD only, so a POST's public
    // file source is refused like any other non-2xx source, not a 500.
    const publicFile = await fetch(`${baseUrl}/_next/image?url=%2Fvinext-image.png&w=64&q=75`, {
      method: "POST",
    });
    expect(publicFile.status).toBe(400);
    expect(await publicFile.text()).toBe("The requested resource isn't a valid image.");
  });

  // Next.js' fetchInternalImage reads any 2xx source, and refuses one with no
  // body as an invalid internal response.
  it("refuses a Route Handler's empty success as an invalid internal response", async () => {
    for (const status of [200, 204, 205]) {
      const res = await fetch(
        `${baseUrl}/_next/image?url=%2Fimage-route-source%2Fempty%2F${status}&w=64&q=75`,
      );
      expect(res.status, String(status)).toBe(400);
      expect(await res.text(), String(status)).toBe(
        '"url" parameter is valid but internal response is invalid',
      );
    }
  });

  it("refuses a Route Handler's SVG and a page's HTML", async () => {
    const svg = await fetch(`${baseUrl}/_next/image?url=%2Fimage-route-source%2Fsvg&w=64&q=75`);
    expect(svg.status).toBe(400);
    expect(await svg.text()).toBe('"url" parameter is valid but image type is not allowed');

    const html = await fetch(`${baseUrl}/_next/image?url=%2Fabout&w=64&q=75`);
    expect(html.status).toBe(400);
    expect(html.headers.get("content-type") ?? "").not.toContain("text/html");
    expect(await html.text()).toBe("The requested resource isn't a valid image.");
  });
});
