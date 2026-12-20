// The production server should not re-run dynamic import() for framework
// modules on every request. Node caches the module, but each import() still
// pays ESM resolution, and with ESM loader hooks registered (Sentry,
// OpenTelemetry via module.register()) every resolution is a synchronous
// round trip to the hooks thread.
// Reported in cloudflare/vinext#2662.
//
// `vinext start` runs in a child process under plain Node, so the built
// server's import() calls are Node's own (inside vitest they would go through
// vitest's module runner instead). A preload counts them through Node's
// "module.import" tracing channel.

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";

const FIXTURE_SOURCE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-prod-import-reuse");
const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");
const CLI_PATH = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");
// Each route with its expected status and a piece of its body, so the measured
// requests are known to reach the render or handler they are meant to.
const ROUTES: { path: string; status: number; body: string }[] = [
  { path: "/", status: 200, body: '<h1 id="home">Home</h1>' },
  { path: "/dynamic", status: 200, body: '<h1 id="dynamic">Dynamic ' },
  { path: "/api/hello", status: 200, body: '{"hello":"world"}' },
  { path: "/missing", status: 404, body: "This page could not be found" },
];

function createFixture(): string {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-prod-import-reuse-"));
  fs.cpSync(FIXTURE_SOURCE_DIR, fixtureDir, { recursive: true });
  fs.symlinkSync(ROOT_NODE_MODULES, path.join(fixtureDir, "node_modules"), "junction");
  return fixtureDir;
}

async function findFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === "string") throw new Error("server has no TCP address");
  return address.port;
}

type CounterReply = { type: "reset" } | { type: "report"; counts: [string, number][] };

describe("production server dynamic imports", () => {
  let baseUrl = "";
  let fixtureDir = "";
  let child: ChildProcess | undefined;

  function ask(message: "reset" | "report"): Promise<CounterReply> {
    return new Promise((resolve) => {
      child!.once("message", (reply) => resolve(reply as CounterReply));
      child!.send(message);
    });
  }

  beforeAll(async () => {
    fixtureDir = createFixture();
    const builder = await createBuilder({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      logLevel: "silent",
    });
    await builder.buildApp();

    const port = await findFreePort();
    child = spawn(
      process.execPath,
      [
        "--import",
        path.join(fixtureDir, "import-counter.mjs"),
        CLI_PATH,
        "start",
        "--port",
        String(port),
        "--hostname",
        "127.0.0.1",
      ],
      {
        cwd: fixtureDir,
        env: { ...process.env, NODE_ENV: "production" },
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      },
    );
    baseUrl = `http://127.0.0.1:${port}`;

    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`vinext start exited with ${child.exitCode}`);
      try {
        await (await fetch(baseUrl)).arrayBuffer();
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw new Error("vinext start did not answer in time");
  }, 180_000);

  afterAll(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  async function hitAllRoutes(): Promise<void> {
    for (const route of ROUTES) {
      const response = await fetch(new URL(route.path, baseUrl));
      const body = await response.text();
      expect(response.status, route.path).toBe(route.status);
      expect(body, route.path).toContain(route.body);
    }
    // A Pages API body in a non-UTF-8 charset is decoded with iconv-lite.
    const latin1 = await fetch(new URL("/api/echo", baseUrl), {
      body: new Uint8Array([0x63, 0x61, 0x66, 0xe9]),
      headers: { "content-type": "text/plain; charset=latin1" },
      method: "POST",
    });
    expect(await latin1.json()).toEqual({ body: "café" });
  }

  it("does not call import() again for warmed-up requests", async () => {
    // Warm up: the first requests may legitimately load modules.
    for (let i = 0; i < 3; i++) await hitAllRoutes();

    // The counter must see the lazy loads of the first requests, or the zero
    // below would prove nothing: the RSC entry loads the SSR entry on its
    // first HTML render.
    const warmUp = await ask("report");
    if (warmUp.type !== "report") throw new Error("unexpected reply");
    const warmUpImports = warmUp.counts.map(([entry]) => entry);
    expect(
      warmUpImports.some((entry) => /ssr\/index\.js/.test(entry)),
      `the counter saw no SSR entry import during warm-up:\n${warmUpImports.join("\n")}`,
    ).toBe(true);

    await ask("reset");
    const iterations = 10;
    for (let i = 0; i < iterations; i++) await hitAllRoutes();
    const reply = await ask("report");
    if (reply.type !== "report") throw new Error("unexpected reply");

    const total = reply.counts.reduce((sum, [, count]) => sum + count, 0);
    const summary = reply.counts
      .sort((a, b) => b[1] - a[1])
      .map(([entry, count]) => `${count}x ${entry}`)
      .join("\n");
    const requests = iterations * (ROUTES.length + 1);
    expect(total, `${total} import() calls over ${requests} warmed-up requests:\n${summary}`).toBe(
      0,
    );
  }, 60_000);
});
