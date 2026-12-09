import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { build, createBuilder } from "vite-plus";
import vinext from "../packages/vinext/src/index.js";
import {
  handleImageOptimization,
  markInternalImageUpstream,
} from "../packages/vinext/src/server/image-optimization.js";
import { loadSharp, type Sharp } from "../packages/vinext/src/server/image-sharp.js";
import {
  fetchSignalledPublicFile,
  fetchWorkerImageSource,
} from "../packages/vinext/src/server/worker-image-optimization.js";

// Next.js' image optimizer fetches a local source through the whole router
// and optimizes whatever 2xx body it answers, read whole up to
// images.maximumResponseBody: an external rewrite's proxied response or a
// route handler's image is a source like a public file (fetchInternalImage in
// packages/next/src/server/image-optimizer.ts). cloudflare/vinext#4044.

const INTERNAL = '"url" parameter is valid but internal response is invalid';
const INVALID_IMAGE = "The requested resource isn't a valid image.";

// The smallest valid PNG: 1x1, one transparent pixel.
const PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  ),
);
// JPEG's signature, enough for the type to be detected.
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

const imageRequest = (source: string) =>
  new Request(`https://example.com/_next/image?url=${encodeURIComponent(source)}&w=64&q=75`, {
    headers: { Accept: "image/webp" },
  });

describe("image sources the application answers itself", () => {
  it("serves a 2xx body that is no public file, with its Cache-Control", async () => {
    const response = await handleImageOptimization(imageRequest("/api/photo"), {
      fetchAsset: async () =>
        markInternalImageUpstream(
          new Response(PNG, {
            headers: {
              "Content-Type": "image/png",
              "Cache-Control": "public, max-age=86400",
              "Set-Cookie": "route=1",
            },
          }),
        ),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=86400, must-revalidate");
    // Next.js reads only the body, Content-Type and Cache-Control of it.
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
  });

  it("answers 413 past images.maximumResponseBody for any type", async () => {
    const response = await handleImageOptimization(
      imageRequest("/media/large.jpg"),
      {
        fetchAsset: async () =>
          markInternalImageUpstream(
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(JPEG);
                  controller.enqueue(new Uint8Array(64));
                  controller.close();
                },
              }),
              { headers: { "Content-Type": "image/jpeg" } },
            ),
          ),
        transformImage: async () => new Response("never", { headers: { "Content-Type": "x" } }),
      },
      undefined,
      { maximumResponseBody: 32 },
    );

    expect(response.status).toBe(413);
    expect(await response.text()).toBe(INTERNAL);
  });

  it("answers 400 for an empty body, and for a body of no image type", async () => {
    for (const [body, contentType, message] of [
      ["", "image/png", INTERNAL],
      ['{"ok":true}', "application/json", INVALID_IMAGE],
      ["<html><body>page</body></html>", "text/html", INVALID_IMAGE],
    ] as const) {
      const response = await handleImageOptimization(imageRequest("/api/data"), {
        fetchAsset: async () =>
          markInternalImageUpstream(
            new Response(body, { headers: { "Content-Type": contentType } }),
          ),
      });
      expect(response.status, contentType).toBe(400);
      expect(await response.text(), contentType).toBe(message);
    }
  });

  // The fallback after a failed transform reads the source again; a JPEG is
  // not held for animation detection, so it is fetched again.
  it("reads the application's answer once when the optimizer fails", async () => {
    const fetchAsset = vi.fn(async () =>
      markInternalImageUpstream(new Response(JPEG, { headers: { "Content-Type": "image/jpeg" } })),
    );
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await handleImageOptimization(imageRequest("/api/photo"), {
        fetchAsset,
        transformImage: async (body) => {
          await new Response(body).arrayBuffer();
          throw new Error("transform failed");
        },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/jpeg");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(JPEG);
      expect(fetchAsset).toHaveBeenCalledOnce();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("Workers serve a 2xx response the pipeline answers without a public file", async () => {
    const assets = { fetch: vi.fn(async (_request: Request) => new Response("file")) };
    const response = await handleImageOptimization(imageRequest("/media/photo.png"), {
      fetchAsset: (url, request) =>
        fetchWorkerImageSource(url, request, {
          assets,
          basePath: "",
          assetPathPrefix: "",
          clientBuildFiles: new Set(),
          // An external rewrite's proxied response carries no static-file signal.
          fetchPublicFile: async (sourceRequest) =>
            fetchSignalledPublicFile(
              new Response(PNG, { headers: { "Content-Type": "image/png" } }),
              sourceRequest,
              assets,
            ),
        }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
    expect(assets.fetch).not.toHaveBeenCalled();
  });
});

// sharp is no dependency of vinext; the workspace has it through other
// packages, in pnpm's hoisted virtual store.
const WORKSPACE_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");
const SHARP_ROOT = path.join(WORKSPACE_NODE_MODULES, ".pnpm");

type TestSharp = (input: unknown) => {
  metadata(): Promise<{ format: string; width: number; height: number }>;
  png(): { toBuffer(): Promise<Buffer> };
};

async function workspaceSharp(): Promise<TestSharp> {
  const sharp: Sharp | null = await loadSharp([SHARP_ROOT]);
  if (!sharp) throw new Error("expected the workspace to provide sharp");
  return sharp as unknown as TestSharp;
}

async function photo(width: number, height: number): Promise<Buffer> {
  const sharp = await workspaceSharp();
  return sharp({
    create: { width, height, channels: 4, background: { r: 40, g: 120, b: 200, alpha: 1 } },
  })
    .png()
    .toBuffer();
}

async function metadata(bytes: ArrayBuffer) {
  return (await workspaceSharp())(new Uint8Array(bytes)).metadata();
}

async function installSharp(outDir: string): Promise<void> {
  await fs.mkdir(path.join(outDir, "node_modules"), { recursive: true });
  await fs.symlink(
    await fs.realpath(path.join(SHARP_ROOT, "node_modules", "sharp")),
    path.join(outDir, "node_modules", "sharp"),
    "dir",
  );
}

async function startServer(outDir: string): Promise<{ server: Server; baseUrl: string }> {
  const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
  const started = await startProdServer({ port: 0, host: "127.0.0.1", outDir, silent: true });
  const server = "server" in started ? started.server : started;
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("expected a port");
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

// Ported from the issue's repro (cloudflare/vinext#4044) and Next.js:
// test/e2e/image-optimizer/util.ts ("should resize relative url and webp
// Firefox accept header"), with the source served by a route and by an
// external rewrite instead of public/.
describe("Node production server optimizes sources the application answers itself", () => {
  const servers: Server[] = [];
  const dirs: string[] = [];
  const urls: Record<"app" | "pages", string> = { app: "", pages: "" };
  let origin: Server;

  beforeAll(async () => {
    const source = await photo(400, 200);
    const base64 = source.toString("base64");
    // The CDN an external rewrite proxies to.
    origin = createServer((req, res) => {
      if (req.url !== "/cdn/banner.png") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=600" });
      res.end(source);
    });
    await new Promise<void>((resolve) => origin.listen(0, "127.0.0.1", resolve));
    const originUrl = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;
    const nextConfig =
      "export default {\n" +
      "  async rewrites() {\n" +
      `    return [{ source: "/media/:path*", destination: "${originUrl}/cdn/:path*" }];\n` +
      "  },\n};\n";

    const pagesDir = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-pages-internal-image-"));
    dirs.push(pagesDir);
    await fs.symlink(WORKSPACE_NODE_MODULES, path.join(pagesDir, "node_modules"), "dir");
    await fs.mkdir(path.join(pagesDir, "pages", "api"), { recursive: true });
    await fs.writeFile(
      path.join(pagesDir, "pages", "index.jsx"),
      "export default function Page() {\n  return <p>home</p>;\n}\n",
    );
    await fs.writeFile(
      path.join(pagesDir, "pages", "api", "photo.js"),
      "export default function handler(req, res) {\n" +
        '  res.setHeader("Content-Type", "image/png");\n' +
        `  res.end(Buffer.from("${base64}", "base64"));\n}\n`,
    );
    await fs.writeFile(path.join(pagesDir, "next.config.mjs"), nextConfig);
    const pagesOut = path.join(pagesDir, "dist");
    for (const buildOptions of [
      {
        outDir: path.join(pagesOut, "server"),
        ssr: "virtual:vinext-server-entry",
        rolldownOptions: { output: { entryFileNames: "entry.js" } },
      },
      {
        outDir: path.join(pagesOut, "client"),
        manifest: true,
        ssrManifest: true,
        rolldownOptions: { input: "virtual:vinext-client-entry" },
      },
    ]) {
      await build({
        root: pagesDir,
        configFile: false,
        plugins: [vinext({ disableAppRouter: true })],
        logLevel: "silent",
        build: buildOptions,
      });
    }
    await installSharp(pagesOut);
    const pages = await startServer(pagesOut);
    servers.push(pages.server);
    urls.pages = pages.baseUrl;

    const appDir = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-app-internal-image-"));
    dirs.push(appDir);
    await fs.symlink(WORKSPACE_NODE_MODULES, path.join(appDir, "node_modules"), "dir");
    await fs.writeFile(path.join(appDir, "package.json"), '{ "type": "module" }\n');
    await fs.mkdir(path.join(appDir, "app", "api", "photo"), { recursive: true });
    await fs.writeFile(
      path.join(appDir, "app", "layout.tsx"),
      "export default function Layout({ children }: { children: React.ReactNode }) {\n" +
        "  return <html><body>{children}</body></html>;\n}\n",
    );
    await fs.writeFile(
      path.join(appDir, "app", "page.tsx"),
      "export default function Page() {\n  return <p>home</p>;\n}\n",
    );
    await fs.writeFile(
      path.join(appDir, "app", "api", "photo", "route.ts"),
      "export function GET() {\n" +
        `  return new Response(Buffer.from("${base64}", "base64"), {\n` +
        '    headers: { "Content-Type": "image/png" },\n  });\n}\n',
    );
    await fs.writeFile(path.join(appDir, "next.config.mjs"), nextConfig);
    const appOut = path.join(appDir, "dist");
    const builder = await createBuilder({
      root: appDir,
      configFile: false,
      plugins: [vinext({ appDir })],
      logLevel: "silent",
    });
    await builder.buildApp();
    await installSharp(appOut);
    const app = await startServer(appOut);
    servers.push(app.server);
    urls.app = app.baseUrl;
  }, 180000);

  afterAll(async () => {
    for (const server of [...servers, origin]) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true });
  });

  for (const router of ["app", "pages"] as const) {
    it(`${router} router: resizes an image an external rewrite proxies`, async () => {
      const direct = await fetch(`${urls[router]}/media/banner.png`);
      expect(direct.status).toBe(200);
      await direct.arrayBuffer();

      const res = await fetch(`${urls[router]}/_next/image?url=%2Fmedia%2Fbanner.png&w=64&q=75`, {
        headers: { Accept: "image/avif,image/webp,*/*" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("image/webp");
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=14400, must-revalidate");
      expect(await metadata(await res.arrayBuffer())).toMatchObject({
        format: "webp",
        width: 64,
        height: 32,
      });
    });

    it(`${router} router: resizes an image a route answers`, async () => {
      const res = await fetch(`${urls[router]}/_next/image?url=%2Fapi%2Fphoto&w=128&q=75`, {
        headers: { Accept: "image/webp" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("image/webp");
      expect(await metadata(await res.arrayBuffer())).toMatchObject({
        format: "webp",
        width: 128,
        height: 64,
      });
    });

    it(`${router} router: keeps the status of a source the rewrite target lacks`, async () => {
      const res = await fetch(`${urls[router]}/_next/image?url=%2Fmedia%2Fmissing.png&w=64&q=75`);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe(INTERNAL);
    });
  }
});
