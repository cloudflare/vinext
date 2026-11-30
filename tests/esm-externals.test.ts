/**
 * Ported from Next.js: test/e2e/esm-externals/esm-externals.test.ts
 * https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/esm-externals/esm-externals.test.ts
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { createBuilder, createServer } from "vite";
import vinext from "../packages/vinext/src/index.js";
import { createPagesNodeExternalsPlugin } from "../packages/vinext/src/plugins/pages-node-externals.js";
import { startProdServer } from "../packages/vinext/src/server/prod-server.js";

const FIXTURE_ROOT = path.resolve(import.meta.dirname, "fixtures/esm-externals");
const CLI_PATH = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === "string") throw new Error("Missing port");
  return address.port;
}

/**
 * Run `vinext start` in plain Node. Vitest's module runner applies its own
 * default-export interop to externals, so only a separate process loads them
 * the way a deployed server does.
 */
async function withNodeProdServer(
  root: string,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const port = await freePort();
  const env = { ...process.env };
  Reflect.deleteProperty(env, "VITEST");
  Reflect.deleteProperty(env, "NODE_ENV");
  const child = spawn(
    process.execPath,
    [CLI_PATH, "start", "--port", String(port), "--hostname", "127.0.0.1"],
    { cwd: root, env, stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 15_000;
    while (true) {
      if (child.exitCode !== null) throw new Error(`vinext start exited: ${stderr}`);
      try {
        await fetch(`${baseUrl}/static`);
        break;
      } catch {
        if (Date.now() > deadline) throw new Error(`vinext start did not listen: ${stderr}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    await run(baseUrl);
  } finally {
    child.kill();
  }
}

async function renderParagraph(url: string): Promise<string> {
  const response = await fetch(url);
  expect(response.status).toBe(200);
  const html = (await response.text()).replaceAll("<!-- -->", "");
  const paragraph = /<p>(.*?)<\/p>/.exec(html)?.[1];
  expect(paragraph).toBeDefined();
  return paragraph!;
}

describe("ESM externals", () => {
  it("only applies Pages externalization to eligible server environments", () => {
    let pagesDir: string | null = "/project/pages";
    let enabled = true;
    const plugin = createPagesNodeExternalsPlugin({
      getRoot: () => "/project",
      getPagesDir: () => pagesDir,
      getAliases: () => ({}),
      getTsconfigAliases: () => ({}),
      getTsconfigExactAliases: () => ({}),
      getBundledPackages: () => new Set(),
      isEnabled: () => enabled,
    });
    const applyToEnvironment = plugin.applyToEnvironment!;
    const environment = (name: string, consumer: "client" | "server") =>
      ({ name, config: { consumer } }) as Parameters<typeof applyToEnvironment>[0];

    expect(applyToEnvironment(environment("rsc", "server"))).toBe(true);
    expect(applyToEnvironment(environment("ssr", "server"))).toBe(true);
    expect(applyToEnvironment(environment("client", "server"))).toBe(false);
    expect(applyToEnvironment(environment("custom-client", "client"))).toBe(false);

    pagesDir = null;
    expect(applyToEnvironment(environment("rsc", "server"))).toBe(false);

    pagesDir = "/project/pages";
    enabled = false;
    expect(applyToEnvironment(environment("rsc", "server"))).toBe(false);
  });

  it("skips canonical ownership work in App-only builds", async () => {
    const realpathSpy = vi.spyOn(fs.realpathSync, "native");
    const resolve = vi.fn();
    const plugin = createPagesNodeExternalsPlugin({
      getRoot: () => "/project",
      getPagesDir: () => null,
      getAliases: () => ({}),
      getTsconfigAliases: () => ({}),
      getTsconfigExactAliases: () => ({}),
      getBundledPackages: () => new Set(),
      isEnabled: () => true,
    });
    const context = { environment: { name: "rsc" }, resolve } as any;

    try {
      const transform = plugin.transform as { handler: (code: string, id: string) => unknown };
      const resolveId = plugin.resolveId as {
        handler: (id: string, importer: string) => unknown;
      };
      await transform.handler.call(context, 'import value from "some-package";', "/app/page.js");
      await resolveId.handler.call(context, "some-package", "/app/page.js");

      expect(realpathSpy).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      realpathSpy.mockRestore();
    }
  });

  it("keeps native ESM dependencies inside Vite's dev module runner", async () => {
    const root = FIXTURE_ROOT;
    const server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [vinext({ appDir: root })],
      server: { port: 0 },
    });

    try {
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("Missing dev server address");
      const response = await fetch(`http://localhost:${address.port}/static`);
      expect(response.status).toBe(200);
      expect((await response.text()).replaceAll("<!-- -->", "")).toContain(
        "Hello World+World+World+World+World+World",
      );
      // A CommonJS serverExternalPackage compiled with `__esModule` default-imports
      // its `exports.default`, as webpack's commonjs externals do in Next.js.
      expect(await renderParagraph(`http://localhost:${address.port}/cjs-interop`)).toBe(
        "Pages DEFAULT+NAMED",
      );
      expect(await renderParagraph(`http://localhost:${address.port}/cjs-interop-app`)).toBe(
        "App DEFAULT+NAMED",
      );
    } finally {
      await server.close();
    }
  }, 60_000);

  it("builds and renders the mixed App and Pages Router fixture with import conditions", async () => {
    const root = FIXTURE_ROOT;
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [vinext({ appDir: root })],
    });
    await builder.buildApp();

    const result = await startProdServer({
      host: "127.0.0.1",
      port: 0,
      outDir: path.join(root, "dist"),
    });
    const server = "server" in result ? result.server : result;
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing server address");
      for (const route of ["static", "ssr", "ssg"]) {
        expect(await renderParagraph(`http://127.0.0.1:${address.port}/${route}`)).toBe(
          "Hello World+World+World+World+World+World",
        );
      }
      expect(await renderParagraph(`http://127.0.0.1:${address.port}/aliased`)).toBe(
        "Aliased World+World+World",
      );
      for (const route of ["server", "client"]) {
        expect(await renderParagraph(`http://127.0.0.1:${address.port}/${route}`)).toBe(
          "Hello World+World+World",
        );
      }
      expect(await renderParagraph(`http://127.0.0.1:${address.port}/app-shared`)).toBe("App:RSC");
      expect(await renderParagraph(`http://127.0.0.1:${address.port}/pages-shared`)).toBe(
        "Pages:DEFAULT",
      );
      expect(await renderParagraph(`http://127.0.0.1:${address.port}/dynamic`)).toBe(
        "Dynamic:LITERAL+DYNAMIC",
      );
      expect(await renderParagraph(`http://127.0.0.1:${address.port}/bundled-packages`)).toBe(
        "DEFAULT_TRANSPILED+OPTIMIZED+EXPLICIT",
      );
      expect(await renderParagraph(`http://127.0.0.1:${address.port}/mdx-ownership`)).toBe(
        "MDX:MDX_EXTERNAL",
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }

    // A CommonJS serverExternalPackage compiled with `__esModule` default-imports
    // its `exports.default`, as webpack's commonjs externals do in Next.js.
    await withNodeProdServer(root, async (baseUrl) => {
      expect(await renderParagraph(`${baseUrl}/cjs-interop`)).toBe("Pages DEFAULT+NAMED");
      expect(await renderParagraph(`${baseUrl}/cjs-interop-app`)).toBe("App DEFAULT+NAMED");
    });

    const clientCode = fs
      .readdirSync(path.join(root, "dist", "client", "_next", "static", "chunks"))
      .filter((file) => file.endsWith(".js"))
      .map((file) =>
        fs.readFileSync(
          path.join(root, "dist", "client", "_next", "static", "chunks", file),
          "utf8",
        ),
      )
      .join("\n");
    expect(clientCode).not.toContain("process.browser");
    expect(clientCode).not.toContain("Browser only");

    const externals = JSON.parse(
      fs.readFileSync(path.join(root, "dist", "server", "vinext-externals.json"), "utf8"),
    ) as string[];
    expect(externals).toEqual(
      expect.arrayContaining([
        "esm-package1",
        "esm-package2",
        "app-esm-package1",
        "app-esm-package2",
        "app-cjs-esm-package",
        "cjs-interop-package",
      ]),
    );
    expect(externals).not.toContain("invalid-esm-package");
    expect(externals).toContain("dynamic-esm-package");
    expect(externals).toContain("literal-dynamic-esm-package");
    expect(externals).toContain("mdx-esm-package");
    expect(externals).not.toContain("geist");
    expect(externals).not.toContain("optimized-esm-package");
    expect(externals).not.toContain("explicit-esm-package");
  }, 60_000);
});
