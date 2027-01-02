// Ported from Next.js:
// test/e2e/routing-server/router/docs-route-selection/docs-route-selection.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/routing-server/router/docs-route-selection/docs-route-selection.test.ts
//
// `images.path` changes only the URL `next/image` (and `getImageProps` /
// `next/legacy/image`) advertises. The server keeps serving the image
// optimization endpoint only at `/_next/image` (or `<basePath>/_next/image`),
// never at the custom `images.path`, and never auto-prefixes a custom
// `images.path` with `basePath`.
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import type { Server } from "node:http";
import { build, createBuilder, type ViteDevServer } from "vite-plus";
import vinext from "../packages/vinext/src/index.js";
import { startFixtureServer } from "./helpers.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4//8/AwAI/AL+X8n26QAAAABJRU5ErkJggg==",
  "base64",
);

async function createMinimalImageApp(options: {
  router: "app" | "pages";
  basePath?: string;
  imagePath: string;
  deploymentId: string;
}): Promise<string> {
  const { router, basePath = "", imagePath, deploymentId } = options;
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), `vinext-${router}-image-path-`));
  await fs.symlink(
    path.resolve(import.meta.dirname, "../node_modules"),
    path.join(rootDir, "node_modules"),
    "junction",
  );
  await fs.writeFile(
    path.join(rootDir, "package.json"),
    JSON.stringify({ name: "image-path-test", private: true, type: "module" }),
  );
  await fs.writeFile(
    path.join(rootDir, "next.config.mjs"),
    `export default ${JSON.stringify({
      ...(basePath ? { basePath } : {}),
      deploymentId,
      images: { path: imagePath },
    })};\n`,
  );
  await fs.mkdir(path.join(rootDir, "public"), { recursive: true });
  await fs.writeFile(path.join(rootDir, "public", "hero.png"), PNG_1X1);

  const imageSrc = `${basePath}/hero.png`;

  if (router === "app") {
    await fs.mkdir(path.join(rootDir, "app"), { recursive: true });
    await fs.writeFile(
      path.join(rootDir, "app", "layout.tsx"),
      `export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
    );
    await fs.writeFile(
      path.join(rootDir, "app", "page.tsx"),
      `import Image, { getImageProps } from "next/image";
import LegacyImage from "next/legacy/image";

export default function Page() {
  const { props: rawProps } = getImageProps({
    alt: "props image",
    src: ${JSON.stringify(imageSrc)},
    width: 64,
    height: 64,
  });
  return (
    <main>
      <Image alt="allowed image" src={${JSON.stringify(imageSrc)}} width={64} height={64} priority />
      <img {...rawProps} />
      <LegacyImage alt="legacy image" src={${JSON.stringify(imageSrc)}} width={64} height={64} layout="intrinsic" />
    </main>
  );
}
`,
    );
  } else {
    await fs.mkdir(path.join(rootDir, "pages"), { recursive: true });
    await fs.writeFile(
      path.join(rootDir, "pages", "index.tsx"),
      `import Image, { getImageProps } from "next/image";
import LegacyImage from "next/legacy/image";

export default function Page() {
  const { props: rawProps } = getImageProps({
    alt: "props image",
    src: ${JSON.stringify(imageSrc)},
    width: 64,
    height: 64,
  });
  return (
    <main>
      <Image alt="allowed image" src={${JSON.stringify(imageSrc)}} width={64} height={64} priority />
      <img {...rawProps} />
      <LegacyImage alt="legacy image" src={${JSON.stringify(imageSrc)}} width={64} height={64} layout="intrinsic" />
    </main>
  );
}
`,
    );
  }

  return rootDir;
}

function getImageAttrsFromHtml(
  html: string,
  alt: string,
): { src: string; srcSet: string | undefined } {
  for (const match of html.matchAll(/<img\b[^>]*>/g)) {
    const tag = match[0];
    if (!tag.includes(`alt="${alt}"`)) continue;
    const srcMatch = tag.match(/\ssrc="([^"]+)"/);
    const srcSetMatch = tag.match(/\ssrcSet="([^"]+)"/i);
    if (srcMatch) {
      return {
        src: srcMatch[1].replaceAll("&amp;", "&"),
        srcSet: srcSetMatch?.[1].replaceAll("&amp;", "&"),
      };
    }
  }
  throw new Error(`Could not find <img> tag for alt="${alt}"`);
}

function getPreloadImageSrcSet(html: string): string | undefined {
  for (const match of html.matchAll(/<link\b[^>]*>/g)) {
    const tag = match[0];
    if (!tag.includes('rel="preload"') || !tag.includes('as="image"')) continue;
    const srcSetMatch = tag.match(/\simagesrcset="([^"]+)"/i);
    if (srcSetMatch) return srcSetMatch[1].replaceAll("&amp;", "&");
  }
  return undefined;
}

async function fetchHtmlWithRetry(url: string): Promise<string> {
  let lastStatus = 0;
  let lastBody = "";
  for (let attempt = 0; attempt < 10; attempt++) {
    const res = await fetch(url);
    const body = await res.text();
    if (res.status === 200) return body;
    lastStatus = res.status;
    lastBody = body;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Expected ${url} to return 200, got ${lastStatus}: ${lastBody.slice(0, 500)}`);
}

function assertAdvertisedCustomPath(
  html: string,
  expected: { imagePath: string; sourceUrl: string; deploymentId: string; basePath?: string },
): string {
  const { imagePath, sourceUrl, deploymentId, basePath = "" } = expected;
  const escapedPath = imagePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const expectedPrefixRe = new RegExp(`^${escapedPath}\\?`);

  for (const alt of ["allowed image", "props image", "legacy image"]) {
    const { src, srcSet } = getImageAttrsFromHtml(html, alt);
    expect(src, `${alt} src`).toMatch(expectedPrefixRe);
    const parsed = new URL(src, "http://vinext.test");
    expect(parsed.pathname, `${alt} pathname`).toBe(imagePath);
    expect(parsed.searchParams.get("url"), `${alt} url param`).toBe(sourceUrl);
    expect(parsed.searchParams.get("w"), `${alt} w param`).toBe("128");
    expect(parsed.searchParams.get("q"), `${alt} q param`).toBe("75");
    expect(parsed.searchParams.get("dpl"), `${alt} dpl param`).toBe(deploymentId);
    expect(srcSet, `${alt} srcSet`).toContain(`${imagePath}?`);
    expect(srcSet, `${alt} srcSet dpl`).toContain(`dpl=${deploymentId}`);
    if (basePath) {
      expect(src, `${alt} must not auto-prefix basePath`).not.toContain(`${basePath}${imagePath}`);
    }
  }

  const preloadSrcSet = getPreloadImageSrcSet(html);
  expect(preloadSrcSet).toBeDefined();
  expect(preloadSrcSet).toContain(`${imagePath}?`);
  expect(preloadSrcSet).toContain(`dpl=${deploymentId}`);
  if (basePath) {
    expect(preloadSrcSet).not.toContain(`${basePath}${imagePath}`);
  }

  const { src } = getImageAttrsFromHtml(html, "allowed image");
  return src.slice(src.indexOf("?"));
}

function runDevCustomImagePathSuite(router: "app" | "pages"): void {
  describe(`${router === "app" ? "App" : "Pages"} Router dev: custom images.path`, () => {
    let server: ViteDevServer;
    let baseUrl: string;
    let fixtureDir: string;
    const deploymentId = `dpl-${router}-dev`;

    beforeAll(async () => {
      fixtureDir = await createMinimalImageApp({
        router,
        imagePath: "/media/image",
        deploymentId,
      });
      ({ server, baseUrl } = await startFixtureServer(fixtureDir, { appRouter: router === "app" }));
    }, 30_000);

    afterAll(async () => {
      await server?.close();
      await fs.rm(fixtureDir, { recursive: true, force: true });
    });

    it("advertises images.path, returns 404 at images.path, and serves proxied query at /_next/image", async () => {
      const html = await fetchHtmlWithRetry(`${baseUrl}/`);
      const query = assertAdvertisedCustomPath(html, {
        imagePath: "/media/image",
        sourceUrl: "/hero.png",
        deploymentId,
      });

      const customRes = await fetch(`${baseUrl}/media/image${query}`);
      expect(customRes.status).toBe(404);
      await customRes.arrayBuffer();

      const optimizerRes = await fetch(`${baseUrl}/_next/image${query}`);
      expect(optimizerRes.status).toBe(200);
      expect(optimizerRes.headers.get("content-type")).toMatch(/^image\//);
      expect((await optimizerRes.arrayBuffer()).byteLength).toBeGreaterThan(0);
    });
  });
}

runDevCustomImagePathSuite("app");
runDevCustomImagePathSuite("pages");

describe("App Router production: custom images.path with basePath", () => {
  let server: Server | undefined;
  let baseUrl: string;
  let fixtureDir: string;
  const deploymentId = "dpl-app-prod";

  beforeAll(async () => {
    fixtureDir = await createMinimalImageApp({
      router: "app",
      basePath: "/docs",
      imagePath: "/media/image",
      deploymentId,
    });
    const builder = await createBuilder({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      logLevel: "silent",
    });
    await builder.buildApp();
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const started = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir: path.join(fixtureDir, "dist"),
      noCompression: true,
    });
    server = "server" in started ? started.server : started;
    const address = server.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("Expected production server port");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    await fs.rm(fixtureDir, { recursive: true, force: true });
  });

  it("does not prefix custom images.path with basePath and serves optimizer only at <basePath>/_next/image", async () => {
    const html = await fetchHtmlWithRetry(`${baseUrl}/docs`);
    const query = assertAdvertisedCustomPath(html, {
      imagePath: "/media/image",
      sourceUrl: "/docs/hero.png",
      deploymentId,
      basePath: "/docs",
    });

    // Neither the custom path nor <basePath><customPath> nor unprefixed /_next/image serves the optimizer.
    for (const nonOptimizerPath of [
      `/media/image${query}`,
      `/docs/media/image${query}`,
      `/_next/image${query}`,
    ]) {
      const res = await fetch(`${baseUrl}${nonOptimizerPath}`);
      expect(res.status, nonOptimizerPath).toBe(404);
      await res.arrayBuffer();
    }

    // Proxy-forwarding the query string to <basePath>/_next/image serves the image.
    const optimizerRes = await fetch(`${baseUrl}/docs/_next/image${query}`);
    expect(optimizerRes.status).toBe(200);
    expect(optimizerRes.headers.get("content-type")).toMatch(/^image\//);
    expect((await optimizerRes.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });
});

describe("Pages Router production: custom images.path with basePath", () => {
  let server: Server | undefined;
  let baseUrl: string;
  let fixtureDir: string;
  const deploymentId = "dpl-pages-prod";

  beforeAll(async () => {
    fixtureDir = await createMinimalImageApp({
      router: "pages",
      basePath: "/docs",
      imagePath: "/media/image",
      deploymentId,
    });
    const outDir = path.join(fixtureDir, "dist");
    await build({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ disableAppRouter: true })],
      logLevel: "silent",
      build: {
        outDir: path.join(outDir, "server"),
        ssr: "virtual:vinext-server-entry",
        rolldownOptions: { output: { entryFileNames: "entry.js" } },
      },
    });
    await build({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ disableAppRouter: true })],
      logLevel: "silent",
      build: {
        outDir: path.join(outDir, "client"),
        manifest: true,
        ssrManifest: true,
        rolldownOptions: { input: "virtual:vinext-client-entry" },
      },
    });
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const started = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir,
      noCompression: true,
    });
    server = "server" in started ? started.server : started;
    const address = server.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("Expected production server port");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    await fs.rm(fixtureDir, { recursive: true, force: true });
  });

  it("does not prefix custom images.path with basePath and serves optimizer only at <basePath>/_next/image", async () => {
    const html = await fetchHtmlWithRetry(`${baseUrl}/docs`);
    const query = assertAdvertisedCustomPath(html, {
      imagePath: "/media/image",
      sourceUrl: "/docs/hero.png",
      deploymentId,
      basePath: "/docs",
    });

    for (const nonOptimizerPath of [
      `/media/image${query}`,
      `/docs/media/image${query}`,
      `/_next/image${query}`,
    ]) {
      const res = await fetch(`${baseUrl}${nonOptimizerPath}`);
      expect(res.status, nonOptimizerPath).toBe(404);
      await res.arrayBuffer();
    }

    const optimizerRes = await fetch(`${baseUrl}/docs/_next/image${query}`);
    expect(optimizerRes.status).toBe(200);
    expect(optimizerRes.headers.get("content-type")).toMatch(/^image\//);
    expect((await optimizerRes.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });
});
