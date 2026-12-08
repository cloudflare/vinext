/**
 * `vinext deploy` and `vinext init` find the project's Wrangler, falling back
 * to the one @cloudflare/vite-plugin brings. The plugin's `exports` allows only
 * `import`, so the old `require.resolve("@cloudflare/vite-plugin")` fallback
 * always threw. Wrangler is now resolved from the plugin's real directory.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveProjectWranglerPath } from "../packages/vinext/src/utils/project-wrangler.js";

function writePackage(dir: string, manifest: Record<string, unknown>, entry = "index.js"): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, entry), "module.exports = {};\n");
}

describe("resolveProjectWranglerPath", () => {
  let tmpDir: string;
  let root: string;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-project-wrangler-")));
    root = path.join(tmpDir, "app");
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "app" }));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("resolves the project's own Wrangler first", () => {
    writePackage(path.join(root, "node_modules", "wrangler"), {
      name: "wrangler",
      main: "index.js",
    });

    expect(resolveProjectWranglerPath(root)).toBe(
      path.join(root, "node_modules", "wrangler", "index.js"),
    );
  });

  // pnpm layout: the app links only the plugin; Wrangler, the plugin's peer,
  // sits next to the plugin's real directory in the store.
  it("falls back to the Wrangler an import-only Cloudflare plugin brings", () => {
    const storeModules = path.join(
      tmpDir,
      "store",
      "@cloudflare+vite-plugin@1.0.0",
      "node_modules",
    );
    const pluginDir = path.join(storeModules, "@cloudflare", "vite-plugin");
    writePackage(
      pluginDir,
      {
        name: "@cloudflare/vite-plugin",
        type: "module",
        exports: { ".": { import: "./index.js" } },
      },
      "index.js",
    );
    writePackage(path.join(storeModules, "wrangler"), { name: "wrangler", main: "index.js" });
    fs.mkdirSync(path.join(root, "node_modules", "@cloudflare"), { recursive: true });
    fs.symlinkSync(pluginDir, path.join(root, "node_modules", "@cloudflare", "vite-plugin"), "dir");

    expect(resolveProjectWranglerPath(root)).toBe(path.join(storeModules, "wrangler", "index.js"));
  });

  it("returns undefined when neither Wrangler nor the plugin is installed", () => {
    expect(resolveProjectWranglerPath(root)).toBeUndefined();
  });
});
