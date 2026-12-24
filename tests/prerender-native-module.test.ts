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
 * only the app depends on it, so standalone output must still ship it. The
 * Pages Router app also has its own `bindings`, which its root resolves but
 * `native-addon` doesn't: standalone output must ship the one Node loads for
 * the addon.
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

function readBuildId(html: string): string {
  const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]*)<\/script>/);
  if (!match) throw new Error(`no __NEXT_DATA__ in ${html.slice(0, 500)}`);
  return JSON.parse(match[1]).buildId;
}

function blogProps(slug: string) {
  return { params: { slug }, blog: true, contextAware: true, users: expectedUsers };
}

describe.each([
  { router: "Pages Router", app: "pages-router", fallbackShell: true },
  { router: "App Router", app: "app-router", fallbackShell: false },
])("prerender native module ($router, Node)", ({ app, fallbackShell }) => {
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
  });

  it("prerenders without failing to locate the addon's binary", () => {
    expect(prerenderError).toBeUndefined();
  });

  it("should render index correctly", async () => {
    const html = await fs.readFile(path.join(prerenderedDir, "index.html"), "utf-8");
    expect(html).toContain('<p id="index">index page</p>');
    expect(readProps(html)).toEqual({ index: true });
  });

  it("should prerender /blog/first correctly", async () => {
    const html = await fs.readFile(path.join(prerenderedDir, "blog", "first.html"), "utf-8");
    expect(html).toContain('<p id="blog">blog page</p>');
    expect(readProps(html)).toEqual(blogProps("first"));
  });

  // Standalone output run from a directory outside the fixture, so nothing
  // resolves from the fixture's node_modules.
  describe("standalone server", () => {
    let standaloneDir = "";
    let baseUrl = "";
    let child: ReturnType<typeof spawn> | undefined;
    let exited: Promise<void> = Promise.resolve();
    let output = "";

    beforeAll(async () => {
      emitStandaloneOutput({ root, outDir: distDir });
      standaloneDir = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-native-addon-"));
      await fs.cp(path.join(distDir, "standalone"), standaloneDir, { recursive: true });
      await fs.copyFile(path.join(root, "users.json"), path.join(standaloneDir, "users.json"));
      const port = await getFreePort();
      baseUrl = `http://127.0.0.1:${port}`;
      const server = spawn(process.execPath, ["server.js"], {
        cwd: standaloneDir,
        env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child = server;
      server.stdout.on("data", (chunk) => (output += chunk));
      server.stderr.on("data", (chunk) => (output += chunk));
      exited = new Promise<void>((resolve) => server.once("exit", () => resolve()));
      for (let attempt = 0; attempt < 300 && server.exitCode === null; attempt++) {
        try {
          await fetch(`${baseUrl}/`);
          return;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      throw new Error(`standalone server did not start:\n${output}`);
    }, 60_000);

    afterAll(async () => {
      child?.kill();
      await exited;
      if (standaloneDir) await fs.rm(standaloneDir, { recursive: true, force: true });
    });

    it("ships the bindings native-addon resolves", async () => {
      const pkg = JSON.parse(
        await fs.readFile(
          path.join(standaloneDir, "node_modules", "bindings", "package.json"),
          "utf-8",
        ),
      );
      expect(pkg.version).toBe("1.0.0");
    });

    it("should render /blog/first correctly", async () => {
      const response = await fetch(`${baseUrl}/blog/first`);
      const html = await response.text();
      expect(response.status, output).toBe(200);
      expect(html).toContain('<p id="blog">blog page</p>');
      expect(readProps(html)).toEqual(blogProps("first"));
    });

    // /blog/second isn't prerendered, so the addon runs in the server on
    // request.
    it("should render /blog/second correctly", async () => {
      const response = await fetch(`${baseUrl}/blog/second`);
      const html = await response.text();
      expect(response.status, output).toBe(200);
      if (!fallbackShell) {
        expect(html).toContain('<p id="blog">blog page</p>');
        expect(readProps(html)).toEqual(blogProps("second"));
        return;
      }
      // `fallback: true`: the document is the loading shell, and the browser
      // then fetches the page's props, which runs getStaticProps.
      expect(html).toContain("Loading...");
      const buildId = readBuildId(html);
      const data = await fetch(`${baseUrl}/_next/data/${buildId}/blog/second.json`);
      expect(data.status, output).toBe(200);
      expect(await data.json()).toEqual({ pageProps: blogProps("second") });
      // Once generated, the page itself is served with the props.
      const generated = await fetch(`${baseUrl}/blog/second`);
      const generatedHtml = await generated.text();
      expect(generated.status, output).toBe(200);
      expect(generatedHtml).toContain('<p id="blog">blog page</p>');
      expect(readProps(generatedHtml)).toEqual(blogProps("second"));
    });
  });
});
