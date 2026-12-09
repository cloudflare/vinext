/**
 * #848: with several physical React installs, vinext's own runtime modules
 * resolve `react` from vinext's package scope, which can be a different copy
 * than the app's. SSR must still render with the app's copy, or a client
 * component's hooks run against a renderer with no dispatcher ("Invalid hook
 * call").
 *
 * The fixture copies `react` and `react-dom` into the app's node_modules as
 * real directories (not links), so the app resolves them from a different
 * path than vinext does (this repository's pnpm store). Each copied CommonJS
 * file records itself on `globalThis` when it runs, so the page can show
 * which copy rendered it.
 */
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createBuilder, createServer } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";

const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");
const VINEXT_PACKAGE_JSON = path.resolve(import.meta.dirname, "../packages/vinext/package.json");
const COPIED_PACKAGES = new Set(["react", "react-dom"]);

async function createSplitReactFixture(): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "vinext-split-react-")));
  const nodeModules = path.join(root, "node_modules");
  await fs.mkdir(nodeModules);
  for (const entry of await fs.readdir(ROOT_NODE_MODULES)) {
    if (entry.startsWith(".")) continue;
    const source = await fs.realpath(path.join(ROOT_NODE_MODULES, entry));
    if (COPIED_PACKAGES.has(entry)) {
      await fs.cp(source, path.join(nodeModules, entry), { recursive: true, dereference: true });
      // pnpm keeps a package's own dependencies (react-dom's `scheduler`)
      // next to it in the store, not in the root node_modules.
      const manifest = JSON.parse(await fs.readFile(path.join(source, "package.json"), "utf8"));
      for (const dependency of Object.keys(manifest.dependencies ?? {})) {
        const target = path.join(nodeModules, dependency);
        await fs
          .symlink(await fs.realpath(path.join(source, "..", dependency)), target)
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "EEXIST") throw error;
          });
      }
    } else {
      await fs
        .symlink(source, path.join(nodeModules, entry))
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
    }
  }
  for (const packageName of COPIED_PACKAGES) {
    const cjsDir = path.join(nodeModules, packageName, "cjs");
    for (const file of await fs.readdir(cjsDir)) {
      if (!file.endsWith(".js")) continue;
      const marker = JSON.stringify(`${packageName}/cjs/${file}`);
      await fs.appendFile(
        path.join(cjsDir, file),
        `\n;(globalThis.__vinextFixtureReact ??= new Set()).add(${marker});\n`,
      );
    }
  }
  await fs.mkdir(path.join(root, "app"));
  await fs.writeFile(
    path.join(root, "app/layout.tsx"),
    `export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
  );
  await fs.writeFile(
    path.join(root, "app/page.tsx"),
    `import Counter from "./counter";

export default function Page() {
  return <Counter />;
}
`,
  );
  await fs.writeFile(
    path.join(root, "app/counter.tsx"),
    `"use client";
import { useRef } from "react";

export default function Counter() {
  const ref = useRef("hooks-ok");
  const copies = [...((globalThis as { __vinextFixtureReact?: Set<string> }).__vinextFixtureReact ?? [])];
  return (
    <>
      <p id="hook">{ref.current}</p>
      <p id="copies">{copies.sort().join(" ")}</p>
    </>
  );
}
`,
  );
  return root;
}

function expectAppReactRendered(html: string): void {
  expect(html).toContain('<p id="hook">hooks-ok</p>');
  const copies = html.match(/<p id="copies">([^<]*)<\/p>/)?.[1]?.split(" ") ?? [];
  // The hook ran against the app's React, and the renderer came from the
  // app's react-dom, which in turn loaded the app's React.
  expect(
    copies.some((file) => /^react\/cjs\/react\.(development|production)\.js$/.test(file)),
  ).toBe(true);
  expect(copies.some((file) => file.startsWith("react-dom/cjs/react-dom-server"))).toBe(true);
}

async function expectSplitTopology(root: string): Promise<void> {
  // The topology under test: vinext and the app resolve different copies.
  expect(createRequire(VINEXT_PACKAGE_JSON).resolve("react")).not.toBe(
    createRequire(path.join(root, "package.json")).resolve("react"),
  );
}

// One fixture per test: dev loads React's development build into Node's
// module cache, and a production server in the same process importing the
// same physical files would get that cached build back.
describe("App Router SSR with a split React install (#848)", () => {
  const roots: string[] = [];

  afterAll(async () => {
    await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  it("renders a client component's hooks with the app's React in dev", async () => {
    const root = await createSplitReactFixture();
    roots.push(root);
    await expectSplitTopology(root);
    const server = await createServer({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      server: { host: "127.0.0.1", port: 0 },
      logLevel: "silent",
    });
    try {
      await server.listen();
      const { port } = server.httpServer!.address() as { port: number };
      const response = await fetch(`http://127.0.0.1:${port}/`);
      expect(response.status).toBe(200);
      expectAppReactRendered(await response.text());
    } finally {
      await server.close();
    }
  }, 120_000);

  it("renders a client component's hooks with the app's React in a production build", async () => {
    const root = await createSplitReactFixture();
    roots.push(root);
    await expectSplitTopology(root);
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
    });
    await builder.buildApp();
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir: path.join(root, "dist"),
      noCompression: true,
      silent: true,
    });
    try {
      const { port } = server.address() as { port: number };
      const response = await fetch(`http://127.0.0.1:${port}/`);
      expect(response.status).toBe(200);
      expectAppReactRendered(await response.text());
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 300_000);
});
