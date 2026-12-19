/**
 * optimizePackageImports must analyze barrels written in TypeScript, as
 * workspace packages that export `.ts` source directly are. The barrel and the
 * files it reaches through `export *` are read from disk unstripped, so they
 * must be parsed as TypeScript, and their type-only exports, which TypeScript
 * erases, must not become rewrite targets. In dev, editing those files must
 * rebuild the barrel's export map and re-run the transforms it rewrote.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "vite-plus";
import {
  buildBarrelExportMap,
  createOptimizeImportsPlugin,
} from "../packages/vinext/src/plugins/optimize-imports.js";
import { toSlash } from "pathslash";

const FIXTURE_ROOT = toSlash(
  path.resolve(import.meta.dirname, "fixtures/optimize-imports-node-cjs"),
);
// A workspace package, outside any node_modules directory. The app links it
// into its node_modules, as a package manager links a workspace package.
const PACKAGE_DIR = path.posix.join(FIXTURE_ROOT, "packages/ts-barrel-shapes");
const PACKAGE_SRC = path.posix.join(PACKAGE_DIR, "src");

let appRoot: string;

beforeAll(async () => {
  appRoot = toSlash(
    await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "vinext-ts-barrel-"))),
  );
  await fs.mkdir(path.join(appRoot, "node_modules"));
  await fs.symlink(PACKAGE_DIR, path.join(appRoot, "node_modules/ts-barrel-shapes"), "junction");
  // A second optimized barrel, for barrels that share a sub-package source.
  await fs.symlink(
    path.join(FIXTURE_ROOT, "node_modules/node-cjs-icons"),
    path.join(appRoot, "node_modules/node-cjs-icons"),
    "junction",
  );
});

afterAll(async () => {
  if (appRoot) await fs.rm(appRoot, { recursive: true, force: true });
});

function unwrapHook(hook: any): ((...args: any[]) => any) | undefined {
  return typeof hook === "function" ? hook : hook?.handler;
}

function createPlugin(root: () => string = () => appRoot) {
  const plugin = createOptimizeImportsPlugin(
    () => ({ optimizePackageImports: ["ts-barrel-shapes", "node-cjs-icons"] }) as any,
    root,
  ) as Plugin;
  unwrapHook((plugin as any).buildStart)?.call(plugin);
  const watchFiles = new Set<string>();
  const transform = async (envName: string, code: string) => {
    const result = await unwrapHook(plugin.transform)!.call(
      {
        ...plugin,
        environment: { name: envName },
        addWatchFile: (file: string) => watchFiles.add(file),
      },
      code,
      path.posix.join(root(), "app/page.tsx"),
    );
    return result?.code ?? "<import left unchanged>";
  };
  const watchChange = (file: string, event: "create" | "update" | "delete" = "update") =>
    unwrapHook((plugin as any).watchChange)?.call(plugin, file, { event });
  /** Calls resolveId, returning the importer it resolved `source` from, if any. */
  const resolveFrom = async (envName: string, source: string) => {
    const resolve = vi.fn(async () => null);
    await unwrapHook(plugin.resolveId)!.call(
      { ...plugin, environment: { name: envName }, resolve },
      source,
      path.posix.join(root(), "app/other.tsx"),
    );
    return resolve.mock.calls.length > 0 ? (resolve.mock.calls[0] as any[])[1] : undefined;
  };
  return { transform, watchChange, watchFiles, resolveFrom };
}

async function transformImport(envName: string, code: string) {
  return createPlugin().transform(envName, code);
}

/** Serve each file from disk with its text appended, as if it had been edited. */
function editFiles(edits: Record<string, string>) {
  const readFile = fs.readFile;
  return vi.spyOn(fs, "readFile").mockImplementation((async (target: any, ...rest: any[]) => {
    const content = await (readFile as any)(target, ...rest);
    const extra = edits[toSlash(String(target))];
    return extra === undefined ? content : `${content}${extra}`;
  }) as any);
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

    it(`rewrites \`import X = …\` aliases to their module, not to an \`export *\` that also exports them (${envName})`, async () => {
      // `tokens.ts` exports `Token` (`export import`) and `Accent` (`import`,
      // then `export { Accent }`), and reaches `token-defaults.ts`, which
      // exports the same names, through `export *`. Explicit exports win.
      const code = await transformImport(
        envName,
        `import { Token, Accent, Spacing } from "ts-barrel-shapes";\nexport { Token, Accent, Spacing };`,
      );
      expect(code).toContain(
        `import { Token, Accent } from ${JSON.stringify(path.posix.join(PACKAGE_SRC, "tokens.ts"))}`,
      );
      expect(code).toContain(
        `import { Spacing } from ${JSON.stringify(path.posix.join(PACKAGE_SRC, "token-defaults.ts"))}`,
      );
      expect(code).not.toContain(`from "ts-barrel-shapes"`);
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
      // `import X = …` aliases emit runtime bindings, which take precedence
      // over the same names from `export *`.
      Token: {
        source: path.posix.join(PACKAGE_SRC, "tokens.ts"),
        isNamespace: false,
        originalName: "Token",
      },
      Accent: {
        source: path.posix.join(PACKAGE_SRC, "tokens.ts"),
        isNamespace: false,
        originalName: "Accent",
      },
      Spacing: {
        source: path.posix.join(PACKAGE_SRC, "token-defaults.ts"),
        isNamespace: false,
        originalName: "Spacing",
      },
      scale: {
        source: path.posix.join(PACKAGE_SRC, "scale.ts"),
        isNamespace: false,
        originalName: "scale",
      },
    });
  });

  describe("in dev", () => {
    const INDEX = path.posix.join(PACKAGE_SRC, "index.ts");
    const VALUES = path.posix.join(PACKAGE_SRC, "values.ts");

    it("makes the barrel and the files it reaches through `export *` watch dependencies of the rewritten module", async () => {
      const { transform, watchFiles } = createPlugin();
      const code = await transform(
        "rsc",
        `import { area } from "ts-barrel-shapes";\nexport { area };`,
      );
      expect(code).not.toContain(`from "ts-barrel-shapes"`);
      expect([...watchFiles].sort()).toEqual(
        [
          "index.ts",
          "perimeter.ts",
          "scale.ts",
          "token-defaults.ts",
          "tokens.ts",
          "types.ts",
          "values.ts",
        ]
          .map((file) => path.posix.join(PACKAGE_SRC, file))
          .sort(),
      );
    });

    it("doesn't watch barrels in node_modules, which Vite doesn't watch", async () => {
      const { transform, watchFiles } = createPlugin(() => FIXTURE_ROOT);
      const code = await transform(
        "rsc",
        `import { Monitor } from "node-cjs-icons";\nexport { Monitor };`,
      );
      expect(code).not.toContain(`from "node-cjs-icons"`);
      expect([...watchFiles]).toEqual([]);
    });

    it("rebuilds the export map when the barrel changes", async () => {
      const { transform, watchChange } = createPlugin();
      const importSurface = `import { surface } from "ts-barrel-shapes";\nexport { surface };`;
      expect(await transform("ssr", importSurface)).toBe("<import left unchanged>");

      const spy = editFiles({ [INDEX]: `\nexport { area as surface } from "./area";\n` });
      try {
        // A change to another file keeps the cached map.
        watchChange(path.posix.join(appRoot, "app/page.tsx"));
        expect(await transform("ssr", importSurface)).toBe("<import left unchanged>");

        watchChange(INDEX);
        expect(await transform("ssr", importSurface)).toContain(
          `import { area as surface } from ${JSON.stringify(path.posix.join(PACKAGE_SRC, "area"))}`,
        );
      } finally {
        spy.mockRestore();
      }
    });

    it("rebuilds the export map when a file it reaches through `export *` changes", async () => {
      const { transform, watchChange } = createPlugin();
      const importShade = `import { Color, Shade } from "ts-barrel-shapes";\nexport { Color, Shade };`;
      expect(await transform("rsc", importShade)).toBe("<import left unchanged>");

      const spy = editFiles({ [VALUES]: `\nexport const Shade = "dark";\n` });
      try {
        watchChange(VALUES);
        expect(await transform("rsc", importShade)).toContain(
          `import { Color, Shade } from ${JSON.stringify(VALUES)}`,
        );
      } finally {
        spy.mockRestore();
      }
    });

    it("resolves `export *` again when a file is created at an earlier candidate path", async () => {
      const { transform, watchChange } = createPlugin();
      const VALUES_JS = path.posix.join(PACKAGE_SRC, "values.js");
      const importFresh = `import { Fresh } from "ts-barrel-shapes";\nexport { Fresh };`;
      expect(await transform("rsc", importFresh)).toBe("<import left unchanged>");

      // `export * from "./values"` tries `values.js` before `values.ts`.
      const readFile = fs.readFile;
      const spy = vi.spyOn(fs, "readFile").mockImplementation((async (
        target: any,
        ...rest: any[]
      ) => {
        if (toSlash(String(target)) === VALUES_JS) return `export const Fresh = 1;\n`;
        const content = await (readFile as any)(target, ...rest);
        return toSlash(String(target)) === INDEX ? `${content}\n// edited\n` : content;
      }) as any);
      try {
        // No `create` event: Vite need not report a new file outside the root
        // next to a watched one, so the edit to the barrel alone finds it.
        watchChange(INDEX);
        expect(await transform("rsc", importFresh)).toContain(
          `import { Fresh } from ${JSON.stringify(VALUES_JS)}`,
        );
      } finally {
        spy.mockRestore();
      }
    });

    it("resolves a shared sub-package from another barrel once the barrel that registered it stops exporting it", async () => {
      const { transform, watchChange, resolveFrom } = createPlugin();
      const ICONS = path.posix.join(
        FIXTURE_ROOT,
        "node_modules/node-cjs-icons/dist/esm/node-cjs-icons.mjs",
      );
      const reexport = `\nexport { shared } from "shared-dep";\n`;
      const importFromShapes = `import { shared } from "ts-barrel-shapes";\nexport { shared };`;
      const importFromIcons = `import { shared } from "node-cjs-icons";\nexport { shared };`;

      // Both barrels re-export the bare `shared-dep`; the first one transformed
      // registers it.
      let spy = editFiles({ [INDEX]: reexport, [ICONS]: reexport });
      try {
        expect(await transform("ssr", importFromShapes)).toContain(`from "shared-dep"`);
        expect(await transform("ssr", importFromIcons)).toContain(`from "shared-dep"`);
        expect(await resolveFrom("ssr", "shared-dep")).toBe(INDEX);
      } finally {
        spy.mockRestore();
      }

      // The workspace barrel stops re-exporting it.
      spy = editFiles({ [ICONS]: reexport });
      try {
        watchChange(INDEX);
        expect(await transform("ssr", importFromShapes)).toBe("<import left unchanged>");
        expect(await transform("ssr", importFromIcons)).toContain(`from "shared-dep"`);
        expect(await resolveFrom("ssr", "shared-dep")).toBe(ICONS);
      } finally {
        spy.mockRestore();
      }
    });
  });
});
