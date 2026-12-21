// A CommonJS dependency compiled by `tsc` (or Babel) with esModuleInterop
// imports a next/* entry as `__importDefault(require("next/script")).default`.
// Next.js' next/* entries are CommonJS with `__esModule` set, so that is the
// entry's default export in every layer, and a Server Component can render it.
// This is how next-runtime-env's <PublicEnvScript /> renders <Script>.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { createServer, createLogger, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-cjs-next-default-import");
const CJS_PACKAGES = ["cjs-next-components", "cjs-default-imports"];

describe("CJS dependency default-importing next/* entries (dev)", () => {
  let server: ViteDevServer;
  let baseUrl = "";
  let cacheDir = "";

  beforeAll(async () => {
    // A fresh cache dir inside the workspace, so pre-bundled deps resolve
    // react-dom from the root node_modules.
    const cacheRoot = path.resolve(import.meta.dirname, "../node_modules/.cache");
    await mkdir(cacheRoot, { recursive: true });
    cacheDir = await mkdtemp(path.join(cacheRoot, "vinext-cjs-next-default-"));
    // The packages resolve outside node_modules, so list them for pre-bundling
    // in every environment, as CommonJS packages from node_modules would be.
    const optimizeDeps = { include: CJS_PACKAGES };
    server = await createServer({
      root: FIXTURE_DIR,
      cacheDir,
      configFile: false,
      customLogger: createLogger("silent"),
      plugins: [vinext({ appDir: FIXTURE_DIR })],
      resolve: {
        alias: Object.fromEntries(CJS_PACKAGES.map((name) => [name, path.join(FIXTURE_DIR, name)])),
      },
      optimizeDeps,
      environments: { rsc: { optimizeDeps }, ssr: { optimizeDeps } },
      server: { host: "127.0.0.1", port: 0 },
    });
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
  });

  it("renders next/* components of a CommonJS package from Server Components", async () => {
    // The root layout renders the package's <Script> in its <head>.
    const res = await fetch(`${baseUrl}/`);
    const html = await res.text();
    expect(html).not.toContain("Only plain objects");
    expect(res.status).toBe(200);
    expect(html).toContain('id="page"');
    // The shim inlines the beforeInteractive script as a string literal.
    expect(html).toContain('["id","cjs-env-script"]');
    expect(html).toContain("window.__CJS_ENV = ");
    expect(html).toMatch(/<a [^>]*id="cjs-link"/);
    expect(html).toMatch(/<img [^>]*id="cjs-image"/);
    expect(html).toMatch(/<form [^>]*id="cjs-form"/);
  }, 60_000);

  it("gives a CommonJS default import the same value as an ESM default import", async () => {
    // A Client Component, so the CommonJS package loads in the SSR environment.
    const res = await fetch(`${baseUrl}/default-imports`);
    const html = await res.text();
    expect(res.status).toBe(200);
    const results = html.match(/<pre id="default-imports">([^<]*)<\/pre>/)?.[1];
    expect(results?.split(" ")).toEqual([
      "next/app=true",
      "next/document=true",
      "next/dynamic=true",
      "next/error=true",
      "next/form=true",
      "next/head=true",
      "next/image=true",
      "next/legacy/image=true",
      "next/link=true",
      "next/router=true",
      "next/script=true",
    ]);
  }, 60_000);
});
