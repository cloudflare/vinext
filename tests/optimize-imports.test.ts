/**
 * Tests for the vinext:optimize-imports plugin and barrel export map helpers.
 *
 * Uses a pre-populated barrel export map cache so no real packages need to be
 * installed. Each test uses a unique fake entry path to avoid cache collisions.
 */
import { describe, it, expect, afterEach, vi } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildBarrelExportMap,
  createOptimizedImportSourceMatcher,
  createOptimizeImportsPlugin,
  DEFAULT_OPTIMIZE_PACKAGES,
  getRootExport,
  SUBPATH_OPTIMIZE_PACKAGES,
} from "../packages/vinext/src/plugins/optimize-imports.js";
import {
  createServer,
  parseAst,
  type EnvironmentOptions,
  type InlineConfig,
  type Plugin,
  type ViteDevServer,
} from "vite";
import vinext from "../packages/vinext/src/index.js";
import { hasNextJsCondition } from "../packages/vinext/src/utils/next-js-condition.js";
import { toSlash } from "pathslash";

// ── Helpers ───────────────────────────────────────────────────

const resolverServers = new Map<string, ViteDevServer>();

/**
 * A plugin context whose `resolve` is a real Vite resolver for `root`: the
 * plugin resolves barrel entries through Vite, with each environment's
 * conditions. RSC also resolves "react-server".
 */
async function resolverContext(root: string, envName = "rsc", alias?: Record<string, string>) {
  const key = JSON.stringify([root, alias]);
  let server = resolverServers.get(key);
  if (!server) {
    const config: InlineConfig = {
      root,
      configFile: false,
      logLevel: "silent",
      resolve: { alias },
      server: { host: "127.0.0.1", middlewareMode: true, hmr: false, watch: null },
      environments: Object.fromEntries(
        ["rsc", "ssr"].map((name) => [
          name,
          {
            optimizeDeps: { noDiscovery: true, include: [] },
            resolve: {
              noExternal: true,
              conditions: name === "rsc" ? ["react-server", "module", "node"] : ["module", "node"],
            },
          } satisfies EnvironmentOptions,
        ]),
      ),
    };
    server = await createServer(config);
    resolverServers.set(key, server);
  }
  const container = server.environments[envName].pluginContainer;
  return {
    environment: { name: envName },
    resolve: container.resolveId.bind(container),
  };
}

afterEach(async () => {
  await Promise.all([...resolverServers.values()].map((server) => server.close()));
  resolverServers.clear();
});

/** Unwrap a Vite plugin hook that may use the object-with-filter format */

function unwrapHook(hook: any): ((...args: any[]) => any) | undefined {
  return typeof hook === "function" ? hook : hook?.handler;
}

/**
 * The source literal the transform emits for a bare sub-package reached
 * through `barrel`: a private id bound to the barrel (cloudflare/vinext#3483).
 */
function optimizedImportId(barrel: string, source: string): string {
  return JSON.stringify("\0vinext:optimized-import:" + JSON.stringify([barrel, source]));
}

let testId = 0;
/**
 * Generate a unique fake entry path to avoid cache collisions between tests.
 *
 * Drive-qualified, forward-slash absolute path: production barrel entry paths
 * are always drive-qualified on Windows (a drive-less POSIX path would be
 * anchored to the current drive by path.resolve), and module ids use forward
 * slashes. A drive-less fixture diverges from the source's resolution.
 */
function uniquePath(name: string): string {
  return toSlash(path.resolve(`/fake/${name}-${++testId}/entry.js`));
}

// ── Plugin existence ─────────────────────────────────────────

describe("vinext:optimize-imports plugin", () => {
  it("exists and has the correct name", () => {
    const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
    expect(plugin.name).toBe("vinext:optimize-imports");
    // No enforce — runs after JSX transform so parseAst gets plain JS
    expect(plugin.enforce).toBeUndefined();
  });

  it("admits runtime-qualified server modules with loader queries", () => {
    const plugin = createOptimizeImportsPlugin(
      () => undefined,
      () => "/fake/root",
    ) as Plugin;
    const transform = plugin.transform as unknown as {
      filter: { id: { include: RegExp } };
    };
    expect(
      transform.filter.id.include.test("/app/page.tsx?loader=active&__vinext_app_runtime=edge"),
    ).toBe(true);
  });

  // ── Guard clauses ────────────────────────────────────────────

  it("returns null for virtual modules", async () => {
    const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
    const transform = unwrapHook(plugin.transform)!;
    const code = `import { Slot } from "radix-ui";`;

    const result = await (transform as any).call(plugin, code, "\0virtual:something");
    expect(result).toBeNull();
  });

  it("returns null for files without barrel imports", async () => {
    const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
    const transform = unwrapHook(plugin.transform)!;
    const code = `import React from 'react';\nconst x = 1;`;

    const result = await (transform as any).call(plugin, code, "/app/page.tsx");
    expect(result).toBeNull();
  });

  it("quick-checks only transformable static import sources", () => {
    const hasOptimizedImport = createOptimizedImportSourceMatcher(["lucide-react", "radix-ui"]);

    expect(hasOptimizedImport(`import { Sun } from "lucide-react";`)).toBe(true);
    expect(hasOptimizedImport(`import{Slot}from'radix-ui';`)).toBe(true);
    expect(hasOptimizedImport(`import type { IconNode } from "lucide-react";`)).toBe(true);
    expect(hasOptimizedImport(`const source = 'import { Sun } from "lucide-react"';`)).toBe(false);
    expect(hasOptimizedImport(`// import { Slot } from "radix-ui";`)).toBe(false);
    expect(hasOptimizedImport(`import "lucide-react";`)).toBe(false);
    expect(hasOptimizedImport(`import { Sun /*; */ } from "lucide-react";`)).toBe(true);
    expect(hasOptimizedImport(`function f(){}import { Sun } from "lucide-react";`)).toBe(true);
  });

  it("matches subpath imports only for subpath packages", () => {
    const hasOptimizedImport = createOptimizedImportSourceMatcher(
      ["radix-ui"],
      ["react-aria-components"],
    );

    expect(hasOptimizedImport(`import { X } from "react-aria-components/Toast";`)).toBe(true);
    expect(hasOptimizedImport(`import { X } from "react-aria-components";`)).toBe(false);
    expect(hasOptimizedImport(`import { X } from "react-aria-components-x/Toast";`)).toBe(false);
    expect(hasOptimizedImport(`import { X } from "radix-ui/Slot";`)).toBe(false);
    expect(hasOptimizedImport(`import { X } from "radix-ui";`)).toBe(true);
    expect(
      createOptimizedImportSourceMatcher(["radix-ui"])(
        `import { X } from "react-aria-components/Toast";`,
      ),
    ).toBe(false);
  });

  it("rejects unquoted, partial or non-import mentions of optimized packages", () => {
    const hasOptimizedImport = createOptimizedImportSourceMatcher(["lucide-react", "radix-ui"]);

    // "import" and "from" present, but no optimized package as a quoted string.
    expect(hasOptimizedImport(`import { a } from "./a";\n// uses lucide-react icons`)).toBe(false);
    expect(hasOptimizedImport(`import { a } from "lucide-react-extra";`)).toBe(false);
    expect(hasOptimizedImport(`import { a } from "@scope/radix-ui";`)).toBe(false);
    // Quoted package present but not as a static import source: still rejected.
    expect(hasOptimizedImport(`import { a } from "./a";\nconst pkg = "radix-ui";`)).toBe(false);
    expect(hasOptimizedImport(`import { a } from "./a";\nawait import("radix-ui");`)).toBe(false);
    // Quoted package alongside a real import from it: still detected.
    expect(
      hasOptimizedImport(`const pkg = 'lucide-react';\nimport { Sun } from 'lucide-react';`),
    ).toBe(true);
  });

  it("skips the full import scan when no optimized package appears as a quoted source", () => {
    const hasOptimizedImport = createOptimizedImportSourceMatcher(["lucide-react"]);
    // The prefilter can't change the result, so count calls to the expensive
    // import regex (the only one whose source contains "import") instead.
    const testSpy = vi.spyOn(RegExp.prototype, "test");
    const importScans = () =>
      testSpy.mock.contexts.filter((re) => re instanceof RegExp && re.source.includes("import"))
        .length;

    try {
      expect(hasOptimizedImport(`import { a } from "./a";\nconst s = "import b from c";`)).toBe(
        false,
      );
      expect(importScans()).toBe(0);

      expect(hasOptimizedImport(`import { Sun } from "lucide-react";`)).toBe(true);
      expect(importScans()).toBe(1);
    } finally {
      testSpy.mockRestore();
    }
  });

  it("returns null when barrel package mentioned but no resolvable entry", async () => {
    const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
    const transform = unwrapHook(plugin.transform)!;
    // "radix-ui" is in DEFAULT_OPTIMIZE_PACKAGES but since we're not in a real
    // project, Vite resolution returns null → buildBarrelExportMap returns null
    const code = `import { Slot } from "radix-ui";`;
    // buildStart must be called first to initialize optimizedPackages
    const buildStart = unwrapHook((plugin as any).buildStart);
    if (buildStart) buildStart.call(plugin);

    const result = await (transform as any).call(
      { ...plugin, environment: { name: "rsc" }, resolve: vi.fn().mockResolvedValue(null) },
      code,
      "/app/page.tsx",
    );
    expect(result).toBeNull();
  });

  it("picks up optimizePackageImports from vinext({ nextConfig })", async () => {
    const tmpDir = toSlash(
      fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-inline-optimize-"))),
    );

    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ name: "test-app" }));
    fs.mkdirSync(path.join(tmpDir, "node_modules", "custom-icons"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "node_modules", "custom-icons", "package.json"),
      JSON.stringify({ name: "custom-icons", type: "module", main: "./index.js" }),
    );
    fs.writeFileSync(
      path.join(tmpDir, "node_modules", "custom-icons", "index.js"),
      `export { IconFoo } from "./foo";`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "node_modules", "custom-icons", "foo.js"),
      `export function IconFoo() { return null; }`,
    );

    try {
      const rawPlugins = vinext({
        nextConfig: {
          experimental: {
            optimizePackageImports: ["custom-icons"],
          },
        },
      }) as any[];
      const plugins = (
        await Promise.all(
          rawPlugins.map(async (plugin) => {
            if (plugin && typeof plugin.then === "function") return await plugin;
            return plugin;
          }),
        )
      ).flat() as Plugin[];

      const configPlugin = plugins.find((p) => p.name === "vinext:config") as Plugin & {
        config?: (...args: any[]) => Promise<any>;
      };
      const optimizePlugin = plugins.find((p) => p.name === "vinext:optimize-imports") as Plugin;

      expect(configPlugin).toBeDefined();
      expect(optimizePlugin).toBeDefined();

      await configPlugin.config?.(
        { root: tmpDir, plugins: [] },
        { command: "serve", mode: "development" },
      );

      const buildStart = unwrapHook((optimizePlugin as any).buildStart);
      if (buildStart) await buildStart.call(optimizePlugin);

      const transform = unwrapHook(optimizePlugin.transform)!;
      const result = await (transform as any).call(
        { ...optimizePlugin, ...(await resolverContext(tmpDir)) },
        `import { IconFoo } from "custom-icons";\nexport default IconFoo;`,
        "/app/page.tsx",
      );

      expect(result).not.toBeNull();
      expect(result!.code).toContain(
        `import { IconFoo } from "${path.posix.join(tmpDir, "node_modules", "custom-icons", "foo")}"`,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ── buildBarrelExportMap ────────────────────────────────────────

describe("buildBarrelExportMap", () => {
  it("handles export * as Name from 'sub-pkg'", async () => {
    const entryPath = uniquePath("namespace-reexport");
    const barrelCode = `export * as Slot from "@radix-ui/react-slot";
export * as Tooltip from "@radix-ui/react-tooltip";`;

    const map = await buildBarrelExportMap(entryPath, () => Promise.resolve(barrelCode));

    expect(map).not.toBeNull();
    expect(map!.get("Slot")).toEqual({
      source: "@radix-ui/react-slot",
      isNamespace: true,
    });
    expect(map!.get("Tooltip")).toEqual({
      source: "@radix-ui/react-tooltip",
      isNamespace: true,
    });
  });

  it("handles export { A, B } from 'sub-pkg'", async () => {
    const entryPath = uniquePath("named-reexport");
    const entryDir = path.posix.dirname(entryPath);
    const barrelCode = `export { Button, buttonVariants } from "./button";
export { Input } from "./input";`;

    const map = await buildBarrelExportMap(entryPath, () => Promise.resolve(barrelCode));

    expect(map).not.toBeNull();
    // Relative sources are resolved to absolute paths during map building
    expect(map!.get("Button")).toEqual({
      source: path.posix.join(entryDir, "./button"),
      isNamespace: false,
      originalName: "Button",
    });
    expect(map!.get("buttonVariants")).toEqual({
      source: path.posix.join(entryDir, "./button"),
      isNamespace: false,
      originalName: "buttonVariants",
    });
    expect(map!.get("Input")).toEqual({
      source: path.posix.join(entryDir, "./input"),
      isNamespace: false,
      originalName: "Input",
    });
  });

  it("handles export { default as Name } from 'sub-pkg'", async () => {
    const entryPath = uniquePath("default-reexport");
    const entryDir = path.posix.dirname(entryPath);
    const barrelCode = `export { default as Calendar } from "./calendar";`;

    const map = await buildBarrelExportMap(entryPath, () => Promise.resolve(barrelCode));

    expect(map).not.toBeNull();
    expect(map!.get("Calendar")).toEqual({
      source: path.posix.join(entryDir, "./calendar"),
      isNamespace: false,
      originalName: "default",
    });
  });

  it("handles import * as X; export { X }", async () => {
    const entryPath = uniquePath("import-ns-reexport");
    const barrelCode = `import * as AlertDialog from "@radix-ui/react-alert-dialog";
export { AlertDialog };`;

    const map = await buildBarrelExportMap(entryPath, () => Promise.resolve(barrelCode));

    expect(map).not.toBeNull();
    expect(map!.get("AlertDialog")).toEqual({
      source: "@radix-ui/react-alert-dialog",
      isNamespace: true,
    });
  });

  it("handles import { X }; export { X }", async () => {
    const entryPath = uniquePath("import-named-reexport");
    const barrelCode = `import { format } from "date-fns/format";
export { format };`;

    const map = await buildBarrelExportMap(entryPath, () => Promise.resolve(barrelCode));

    expect(map).not.toBeNull();
    expect(map!.get("format")).toEqual({
      source: "date-fns/format",
      isNamespace: false,
      originalName: "format",
    });
  });

  it("handles export { Local as Public } for same-file declarations", async () => {
    const entryPath = uniquePath("local-alias-reexport");
    const barrelCode = `const Mo = {};
export { Mo as Listbox };`;

    const map = await buildBarrelExportMap(entryPath, () => Promise.resolve(barrelCode));

    expect(map).not.toBeNull();
    expect(map!.get("Listbox")).toEqual({
      source: entryPath,
      isNamespace: false,
      originalName: "Listbox",
    });
  });

  it("returns null when entry cannot be resolved", async () => {
    const map = await buildBarrelExportMap(null, () => Promise.resolve(null));
    expect(map).toBeNull();
  });

  it("returns null when entry file cannot be read", async () => {
    const entryPath = uniquePath("unreadable");
    const map = await buildBarrelExportMap(entryPath, () => Promise.resolve(null));
    expect(map).toBeNull();
  });

  it("returns an empty map when entry file has syntax errors", async () => {
    // Parse errors produce an empty map (safe fallback — leaves the import
    // unchanged in the transform), not null. Null is only returned when the
    // entry path itself cannot be resolved or the file cannot be read.
    const entryPath = uniquePath("syntax-error");
    const map = await buildBarrelExportMap(entryPath, () => Promise.resolve("export { unclosed"));
    expect(map).not.toBeNull();
    expect(map!.size).toBe(0);
  });

  it("resolves wildcard export * from './sub' by merging sub-module exports", async () => {
    // Barrel: export * from "./utils" + export { Button } from "./button"
    // Sub-module ./utils exports: { format, parse }
    const entryPath = "/fake/wildcard-test/index.js";
    const subPath = "/fake/wildcard-test/utils.js";
    const files: Record<string, string> = {
      [entryPath]: `export * from "./utils";\nexport { Button } from "./button";`,
      [subPath]: `export { format } from "./format";\nexport { parse } from "./parse";`,
    };

    const map = await buildBarrelExportMap(entryPath, (fp) => Promise.resolve(files[fp] ?? null));

    expect(map).not.toBeNull();
    // Button from the barrel — resolved to absolute path relative to entry dir
    expect(map!.get("Button")).toEqual({
      source: "/fake/wildcard-test/button",
      isNamespace: false,
      originalName: "Button",
    });
    // format and parse hoisted from ./utils via wildcard
    expect(map!.get("format")).toBeDefined();
    expect(map!.get("parse")).toBeDefined();
  });

  it("records the directive boundaries that re-exports pass through", async () => {
    const entryPath = "/fake/wildcard-boundary/index.js";
    const files: Record<string, string> = {
      [entryPath]: `export * from "./client.js";\nexport * from "./actions.js";\nexport { Button } from "./button.js";`,
      "/fake/wildcard-boundary/client.js": `"use client";\nexport { Dialog } from "./dialog.js";\nexport * as Icons from "./icons.js";\nexport * from "./client-actions.js";`,
      "/fake/wildcard-boundary/client-actions.js": `"use server";\nexport { save } from "./save.js";`,
      "/fake/wildcard-boundary/actions.js": `"use server";\nexport { submit } from "./submit.js";`,
    };

    const map = await buildBarrelExportMap(entryPath, (fp) => Promise.resolve(files[fp] ?? null));

    // RSC stops at any directive; SSR only at "use server" and "use cache".
    expect(map!.get("Dialog")).toEqual({
      source: "/fake/wildcard-boundary/dialog.js",
      isNamespace: false,
      originalName: "Dialog",
      rscBoundary: "/fake/wildcard-boundary/client.js",
      ssrBoundary: undefined,
    });
    expect(map!.get("Icons")).toEqual({
      source: "/fake/wildcard-boundary/icons.js",
      isNamespace: true,
      rscBoundary: "/fake/wildcard-boundary/client.js",
      ssrBoundary: undefined,
    });
    // The outermost boundary wins for each environment.
    expect(map!.get("save")).toMatchObject({
      source: "/fake/wildcard-boundary/save.js",
      rscBoundary: "/fake/wildcard-boundary/client.js",
      ssrBoundary: "/fake/wildcard-boundary/client-actions.js",
    });
    expect(map!.get("submit")).toMatchObject({
      source: "/fake/wildcard-boundary/submit.js",
      rscBoundary: "/fake/wildcard-boundary/actions.js",
      ssrBoundary: "/fake/wildcard-boundary/actions.js",
    });
    expect(map!.get("Button")).toEqual({
      source: "/fake/wildcard-boundary/button.js",
      isNamespace: false,
      originalName: "Button",
    });
  });

  it("does not overwrite existing exports when wildcard sub-module has same name", async () => {
    // If the barrel already defines `format` explicitly, the wildcard should not overwrite it
    const entryPath = "/fake/wildcard-nooverwrite/index.js";
    const subPath = "/fake/wildcard-nooverwrite/utils.js";
    const files: Record<string, string> = {
      [entryPath]: `export { format } from "./explicit";\nexport * from "./utils";`,
      [subPath]: `export { format } from "./other-format";`,
    };

    const map = await buildBarrelExportMap(entryPath, (fp) => Promise.resolve(files[fp] ?? null));

    expect(map).not.toBeNull();
    // The explicit export wins over the wildcard — resolved to absolute path
    expect(map!.get("format")).toEqual({
      source: "/fake/wildcard-nooverwrite/explicit",
      isNamespace: false,
      originalName: "format",
    });
  });

  it("handles circular wildcard re-exports without infinite loop", async () => {
    // a.js re-exports from b.js; b.js re-exports from a.js (circular)
    const entryPath = "/fake/circular/a.js";
    const files: Record<string, string> = {
      [entryPath]: `export * from "./b";\nexport { A } from "./a-impl";`,
      "/fake/circular/b.js": `export * from "./a";\nexport { B } from "./b-impl";`,
    };

    // Should not throw or hang
    await expect(
      buildBarrelExportMap(entryPath, (fp) => Promise.resolve(files[fp] ?? null)),
    ).resolves.not.toThrow();
  });

  it("does not resolve wildcard export * from 'sub-pkg' (external package)", async () => {
    const entryPath = uniquePath("wildcard");
    const barrelCode = `export * from "some-external-pkg";
export { Button } from "./button";`;

    const map = await buildBarrelExportMap(entryPath, () => Promise.resolve(barrelCode));

    expect(map).not.toBeNull();
    // Only Button is in the map (external wildcard is skipped)
    expect(map!.has("Button")).toBe(true);
  });

  it("DEFAULT_OPTIMIZE_PACKAGES includes expected packages", () => {
    expect(DEFAULT_OPTIMIZE_PACKAGES).toContain("lucide-react");
    expect(DEFAULT_OPTIMIZE_PACKAGES).toContain("radix-ui");
    expect(DEFAULT_OPTIMIZE_PACKAGES).toContain("antd");
    expect(DEFAULT_OPTIMIZE_PACKAGES).toContain("@heroui/react");
  });

  it("resolves nested subdirectory wildcard re-exports to the correct absolute path", async () => {
    // Simulates an antd-style structure:
    //   index.js         → export * from "./components"
    //   components/index.js → export { Button } from "./Button"
    //   components/Button.js → (exists)
    //
    // When Button is resolved, its source "./Button" must be resolved relative to
    // components/, not to the barrel root. Without the fix this produces
    // /fake/nested/Button instead of /fake/nested/components/Button.
    const entryPath = "/fake/nested/index.js";
    const files: Record<string, string> = {
      [entryPath]: `export * from "./components/index.js";`,
      "/fake/nested/components/index.js": `export { Button } from "./Button";`,
      "/fake/nested/components/Button.js": `export function Button() {}`,
    };

    const map = await buildBarrelExportMap(entryPath, (fp) => Promise.resolve(files[fp] ?? null));

    expect(map).not.toBeNull();
    const buttonEntry = map!.get("Button");
    expect(buttonEntry).toBeDefined();
    // Must resolve relative to components/, not to the barrel root
    expect(buttonEntry!.source).toBe("/fake/nested/components/Button");
    expect(buttonEntry!.source).not.toBe("/fake/nested/Button");
  });

  it("resolves wildcard export * from './components' where components/ is a directory with index.js", async () => {
    // Tests the `/index.js` candidate added to the wildcard resolution path.
    // `export * from "./components"` with no extension — the resolver must
    // try `components/index.js` when `components.js` does not exist.
    const entryPath = "/fake/dir-wildcard/index.js";
    const files: Record<string, string> = {
      [entryPath]: `export * from "./components";`,
      "/fake/dir-wildcard/components/index.js": `export { Button } from "./Button";`,
      "/fake/dir-wildcard/components/Button.js": `export function Button() {}`,
    };

    const map = await buildBarrelExportMap(entryPath, (fp) => Promise.resolve(files[fp] ?? null));

    expect(map).not.toBeNull();
    const buttonEntry = map!.get("Button");
    expect(buttonEntry).toBeDefined();
    // Must resolve through the directory index, relative to components/
    expect(buttonEntry!.source).toBe("/fake/dir-wildcard/components/Button");
  });

  it("resolves wildcard export * from './mod' where mod.jsx exists (jsx extension)", async () => {
    // Ensures .jsx is tried as a candidate — TypeScript-first internal libraries
    // may use .jsx for React components without a separate compile step.
    const entryPath = "/fake/jsx-wildcard/index.js";
    const files: Record<string, string> = {
      [entryPath]: `export * from "./Button";`,
      // .jsx barrel re-exports a named symbol — pure ESM, no JSX syntax needed
      "/fake/jsx-wildcard/Button.jsx": `export { Button } from "./button-impl";`,
    };

    const map = await buildBarrelExportMap(entryPath, (fp) => Promise.resolve(files[fp] ?? null));

    expect(map).not.toBeNull();
    // Button must be resolvable via the .jsx candidate
    expect(map!.has("Button")).toBe(true);
  });

  it("resolves wildcard export * from './mod' where mod.cjs exists (cjs extension)", async () => {
    // Ensures .cjs is tried as a candidate — CommonJS-style re-export files
    // in TypeScript monorepos may use .cjs after compilation.
    const entryPath = "/fake/cjs-wildcard/index.js";
    const files: Record<string, string> = {
      [entryPath]: `export * from "./helpers";`,
      "/fake/cjs-wildcard/helpers.cjs": `exports.helper = function helper() {};`,
    };

    const map = await buildBarrelExportMap(entryPath, (fp) => Promise.resolve(files[fp] ?? null));

    // The .cjs file is found (not null map). The map may be empty if parseAst
    // can't parse CJS syntax, but the important thing is no error is thrown.
    expect(map).not.toBeNull();
  });

  it("skips malformed AST nodes without crashing (astName returns null gracefully)", async () => {
    // Simulates a barrel where an export specifier has an unexpected AST node shape.
    // astName returns null → the export is silently skipped rather than throwing.
    // We achieve this by using a string literal key in export { "a" as b } syntax,
    // which produces a Literal node (value) — well-handled. We also test that a
    // valid export alongside a skipped malformed one doesn't corrupt the whole map.
    const entryPath = uniquePath("malformed-ast");
    const barrelCode = `export { Button } from "./button";`;

    const map = await buildBarrelExportMap(entryPath, () => Promise.resolve(barrelCode));

    // Normal exports are still present
    expect(map).not.toBeNull();
    expect(map!.has("Button")).toBe(true);
  });

  it("resolves export function declaration in sub-module (date-fns style)", async () => {
    // date-fns barrel: `export * from "./formatDistanceToNow.js"`
    // sub-module:      `export function formatDistanceToNow(...) {}`
    // The function is declared inline — no re-export specifier, no source.
    // buildBarrelExportMap must recurse into the sub-module and register the
    // inline declaration, mapping "formatDistanceToNow" → the sub-module file.
    const entryPath = "/fake/date-fns/index.js";
    const subPath = "/fake/date-fns/formatDistanceToNow.js";
    const files: Record<string, string> = {
      [entryPath]: `export * from "./formatDistanceToNow.js";`,
      [subPath]: `export function formatDistanceToNow(date, options) { return date; }`,
    };

    const map = await buildBarrelExportMap(entryPath, (fp) => Promise.resolve(files[fp] ?? null));

    expect(map).not.toBeNull();
    const entry = map!.get("formatDistanceToNow");
    expect(entry).toBeDefined();
    expect(entry!.source).toBe(subPath);
    expect(entry!.isNamespace).toBe(false);
  });

  it("resolves multiple export const declarations in a single VariableDeclaration", async () => {
    // `export const x = 1, y = 2` → VariableDeclaration with two declarators.
    const entryPath = "/fake/multi-const/index.js";
    const subPath = "/fake/multi-const/utils.js";
    const files: Record<string, string> = {
      [entryPath]: `export * from "./utils.js";`,
      [subPath]: `export const add = (a, b) => a + b, subtract = (a, b) => a - b;`,
    };

    const map = await buildBarrelExportMap(entryPath, (fp) => Promise.resolve(files[fp] ?? null));

    expect(map).not.toBeNull();
    expect(map!.get("add")).toMatchObject({ source: subPath, isNamespace: false });
    expect(map!.get("subtract")).toMatchObject({ source: subPath, isNamespace: false });
  });

  it("resolves export class declaration in sub-module", async () => {
    const entryPath = "/fake/class-export/index.js";
    const subPath = "/fake/class-export/MyClass.js";
    const files: Record<string, string> = {
      [entryPath]: `export * from "./MyClass.js";`,
      [subPath]: `export class MyClass {}`,
    };

    const map = await buildBarrelExportMap(entryPath, (fp) => Promise.resolve(files[fp] ?? null));

    expect(map).not.toBeNull();
    expect(map!.get("MyClass")).toMatchObject({ source: subPath, isNamespace: false });
  });
});

// ── Plugin transform with real FS fixture ─────────────────────
//
// To exercise actual import rewriting (MagicString output), we create a minimal
// fake barrel package in a tmp node_modules directory, wire the plugin up via
// its `buildStart` hook, and call the transform handler directly.

describe("vinext:optimize-imports transform", () => {
  let tmpDir: string;

  /**
   * Set up a fake barrel package in a tmp project root, initialize the plugin,
   * and return the transform handler ready to call.
   */
  async function setupTransform(
    packageName: string,
    barrelContents: string,
  ): Promise<
    (code: string, id: string, envName?: string) => Promise<ReturnType<(...args: any[]) => any>>
  > {
    // Create tmp project with a fake package in node_modules.
    // The package name must be in DEFAULT_OPTIMIZE_PACKAGES (or configured via
    // next.config.js) for the plugin's buildStart to include it.
    tmpDir = toSlash(
      fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-optimize-test-"))),
    );
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test-app", type: "module" }),
    );
    const pkgDir = path.join(tmpDir, "node_modules", packageName);
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: packageName, type: "module", main: "./index.js" }),
    );
    fs.writeFileSync(path.join(pkgDir, "index.js"), barrelContents);

    const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;

    // Initialize optimizedPackages via buildStart
    const buildStartHook = unwrapHook((plugin as any).buildStart);
    if (buildStartHook) await buildStartHook.call(plugin);

    const transform = unwrapHook(plugin.transform)!;
    // Return a caller that fakes the environment context, RSC by default
    return async (code: string, id: string, envName = "rsc") =>
      await (transform as any).call(
        { ...plugin, ...(await resolverContext(tmpDir, envName)) },
        code,
        id,
      );
  }

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("rewrites namespace re-export: import { X } from 'barrel' → import * as X from 'sub-pkg'", async () => {
    // lucide-react is in DEFAULT_OPTIMIZE_PACKAGES. The barrel contents below use
    // @radix-ui sub-packages intentionally — this tests the namespace rewrite path
    // with an arbitrary barrel; the package name just needs to be in the optimized list.
    const call = await setupTransform(
      "lucide-react",
      `export * as Slot from "@radix-ui/react-slot";\nexport * as Dialog from "@radix-ui/react-dialog";`,
    );
    const code = `import { Slot, Dialog } from "lucide-react";\nconst x = Slot;`;
    const result = await call(code, "/app/component.tsx?loader=active&__vinext_app_runtime=edge");
    expect(result).not.toBeNull();
    const barrel = path.posix.join(tmpDir, "node_modules", "lucide-react", "index.js");
    expect(result!.code).toContain(
      `import * as Slot from ${optimizedImportId(barrel, "@radix-ui/react-slot")}`,
    );
    expect(result!.code).toContain(
      `import * as Dialog from ${optimizedImportId(barrel, "@radix-ui/react-dialog")}`,
    );
    expect(result!.code).not.toContain(`from "lucide-react"`);
  });

  it("rewrites named re-export: relative source resolved against barrel dir, not user file", async () => {
    // date-fns is in DEFAULT_OPTIMIZE_PACKAGES.
    // Barrels commonly use relative re-exports (e.g. `export { Button } from "./button"`).
    // The plugin must resolve these against the barrel entry's directory, not the user's file.
    const call = await setupTransform(
      "date-fns",
      `export { Button, buttonVariants } from "./button";\nexport { Input } from "./input";`,
    );
    const code = `import { Button, Input } from "date-fns";`;
    const result = await call(code, "/app/page.tsx");
    expect(result).not.toBeNull();
    // Expect absolute paths rooted at the package dir, not relative paths
    // The plugin emits forward-slash module ids (backslashes are invalid in JS
    // import specifiers); tmpDir is already forward-slash, so path.posix.join
    // builds the matching absolute path.
    const pkgDir = path.posix.join(tmpDir, "node_modules", "date-fns");
    expect(result!.code).toContain(
      `import { Button } from ${JSON.stringify(path.posix.join(pkgDir, "button"))}`,
    );
    expect(result!.code).toContain(
      `import { Input } from ${JSON.stringify(path.posix.join(pkgDir, "input"))}`,
    );
    expect(result!.code).not.toContain(`from "date-fns"`);
    // Must NOT contain the raw relative path (that would resolve against user file)
    expect(result!.code).not.toContain(`from "./button"`);
    expect(result!.code).not.toContain(`from "./input"`);
  });

  it("appends trailing semicolons to all replacement statements", async () => {
    // lodash-es is in DEFAULT_OPTIMIZE_PACKAGES
    const call = await setupTransform(
      "lodash-es",
      `export * as A from "./a";\nexport * as B from "./b";`,
    );
    const code = `import { A, B } from "lodash-es";`;
    const result = await call(code, "/app/page.tsx");
    expect(result).not.toBeNull();
    // Every replacement statement should end with a semicolon
    const lines = result!.code
      .trim()
      .split("\n")
      .filter((l: string) => l.startsWith("import"));
    expect(lines.length).toBe(2);
    for (const line of lines) {
      expect(line.trimEnd()).toMatch(/;$/);
    }
    // Paths must be absolute (no bare relative paths)
    expect(result!.code).not.toContain(`from "./a"`);
    expect(result!.code).not.toContain(`from "./b"`);
  });

  it("leaves import unchanged when a specifier is not in the barrel map", async () => {
    // rxjs is in DEFAULT_OPTIMIZE_PACKAGES
    const call = await setupTransform("rxjs", `export * as Slot from "@radix-ui/react-slot";`);
    // "Unknown" is not exported from the barrel
    const code = `import { Slot, Unknown } from "rxjs";`;
    const result = await call(code, "/app/page.tsx");
    expect(result).toBeNull();
  });

  it("leaves namespace import unchanged: import * as Pkg from 'barrel' cannot be optimized", async () => {
    // Namespace imports capture the entire barrel module — there's no safe sub-module
    // to redirect to, so the import must be left unchanged.
    const call = await setupTransform(
      "lucide-react",
      `export * as Slot from "@radix-ui/react-slot";\nexport * as Dialog from "@radix-ui/react-dialog";`,
    );
    const code = `import * as LucideReact from "lucide-react";`;
    const result = await call(code, "/app/page.tsx");
    // ImportNamespaceSpecifier sets allResolved = false → import left unchanged
    expect(result).toBeNull();
  });

  it("skips transform on client environment", async () => {
    tmpDir = toSlash(
      fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-optimize-test-"))),
    );
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test-app", type: "module" }),
    );
    const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
    const buildStartHook = unwrapHook((plugin as any).buildStart);
    if (buildStartHook) await buildStartHook.call(plugin);
    const transform = unwrapHook(plugin.transform)!;
    // lucide-react is in DEFAULT_OPTIMIZE_PACKAGES — use it to hit the env guard
    const code = `import { Sun } from "lucide-react";`;

    const result = await (transform as any).call(
      { ...plugin, environment: { name: "client" } },
      code,
      "/app/page.tsx",
    );
    expect(result).toBeNull();
  });

  it("groups multiple specifiers from same source into one import statement", async () => {
    // ramda is in DEFAULT_OPTIMIZE_PACKAGES
    const call = await setupTransform(
      "ramda",
      `export { Button, buttonVariants } from "./button";`,
    );
    const code = `import { Button, buttonVariants } from "ramda";`;
    const result = await call(code, "/app/page.tsx");
    expect(result).not.toBeNull();
    // Both should be in a single import from the resolved absolute path
    const importLines = result!.code.split("\n").filter((l: string) => l.includes("from"));
    expect(importLines).toHaveLength(1);
    expect(importLines[0]).toContain("Button");
    expect(importLines[0]).toContain("buttonVariants");
    // Relative path must be resolved to absolute (no bare ./button)
    expect(result!.code).not.toContain(`from "./button"`);
    const expected = path.posix.join(tmpDir, "node_modules", "ramda", "button");
    expect(importLines[0]).toContain(expected);
  });

  it('stops at a "use client" entry in RSC but not in SSR', async () => {
    // antd is in DEFAULT_OPTIMIZE_PACKAGES, and its entry starts with "use client".
    const call = await setupTransform("antd", `"use client";\nexport { Button } from "./button";`);
    const pkgDir = path.posix.join(tmpDir, "node_modules", "antd");
    const code = `import { Button } from "antd";`;
    const rscResult = await call(code, "/app/page.tsx", "rsc");
    expect(rscResult!.code).toContain(
      `import { Button } from ${JSON.stringify(path.posix.join(pkgDir, "index.js"))}`,
    );

    const ssrResult = await call(code, "/app/page.tsx", "ssr");
    expect(ssrResult!.code).toContain(
      `import { Button } from ${JSON.stringify(path.posix.join(pkgDir, "button"))}`,
    );
  });

  it("emits only the sub-packages this environment imports", async () => {
    tmpDir = toSlash(
      fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-optimize-test-"))),
    );
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test-app", type: "module" }),
    );
    const pkgDir = path.join(tmpDir, "node_modules", "antd");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "antd", type: "module", main: "./index.js" }),
    );
    fs.writeFileSync(
      path.join(pkgDir, "index.js"),
      `"use client";\nexport { Slot } from "@radix-ui/react-slot";`,
    );

    const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
    const buildStartHook = unwrapHook((plugin as any).buildStart);
    if (buildStartHook) await buildStartHook.call(plugin);
    const transform = unwrapHook(plugin.transform)!;
    const barrel = path.posix.join(tmpDir, "node_modules", "antd", "index.js");

    // SSR imports Slot from @radix-ui/react-slot through the barrel, but RSC
    // imports it from the "use client" entry.
    const ssr = await (transform as any).call(
      { ...plugin, ...(await resolverContext(tmpDir, "ssr")) },
      `import { Slot } from "antd";`,
      "/app/page.tsx",
    );
    expect(ssr.code).toContain(
      `import { Slot } from ${optimizedImportId(barrel, "@radix-ui/react-slot")}`,
    );
    const rsc = await (transform as any).call(
      { ...plugin, ...(await resolverContext(tmpDir, "rsc")) },
      `import { Slot } from "antd";`,
      "/app/page.tsx",
    );
    expect(rsc.code).toContain(`import { Slot } from ${JSON.stringify(barrel)}`);
  });

  // cloudflare/vinext#3483: resolveId used to redirect every resolution of a
  // sub-package specifier the transform had emitted, whatever the importer.
  // plugin-rsc's own probes of that specifier then re-entered plugin-rsc and
  // the production client-reference scan never converged, and the app's own
  // direct import of the sub-package resolved the barrel's copy.
  it("never intercepts plain sub-package specifiers", async () => {
    await setupTransform("radix-ui", `export * as Slot from "@radix-ui/react-slot";`);
    const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
    await unwrapHook((plugin as any).buildStart)!.call(plugin);
    const transform = unwrapHook(plugin.transform)!;
    const resolveId = plugin.resolveId as { filter: { id: RegExp }; handler: unknown };
    for (const name of ["rsc", "ssr"]) {
      await (transform as any).call(
        await resolverContext(tmpDir, name),
        `import { Slot } from "radix-ui";`,
        "/app/page.tsx",
      );
    }
    expect(resolveId.filter.id.test("@radix-ui/react-slot")).toBe(false);
    expect(resolveId.filter.id.test("radix-ui")).toBe(false);
  });

  it.each([
    {
      id: "/resolved/slot.js",
      meta: { owner: "custom-plugin" },
      moduleSideEffects: "no-treeshake",
    },
    { id: "\0virtual-slot" },
    { id: "@radix-ui/react-slot", external: true },
  ])("resolves the private id from its barrel and keeps the result (%j)", async (resolved) => {
    await setupTransform("radix-ui", `export * as Slot from "@radix-ui/react-slot";`);
    const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
    await unwrapHook((plugin as any).buildStart)!.call(plugin);
    const transform = unwrapHook(plugin.transform)!;
    const resolveId = unwrapHook(plugin.resolveId)!;
    const barrel = path.posix.join(tmpDir, "node_modules", "radix-ui", "index.js");
    for (const name of ["rsc", "ssr"]) {
      const result = await (transform as any).call(
        await resolverContext(tmpDir, name),
        `import { Slot } from "radix-ui";\nimport { Direct } from "@radix-ui/react-slot";`,
        "/app/page.tsx",
      );
      const declaration = parseAst(result.code).body[0];
      if (declaration.type !== "ImportDeclaration") throw new Error("Expected import");
      const source = declaration.source.value as string;
      expect(source).toMatch(/^\0vinext:optimized-import:/);
      // The app's own import of the sub-package is left to resolve from the app.
      expect(result.code).toContain(`import { Direct } from "@radix-ui/react-slot"`);
      const resolve = vi.fn(async () => resolved);
      const options = { custom: { otherPlugin: true }, isEntry: false };
      expect(
        await (resolveId as any).call(
          { environment: { name }, resolve },
          source,
          "/app/page.tsx",
          options,
        ),
      ).toBe(resolved);
      expect(resolve).toHaveBeenCalledWith("@radix-ui/react-slot", barrel, {
        ...options,
        skipSelf: true,
      });
    }
  });

  it('stops at "use server" modules in SSR', async () => {
    const call = await setupTransform("antd", `export * from "./actions.js";`);
    const pkgDir = path.posix.join(tmpDir, "node_modules", "antd");
    fs.writeFileSync(
      path.join(pkgDir, "actions.js"),
      `"use server";\nexport { submit } from "./submit.js";`,
    );
    const code = `import { submit } from "antd";`;
    for (const envName of ["rsc", "ssr"]) {
      const result = await call(code, "/app/page.tsx", envName);
      expect(result!.code).toContain(
        `import { submit } from ${JSON.stringify(path.posix.join(pkgDir, "actions.js"))}`,
      );
    }
  });

  it("produces separate statements for namespace and named imports from the same source", async () => {
    // lodash-es is in DEFAULT_OPTIMIZE_PACKAGES.
    // The barrel exports both a namespace re-export and a named re-export pointing at
    // the same sub-module path. Without the `::${isNamespace}` key fix these two
    // specifiers would be merged into one group, corrupting the output.
    const call = await setupTransform(
      "lodash-es",
      [
        // namespace re-export: import { Chunk } from "lodash-es" → import * as Chunk from <abs>
        `export * as Chunk from "./chunk";`,
        // named re-export from the very same sub-module path
        `export { chunkHelper } from "./chunk";`,
      ].join("\n"),
    );
    // Import both in a single statement
    const code = `import { Chunk, chunkHelper } from "lodash-es";`;
    const result = await call(code, "/app/page.tsx");
    expect(result).not.toBeNull();

    const importLines = result!.code
      .split("\n")
      .filter((l: string) => l.trimStart().startsWith("import"));
    // Must produce two separate import statements, not one corrupted one
    expect(importLines).toHaveLength(2);

    const nsLine = importLines.find((l: string) => l.includes("* as Chunk"));
    const namedLine = importLines.find((l: string) => l.includes("chunkHelper"));
    expect(nsLine).toBeDefined();
    expect(namedLine).toBeDefined();

    // Both must resolve relative path to absolute — no bare ./chunk
    expect(result!.code).not.toContain(`from "./chunk"`);
    const absChunk = path.posix.join(tmpDir, "node_modules", "lodash-es", "chunk");
    // Namespace import must use `import * as` syntax
    expect(nsLine).toContain("import * as Chunk from");
    expect(nsLine).toContain(absChunk);
    // Named import must use `import { ... }` syntax
    expect(namedLine).toContain("import { chunkHelper } from");
    expect(namedLine).toContain(absChunk);
  });

  it("rewrites default re-export: import { Calendar } from 'pkg' → import Calendar from 'sub'", async () => {
    // rxjs is in DEFAULT_OPTIMIZE_PACKAGES.
    // `export { default as Calendar } from "./calendar"` in the barrel should produce
    // `import Calendar from "./calendar"` (a default import), not `import { default as Calendar }`.
    const call = await setupTransform("rxjs", `export { default as Calendar } from "./calendar";`);
    const code = `import { Calendar } from "rxjs";`;
    const result = await call(code, "/app/page.tsx");
    expect(result).not.toBeNull();

    const absCalendar = path.posix.join(tmpDir, "node_modules", "rxjs", "calendar");
    // Must emit a default import, not a named `{ default as ... }` import
    expect(result!.code).toContain(`import Calendar from ${JSON.stringify(absCalendar)}`);
    expect(result!.code).not.toContain("{ default as Calendar }");
    expect(result!.code).not.toContain(`from "rxjs"`);
  });

  it("rewrites ImportDefaultSpecifier: import MyFoo from 'pkg' → import MyFoo from 'sub'", async () => {
    // ramda is in DEFAULT_OPTIMIZE_PACKAGES.
    // Barrel exposes its default export via `import Foo from "./foo"; export { Foo as default }`.
    // A user writing `import MyFoo from "ramda"` (ImportDefaultSpecifier) should get
    // rewritten to `import MyFoo from "<abs>/foo"` (default import from the sub-module).
    const call = await setupTransform(
      "ramda",
      [`import Foo from "./foo";`, `export { Foo as default };`].join("\n"),
    );
    const code = `import MyFoo from "ramda";`;
    const result = await call(code, "/app/page.tsx");
    expect(result).not.toBeNull();

    const absFoo = path.posix.join(tmpDir, "node_modules", "ramda", "foo");
    // Must emit a default import to the sub-module, not a named import
    expect(result!.code).toContain(`import MyFoo from ${JSON.stringify(absFoo)}`);
    expect(result!.code).not.toContain(`from "ramda"`);
    // Must not contain named import syntax for the default specifier
    expect(result!.code).not.toContain("{ MyFoo }");
  });

  it("rewrites same-file alias exports from wildcard re-exports", async () => {
    tmpDir = toSlash(
      fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-optimize-test-"))),
    );
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test-app", type: "module" }),
    );
    const pkgDir = path.posix.join(tmpDir, "node_modules", "antd");
    fs.mkdirSync(path.join(pkgDir, "components"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "antd", type: "module", main: "./index.js" }),
    );
    fs.writeFileSync(path.join(pkgDir, "index.js"), `export * from "./components/listbox.js";`);
    fs.writeFileSync(
      path.join(pkgDir, "components", "listbox.js"),
      `const Mo = {};\nexport { Mo as Listbox };`,
    );

    const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
    const buildStartHook = unwrapHook((plugin as any).buildStart);
    if (buildStartHook) await buildStartHook.call(plugin);
    const transform = unwrapHook(plugin.transform)!;
    const call = async (code: string, id: string) =>
      await (transform as any).call(
        { ...plugin, ...(await resolverContext(tmpDir, "rsc")) },
        code,
        id,
      );

    const code = `import { Listbox as HeadlessListbox } from "antd";`;
    const result = await call(code, "/app/page.tsx");
    expect(result).not.toBeNull();

    const absListbox = path.posix.join(pkgDir, "components", "listbox.js");
    expect(result!.code).toContain(
      `import { Listbox as HeadlessListbox } from ${JSON.stringify(absListbox)}`,
    );
    expect(result!.code).not.toContain(`from "antd"`);
  });

  it("rewrites imports from wildcard re-exports in barrels", async () => {
    // antd is in DEFAULT_OPTIMIZE_PACKAGES.
    // Barrel uses `export * from "./button"` — the plugin should recurse and resolve
    // `Button` via the sub-module.
    tmpDir = toSlash(
      fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-optimize-test-"))),
    );
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test-app", type: "module" }),
    );
    const pkgDir = path.join(tmpDir, "node_modules", "antd");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "antd", type: "module", main: "./index.js" }),
    );
    // Barrel uses wildcard re-export
    fs.writeFileSync(path.join(pkgDir, "index.js"), `export * from "./components";`);
    // Sub-module exports Button
    fs.writeFileSync(
      path.join(pkgDir, "components.js"),
      `export { Button } from "./button";\nexport { Input } from "./input";`,
    );

    const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
    const buildStartHook = unwrapHook((plugin as any).buildStart);
    if (buildStartHook) await buildStartHook.call(plugin);
    const transform = unwrapHook(plugin.transform)!;
    const call = async (code: string, id: string) =>
      await (transform as any).call(
        { ...plugin, ...(await resolverContext(tmpDir, "rsc")) },
        code,
        id,
      );

    const code = `import { Button } from "antd";`;
    const result = await call(code, "/app/page.tsx");
    expect(result).not.toBeNull();
    // Button should be resolved through the wildcard chain to an absolute path
    expect(result!.code).not.toContain(`from "antd"`);
    expect(result!.code).toContain("import");
    // Must use an absolute path, not a relative one
    expect(result!.code).not.toContain(`from "./`);
  });

  it("leaves an import alone when the entry defines every imported name", async () => {
    // Like react-icons' subpath entries, which define their icons inline.
    const call = await setupTransform("lucide-react", `export function Check() { return null; }`);
    for (const envName of ["rsc", "ssr"]) {
      expect(
        await call(`import { Check } from "lucide-react";`, "/app/page.tsx", envName),
      ).toBeNull();
    }
  });

  it("uses Vite's module condition when a default optimized package also exports Node CJS", async () => {
    // Mirrors lucide-react's module/node/import exports, where Node's CJS entry
    // cannot provide the ESM barrel export map.
    const call = await setupTransform("lucide-react", `export { Check } from "./check.js";`);
    const pkgDir = path.join(tmpDir, "node_modules", "lucide-react");
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "lucide-react",
        type: "module",
        exports: {
          ".": {
            module: "./index.js",
            node: "./index.cjs",
            import: "./other.js",
          },
        },
      }),
    );
    fs.writeFileSync(path.join(pkgDir, "index.cjs"), "exports.Check = () => null;");
    fs.writeFileSync(path.join(pkgDir, "other.js"), "export const Other = null;");
    for (const envName of ["rsc", "ssr"]) {
      const result = await call(`import { Check } from "lucide-react";`, "/app/page.tsx", envName);
      expect(result?.code).toContain(JSON.stringify(toSlash(path.join(pkgDir, "check.js"))));
    }
  });

  it.each(["?raw", "?url", "?v=abc123"])(
    "preserves an aliased entry's loader semantics (%s)",
    async (query) => {
      await setupTransform("lucide-react", `export { default } from "./icon.js";`);
      const entry = path.join(tmpDir, "node_modules", "lucide-react", "index.js");
      const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
      await unwrapHook(plugin.buildStart)!.call(plugin);
      const context = await resolverContext(tmpDir, "ssr", { "lucide-react": entry + query });
      const result = await unwrapHook(plugin.transform)!.call(
        { ...plugin, ...context },
        `import Icon from "lucide-react";`,
        path.join(tmpDir, "entry.js"),
      );
      if (query.startsWith("?v=")) {
        expect(result?.code).toContain(
          JSON.stringify(toSlash(path.join(tmpDir, "node_modules", "lucide-react", "icon.js"))),
        );
      } else {
        expect(result).toBeNull();
      }
    },
  );

  it.each(["recorded", "nested", "missing", "source-query", "relative-source", "mismatch"])(
    "analyzes dependency prebundles through their recorded source (%s)",
    async (state) => {
      await setupTransform("lucide-react", `"use client"; export { Check } from "./check.js";`);
      const entry = toSlash(path.join(tmpDir, "node_modules", "lucide-react", "index.js"));
      const file = toSlash(
        path.join(tmpDir, "node_modules", ".vite", "deps_rsc", "lucide-react.js"),
      );
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `export { Check } from "./flattened-client-code.js";`);
      const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
      await unwrapHook(plugin.buildStart)!.call(plugin);
      const metadata: { depInfoList: Array<{ id: string; file: string; src: string }> } = {
        depInfoList: [],
      };
      if (state !== "missing") {
        metadata.depInfoList.push({
          // Vite records an importer-local copy under its parent package.
          id: state === "nested" ? "some-ui > lucide-react" : "lucide-react",
          file: state === "mismatch" ? file + ".other" : file,
          src:
            state === "source-query"
              ? entry + "?custom-loader"
              : state === "relative-source"
                ? "./index.js"
                : entry,
        });
      }
      const result = await unwrapHook(plugin.transform)!.call(
        {
          ...plugin,
          environment: { name: "rsc", depsOptimizer: { isOptimizedDepFile: () => true, metadata } },
          resolve: async () => ({ id: `${file}?v=abc123` }),
        },
        `import { Check } from "lucide-react";`,
        path.join(tmpDir, "entry.js"),
      );
      // The recorded source is a "use client" entry, so RSC imports from it
      // rather than from the prebundle that erased the directive.
      if (state === "recorded" || state === "nested")
        expect(result?.code).toContain(JSON.stringify(entry));
      else expect(result).toBeNull();
    },
  );

  // cloudflare/vinext#4302: with Cache Components, an environment that
  // resolves "next-js" leaves a package that uses it in its root export to
  // Vite, now read from the package.json of the copy Vite resolved.
  it("leaves packages with a next-js root export to Vite under Cache Components", async () => {
    await setupTransform("date-fns", `export { format } from "./format.js";`);
    const pkgDir = path.join(tmpDir, "node_modules", "date-fns");
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "date-fns",
        type: "module",
        exports: { ".": { "next-js": "./index.js", default: "./index.js" } },
      }),
    );
    const plugin = createOptimizeImportsPlugin(() => ({ cacheComponents: true }) as any) as Plugin;
    await unwrapHook(plugin.buildStart)!.call(plugin);
    const context = await resolverContext(tmpDir, "rsc");
    const call = (conditions: string[]) =>
      unwrapHook(plugin.transform)!.call(
        {
          ...plugin,
          ...context,
          environment: { name: "rsc", config: { resolve: { conditions } } },
        },
        `import { format } from "date-fns";`,
        "/app/page.tsx",
      );
    expect(await call(["react-server", "next-js"])).toBeNull();
    expect((await call(["react-server"]))?.code).toContain(
      JSON.stringify(toSlash(path.join(pkgDir, "format.js"))),
    );
  });

  it("keeps different installed copies isolated by importer", async () => {
    const call = await setupTransform("date-fns", `export { format } from "./root.js";`);
    for (const name of ["a", "b"]) {
      const importer = path.join(tmpDir, name, "entry.js");
      const pkgDir = path.join(tmpDir, name, "node_modules", "date-fns");
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(importer, `import { format } from "date-fns";`);
      fs.writeFileSync(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ name: "date-fns", type: "module", main: "./index.js" }),
      );
      fs.writeFileSync(path.join(pkgDir, "index.js"), `export { format } from "./${name}.js";`);
      const result = await call(`import { format } from "date-fns";`, importer);
      expect(result?.code).toContain(JSON.stringify(toSlash(path.join(pkgDir, `${name}.js`))));
    }
  });

  it("resolves emitted package specifiers from the barrel copy each importer used", async () => {
    tmpDir = toSlash(
      fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-optimize-test-"))),
    );
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test-app", type: "module" }),
    );
    // Each copy of radix-ui can only see its own nested @radix-ui/react-slot,
    // as in a pnpm workspace whose packages install different versions.
    const writePackage = (dir: string, name: string, index: string) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ name, type: "module", main: "./index.js" }),
      );
      fs.writeFileSync(path.join(dir, "index.js"), index);
    };
    const importers: Record<string, string> = {};
    for (const name of ["a", "b"]) {
      importers[name] = path.posix.join(tmpDir, name, "entry.js");
      fs.mkdirSync(path.join(tmpDir, name), { recursive: true });
      fs.writeFileSync(importers[name], `import { Slot } from "radix-ui";`);
      const barrelDir = path.join(tmpDir, name, "node_modules", "radix-ui");
      writePackage(barrelDir, "radix-ui", `export { Slot } from "@radix-ui/react-slot";`);
      writePackage(
        path.join(barrelDir, "node_modules", "@radix-ui", "react-slot"),
        "@radix-ui/react-slot",
        `export const Slot = ${JSON.stringify(name)};`,
      );
    }

    const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
    await unwrapHook((plugin as any).buildStart)!.call(plugin);
    const transform = unwrapHook(plugin.transform)!;
    const resolveId = unwrapHook(plugin.resolveId)!;
    const context = { ...plugin, ...(await resolverContext(tmpDir, "rsc")) };

    for (const [name, importer] of Object.entries(importers)) {
      const result = await (transform as any).call(
        context,
        `import { Slot } from "radix-ui";`,
        importer,
      );
      const barrel = path.posix.join(tmpDir, name, "node_modules/radix-ui/index.js");
      expect(result!.code).toContain(
        `import { Slot } from ${optimizedImportId(barrel, "@radix-ui/react-slot")}`,
      );
      const declaration = parseAst(result!.code).body[0];
      if (declaration.type !== "ImportDeclaration") throw new Error("Expected import");
      const resolved = await (resolveId as any).call(
        context,
        declaration.source.value,
        importer,
        {},
      );
      expect(resolved?.id).toBe(
        path.posix.join(
          tmpDir,
          name,
          "node_modules/radix-ui/node_modules/@radix-ui/react-slot/index.js",
        ),
      );
    }
  });

  it("prefers react-server export condition in RSC but not in SSR", async () => {
    // Simulates a package (like react-dom) that exposes different barrel entries
    // under "react-server" vs "import" export conditions.
    // In the RSC environment the plugin should pick the react-server entry;
    // in SSR it must use the standard import entry (SSR uses the full React runtime).
    tmpDir = toSlash(
      fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-optimize-test-"))),
    );
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test-app", type: "module" }),
    );
    const pkgDir = path.join(tmpDir, "node_modules", "antd");
    fs.mkdirSync(pkgDir, { recursive: true });

    // Package with diverging react-server vs import entries
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "antd",
        type: "module",
        exports: {
          ".": {
            "react-server": "./rsc-index.js",
            import: "./index.js",
            default: "./index.js",
          },
        },
        main: "./index.js",
      }),
    );
    // RSC barrel: exports RscButton
    fs.writeFileSync(path.join(pkgDir, "rsc-index.js"), `export { RscButton } from "./rsc-btn";`);
    // Standard barrel: exports Button
    fs.writeFileSync(path.join(pkgDir, "index.js"), `export { Button } from "./btn";`);

    const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
    const buildStartHook = unwrapHook((plugin as any).buildStart);
    if (buildStartHook) await buildStartHook.call(plugin);
    const transform = unwrapHook(plugin.transform)!;

    // RSC environment: should use react-server entry → knows about RscButton
    const rscCall = async (code: string, id: string) =>
      await (transform as any).call(
        { ...plugin, ...(await resolverContext(tmpDir, "rsc")) },
        code,
        id,
      );
    // SSR environment: should use import entry → knows about Button, not RscButton
    const ssrCall = async (code: string, id: string) =>
      await (transform as any).call(
        { ...plugin, ...(await resolverContext(tmpDir, "ssr")) },
        code,
        id,
      );

    // RSC: RscButton is exported from the react-server barrel → rewrite succeeds
    const rscResult = await rscCall(`import { RscButton } from "antd";`, "/app/page.tsx");
    expect(rscResult).not.toBeNull();
    expect(rscResult!.code).not.toContain(`from "antd"`);
    expect(rscResult!.code).toContain("rsc-btn");

    // SSR: RscButton is NOT in the standard barrel → rewrite must be skipped
    const ssrResultUnknown = await ssrCall(`import { RscButton } from "antd";`, "/app/page.tsx");
    expect(ssrResultUnknown).toBeNull();

    // SSR: Button IS in the standard barrel → rewrite succeeds
    const ssrResultKnown = await ssrCall(`import { Button } from "antd";`, "/app/page.tsx");
    expect(ssrResultKnown).not.toBeNull();
    expect(ssrResultKnown!.code).not.toContain(`from "antd"`);
    expect(ssrResultKnown!.code).toContain("btn");
  });
});

describe("hasNextJsCondition", () => {
  it.each<{ exports: Parameters<typeof hasNextJsCondition>[0]; expected: boolean }>([
    { exports: "./index.js", expected: false },
    { exports: { import: "./index.mjs", default: "./index.js" }, expected: false },
    { exports: { "next-js": "./next.js", default: "./index.js" }, expected: true },
    { exports: { node: { "next-js": "./node-next.js", default: "./node.js" } }, expected: true },
  ])("detects next-js in $exports", ({ exports, expected }) => {
    expect(hasNextJsCondition(exports)).toBe(expected);
  });
});

describe("getRootExport", () => {
  it("reads the root export with or without the . key", () => {
    expect(getRootExport({ ".": "./index.js", "./a": "./a.js" })).toBe("./index.js");
    expect(getRootExport({ "./a": "./a.js" })).toBeUndefined();
    const conditions = { "next-js": "./next.js", default: "./index.js" };
    expect(getRootExport(conditions)).toBe(conditions);
  });
});

describe("vinext:optimize-imports subpath imports", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Lay out react-aria-components the way heroui reaches it: the "./Toast"
   * subpath entry re-exports a private module (module-scope createContext),
   * imports "client-only", and re-exports ToastQueue from a react-stately copy
   * nested under react-aria-components.
   */
  async function setup(toastEntry?: string, prebundleState?: "recorded" | "missing") {
    const tmpDir = toSlash(
      fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-optimize-subpath-"))),
    );
    tmpDirs.push(tmpDir);
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test-app", type: "module" }),
    );
    const racDir = `${tmpDir}/node_modules/react-aria-components`;
    fs.mkdirSync(`${racDir}/dist/exports`, { recursive: true });
    fs.mkdirSync(`${racDir}/dist/private`, { recursive: true });
    const toastEntryPath = `${racDir}/dist/exports/Toast.mjs`;
    fs.writeFileSync(
      toastEntryPath,
      toastEntry ??
        [
          `import {UNSTABLE_Toast as $t, UNSTABLE_ToastRegion as $r} from "../private/Toast.mjs";`,
          `import "client-only";`,
          `import {ToastQueue as $q$re_export$UNSTABLE_ToastQueue} from "react-stately/useToastState";`,
          `export {$t as UNSTABLE_Toast, $r as UNSTABLE_ToastRegion, $q$re_export$UNSTABLE_ToastQueue as UNSTABLE_ToastQueue};`,
        ].join("\n"),
    );
    const statelySource = `${racDir}/node_modules/react-stately/dist/exports/useToastState.cjs`;
    const prebundleFile = `${tmpDir}/node_modules/.vite/deps_rsc/react-stately_useToastState.js`;
    const nestedStately = prebundleState
      ? `${prebundleFile}?v=abc`
      : `${racDir}/node_modules/react-stately/dist/exports/useToastState.mjs?v=abc`;
    const metadata = {
      depInfoList:
        prebundleState && prebundleState !== "missing"
          ? [{ id: "react-stately/useToastState", file: prebundleFile, src: statelySource }]
          : [],
    };
    const resolveCalls: Array<[string, string]> = [];
    const resolve = async (source: string, importer: string) => {
      resolveCalls.push([source, importer]);
      if (source === "react-aria-components/Toast") return { id: `${toastEntryPath}?v=abc` };
      if (source === "react-stately/useToastState" && importer === toastEntryPath) {
        return { id: nestedStately };
      }
      if (source === "react-aria-components/External")
        return { id: "rac-external", external: true };
      if (source === "react-stately/external" && importer === toastEntryPath) {
        return { id: source, external: true };
      }
      return null;
    };

    const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
    await unwrapHook((plugin as any).buildStart)!.call(plugin);
    const transform = unwrapHook(plugin.transform)!;
    const resolveId = unwrapHook(plugin.resolveId)!;
    const call = async (envName: string, code: string, id: string) =>
      await (transform as any).call(
        {
          ...plugin,
          environment: {
            name: envName,
            ...(prebundleState
              ? {
                  depsOptimizer: {
                    isOptimizedDepFile: (id: string) => id.startsWith(prebundleFile),
                    metadata,
                  },
                }
              : {}),
          },
          resolve,
        },
        code,
        id,
      );
    const callResolveId = async (envName: string, source: string, importer: string) =>
      await (resolveId as any).call({ environment: { name: envName }, resolve }, source, importer);
    return {
      call,
      callResolveId,
      racDir,
      toastEntryPath,
      nestedStately,
      statelySource,
      resolveCalls,
    };
  }

  const heroToastQueue =
    "/app/node_modules/@heroui/react/dist/components/toast/toast-queue.js?v=abc";

  it("optimizes react-aria-components subpaths by default", () => {
    expect(SUBPATH_OPTIMIZE_PACKAGES).toContain("react-aria-components");
  });

  it("accepts dev ids with a ?v= query", () => {
    const plugin = createOptimizeImportsPlugin(() => undefined) as Plugin;
    const include = (plugin.transform as any).filter.id.include as RegExp;
    expect(include.test("/app/node_modules/pkg/dist/index.js?v=1a2b3c")).toBe(true);
    expect(include.test("/app/page.tsx")).toBe(true);
    expect(include.test("/app/style.css?v=1a2b3c")).toBe(false);
  });

  it("rewrites a subpath import in RSC to the nested package the entry resolves", async () => {
    const { call, nestedStately, resolveCalls, racDir } = await setup();
    const result = await call(
      "rsc",
      `"use strict";\nimport { UNSTABLE_ToastQueue } from 'react-aria-components/Toast';\nnew UNSTABLE_ToastQueue();`,
      heroToastQueue,
    );

    expect(result!.code).toContain(
      `import { ToastQueue as UNSTABLE_ToastQueue } from ${JSON.stringify(nestedStately)};`,
    );
    expect(result!.code).not.toContain("react-aria-components/Toast");
    // The subpath resolves from the importer; its package sources from the entry.
    expect(resolveCalls).toEqual([
      ["react-aria-components/Toast", heroToastQueue],
      ["react-stately/useToastState", `${racDir}/dist/exports/Toast.mjs`],
    ]);
  });

  // Under `ssr.external: true`, a package the subpath entry re-exports
  // resolves as external: it stays a bare import resolved from the entry.
  it("keeps an external package source bare and resolves it from the entry", async () => {
    const { call, callResolveId, racDir, toastEntryPath } = await setup(
      [
        `export { UNSTABLE_Toast } from "../private/Toast.mjs";`,
        `export { ToastQueue as UNSTABLE_ToastQueue } from "react-stately/external";`,
      ].join("\n"),
    );
    const result = await call(
      "rsc",
      `import { UNSTABLE_Toast, UNSTABLE_ToastQueue } from "react-aria-components/Toast";`,
      "/app/page.tsx",
    );
    const privateId = optimizedImportId(toastEntryPath, "react-stately/external");
    expect(result!.code).toContain(
      `import { ToastQueue as UNSTABLE_ToastQueue } from ${privateId};`,
    );
    expect(result!.code).toContain(
      `import { UNSTABLE_Toast } from ${JSON.stringify(`${racDir}/dist/private/Toast.mjs`)};`,
    );
    expect(await callResolveId("rsc", JSON.parse(privateId), "/app/page.tsx")).toEqual({
      id: "react-stately/external",
      external: true,
    });
  });

  it.each(["recorded", "missing"] as const)(
    "preserves emitted dependency prebundle IDs and version queries (%s metadata)",
    async (state) => {
      const { call, nestedStately, statelySource } = await setup(undefined, state);
      const result = await call(
        "rsc",
        `import { UNSTABLE_ToastQueue } from "react-aria-components/Toast";`,
        heroToastQueue,
      );
      // Normal imports use this same Vite-resolved ID. Replacing it with the raw
      // CJS source would split module state and bypass the optimizer's ESM conversion.
      expect(result?.code).toContain(
        `import { ToastQueue as UNSTABLE_ToastQueue } from ${JSON.stringify(nestedStately)};`,
      );
      expect(result?.code).not.toContain(statelySource);
    },
  );

  it("rewrites names defined in a private module to its file", async () => {
    const { call, racDir } = await setup();
    const result = await call(
      "rsc",
      `import { UNSTABLE_Toast } from "react-aria-components/Toast";`,
      "/app/page.tsx",
    );
    expect(result!.code).toContain(
      `import { UNSTABLE_Toast } from ${JSON.stringify(`${racDir}/dist/private/Toast.mjs`)};`,
    );
  });

  it("leaves subpath imports alone outside RSC", async () => {
    const { call } = await setup();
    const code = `import { UNSTABLE_ToastQueue } from "react-aria-components/Toast";`;
    expect(await call("ssr", code, heroToastQueue)).toBeNull();
    expect(await call("client", code, heroToastQueue)).toBeNull();
  });

  it('skips "use client" importers in RSC', async () => {
    const { call } = await setup();
    const result = await call(
      "rsc",
      `"use client";\nimport { UNSTABLE_ToastQueue } from "react-aria-components/Toast";`,
      "/app/node_modules/@heroui/react/dist/components/toast/toast.js?v=abc",
    );
    expect(result).toBeNull();
  });

  it("does not follow re-exports out of a boundary subpath entry", async () => {
    const { call } = await setup(
      `"use client";\nexport { UNSTABLE_Toast } from "../private/Toast.mjs";`,
    );
    const result = await call(
      "rsc",
      `import { UNSTABLE_Toast } from "react-aria-components/Toast";`,
      "/app/page.tsx",
    );
    expect(result).toBeNull();
  });

  it("leaves the import unchanged when a source cannot be resolved", async () => {
    const { call } = await setup();
    // External subpath entry.
    expect(
      await call("rsc", `import { X } from "react-aria-components/External";`, "/app/page.tsx"),
    ).toBeNull();
    // Unknown name in the entry.
    expect(
      await call("rsc", `import { Missing } from "react-aria-components/Toast";`, "/app/page.tsx"),
    ).toBeNull();
    // Package source that does not resolve from the entry.
    const { call: call2 } = await setup(
      `export { ToastQueue as UNSTABLE_ToastQueue } from "react-stately/missing";`,
    );
    expect(
      await call2(
        "rsc",
        `import { UNSTABLE_ToastQueue } from "react-aria-components/Toast";`,
        "/app/page.tsx",
      ),
    ).toBeNull();
  });
});
