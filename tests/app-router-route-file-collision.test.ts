import fs from "node:fs/promises";
import path from "node:path";
import { createBuilder, preview, type ViteDevServer } from "vite";
import vinext from "../packages/vinext/src/index.js";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  createRscRequestHeaders,
  createRscRequestUrl,
} from "../packages/vinext/src/server/app-rsc-cache-busting.js";
import { createIsolatedFixture, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-route-file-collision");

describe("App Router route and project file collisions", () => {
  let server: ViteDevServer;
  let baseUrl: string;
  let fixtureDir: string;

  beforeAll(async () => {
    fixtureDir = await createIsolatedFixture(FIXTURE_DIR, "vinext-route-file-collision-");
    ({ server, baseUrl } = await startFixtureServer(fixtureDir));
  }, 30000);

  afterAll(async () => {
    await server?.close();
    if (fixtureDir) await fs.rm(fixtureDir, { recursive: true, force: true });
  });

  it("does not let a custom page extension shadow an HTML route request", async () => {
    const response = await fetch(`${baseUrl}/agents`);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(body).toContain("Agents route response");
    expect(body).not.toContain("root-agents-markdown");
  });

  it("does not let a custom page extension shadow an RSC route request", async () => {
    const headers = createRscRequestHeaders();
    const requestUrl = await createRscRequestUrl("/agents", headers);
    const response = await fetch(`${baseUrl}${requestUrl}`, {
      headers,
    });
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/x-component");
    expect(body).toContain("Agents route response");
    expect(body).not.toContain("root-agents-markdown");
  });

  it("still serves routes discovered through a custom page extension", async () => {
    const headers = createRscRequestHeaders();
    const requestUrl = await createRscRequestUrl("/custom-extension", headers);
    const response = await fetch(`${baseUrl}${requestUrl}`, {
      headers,
    });
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/x-component");
    expect(body).toContain("Custom MDX route response");
  });

  it("preserves the default extensionless module resolution priority", async () => {
    // Next.js Turbopack prefers .tsx over .js by default.
    // https://github.com/vercel/next.js/blob/canary/turbopack/crates/turbopack-resolve/src/resolve.rs
    const headers = createRscRequestHeaders();
    const requestUrl = await createRscRequestUrl("/default-priority", headers);
    const response = await fetch(`${baseUrl}${requestUrl}`, {
      headers,
    });
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/x-component");
    expect(body).toContain("TypeScript module response");
    expect(body).not.toContain("JavaScript module response");
  });
});

// Ported from Next.js: test/e2e/app-dir/app-layout-extension-priority/
// https://github.com/vercel/next.js/pull/101117
describe.each([
  { label: "default", extensions: undefined, winner: "ts", edge: false },
  { label: "custom JSX-first", extensions: ["jsx", "ts", "tsx"], winner: "jsx", edge: true },
])("App Router convention priority ($label)", ({ extensions, winner, edge }) => {
  it("serves the selected layout, page, handler and runtime in dev and production", async () => {
    const fixtureDir = await createIsolatedFixture(
      FIXTURE_DIR,
      "vinext-convention-priority-",
      (src) => src === FIXTURE_DIR,
    );
    const appDir = path.join(fixtureDir, "app");
    await fs.mkdir(path.join(appDir, "api"), { recursive: true });
    for (const ext of ["ts", "jsx"]) {
      await fs.writeFile(
        path.join(appDir, `layout.${ext}`),
        `import { createElement as h } from "react";
export const runtime = "${ext === "ts" ? "nodejs" : "edge"}";
export const dynamic = "force-dynamic";
export default function Layout({ children }) {
  return h("html", null, h("body", null, h("p", null, "layout-${ext}"), children));
}`,
      );
      await fs.writeFile(
        path.join(appDir, `page.${ext}`),
        `import { createElement as h } from "react";
export default function Page() { return h("p", null, "page-${ext}"); }`,
      );
      await fs.writeFile(
        path.join(appDir, "api", `route.${ext}`),
        `export function GET() { return new Response("handler-${ext}"); }`,
      );
    }
    const nextConfig = extensions ? { pageExtensions: extensions } : undefined;
    const verify = async (baseUrl: string) => {
      const res = await fetch(`${baseUrl}/`);
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(html).toContain(`layout-${winner}`);
      expect(html).toContain(`page-${winner}`);
      expect(res.headers.get("x-edge-runtime")).toBe(edge ? "1" : null);
      const api = await fetch(`${baseUrl}/api`);
      expect(api.status).toBe(200);
      expect(await api.text()).toBe(`handler-${winner}`);
    };
    try {
      const dev = await startFixtureServer(fixtureDir, { nextConfig });
      try {
        await verify(dev.baseUrl);
      } finally {
        await dev.server.close();
      }

      const builder = await createBuilder({
        root: fixtureDir,
        configFile: false,
        plugins: [vinext({ appDir: fixtureDir, nextConfig })],
        logLevel: "silent",
      });
      await builder.buildApp();
      const prod = await preview({
        root: fixtureDir,
        configFile: false,
        plugins: [vinext({ appDir: fixtureDir, nextConfig })],
        preview: { port: 0 },
        logLevel: "silent",
      });
      try {
        const address = prod.httpServer.address();
        if (!address || typeof address === "string") throw new Error("Missing preview port");
        await verify(`http://localhost:${address.port}`);
      } finally {
        prod.httpServer.close();
      }
    } finally {
      await fs.rm(fixtureDir, { recursive: true, force: true });
    }
  }, 120_000);
});
