import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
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
// The plugin context's `this.resolve`: the environment's whole plugin pipeline.
type TestPipelineResolve = (
  specifier: string,
  importer: string,
) => Promise<{ id: string; external?: boolean; meta?: Record<string, unknown> } | null>;

// Without other plugins, the pipeline resolves as Vite's import resolver does.
const pipelineResolvers = new WeakMap<object, TestPipelineResolve>();

function createPlugin(
  resolve: TestResolve,
  filter: TestFilter = (id) => (isConditionalRequireScriptModuleId(id) ? true : undefined),
  defersResolutionErrors?: (id: string) => boolean,
  onRewrite?: Parameters<typeof createRequireConditionResolutionPlugin>[4],
  rewritesToRealTarget?: (id: string) => boolean,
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
    onRewrite,
    rewritesToRealTarget,
  );
  const configResolved = plugin.configResolved;
  if (typeof configResolved !== "function") throw new Error("missing configResolved hook");
  void configResolved.call({} as never, {} as never);
  pipelineResolvers.set(plugin, async (specifier, importer) => {
    const resolved = await resolve(specifier, importer, false);
    return resolved ? { id: resolved } : null;
  });
  return plugin;
}

function getTransform(
  plugin: ReturnType<typeof createPlugin>,
  pipeline?: TestPipelineResolve,
  environment: object = {},
) {
  const hook = plugin.transform;
  const handler = typeof hook === "function" ? hook : hook?.handler;
  if (!handler) throw new Error("missing transform hook");
  const resolve = pipeline ?? pipelineResolvers.get(plugin);
  return async (code: string, id: string) => {
    const moduleType = id.endsWith(".tsx") ? "tsx" : /\.c?ts$/.test(id) ? "ts" : "js";
    const context = {
      environment,
      resolve: async (specifier: string, importer: string) =>
        resolve ? resolve(specifier, importer) : null,
    };
    const result = await handler.call(context as never, code, id, {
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

  // vinext hands the filter's classification of a module on to the CommonJS
  // transform, which then sees the rewritten code.
  it("reports the code it rewrites and what it rewrote it to", async () => {
    const resolve = vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) =>
      isRequire ? "/app/node_modules/library/index.cjs" : "/app/node_modules/library/index.mjs",
    );
    const onRewrite = vi.fn();
    const transform = getTransform(createPlugin(resolve, () => true, undefined, onRewrite));
    const id = "/app/node_modules/client-package/client.js";

    expect(await transform(`exports.Path = require("node:path");`, id)).toBeNull();
    expect(onRewrite).not.toHaveBeenCalled();

    const code = `"use strict";\n'use client';\nexports.Library = require("library");`;
    const result = await transform(code, `${id}?v=1`);
    expect(onRewrite).toHaveBeenCalledOnce();
    expect(onRewrite).toHaveBeenCalledWith(id, expect.anything(), code, result?.code);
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

  // In App Router dev, plugin-rsc turns a dependency's require() into an
  // import of whatever specifier it holds and converts the file it loads as
  // any other dependency file, so the call points at the real target file.
  it("points a require at its real target file in modules the caller names", async () => {
    const targets: Record<string, string> = {
      library: "/app/node_modules/library/index.cjs",
      data: "/app/node_modules/data/data.json",
      extensionless: "/app/node_modules/extensionless/main",
      // Without an extension, in a directory named like a file.
      dotted: "/app/node_modules/dotted/dist.js/main",
      quoted: '/app/"quoted"/node_modules/quoted/index.cjs',
      uppercase: "/app/node_modules/uppercase/INDEX.CJS",
    };
    const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) =>
      isRequire ? targets[specifier] : `/app/node_modules/${specifier}/index.mjs`,
    );
    const plugin = createPlugin(
      resolve,
      () => true,
      () => true,
      undefined,
      (id) => id.startsWith("/app/node_modules/dependency/"),
    );
    const code = [
      `const library = require("library");`,
      `const data = require("data");`,
      `const extensionless = require("extensionless");`,
      `const dotted = require("dotted");`,
      `const quoted = require("quoted");`,
      `const uppercase = require("uppercase");`,
    ].join("\n");

    const result = await getTransform(plugin)(code, "/app/node_modules/dependency/index.js");
    expect(result?.code).toContain('require("/app/node_modules/library/index.cjs")');
    expect(result?.code).toContain('require("/app/node_modules/data/data.json")');
    // A target Vite wouldn't load as Node does keeps the import resolution,
    // as before, and so does one vite-plugin-commonjs couldn't quote: it
    // writes the literal's value back between double quotes unescaped.
    expect(result?.code).toContain('require("extensionless")');
    expect(result?.code).toContain('require("dotted")');
    expect(result?.code).toContain('require("quoted")');
    // Both converters match extensions in lowercase only, so an uppercase
    // one would load unconverted.
    expect(result?.code).toContain('require("uppercase")');
    expect(result?.code).not.toContain("vinext-require");
  });

  // vite-plugin-commonjs converts a linked module outside node_modules, and
  // the synthetic target too, so such a target keeps that, as before.
  it("gives a linked module's target that can't be imported by its real path a synthetic target", async () => {
    const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) =>
      isRequire
        ? `/workspace/node_modules/${specifier}/main`
        : `/workspace/node_modules/${specifier}/index.mjs`,
    );
    const plugin = createPlugin(
      resolve,
      () => true,
      () => true,
      undefined,
      () => true,
    );
    for (const importer of [
      "/workspace/linked/index.js",
      // A directory whose name only contains `node_modules`.
      "/workspace/packages/node_modules-helper/index.js",
    ]) {
      const result = await getTransform(plugin)(
        `module.exports = require("extensionless");`,
        importer,
      );
      expect(result?.code).toContain(
        'require("/workspace/node_modules/extensionless/main.vinext-require.js")',
      );
    }
  });

  // The converter's import goes through every plugin of the environment,
  // while Vite's resolvers here run only its own: a plugin's resolution of the
  // specifier stands, whether or not the `require` resolution fails.
  it("keeps a specifier a plugin resolves itself, in modules the caller names", async () => {
    const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) => {
      if (isRequire && specifier === "import-only") {
        throw new Error('Missing "." specifier in "import-only" package');
      }
      return isRequire
        ? `/app/node_modules/${specifier}/index.cjs`
        : `/app/node_modules/${specifier}/index.mjs`;
    });
    const plugin = createPlugin(
      resolve,
      () => true,
      () => true,
      undefined,
      () => true,
    );
    const pipeline = vi.fn(async (specifier: string) => ({
      id:
        specifier === "library" ? "\0virtual:library" : `/app/node_modules/${specifier}/index.mjs`,
    }));
    const result = await getTransform(plugin, pipeline)(
      [
        `const library = require("library");`,
        `const other = require("other");`,
        `try { require("import-only"); } catch {}`,
      ].join("\n"),
      "/app/node_modules/dependency/index.js",
    );
    expect(result?.code).toContain('require("library")');
    expect(result?.code).toContain('require("/app/node_modules/other/index.cjs")');
    expect(result?.code).not.toContain('require("import-only")');

    pipeline.mockImplementation(async (specifier: string) => ({
      id: specifier === "import-only" ? "\0virtual:import-only" : `/app/node_modules/x.mjs`,
    }));
    const overridden = await getTransform(plugin, pipeline)(
      `try { require("import-only"); } catch {}`,
      "/app/node_modules/dependency/index.js",
    );
    expect(overridden).toBeNull();
  });

  it("keeps a specifier the pipeline resolves to another id or an external, and its failures", async () => {
    const requireOnlyError = (specifier: string) =>
      `No known conditions for "." specifier in "${specifier}" package`;
    const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) => {
      if (!isRequire && specifier.startsWith("require-only")) {
        throw new Error(requireOnlyError(specifier));
      }
      return isRequire
        ? `/app/node_modules/${specifier}/index.cjs`
        : `/app/node_modules/${specifier}/index.mjs`;
    });
    const plugin = createPlugin(
      resolve,
      () => true,
      () => true,
      undefined,
      () => true,
    );
    const pipeline = vi.fn(async (specifier: string) => {
      // Vite's resolver, in the pipeline, fails with the same error as above.
      if (specifier === "require-only") throw new Error(requireOnlyError(specifier));
      // A plugin fails first, with an error of its own or one wrapping
      // Vite's message.
      if (specifier === "require-only-plugin" || specifier === "throwing") {
        throw new Error(`cannot resolve ${specifier}`);
      }
      if (specifier === "require-only-wrapped") {
        throw new Error(`cannot resolve ${specifier}: ${requireOnlyError(specifier)}`);
      }
      if (specifier === "external") return { id: specifier, external: true };
      // Vite's own version query, the optimizer's hash, is still its
      // resolution; a plugin's `v` of another value is another module.
      if (specifier === "versioned") return { id: `/app/node_modules/versioned/index.mjs?v=1a2b` };
      if (specifier === "custom-version") {
        return { id: `/app/node_modules/custom-version/index.mjs?v=custom` };
      }
      // Vite's `v` with a plugin's own `v` besides it.
      if (specifier === "two-versions") {
        return { id: `/app/node_modules/two-versions/index.mjs?v=1a2b&v=custom` };
      }
      // Another module than Vite's own resolution, by its query only.
      return { id: `/app/node_modules/${specifier}/index.mjs?custom` };
    });
    const environment = {
      mode: "dev",
      depsOptimizer: { metadata: { browserHash: "1a2b" }, isOptimizedDepFile: () => false },
    };
    const transform = getTransform(plugin, pipeline, environment);
    const result = await transform(
      [
        `const queried = require("queried");`,
        `const external = require("external");`,
        `const requireOnly = require("require-only");`,
        `const versioned = require("versioned");`,
        `const customVersion = require("custom-version");`,
        `const twoVersions = require("two-versions");`,
      ].join("\n"),
      "/app/node_modules/dependency/index.js",
    );
    expect(result?.code).toContain('require("/app/node_modules/versioned/index.cjs")');
    expect(result?.code).toContain('require("custom-version")');
    expect(result?.code).toContain('require("two-versions")');
    expect(result?.code).toContain('require("queried")');
    expect(result?.code).toContain('require("external")');
    expect(result?.code).toContain('require("/app/node_modules/require-only/index.cjs")');

    // A plugin that throws fails the transform, as it would have failed the
    // converter's import, whether or not Vite's import resolution fails too.
    for (const specifier of ["throwing", "require-only-plugin", "require-only-wrapped"]) {
      await expect(
        transform(`require("${specifier}");`, "/app/node_modules/dependency/index.js"),
      ).rejects.toThrow(`cannot resolve ${specifier}`);
    }
  });

  // Node's syntax detection, and plugin-rsc's CommonJS transform, read a file
  // with module syntax as an ES module, which no converter handles.
  it.each([
    [
      "an export",
      `export const library = typeof require === "function" ? require("library") : null;`,
    ],
    ["an import", `import "side-effect";\ntry { require("library"); } catch {}`],
    ["import.meta", `const url = import.meta.url;\ntry { require("library"); } catch {}`],
  ])("leaves a module with %s alone in modules the caller names", async (_name, code) => {
    const resolve = vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) => {
      if (isRequire) throw new Error('Missing "." specifier in "library" package');
      return "/app/node_modules/library/index.mjs";
    });
    const plugin = createPlugin(
      resolve,
      () => true,
      () => true,
      undefined,
      () => true,
    );
    expect(await getTransform(plugin)(code, "/app/node_modules/dependency/index.js")).toBeNull();
  });

  // vite-plugin-commonjs converts a linked file's require() next to module
  // syntax too, so it keeps the synthetic target it had before.
  it("gives a linked module with module syntax a synthetic target", async () => {
    const resolve = vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) =>
      isRequire
        ? "/workspace/node_modules/library/index.cjs"
        : "/workspace/node_modules/library/index.mjs",
    );
    const plugin = createPlugin(
      resolve,
      () => true,
      () => true,
      undefined,
      () => true,
    );
    const result = await getTransform(plugin)(
      `const library = require("library");\nexport { library };`,
      "/workspace/linked/index.js",
    );
    expect(result?.code).toContain(
      'require("/workspace/node_modules/library/index.cjs.vinext-require.js")',
    );
  });

  // Only a plain resolution to the file Vite resolved is Vite's own: a
  // prebundled copy, whose source can't be told apart from a plugin's
  // redirect, and a result carrying a plugin's metadata keep the specifier.
  it("keeps a specifier the pipeline resolves to a prebundled copy or with metadata", async () => {
    const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) =>
      isRequire
        ? `/app/node_modules/${specifier}/index.cjs`
        : `/app/node_modules/${specifier}/index.mjs`,
    );
    const plugin = createPlugin(
      resolve,
      () => true,
      () => true,
      undefined,
      () => true,
    );
    const pipeline = vi.fn(async (specifier: string) => {
      if (specifier === "prebundled") return { id: "/app/.vite/deps/prebundled.js?v=1a2b" };
      if (specifier === "redirected") return { id: "/app/.vite/deps/replacement.js?v=1a2b" };
      const id = `/app/node_modules/${specifier}/index.mjs?v=1a2b`;
      return specifier === "with-meta" ? { id, meta: { plugin: { custom: true } } } : { id };
    });
    const environment = {
      mode: "dev",
      depsOptimizer: {
        metadata: { browserHash: "1a2b" },
        isOptimizedDepFile: (id: string) => id.startsWith("/app/.vite/deps/"),
      },
    };
    const result = await getTransform(
      plugin,
      pipeline,
      environment,
    )(
      [
        `const prebundled = require("prebundled");`,
        `const redirected = require("redirected");`,
        `const withMeta = require("with-meta");`,
        `const plain = require("plain");`,
      ].join("\n"),
      "/app/node_modules/dependency/index.js",
    );
    expect(result?.code).toContain('require("prebundled")');
    expect(result?.code).toContain('require("redirected")');
    expect(result?.code).toContain('require("with-meta")');
    expect(result?.code).toContain('require("/app/node_modules/plain/index.cjs")');
  });

  // Vite's TypeScript transform erases type-only declarations before any
  // CommonJS converter sees the file, so they aren't module syntax.
  it("rewrites a TypeScript module whose only module syntax is type-only", async () => {
    const resolve = vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) =>
      isRequire ? "/app/node_modules/library/index.cjs" : "/app/node_modules/library/index.mjs",
    );
    const plugin = createPlugin(
      resolve,
      () => true,
      () => true,
      undefined,
      () => true,
    );
    const code = [
      `import type { Options } from "./types";`,
      `import { type Helper } from "./helper";`,
      `export type Result = Options;`,
      `export interface Shape {}`,
      `export { type Exported } from "./exported";`,
      `export type * from "./all-types";`,
      `export default interface DefaultShape {}`,
      `const library: Helper = require("library");`,
      `module.exports = { library, file: __filename };`,
    ].join("\n");

    const result = await getTransform(plugin)(code, "/app/node_modules/dependency/index.ts");
    expect(result?.code).toContain('require("/app/node_modules/library/index.cjs")');
  });

  // Vite lowers TypeScript's CommonJS forms to `module.exports` and
  // `require()`, so a module with them stays CommonJS. An exported
  // `import x = require()` lowers to an `export const`, which is ESM.
  it.each([
    ["export =", `export = { library: require("library") };`, true],
    ["import x = require()", `import other = require("other");\nrequire("library");`, true],
    [
      "export import x = require()",
      `export import other = require("other");\nrequire("library");`,
      false,
    ],
  ])(
    "treats a TypeScript module with %s by what Vite lowers it to",
    async (_name, code, rewrites) => {
      const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) =>
        specifier === "library"
          ? isRequire
            ? "/app/node_modules/library/index.cjs"
            : "/app/node_modules/library/index.mjs"
          : "/app/node_modules/other/index.js",
      );
      const plugin = createPlugin(
        resolve,
        () => true,
        () => true,
        undefined,
        () => true,
      );
      const result = await getTransform(plugin)(code, "/app/node_modules/dependency/index.ts");
      if (rewrites) {
        expect(result?.code).toContain('require("/app/node_modules/library/index.cjs")');
      } else {
        expect(result).toBeNull();
      }
    },
  );

  // The converters there hoist a require() inside a function to the module's
  // top, so a module that throws can't stand in for it: the call throws
  // Node's error where it runs, and imports nothing.
  it.each([
    {
      message: 'Missing "." specifier in "import-only" package',
      code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
      errorClass: Error,
    },
    {
      message: 'No known conditions for "#internal" specifier in "dependency" package',
      code: "ERR_PACKAGE_IMPORT_NOT_DEFINED",
      errorClass: TypeError,
    },
    {
      // Vite's message for a `require` target outside the package.
      message: `Invalid "exports" target "../outside.cjs" defined for '.' in the package config /app/node_modules/import-only/package.json`,
      code: "ERR_INVALID_PACKAGE_TARGET",
      errorClass: Error,
    },
  ])(
    "throws Node's $code where a failing require runs, in modules the caller names",
    async ({ message, code, errorClass }) => {
      const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) => {
        if (isRequire) throw new Error(message);
        return `/app/node_modules/${specifier}/index.js`;
      });
      const plugin = createPlugin(
        resolve,
        () => true,
        () => true,
        undefined,
        () => true,
      );
      const source = [
        `function load() {`,
        `  try { return require("import-only"); } catch (error) { return error; }`,
        `}`,
        `module.exports = load;`,
      ].join("\n");

      const result = await getTransform(plugin)(source, "/app/node_modules/dependency/index.js");
      const transformed = String(result?.code ?? "");
      expect(transformed).not.toMatch(/require\(/);
      expect(transformed).not.toContain("vinext-require-error");

      const module = { exports: undefined as unknown };
      const requireFake = vi.fn();
      const context = vm.createContext({ module, require: requireFake });
      // The context's own intrinsic class, which the error is made from.
      const intrinsic: unknown = vm.runInContext(errorClass.name, context);
      vm.runInContext(transformed, context);
      // Nothing throws until the call runs.
      expect(typeof module.exports).toBe("function");
      const error = (module.exports as () => unknown)();
      expect(Object.getPrototypeOf(error).constructor).toBe(intrinsic);
      expect(error).toMatchObject({ message, code });
      expect(requireFake).not.toHaveBeenCalled();
    },
  );

  // A failure Node's error can't be told for (a malformed package.json, which
  // Vite reports as a JSON parse error) keeps its specifier, and the
  // converter's import, as before.
  it("keeps the specifier of a require that fails in another way, in modules the caller names", async () => {
    const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) => {
      if (isRequire) throw new Error("Unexpected token } in JSON at position 12");
      return `/app/node_modules/${specifier}/index.js`;
    });
    const plugin = createPlugin(
      resolve,
      () => true,
      () => true,
      undefined,
      () => true,
    );
    const result = await getTransform(plugin)(
      `try { require("malformed"); } catch {}`,
      "/app/node_modules/dependency/index.js",
    );
    expect(result).toBeNull();
  });

  // The call's own scope may bind the error class's name, and `globalThis`
  // too; the error is still the intrinsic class.
  it.each([
    { message: 'Missing "." specifier in "import-only" package', errorClass: Error },
    {
      message: 'No known conditions for "#internal" specifier in "dependency" package',
      errorClass: TypeError,
    },
  ])(
    "throws the intrinsic $errorClass.name where the call's scope shadows it",
    async ({ message, errorClass }) => {
      const resolve = vi.fn(async (specifier: string, _importer: string, isRequire: boolean) => {
        if (isRequire) throw new Error(message);
        return `/app/node_modules/${specifier}/index.js`;
      });
      const plugin = createPlugin(
        resolve,
        () => true,
        () => true,
        undefined,
        () => true,
      );
      const source = [
        `const Error = undefined;`,
        `const globalThis = {};`,
        `function load(TypeError) {`,
        `  try { return require("import-only"); } catch (error) { return error; }`,
        `}`,
        `module.exports = load;`,
      ].join("\n");

      const result = await getTransform(plugin)(source, "/app/node_modules/dependency/index.js");
      const module = { exports: undefined as unknown };
      const context = vm.createContext({ module });
      // The context's own intrinsic class, read before the module shadows it.
      const intrinsic: unknown = vm.runInContext(errorClass.name, context);
      vm.runInContext(String(result?.code ?? ""), context);
      const error = (module.exports as (value: unknown) => unknown)("not a class");
      expect(Object.getPrototypeOf(error).constructor).toBe(intrinsic);
      expect(error).toMatchObject({ message });

      // A global replaced at runtime doesn't intercept it either.
      const replaced = vm.createContext({ module });
      const replacedIntrinsic: unknown = vm.runInContext(errorClass.name, replaced);
      vm.runInContext(
        `globalThis.Error = function FakeError() {}; globalThis.TypeError = function FakeTypeError() {};`,
        replaced,
      );
      const plain = await getTransform(plugin)(
        `module.exports = () => { try { return require("import-only"); } catch (error) { return error; } };`,
        "/app/node_modules/dependency/index.js",
      );
      vm.runInContext(String(plain?.code ?? ""), replaced);
      const replacedError = (module.exports as () => unknown)();
      expect(Object.getPrototypeOf(replacedError).constructor).toBe(replacedIntrinsic);
      expect(replacedError).toMatchObject({ message });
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
