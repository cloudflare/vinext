/**
 * An app whose server code uses a native addon loaded through `bindings` (the
 * way `sqlite3` loads its binary) must build, prerender and serve on Node, as
 * it does in Next.js.
 *
 * Ported from Next.js: test/e2e/prerender-native-module.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/prerender-native-module.test.ts
 *
 * `bindings` finds the binary relative to the package that calls it, so it
 * only works when the addon runs from its installed location in node_modules
 * (Next.js externalizes Pages Router dependencies with webpack, and Turbopack
 * resolves `bindings` itself in both routers). The fixture's stand-in packages
 * live in `fixtures/prerender-native-module/node_modules`, shared by its
 * Pages Router and App Router apps; the "binary" is a JSON stub. As in the
 * Next.js fixture, `native-addon` requires `bindings` without declaring it:
 * only the app depends on it, so standalone output must still ship it.
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite-plus";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { emitStandaloneOutput } from "../packages/vinext/src/build/standalone.js";
import vinext from "../packages/vinext/src/index.js";
import { startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/prerender-native-module");

const expectedUsers = [
  { id: 1, first_name: "john", last_name: "deux" },
  { id: 2, first_name: "zeit", last_name: "geist" },
];

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") resolve(address.port);
        else reject(new Error("no port"));
      });
    });
  });
}

function readProps(html: string): unknown {
  const match = html.match(/<p id="props">([^<]*)<\/p>/);
  if (!match) throw new Error(`no #props in ${html.slice(0, 500)}`);
  return JSON.parse(match[1].replaceAll("&quot;", '"'));
}

describe.each([
  { router: "Pages Router", app: "pages-router" },
  { router: "App Router", app: "app-router" },
])("prerender native module ($router, Node)", ({ app }) => {
  const root = path.join(FIXTURE_DIR, app);
  const distDir = path.join(root, "dist");
  const prerenderedDir = path.join(distDir, "server", "prerendered-routes");
  let prerenderError: unknown;

  beforeAll(async () => {
    await fs.rm(distDir, { recursive: true, force: true });
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [vinext({ appDir: root })],
    });
    await builder.buildApp();
    // The prerender step `vinext build` runs after the Vite build.
    const { runPrerender } = await import("../packages/vinext/src/build/run-prerender.js");
    const cwd = process.cwd();
    // The blog page reads users.json from process.cwd(), as in Next.js.
    process.chdir(root);
    try {
      await runPrerender({ root, concurrency: 1 });
    } catch (error) {
      prerenderError = error;
    } finally {
      process.chdir(cwd);
    }
  }, 120_000);

  afterAll(async () => {
    await fs.rm(distDir, { recursive: true, force: true });
    await fs.rm(path.join(root, ".next"), { recursive: true, force: true });
    await fs.rm(path.join(root, "next-env.d.ts"), { force: true });
    // Vite's default dep-optimizer cache for the dev server test.
    await fs.rm(path.join(root, "node_modules"), { recursive: true, force: true });
  });

  it("serves the addon's data from the dev server", async () => {
    const { server, baseUrl } = await startFixtureServer(root);
    const cwd = process.cwd();
    process.chdir(root);
    try {
      const response = await fetch(`${baseUrl}/blog/first`);
      const html = await response.text();
      expect(response.status, html.slice(0, 2000)).toBe(200);
      expect(readProps(html)).toEqual({
        params: { slug: "first" },
        blog: true,
        contextAware: true,
        users: expectedUsers,
      });
    } finally {
      process.chdir(cwd);
      await server.close();
    }
  }, 60_000);

  it("prerenders without failing to locate the addon's binary", () => {
    expect(prerenderError).toBeUndefined();
  });

  it("should render index correctly", async () => {
    const html = await fs.readFile(path.join(prerenderedDir, "index.html"), "utf-8");
    expect(html).toContain('<p id="index">index page</p>');
    expect(readProps(html)).toEqual({ index: true });
  });

  it("serves the addon's data from standalone output run outside the project", async () => {
    // Start the standalone server from a directory outside the fixture, so
    // nothing resolves from the fixture's node_modules.
    emitStandaloneOutput({ root, outDir: distDir });
    const standaloneDir = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-native-addon-"));
    await fs.cp(path.join(distDir, "standalone"), standaloneDir, { recursive: true });
    await fs.copyFile(path.join(root, "users.json"), path.join(standaloneDir, "users.json"));
    const port = await getFreePort();
    const child = spawn(process.execPath, ["server.js"], {
      cwd: standaloneDir,
      env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));

    try {
      let response: Response | undefined;
      for (let attempt = 0; attempt < 300 && child.exitCode === null; attempt++) {
        try {
          response = await fetch(`http://127.0.0.1:${port}/blog/first`);
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      if (!response) throw new Error(`standalone server did not start:\n${output}`);
      const html = await response.text();
      expect(response.status, output).toBe(200);
      expect(readProps(html)).toEqual({
        params: { slug: "first" },
        blog: true,
        contextAware: true,
        users: expectedUsers,
      });
    } finally {
      child.kill();
      await exited;
      await fs.rm(standaloneDir, { recursive: true, force: true });
    }
  }, 60_000);

  it.each(["first", "second"])("should render /blog/%s correctly", async (slug) => {
    const html = await fs.readFile(path.join(prerenderedDir, "blog", `${slug}.html`), "utf-8");
    expect(html).toContain('<p id="blog">blog page</p>');
    expect(readProps(html)).toEqual({
      params: { slug },
      blog: true,
      contextAware: true,
      users: expectedUsers,
    });
  });
});
