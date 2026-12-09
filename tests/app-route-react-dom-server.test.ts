import fs from "node:fs";
import path from "node:path";
import { createBuilder, createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { closeProdServer } from "./helpers.js";

// #882, #1237, #1246: a route handler renders with react-dom/server.edge (as
// @react-email/render does) and calls a "use server" function. Next.js keeps
// route handlers in its React Server layer and aliases the explicit
// react-dom/server entries to Fizz there (build/create-compiler-aliases.ts);
// its streaming APIs work and renderToString throws
// (build/webpack/alias/react-dom-server.js).
const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-route-react-dom-server");
const nodeModulesLink = path.join(FIXTURE_DIR, "node_modules");

function linkNodeModules() {
  fs.rmSync(nodeModulesLink, { recursive: true, force: true });
  fs.symlinkSync(path.resolve(import.meta.dirname, "../node_modules"), nodeModulesLink);
}

function describeRouteHandlerRendering(getBaseUrl: () => string) {
  it("renders an email with react-dom/server.edge in a route handler", async () => {
    const res = await fetch(`${getBaseUrl()}/api/email`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<h1>Welcome, <!-- -->Ada</h1>");
  });

  it("calls a 'use server' function and renders in the same route handler", async () => {
    const res = await fetch(`${getBaseUrl()}/api/welcome`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { account: string; html: string };
    expect(body.account).toBe("account:Grace");
    expect(body.html).toContain("<h1>Welcome, <!-- -->Grace</h1>");
  });

  it("throws for renderToString, as Next.js does in its server layer", async () => {
    const res = await fetch(`${getBaseUrl()}/api/legacy`);
    expect(res.status).toBe(500);
    expect(await res.text()).toContain(
      "renderToString is not available in React Server Components",
    );
  });
}

describe("react-dom/server in App Router route handlers (production)", () => {
  const outDir = path.join(FIXTURE_DIR, "dist");
  let server: import("node:http").Server | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    linkNodeModules();
    fs.rmSync(outDir, { recursive: true, force: true });
    const builder = await createBuilder({
      root: FIXTURE_DIR,
      configFile: false,
      plugins: [vinext({ appDir: FIXTURE_DIR })],
      logLevel: "silent",
    });
    await builder.buildApp();
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({ port: 0, host: "127.0.0.1", outDir }));
    const addr = server!.address();
    baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  }, 120000);

  afterAll(async () => {
    await closeProdServer(server);
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(nodeModulesLink, { recursive: true, force: true });
  });

  describeRouteHandlerRendering(() => baseUrl);
});

describe("react-dom/server in App Router route handlers (dev)", () => {
  let devServer: ViteDevServer | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    linkNodeModules();
    devServer = await createServer({
      root: FIXTURE_DIR,
      configFile: false,
      plugins: [vinext({ appDir: FIXTURE_DIR })],
      logLevel: "silent",
      server: { port: 0, host: "127.0.0.1" },
    });
    await devServer.listen();
    const addr = devServer.httpServer!.address();
    baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    // The first request to a fresh dev server compiles the RSC entry and the
    // route handlers' react-dom/server graph, which can outlast a test's 5 s
    // budget. Call the handlers once here so the tests measure the rendering,
    // not the cold compile.
    for (const pathname of ["/api/email", "/api/welcome"]) {
      await (await fetch(`${baseUrl}${pathname}`)).arrayBuffer();
    }
  }, 120000);

  afterAll(async () => {
    await devServer?.close();
    fs.rmSync(nodeModulesLink, { recursive: true, force: true });
  });

  describeRouteHandlerRendering(() => baseUrl);
});
