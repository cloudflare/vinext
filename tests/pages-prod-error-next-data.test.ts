import type http from "node:http";
import path from "node:path";
import { build } from "vite-plus";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixture } from "./helpers.js";

// In production, Next.js serializes a generic error into __NEXT_DATA__.err of
// a Pages error page rendered for a render error:
//   render.tsx: err: renderOpts.err ? serializeError(dev, renderOpts.err) : undefined
//   serializeError(false, err) =>
//     { name: "Internal Server Error.", message: "500 - Internal Server Error.", statusCode: 500 }
// The client reads it as initialData.err on hydration (client/index.tsx).
const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-prod-error-next-data");

const PROD_ERR = {
  name: "Internal Server Error.",
  message: "500 - Internal Server Error.",
  statusCode: 500,
};

async function buildPagesFixture(root: string, outDir: string): Promise<void> {
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [vinext({ disableAppRouter: true })],
    build: {
      outDir: path.join(outDir, "server"),
      ssr: "virtual:vinext-server-entry",
      rolldownOptions: { output: { entryFileNames: "entry.js" } },
    },
  });
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [vinext({ disableAppRouter: true })],
    build: {
      outDir: path.join(outDir, "client"),
      manifest: true,
      ssrManifest: true,
      rolldownOptions: { input: "virtual:vinext-client-entry" },
    },
  });
}

function nextData(html: string): any {
  const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]*)<\/script>/);
  if (!match) throw new Error("Missing __NEXT_DATA__");
  return JSON.parse(match[1]);
}

describe("Pages production error page __NEXT_DATA__.err", () => {
  let root: string;
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-pages-prod-error-next-data-");
    const outDir = path.join(root, "dist");
    await buildPagesFixture(root, outDir);
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const started = await startProdServer({ host: "127.0.0.1", port: 0, outDir });
    server = started.server;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Production server did not bind");
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 120_000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (root) await removeIsolatedFixture(root);
  });

  it("serializes the generic production error when getServerSideProps throws", async () => {
    const res = await fetch(`${baseUrl}/gssp-throw`);
    const html = await res.text();
    expect(res.status).toBe(500);
    expect(html).toContain("error page");
    const data = nextData(html);
    expect(data.page).toBe("/_error");
    expect(data.err).toEqual(PROD_ERR);
    expect(html).not.toContain("secret detail");
  });

  it("serializes the generic production error when the page render throws", async () => {
    const res = await fetch(`${baseUrl}/render-throw`);
    const html = await res.text();
    expect(res.status).toBe(500);
    expect(html).toContain("error page");
    const data = nextData(html);
    expect(data.page).toBe("/_error");
    expect(data.err).toEqual(PROD_ERR);
    expect(html).not.toContain("secret detail");
  });
});
