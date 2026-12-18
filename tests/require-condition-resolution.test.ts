import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { build } from "vite-plus";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  createRequireConditionResolutionPlugin,
  isConditionalRequireScriptModuleId,
} from "../packages/vinext/src/plugins/require-condition-resolution.js";

// Ported from Next.js: test/e2e/app-dir/client-module-with-package-type/index.test.ts
// https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/client-module-with-package-type/index.test.ts

type TestResolve = (
  specifier: string,
  importer: string,
  isRequire: boolean,
) => Promise<string | undefined>;
type TestFilter = (id: string, code: string) => boolean | undefined;

function createPlugin(
  resolve: TestResolve,
  filter: TestFilter = (id) => (isConditionalRequireScriptModuleId(id) ? true : undefined),
) {
  const createResolver = vi.fn(
    (_config: unknown, options?: { isRequire?: boolean }) =>
      (_environment: unknown, specifier: string, importer?: string) =>
        resolve(specifier, importer ?? "", options?.isRequire === true),
  );
  const plugin = createRequireConditionResolutionPlugin(createResolver as never, filter);
  const configResolved = plugin.configResolved;
  if (typeof configResolved !== "function") throw new Error("missing configResolved hook");
  void configResolved.call({} as never, {} as never);
  return plugin;
}

function getTransform(plugin: ReturnType<typeof createPlugin>) {
  const hook = plugin.transform;
  const handler = typeof hook === "function" ? hook : hook?.handler;
  if (!handler) throw new Error("missing transform hook");
  return async (code: string, id: string) => {
    const moduleType = id.endsWith(".tsx") ? "tsx" : /\.c?ts$/.test(id) ? "ts" : "js";
    const result = await handler.call({ environment: {} } as never, code, id, {
      moduleType,
      rawId: id,
      attributes: {},
    });
    if (typeof result === "string") throw new Error("expected transform result with code");
    return result;
  };
}

function loadTarget(plugin: ReturnType<typeof createPlugin>, id: string, addWatchFile = vi.fn()) {
  const load = plugin.load;
  if (typeof load !== "function") throw new Error("expected function load hook");
  return load.call({ addWatchFile } as never, id, { rawId: id, attributes: {} });
}

function createTransform(resolve: TestResolve, filter?: TestFilter) {
  return getTransform(createPlugin(resolve, filter));
}

describe("vinext:require-condition-resolution", () => {
  it("pre-resolves package require calls with the require import kind", async () => {
    const resolve = vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) =>
      isRequire ? "/app/node_modules/library/index.cjs" : "/app/node_modules/library/index.mjs",
    );
    const transform = createTransform(resolve);

    const result = await transform(
      `const Library = require("library");\nexport default Library;`,
      "/app/page.tsx",
    );

    expect(resolve).toHaveBeenCalledWith("library", "/app/page.tsx", true);
    expect(resolve).toHaveBeenCalledWith("library", "/app/page.tsx", false);
    expect(result?.code).toContain(
      'require("/app/node_modules/library/index.cjs.vinext-require.js")',
    );
  });

  it("skips ordinary node_modules that the CommonJS transform ignores", async () => {
    const resolve = vi.fn(async () => "/app/node_modules/nested/index.cjs");
    const transform = createTransform(resolve);

    expect(
      await transform(
        `module.exports = require("nested");`,
        "/app/node_modules/dependency/index.js",
      ),
    ).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each(["cjs", "cts"])(
    "skips project .%s files that the CommonJS transform ignores",
    async (extension) => {
      const resolve = vi.fn(async () => "/app/node_modules/library/index.cjs");
      const filter = vi.fn((id: string) =>
        /\.c[jt]s$/i.test(id) && !id.includes("node_modules") ? false : undefined,
      );
      const transform = createTransform(resolve, filter);

      const code = `module.exports = require("library");`;
      expect(await transform(code, `/app/config.${extension}`)).toBeNull();
      expect(filter).toHaveBeenCalledWith(`/app/config.${extension}`, code, expect.anything());
      expect(resolve).not.toHaveBeenCalled();
    },
  );

  // The CommonJS transform also converts dependency modules it recognizes from
  // their source (CommonJS "use client" modules), so the filter gets the code.
  it("pre-resolves dependency modules the filter accepts from their source", async () => {
    const resolve = vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) =>
      isRequire ? "/app/node_modules/library/index.cjs" : "/app/node_modules/library/index.mjs",
    );
    const id = "/app/node_modules/client-package/client.js";
    const filter = vi.fn((_id: string, code: string) =>
      code.includes("use client") ? true : undefined,
    );
    const transform = createTransform(resolve, filter);

    expect(await transform(`exports.Library = require("library");`, id)).toBeNull();
    const result = await transform(
      `"use strict";\n'use client';\nexports.Library = require("library");`,
      id,
    );
    expect(result?.code).toContain(
      'require("/app/node_modules/library/index.cjs.vinext-require.js")',
    );
  });

  // vite-plugin-commonjs hoists each of these calls into a static import
  // (tests/commonjs-syntax.test.ts), so the hook's native code filter has to
  // let every one through.
  it("reaches every require call form through its native hook filter", async () => {
    const sources = [
      `require("library");`,
      `require /* c */ ("library");`,
      `require // c\n("library");`,
      `(require)("library");`,
      `( (require /* c */ ) )("library");`,
      `require?.("library");`,
      `requir\\u0065("library");`,
    ];
    const modules = new Map(sources.map((code, index) => [`/virtual/module-${index}.js`, code]));
    const plugin = createPlugin(async (_specifier, _importer, isRequire) =>
      isRequire ? "/app/node_modules/library/index.cjs" : "/app/node_modules/library/index.mjs",
    );
    const transformed = new Map<string, string>();
    await build({
      configFile: false,
      logLevel: "silent",
      root: import.meta.dirname,
      build: { write: false, rolldownOptions: { input: [...modules.keys()] } },
      plugins: [
        {
          name: "test:modules",
          resolveId: (id) => (modules.has(id) ? id : null),
          load: (id) => modules.get(id),
        },
        plugin,
        {
          name: "test:capture",
          transform: {
            filter: { id: /^\/virtual\// },
            handler(code, id) {
              transformed.set(id, code);
              // The synthetic targets don't exist on disk.
              return "export {};";
            },
          },
        },
      ],
    });

    for (const id of modules.keys()) {
      expect(transformed.get(id), id).toContain(
        '"/app/node_modules/library/index.cjs.vinext-require.js"',
      );
    }
  });

  it("resolves import and require branches independently", async () => {
    const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) =>
      isRequire
        ? `/app/node_modules/${specifier}/index.cjs`
        : `/app/node_modules/${specifier}/index.mjs`,
    );
    const transform = createTransform(resolve);

    const result = await transform(
      `import Library from "library";\nconst RequiredLibrary = require("library");`,
      "/app/page.tsx",
    );

    expect(result?.code).toContain('import Library from "library"');
    expect(result?.code).toContain(
      'require("/app/node_modules/library/index.cjs.vinext-require.js")',
    );
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("does not rewrite a lexically bound require function", async () => {
    const resolve = vi.fn(async () => "/app/node_modules/library/index.cjs");
    const transform = createTransform(resolve);

    const result = await transform(
      `function load(require: (id: string) => unknown) { return require("library"); }`,
      "/app/page.ts",
    );

    expect(result).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("leaves relative, external, and unresolved requires unchanged", async () => {
    const resolve = vi.fn(async (specifier: string) => {
      if (specifier === "external") return specifier;
      return undefined;
    });
    const transform = createTransform(resolve);

    const result = await transform(
      `require("./local"); require("external"); require("missing");`,
      "/app/page.js",
    );

    expect(result).toBeNull();
    expect(resolve).toHaveBeenCalledTimes(4);
  });

  it("leaves packages with the same import and require entry untouched", async () => {
    const resolve = vi.fn(async () => "/app/node_modules/library/index.js");
    const transform = createTransform(resolve);

    const result = await transform(`require("library");`, "/app/page.js");

    expect(result).toBeNull();
  });

  it("ignores query-only differences for the same resolved entry", async () => {
    const resolve = vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) =>
      isRequire
        ? "/app/node_modules/library/index.js?require"
        : "/app/node_modules/library/index.js?import",
    );
    const transform = createTransform(resolve);

    const result = await transform(`require("library");`, "/app/page.js");

    expect(result).toBeNull();
  });

  it("loads the selected CJS source through its synthetic JavaScript identity", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vinext-require-condition-"));
    try {
      const target = path.join(root, "index.cjs");
      await writeFile(target, `"use client"; module.exports = () => "cjs";\n`);
      const plugin = createPlugin(
        vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) =>
          isRequire ? target : `${target}.mjs`,
        ),
      );
      const transform = getTransform(plugin);
      const transformed = await transform(`require("library");`, path.join(root, "page.tsx"));
      const virtualId = `${target}.vinext-require.js`;
      expect(transformed?.code).toContain(JSON.stringify(virtualId));

      const resolveId = plugin.resolveId;
      expect(typeof resolveId).toBe("function");
      expect(await (resolveId as Function).call({} as never, virtualId)).toBe(virtualId);

      const addWatchFile = vi.fn();
      expect(await loadTarget(plugin, virtualId, addWatchFile)).toEqual({
        code: `"use client"; module.exports = () => "cjs";\n`,
        moduleType: "js",
      });
      expect(addWatchFile).toHaveBeenCalledWith(target);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rewrites nested package requires in synthetic targets", async () => {
    const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) =>
      isRequire
        ? `/app/node_modules/${specifier}/index.cjs`
        : `/app/node_modules/${specifier}/index.mjs`,
    );
    const transform = createTransform(resolve);

    const outer = await transform(`module.exports = require("outer");`, "/app/page.tsx");
    const outerId = "/app/node_modules/outer/index.cjs.vinext-require.js";
    expect(outer?.code).toContain(JSON.stringify(outerId));

    const inner = await transform(`module.exports = require("inner");`, outerId);
    expect(inner?.code).toContain(
      JSON.stringify("/app/node_modules/inner/index.cjs.vinext-require.js"),
    );
  });

  it("preserves JSON module typing for a conditional require target", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vinext-require-condition-json-"));
    try {
      const target = path.join(root, "data.json");
      await writeFile(target, `{"condition":"require"}\n`);
      const plugin = createPlugin(
        vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) =>
          isRequire ? target : path.join(root, "data.js"),
        ),
      );
      const transform = getTransform(plugin);
      const transformed = await transform(`require("library");`, path.join(root, "page.tsx"));
      const virtualId = `${target}.vinext-require.json`;
      expect(transformed?.code).toContain(JSON.stringify(virtualId));

      expect(await loadTarget(plugin, virtualId)).toEqual({
        code: `{"condition":"require"}\n`,
        moduleType: "json",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("defers stale synthetic targets to Vite's contextual load error", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vinext-require-condition-stale-"));
    try {
      const target = path.join(root, "missing.cjs");
      const plugin = createPlugin(
        vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) =>
          isRequire ? target : path.join(root, "index.mjs"),
        ),
      );
      const transform = getTransform(plugin);
      await transform(`require("library");`, path.join(root, "page.tsx"));

      expect(await loadTarget(plugin, `${target}.vinext-require.js`)).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
