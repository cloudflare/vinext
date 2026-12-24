import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createBuilder, preview, type InlineConfig, type PreviewServer } from "vite";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, PAGES_FIXTURE_DIR, removeIsolatedFixture } from "./helpers.js";

const APP_IMAGE_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/encoded-unreserved-app",
);

// A 1x1 PNG.
const PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function startPreview(
  root: string,
  config: InlineConfig = {},
): Promise<{ server: PreviewServer; port: number }> {
  const server = await preview({
    root,
    configFile: false,
    plugins: [vinext()],
    logLevel: "silent",
    ...config,
    preview: { host: "127.0.0.1", port: 0, ...config.preview },
  });
  const address = server.httpServer.address();
  if (!address || typeof address === "string") throw new Error("Preview server has no port");
  return { server, port: address.port };
}

describe("vite preview (Pages Router, Node)", () => {
  let tmpDir: string;
  let server: PreviewServer | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    tmpDir = await createIsolatedFixture(PAGES_FIXTURE_DIR, "vinext-vite-preview-pages-");
    const builder = await createBuilder({
      root: tmpDir,
      configFile: false,
      plugins: [vinext()],
      logLevel: "silent",
      // The isolated build skips the workspace Vite config; keep its source
      // alias for fixture imports of exported vinext internals.
      resolve: {
        alias: {
          "vinext/internal": path.resolve(import.meta.dirname, "../packages/vinext/src"),
        },
      },
    });
    await builder.buildApp();

    let port: number;
    ({ server, port } = await startPreview(tmpDir));
    baseUrl = `http://127.0.0.1:${port}`;
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    if (tmpDir) await removeIsolatedFixture(tmpDir);
  });

  it("renders pages and API routes", async () => {
    const page = await fetch(`${baseUrl}/about`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<title");

    const api = await fetch(`${baseUrl}/api/hello`);
    expect(api.status).toBe(200);
    await api.arrayBuffer();
  });

  it("serves build assets through Vite and 404s unknown paths", async () => {
    const html = await (await fetch(`${baseUrl}/`)).text();
    const asset = html.match(/\/_next\/static\/[^"]+\.js/)?.[0];
    expect(asset).toBeDefined();

    const assetResponse = await fetch(`${baseUrl}${asset}`);
    expect(assetResponse.status).toBe(200);
    await assetResponse.arrayBuffer();

    const missing = await fetch(`${baseUrl}/this-page-does-not-exist`);
    expect(missing.status).toBe(404);
    await missing.arrayBuffer();
  });

  it("renders pages below a Vite base without a basePath", async () => {
    const { server: baseServer, port } = await startPreview(tmpDir, { base: "/custom/" });
    try {
      const page = await fetch(`http://127.0.0.1:${port}/custom/about`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("<title");
    } finally {
      await baseServer.close();
    }
  });

  it("keeps Vite's preview.proxy ahead of the Pages handler", async () => {
    const target = http.createServer((_req, res) => res.end("proxied"));
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const targetAddress = target.address();
    if (!targetAddress || typeof targetAddress === "string") throw new Error("No target port");
    const { server: proxyServer, port } = await startPreview(tmpDir, {
      preview: {
        proxy: {
          "/api/hello": `http://127.0.0.1:${targetAddress.port}`,
          "/bypass": { target: `http://127.0.0.1:${targetAddress.port}`, bypass: () => "/about" },
        },
      },
    });
    try {
      const proxied = await fetch(`http://127.0.0.1:${port}/api/hello`);
      expect(await proxied.text()).toBe("proxied");

      // A bypass rewrite reaches the Pages handler.
      const bypassed = await fetch(`http://127.0.0.1:${port}/bypass`);
      expect(bypassed.status).toBe(200);
      expect(await bypassed.text()).toContain("<title");

      const page = await fetch(`http://127.0.0.1:${port}/about`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("<title");
    } finally {
      await proxyServer.close();
      await new Promise<void>((resolve) => target.close(() => resolve()));
    }
  });
});

describe("vite preview (App Router, Node)", () => {
  let tmpDir: string;
  let server: PreviewServer | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    tmpDir = await createIsolatedFixture(APP_IMAGE_FIXTURE_DIR, "vinext-vite-preview-app-");
    const builder = await createBuilder({
      root: tmpDir,
      configFile: false,
      plugins: [vinext({ appDir: tmpDir })],
      logLevel: "silent",
    });
    await builder.buildApp();

    let port: number;
    ({ server, port } = await startPreview(tmpDir, {
      plugins: [
        vinext({ appDir: tmpDir }),
        {
          // Answers a /_next/static path the build has no file for before
          // Vite's client build middleware, as a proxy or middleware may.
          name: "dynamic-build-path",
          configurePreviewServer(previewServer) {
            previewServer.middlewares.use((req, res, next) => {
              if (req.url !== "/_next/static/media/dynamic.png") return next();
              res.writeHead(200, { "Content-Type": "image/png" });
              res.end(PIXEL_PNG);
            });
          },
        },
      ],
    }));
    baseUrl = `http://127.0.0.1:${port}`;
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    if (tmpDir) await removeIsolatedFixture(tmpDir);
  });

  // Like `vinext start`, and Next.js' fetchInternalImage, the image endpoint
  // serves the source it fetches in-process instead of redirecting to it.
  it("serves a /_next/image source with the image headers instead of redirecting", async () => {
    const res = await fetch(`${baseUrl}/_next/image?url=%2Fuser-content%2Fpixel.png&w=64&q=75`, {
      redirect: "manual",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("content-type")).toBe("image/png");
    // Not the dev `max-age=0`: images.minimumCacheTTL by default.
    expect(res.headers.get("cache-control")).toBe("public, max-age=14400, must-revalidate");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    // The source's own headers, here config headers, stay off the image.
    expect(res.headers.get("content-disposition")).toBe("inline");
    expect(res.headers.get("x-user-content")).toBeNull();
    await res.arrayBuffer();
  });

  // Vite serves the client build with `no-cache`. Like `vinext start` and the
  // Worker, a build asset a redirect reaches keeps the max-age of the
  // immutable Cache-Control Next.js' static server sends it with; the source
  // requested isn't static, so the image is revalidated after it.
  it("serves a build asset a /_next/image source redirects to with its max-age", async () => {
    const redirect = await fetch(`${baseUrl}/build-asset-image`, { redirect: "manual" });
    expect(redirect.status).toBe(307);
    expect(redirect.headers.get("location")).toMatch(/^\/_next\/static\/media\//);

    const res = await fetch(`${baseUrl}/_next/image?url=%2Fbuild-asset-image&w=64&q=75`, {
      redirect: "manual",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, must-revalidate");
    await res.arrayBuffer();
  });

  // Only a file Vite's client build middleware serves is a build asset: what
  // answers a /_next/static path dynamically keeps images.minimumCacheTTL.
  it("keeps the minimum TTL for a /_next/static path a middleware answers", async () => {
    const res = await fetch(`${baseUrl}/_next/image?url=%2Fdynamic-build-path&w=64&q=75`, {
      redirect: "manual",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("public, max-age=14400, must-revalidate");
    await res.arrayBuffer();
  });

  // Like Next.js' router-server.ts, a static file answers GET and HEAD only,
  // where Vite's client build middleware serves it to any method, and
  // fetchInternalImage keeps that 405.
  it("refuses a /_next/image static file source for a POST", async () => {
    const res = await fetch(`${baseUrl}/_next/image?url=%2Fuser-content%2Fpixel.png&w=64&q=75`, {
      method: "POST",
      body: "ignored",
      redirect: "manual",
    });
    expect(res.status).toBe(405);
    expect(await res.text()).toBe('"url" parameter is valid but internal response is invalid');
  });
});
