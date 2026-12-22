import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
type TestFilter = (id: string) => boolean | undefined;

function createPlugin(
  resolve: TestResolve,
  filter: TestFilter = (id) => (isConditionalRequireScriptModuleId(id) ? true : undefined),
  defersResolutionErrors?: (id: string) => boolean,
  leavesFunctionScopedRequires?: (id: string) => boolean,
) {
  const createResolver = vi.fn(
    (_config: unknown, options?: { isRequire?: boolean }) =>
      (_environment: unknown, specifier: string, importer?: string) =>
        resolve(specifier, importer ?? "", options?.isRequire === true),
  );
  const plugin = createRequireConditionResolutionPlugin(
    createResolver as never,
    filter,
    undefined,
    defersResolutionErrors,
    leavesFunctionScopedRequires,
  );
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

      expect(
        await transform(`module.exports = require("library");`, `/app/config.${extension}`),
      ).toBeNull();
      expect(filter).toHaveBeenCalledWith(`/app/config.${extension}`, expect.anything());
      expect(resolve).not.toHaveBeenCalled();
    },
  );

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

  it("leaves require calls inside functions to the bundler where the caller says so", async () => {
    const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) =>
      isRequire
        ? `/app/node_modules/${specifier}/index.cjs`
        : `/app/node_modules/${specifier}/index.mjs`,
    );
    const code = [
      `const Eager = require("eager");`,
      `function load() { return require("lazy"); }`,
      `const loadArrow = (value = require("param")) => value;`,
      `function loadOptional() { return require?.("optional"); }`,
      `class Service { field = require("field"); static shared = require("static"); }`,
    ].join("\n");

    const kept = await getTransform(createPlugin(resolve, undefined, undefined, () => true))(
      code,
      "/app/page.ts",
    );
    expect(kept?.code).toContain('require("/app/node_modules/eager/index.cjs.vinext-require.js")');
    expect(kept?.code).toContain('require("lazy")');
    expect(kept?.code).toContain('require("param")');
    expect(kept?.code).toContain('require?.("optional")');
    expect(kept?.code).toContain('require("field")');
    expect(kept?.code).toContain('require("/app/node_modules/static/index.cjs.vinext-require.js")');
    expect(resolve).not.toHaveBeenCalledWith("lazy", expect.anything(), expect.anything());
    expect(resolve).not.toHaveBeenCalledWith("param", expect.anything(), expect.anything());
    expect(resolve).not.toHaveBeenCalledWith("optional", expect.anything(), expect.anything());
    expect(resolve).not.toHaveBeenCalledWith("field", expect.anything(), expect.anything());

    const rewritten = await getTransform(createPlugin(resolve))(code, "/app/page.ts");
    expect(rewritten?.code).toContain(
      'require("/app/node_modules/lazy/index.cjs.vinext-require.js")',
    );
  });

  it("pre-resolves calls in a hoisted multi-argument require(), which stay hoisted", async () => {
    const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) =>
      isRequire
        ? `/app/node_modules/${specifier}/index.cjs`
        : `/app/node_modules/${specifier}/index.mjs`,
    );
    const code = [
      `function load() { return require("./outer", require("argument"), () => require("nested")); }`,
      `function loadLazy() { return require("lazy"); }`,
    ].join("\n");

    const kept = await getTransform(createPlugin(resolve, undefined, undefined, () => true))(
      code,
      "/app/page.ts",
    );
    expect(kept?.code).toContain(
      'require("/app/node_modules/argument/index.cjs.vinext-require.js")',
    );
    expect(kept?.code).toContain('require("/app/node_modules/nested/index.cjs.vinext-require.js")');
    expect(kept?.code).toContain('require("lazy")');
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

  it("defers a failing require resolution only in modules the caller defers errors for", async () => {
    const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) => {
      if (isRequire) throw new Error(`Missing "." specifier in "${specifier}" package`);
      return "/node_modules/import-only/index.js";
    });
    const code = `try { require("import-only"); } catch {}`;

    // Elsewhere (builds, the client) the transform fails, as before.
    await expect(createTransform(resolve, () => true)(code, "/app/page.cjs")).rejects.toThrow(
      'Missing "." specifier',
    );

    // Where vinext:commonjs-module-runner converts the module, the call
    // points at a module that throws the error where the require() runs.
    const plugin = createPlugin(
      resolve,
      () => true,
      () => true,
    );
    const result = await getTransform(plugin)(code, "/node_modules/dep/index.js");
    const failureLiteral = /require\(("[^"]*vinext-require-error:\d+\.js")\)/.exec(
      String(result?.code ?? ""),
    )?.[1];
    expect(failureLiteral).toBeDefined();
    const loaded = await loadTarget(plugin, JSON.parse(failureLiteral ?? '""') as string);
    expect(loaded).toMatchObject({ code: expect.stringContaining("throw error;") });
    expect(JSON.stringify(loaded)).toContain("ERR_PACKAGE_PATH_NOT_EXPORTED");
  });

  it.each([
    {
      // The imports map defines `#internal` without a `require` condition.
      name: "an imports entry without a require condition",
      message: 'No known conditions for "#internal" specifier in "dep" package',
      code: "ERR_PACKAGE_IMPORT_NOT_DEFINED",
      otherCode: "ERR_PACKAGE_PATH_NOT_EXPORTED",
      errorClass: "TypeError",
    },
    {
      // `"#internal": "import-only"` resolves; the package it names then has
      // no `require` export, as Node's require reports it.
      name: "an imports alias of an import-only package",
      message:
        '"." is not exported under the conditions ["node", "require"] from package /node_modules/import-only',
      code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
      otherCode: "ERR_PACKAGE_IMPORT_NOT_DEFINED",
      errorClass: "Error",
    },
  ])(
    "gives a failing # require through $name Node's $code, as a $errorClass",
    async ({ message, code, otherCode, errorClass }) => {
      const resolve = vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) => {
        if (isRequire) throw new Error(message);
        return "/node_modules/dep/internal.js";
      });
      const plugin = createPlugin(
        resolve,
        () => true,
        () => true,
      );
      const result = await getTransform(plugin)(
        `try { require("#internal"); } catch {}`,
        "/node_modules/dep/index.js",
      );
      const failureLiteral = /require\(("[^"]*vinext-require-error:\d+\.js")\)/.exec(
        String(result?.code ?? ""),
      )?.[1];
      expect(failureLiteral).toBeDefined();
      const loaded = await loadTarget(plugin, JSON.parse(failureLiteral ?? '""') as string);
      expect(JSON.stringify(loaded)).toContain(code);
      expect(JSON.stringify(loaded)).not.toContain(otherCode);
      expect(loaded).toMatchObject({
        code: expect.stringContaining(`const error = new ${errorClass}(`),
      });
    },
  );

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
