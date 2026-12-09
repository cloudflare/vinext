/**
 * `@next/mdx`'s provider import source, `next-mdx-import-source-file`.
 *
 * With `TURBOPACK` set (as vinext loads next.config), `@next/mdx` aliases it
 * to `@vercel/turbopack-next/mdx-import-source`, a package only Turbopack
 * provides (packages/next-mdx/index.js). Turbopack resolves that to the first
 * of `./mdx-components`, `./src/mdx-components`, `@mdx-js/react` and
 * `@next/mdx/mdx-components.js` (next-core next_import_map.rs,
 * `insert_next_shared_aliases`). Before, vinext passed the alias to Vite, and
 * the build failed with "Could not load @vercel/turbopack-next/mdx-import-source"
 * (Next.js deploy suites app-dir/mdx-no-mdx-components, mdx-font-preload).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { loadNextConfig, resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import { createMdxImportSourcePlugin } from "../packages/vinext/src/plugins/mdx-import-source.js";

const tmpDirs: string[] = [];
const servers: ViteDevServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeProject(): string {
  // Under the OS temp dir, so no node_modules above it can answer a lookup.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-mdx-import-source-")));
  tmpDirs.push(dir);
  writeFile(dir, "package.json", "{}\n");
  return dir;
}

function writeFile(root: string, file: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

async function resolveImportSource(root: string, request: string): Promise<string | undefined> {
  const server = await createServer({
    root,
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, ws: false },
    // Resolve to the files themselves, not to pre-bundled optimizer copies.
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [createMdxImportSourcePlugin(() => root)],
  });
  servers.push(server);
  const resolved = await server.environments.client.pluginContainer.resolveId(
    request,
    path.join(root, "app", "page.mdx"),
  );
  return resolved?.id;
}

describe("next-mdx-import-source-file", () => {
  it("resolves to Turbopack's alternatives in order, for both request names", async () => {
    const root = makeProject();
    writeFile(
      root,
      "node_modules/@next/mdx/package.json",
      JSON.stringify({ name: "@next/mdx", main: "index.js" }),
    );
    writeFile(
      root,
      "node_modules/@next/mdx/mdx-components.js",
      "exports.useMDXComponents = () => ({})\n",
    );

    // No mdx-components file and no @mdx-js/react: @next/mdx's empty fallback.
    for (const request of [
      "next-mdx-import-source-file",
      "@vercel/turbopack-next/mdx-import-source",
    ]) {
      expect(await resolveImportSource(root, request)).toBe(
        path.join(root, "node_modules/@next/mdx/mdx-components.js"),
      );
    }

    writeFile(
      root,
      "node_modules/@mdx-js/react/package.json",
      JSON.stringify({ name: "@mdx-js/react", main: "index.js" }),
    );
    writeFile(
      root,
      "node_modules/@mdx-js/react/index.js",
      "exports.useMDXComponents = () => ({})\n",
    );
    expect(await resolveImportSource(root, "next-mdx-import-source-file")).toBe(
      path.join(root, "node_modules/@mdx-js/react/index.js"),
    );

    writeFile(root, "src/mdx-components.tsx", "export function useMDXComponents() { return {} }\n");
    expect(await resolveImportSource(root, "next-mdx-import-source-file")).toBe(
      path.join(root, "src/mdx-components.tsx"),
    );

    // Turbopack checks the project root before src/ (webpack's alias array is
    // the other way around).
    writeFile(root, "mdx-components.tsx", "export function useMDXComponents() { return {} }\n");
    expect(await resolveImportSource(root, "@vercel/turbopack-next/mdx-import-source")).toBe(
      path.join(root, "mdx-components.tsx"),
    );
  });

  it("keeps @next/mdx's Turbopack-only alias out of the resolved next.config aliases", async () => {
    const root = makeProject();
    writeFile(
      root,
      "next.config.mjs",
      `export default {
        turbopack: {
          resolveAlias: {
            "next-mdx-import-source-file": "@vercel/turbopack-next/mdx-import-source",
            "my-mdx-source": "@vercel/turbopack-next/mdx-import-source",
            "preact/compat": "react",
          },
        },
      };`,
    );

    const config = await resolveNextConfig(await loadNextConfig(root), root);

    expect(config.aliases).not.toHaveProperty("next-mdx-import-source-file");
    // Another key pointed at the Turbopack package aliases the import source.
    expect(config.aliases["my-mdx-source"]).toBe("next-mdx-import-source-file");
    expect(config.aliases["preact/compat"]).toBe("react");
  });
});
