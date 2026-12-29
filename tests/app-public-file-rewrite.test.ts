// Rewrites whose destination is a file in public/ serve that file, in dev, in
// `vinext start` and in `vite preview`.
//
// Ported from Next.js: test/e2e/custom-routes/custom-routes.test.ts
// ("should server static files through a rewrite", `/hello-world` →
// `/static/hello.txt`), which runs in both dev and start modes.
// https://github.com/vercel/next.js/blob/canary/test/e2e/custom-routes/custom-routes.test.ts
import fs from "node:fs/promises";
import type http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createBuilder, preview, type PreviewServer, type ViteDevServer } from "vite";
import vinext from "../packages/vinext/src/index.js";
import {
  buildAppFixture,
  createIsolatedFixture,
  startFixtureServer,
  removeIsolatedFixture,
} from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-public-file-rewrite");

async function readFile(res: Response) {
  return {
    status: res.status,
    body: await res.text(),
    contentType: res.headers.get("content-type"),
    authHeader: res.headers.get("x-auth-page"),
    contentRange: res.headers.get("content-range"),
  };
}

function definePublicFileRewriteTests(getBaseUrl: () => string) {
  it("serves the public file itself", async () => {
    const res = await fetch(`${getBaseUrl()}/auth/no-access.html`);
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toContain("static no-access page");
  });

  it("serves a public .html file through an afterFiles rewrite", async () => {
    expect(await readFile(await fetch(`${getBaseUrl()}/auth/no-access`))).toEqual({
      status: 200,
      body: expect.stringContaining("static no-access page"),
      contentType: expect.stringContaining("text/html"),
      authHeader: "1",
      contentRange: null,
    });
  });

  it("serves a public file through a fallback rewrite", async () => {
    expect(await readFile(await fetch(`${getBaseUrl()}/auth/notes`))).toEqual({
      status: 200,
      body: "auth notes\n",
      contentType: expect.stringContaining("text/plain"),
      authHeader: "1",
      // A configured Content-Range is sent with the whole file, as Next.js
      // copies routing headers onto the response before `send`.
      contentRange: "bytes 0-1/2",
    });
  });

  it("replaces a configured Content-Range with the file's own range", async () => {
    const res = await fetch(`${getBaseUrl()}/auth/notes`, { headers: { range: "bytes=0-3" } });
    expect(await readFile(res)).toEqual({
      status: 206,
      body: "auth",
      contentType: expect.stringContaining("text/plain"),
      authHeader: "1",
      contentRange: "bytes 0-3/11",
    });
  });

  it("serves a public file whose name needs escaping through a rewrite", async () => {
    // The rewrite's destination is /auth/C%23-notes.txt, for public/auth/C#-notes.txt.
    expect(await readFile(await fetch(`${getBaseUrl()}/auth/hash`))).toEqual({
      status: 200,
      body: "hash notes\n",
      contentType: expect.stringContaining("text/plain"),
      authHeader: "1",
      contentRange: null,
    });
  });

  it("serves the whole of a large public file through a rewrite", async () => {
    const expected = await fs.readFile(path.join(FIXTURE_DIR, "public/auth/large.txt"), "utf8");
    const res = await fetch(`${getBaseUrl()}/auth/large`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(expected);
  });

  it("ends a middleware rewrite to a public file with a no-body status without the body", async () => {
    // fetch() and node:http interpret a 205 themselves, so read the bytes
    // the server sends.
    const { hostname, port } = new URL(getBaseUrl());
    const raw = await new Promise<string>((resolve, reject) => {
      let data = "";
      const socket = net.connect(Number(port), hostname, () => {
        socket.write(
          `GET /auth/reset HTTP/1.1\r\nHost: ${hostname}:${port}\r\nConnection: close\r\n\r\n`,
        );
      });
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => (data += chunk));
      socket.on("end", () => resolve(data));
      socket.on("error", reject);
    });
    const separator = raw.indexOf("\r\n\r\n");
    const head = raw.slice(0, separator).split("\r\n");
    const framing = head
      .slice(1)
      .filter((line) => /^(content-length|transfer-encoding):/i.test(line))
      .map((line) => line.toLowerCase());
    const res = {
      status: Number(head[0].split(" ")[1]),
      framing,
      body: raw.slice(separator + 4),
    };
    expect(res).toEqual({ status: 205, framing: ["content-length: 0"], body: "" });
  });
}

// Middleware's request-header overrides apply to the file it rewrites to, as
// in the Workers asset fetch. `vinext start` doesn't apply them yet.
function defineRequestHeaderOverrideTests(getBaseUrl: () => string) {
  it("serves a public file with the request headers middleware set", async () => {
    // The middleware drops the Range header.
    const res = await fetch(`${getBaseUrl()}/auth/whole`, { headers: { range: "bytes=0-1" } });
    expect({ status: res.status, body: await res.text() }).toEqual({
      status: 200,
      body: "auth notes\n",
    });
  });
}

function defineMissingPublicFileTests(getBaseUrl: () => string) {
  it("answers a no-body status rewrite to a public file missing from the output with a 404", async () => {
    const res = await fetch(`${getBaseUrl()}/auth/gone`);
    expect(res.status).toBe(404);
    await res.arrayBuffer();
  });
}

describe("rewrite to a public file (dev)", () => {
  let server: ViteDevServer;
  let baseUrl: string;
  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appRouter: true }));
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });
  definePublicFileRewriteTests(() => baseUrl);
  defineRequestHeaderOverrideTests(() => baseUrl);
});

describe("rewrite to a public file (vinext start)", () => {
  let server: http.Server | undefined;
  let outDir: string;
  let baseUrl: string;
  beforeAll(async () => {
    outDir = path.dirname(path.dirname(await buildAppFixture(FIXTURE_DIR)));
    // The route set still lists the file the build output no longer has.
    await fs.rm(path.join(outDir, "client", "auth", "gone.txt"));
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir,
      noCompression: true,
    }));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  }, 120_000);
  afterAll(async () => {
    await new Promise((resolve) => server?.close(resolve));
    if (outDir) await fs.rm(outDir, { recursive: true, force: true });
  });
  definePublicFileRewriteTests(() => baseUrl);
  defineMissingPublicFileTests(() => baseUrl);
});

describe("rewrite to a public file (vite preview)", () => {
  let tmpDir: string;
  let server: PreviewServer | undefined;
  let baseUrl: string;
  beforeAll(async () => {
    // The build writes dist/ into its root, so build an isolated copy.
    tmpDir = await createIsolatedFixture(FIXTURE_DIR, "vinext-app-public-file-rewrite-");
    const builder = await createBuilder({
      root: tmpDir,
      configFile: false,
      plugins: [vinext({ appDir: tmpDir })],
      logLevel: "silent",
    });
    await builder.buildApp();
    // The route set still lists the file the build output no longer has.
    await fs.rm(path.join(tmpDir, "dist", "client", "auth", "gone.txt"));
    server = await preview({
      root: tmpDir,
      configFile: false,
      plugins: [vinext({ appDir: tmpDir })],
      logLevel: "silent",
      preview: { host: "127.0.0.1", port: 0 },
    });
    const addr = server.httpServer.address();
    baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  }, 120_000);
  afterAll(async () => {
    await server?.close();
    if (tmpDir) await removeIsolatedFixture(tmpDir);
  });
  definePublicFileRewriteTests(() => baseUrl);
  defineMissingPublicFileTests(() => baseUrl);
  defineRequestHeaderOverrideTests(() => baseUrl);
});
