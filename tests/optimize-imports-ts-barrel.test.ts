/**
 * optimizePackageImports must analyze barrels written in TypeScript, as
 * workspace packages that export `.ts` source directly are. The barrel and the
 * files it reaches through `export *` are read from disk unstripped, so they
 * must be parsed as TypeScript, and their type-only exports, which TypeScript
 * erases, must not become rewrite targets.
 */
import { afterAll, describe, it, expect } from "vite-plus/test";
import fs from "node:fs/promises";
import path from "node:path";
import { createServer, type Plugin, type ViteDevServer } from "vite-plus";
import {
  buildBarrelExportMap,
  createOptimizeImportsPlugin,
} from "../packages/vinext/src/plugins/optimize-imports.js";
import { toSlash } from "pathslash";

const FIXTURE_ROOT = toSlash(
  path.resolve(import.meta.dirname, "fixtures/optimize-imports-node-cjs"),
);
const PACKAGE_SRC = path.posix.join(FIXTURE_ROOT, "node_modules/ts-barrel-shapes/src");

function unwrapHook(hook: any): ((...args: any[]) => any) | undefined {
  return typeof hook === "function" ? hook : hook?.handler;
}

// The plugin resolves the barrel entry with Vite's resolver, so the transform
// runs with one whose server environments use Vite's default conditions.
let resolverServer: ViteDevServer | undefined;
afterAll(async () => {
  await resolverServer?.close();
});

async function resolverContext(envName: string) {
  resolverServer ??= await createServer({
    root: FIXTURE_ROOT,
    configFile: false,
    logLevel: "silent",
    // No dependency scan: the fixture's real dev server owns its .vite cache.
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
    environments: Object.fromEntries(
      ["rsc", "ssr"].map((name) => [
        name,
        {
          optimizeDeps: { noDiscovery: true, include: [] },
          resolve: {
            noExternal: true,
            conditions: name === "rsc" ? ["react-server", "module", "node"] : ["module", "node"],
          },
        },
      ]),
    ),
  });
  const container = resolverServer.environments[envName].pluginContainer;
  return { environment: { name: envName }, resolve: container.resolveId.bind(container) };
}

async function transformImport(envName: string, code: string) {
  const plugin = createOptimizeImportsPlugin(
    () => ({ optimizePackageImports: ["ts-barrel-shapes"] }) as any,
  ) as Plugin;
  await unwrapHook((plugin as any).buildStart)?.call(plugin);

  const transform = unwrapHook(plugin.transform)!;
  const result = await transform.call(
    { ...plugin, ...(await resolverContext(envName)) },
    code,
    path.posix.join(FIXTURE_ROOT, "app/page.tsx"),
  );
  return result?.code ?? "<import left unchanged>";
}

describe("optimize-imports TypeScript barrel", () => {
  for (const envName of ["rsc", "ssr"]) {
    it(`rewrites imports from a barrel with \`export type\` and \`export *\` into .ts files (${envName})`, async () => {
      const code = await transformImport(
        envName,
        `import { area, perimeter } from "ts-barrel-shapes";\nexport { area, perimeter };`,
      );
      expect(code).toContain(
        `import { area } from ${JSON.stringify(path.posix.join(PACKAGE_SRC, "area"))}`,
      );
      expect(code).toContain(
        `import { perimeter } from ${JSON.stringify(path.posix.join(PACKAGE_SRC, "perimeter.ts"))}`,
      );
      expect(code).not.toContain(`from "ts-barrel-shapes"`);
    });

    it(`rewrites imports reached through a \`.js\` specifier of an \`export *\` into a .ts file (${envName})`, async () => {
      const code = await transformImport(
        envName,
        `import { area, scale } from "ts-barrel-shapes";\nexport { area, scale };`,
      );
      expect(code).toContain(
        `import { scale } from ${JSON.stringify(path.posix.join(PACKAGE_SRC, "scale.ts"))}`,
      );
      expect(code).not.toContain(`from "ts-barrel-shapes"`);
    });

    it(`rewrites imports of TypeScript enums (${envName})`, async () => {
      const code = await transformImport(
        envName,
        `import { Color, Direction, Size } from "ts-barrel-shapes";\nexport { Color, Direction, Size };`,
      );
      expect(code).toContain(
        `import { Color, Direction, Size } from ${JSON.stringify(path.posix.join(PACKAGE_SRC, "values.ts"))}`,
      );
      expect(code).not.toContain(`from "ts-barrel-shapes"`);
    });

    it(`keeps the barrel import of a namespace that a types-only namespace shadows in \`export *\` order (${envName})`, async () => {
      // `types.ts` comes first and declares a `Units` namespace holding only
      // types, which TypeScript erases; `values.ts` exports the runtime one.
      // Rewriting to `types.ts` would import a name that module doesn't export.
      const code = await transformImport(
        envName,
        `import { Color, Units } from "ts-barrel-shapes";\nexport { Color, Units };`,
      );
      expect(code).toBe("<import left unchanged>");
    });
  }

  it("maps only the barrel's runtime exports", async () => {
    const map = await buildBarrelExportMap(path.posix.join(PACKAGE_SRC, "index.ts"), (file) =>
      fs.readFile(file, "utf-8").catch(() => null),
    );
    const fromValues = (name: string) => ({
      source: path.posix.join(PACKAGE_SRC, "values.ts"),
      isNamespace: false,
      originalName: name,
    });
    // Types (`Shape`, `Unit`, `PerimeterOptions`) and the `declare enum`
    // (`Ambient`) have no runtime value. Enums, `const enum` included, do.
    // Namespaces (`Units`) are never mapped: a types-only one emits nothing.
    expect(map && Object.fromEntries(map)).toEqual({
      area: {
        source: path.posix.join(PACKAGE_SRC, "area"),
        isNamespace: false,
        originalName: "area",
      },
      perimeter: {
        source: path.posix.join(PACKAGE_SRC, "perimeter.ts"),
        isNamespace: false,
        originalName: "perimeter",
      },
      Color: fromValues("Color"),
      Direction: fromValues("Direction"),
      Size: fromValues("Size"),
      scale: {
        source: path.posix.join(PACKAGE_SRC, "scale.ts"),
        isNamespace: false,
        originalName: "scale",
      },
    });
  });
});
