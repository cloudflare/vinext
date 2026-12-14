/**
 * Verifies that ESM dependencies containing esbuild-style CommonJS wrappers
 * can execute Node built-in requires inside Vinext's RSC module runner.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { ViteDevServer } from "vite-plus";
import { startFixtureServer } from "./helpers.js";

describe("require condition resolution (RSC runtime)", () => {
  let root: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-rsc-require-probe-"));

    const workspaceNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const nodeModules = path.join(root, "node_modules");
    await fsp.mkdir(nodeModules);

    for (const entry of await fsp.readdir(workspaceNodeModules)) {
      if (entry === ".vite" || entry === ".cache" || entry === "clerk-rsc-require-probe") {
        continue;
      }
      await fsp.symlink(
        path.join(workspaceNodeModules, entry),
        path.join(nodeModules, entry),
        "junction",
      );
    }

    const dependency = path.join(nodeModules, "clerk-rsc-require-probe");
    const runtimeNode = path.join(dependency, "runtime", "node");
    await fsp.mkdir(runtimeNode, { recursive: true });

    await fsp.writeFile(
      path.join(dependency, "package.json"),
      JSON.stringify({
        name: "clerk-rsc-require-probe",
        version: "1.0.0",
        type: "module",
        exports: { ".": "./runtime/node/safe-node-apis.js" },
      }),
    );

    await fsp.writeFile(
      path.join(dependency, "chunk-BUSYA2B4.js"),
      `var __getOwnPropNames = Object.getOwnPropertyNames;
var __commonJS = (cb, mod) => function __require() {
  return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
};
export { __commonJS };
`,
    );

    await fsp.writeFile(
      path.join(runtimeNode, "safe-node-apis.js"),
      `import { __commonJS } from "../../chunk-BUSYA2B4.js";
var require_safe_node_apis = __commonJS({
  "src/runtime/node/safe-node-apis.js"(exports, module) {
    const { existsSync, writeFileSync, readFileSync, appendFileSync, mkdirSync, rmSync } = require("node:fs");
    const path = require("node:path");
    const fs = { existsSync, writeFileSync, readFileSync, appendFileSync, mkdirSync, rmSync };
    const cwd = () => process.cwd();
    module.exports = { fs, path, cwd };
  }
});
export default require_safe_node_apis();
`,
    );

    // A real conditional-exports package distinguishes import from require.
    const conditionalPackage = path.join(nodeModules, "conditional-export-probe");
    await fsp.mkdir(conditionalPackage);
    await fsp.writeFile(
      path.join(conditionalPackage, "package.json"),
      JSON.stringify({
        name: "conditional-export-probe",
        version: "1.0.0",
        type: "module",
        exports: {
          ".": {
            import: "./import.mjs",
            require: "./require.cjs",
          },
        },
      }),
    );
    await fsp.writeFile(
      path.join(conditionalPackage, "import.mjs"),
      'export default "import-branch";',
    );
    await fsp.writeFile(
      path.join(conditionalPackage, "require.cjs"),
      'module.exports = "require-branch";',
    );

    const wrapperPackage = path.join(nodeModules, "conditional-esm-wrapper");
    await fsp.mkdir(wrapperPackage);
    await fsp.writeFile(
      path.join(wrapperPackage, "package.json"),
      JSON.stringify({
        name: "conditional-esm-wrapper",
        version: "1.0.0",
        type: "module",
        exports: { ".": "./index.js" },
      }),
    );
    await fsp.writeFile(
      path.join(wrapperPackage, "index.js"),
      'const selected = require("conditional-export-probe");\nexport default selected;',
    );

    const clerkDist = process.env.CLERK_NEXTJS_DIST;
    if (clerkDist) {
      await fsp.copyFile(
        path.join(clerkDist, "chunk-BUSYA2B4.js"),
        path.join(dependency, "chunk-BUSYA2B4.js"),
      );
      await fsp.copyFile(
        path.join(clerkDist, "runtime", "node", "safe-node-apis.js"),
        path.join(runtimeNode, "safe-node-apis.js"),
      );
    }

    await fsp.mkdir(path.join(root, "app"));
    await fsp.writeFile(
      path.join(root, "app", "layout.tsx"),
      `export default function Layout({ children }) {
  return <html><body>{children}</body></html>;
}`,
    );
    await fsp.writeFile(
      path.join(root, "app", "page.tsx"),
      `import safeNodeApis from "clerk-rsc-require-probe";
import selectedBranch from "conditional-esm-wrapper";

export default function Page() {
  const fsAvailable = typeof safeNodeApis.fs.existsSync === "function";
  const pathAvailable = typeof safeNodeApis.path.basename === "function";
  const cwdExists = safeNodeApis.fs.existsSync(process.cwd());

  return <main>
    <p id="fs-available">{String(fsAvailable)}</p>
    <p id="path-available">{String(pathAvailable)}</p>
    <p id="cwd-exists">{String(cwdExists)}</p>
    <p id="conditional-branch">{selectedBranch}</p>
  </main>;
}`,
    );

    ({ server, baseUrl } = await startFixtureServer(root, { appRouter: true }));
  }, 60_000);

  afterAll(async () => {
    try {
      (server?.httpServer as { closeAllConnections?: () => void })?.closeAllConnections?.();
      await server?.close();
    } finally {
      if (root) fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("executes Node built-in requires from an ESM CommonJS wrapper in RSC", async () => {
    const response = await fetch(baseUrl);
    const html = await response.text();

    expect(response.status, html).toBe(200);
    expect(html).toContain('<p id="fs-available">true</p>');
    expect(html).toContain('<p id="path-available">true</p>');
    expect(html).toContain('<p id="cwd-exists">true</p>');
    expect(html).toContain('<p id="conditional-branch">require-branch</p>');
    expect(html).not.toContain('<p id="conditional-branch">import-branch</p>');
  }, 30_000);
});
