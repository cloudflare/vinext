/**
 * A `"use client"` page that dynamically imports a browser-only package export
 * behind `typeof window !== "undefined"`.
 *
 * Ported from Next.js: test/e2e/app-dir/typeof-window/typeof-window.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/typeof-window/typeof-window.test.ts
 *
 * `my-differentiated-files/browser` is exported only under the `browser`
 * condition (`node: null`). The server environments transform the page too,
 * before `typeof window` folds the branch away, and
 * `vinext:cjs-default-import-interop` (846f5d107) resolved every literal
 * `import()` there. Under the server conditions the resolve threw "./browser"
 * is not exported, and the build failed. Next.js drops the dead branch before
 * resolving, so the page builds and renders.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";

const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");

/** A project whose node_modules is the workspace's plus its own packages. */
function createProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-typeof-window-"));
  const nodeModules = path.join(root, "node_modules");
  fs.mkdirSync(nodeModules);
  for (const entry of fs.readdirSync(ROOT_NODE_MODULES)) {
    if (entry.startsWith(".")) continue;
    if (entry.startsWith("@")) {
      fs.mkdirSync(path.join(nodeModules, entry));
      for (const scoped of fs.readdirSync(path.join(ROOT_NODE_MODULES, entry))) {
        fs.symlinkSync(
          path.join(ROOT_NODE_MODULES, entry, scoped),
          path.join(nodeModules, entry, scoped),
        );
      }
    } else {
      fs.symlinkSync(path.join(ROOT_NODE_MODULES, entry), path.join(nodeModules, entry));
    }
  }
  for (const [file, code] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), code);
  }
  return root;
}

// The Next.js fixture, with its package unpacked.
const FILES: Record<string, string> = {
  "node_modules/my-differentiated-files/package.json": JSON.stringify({
    name: "my-differentiated-files",
    type: "module",
    exports: {
      "./browser": { browser: "./my-file-browser.js", node: null },
      "./server": { browser: null, node: "./my-file-server.js" },
    },
  }),
  "node_modules/my-differentiated-files/my-file-browser.js": "export default 'BROWSER'\n",
  "node_modules/my-differentiated-files/my-file-server.js": "export default 'SERVER'\n",
  "package.json": JSON.stringify({ name: "typeof-window-app", private: true }),
  "app/layout.js": `export default function Root({ children }) {
  return <html><body>{children}</body></html>;
}`,
  "app/page.js": `'use client'
if (typeof window !== 'undefined') {
  import('my-differentiated-files/browser').then((mod) => {
    console.log({ TEST: mod.default })
  })
}

export default function Page() {
  return <h1>Page loaded</h1>
}`,
};

describe("typeof-window", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  it("builds and renders a page whose typeof window branch imports a browser-only export", async () => {
    const root = createProject(FILES);
    roots.push(root);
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
      expect(await response.text()).toContain("<h1>Page loaded</h1>");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 300_000);
});
