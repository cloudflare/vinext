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

function getTransform(
  plugin: ReturnType<typeof createPlugin>,
  environment: Record<string, unknown> = {},
) {
  const hook = plugin.transform;
  const handler = typeof hook === "function" ? hook : hook?.handler;
  if (!handler) throw new Error("missing transform hook");
  return async (code: string, id: string) => {
    const moduleType = id.endsWith(".tsx") ? "tsx" : /\.c?ts$/.test(id) ? "ts" : "js";
    const result = await handler.call({ environment } as never, code, id, {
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

function createTransform(
  resolve: TestResolve,
  filter?: TestFilter,
  environmentOverrides: Record<string, unknown> = {},
) {
  const environment = {
    name: "rsc",
    mode: "dev",
    config: {
      cacheDir: "/app/node_modules/.vite",
      dev: { moduleRunnerTransform: true },
      plugins: [],
    },
    ...environmentOverrides,
  };
  return getTransform(createPlugin(resolve, filter), environment);
}

function createESMTransform(
  environmentOverrides: Record<string, unknown> = {},
  resolve: TestResolve = vi.fn(async () => undefined),
) {
  const environment = {
    name: "rsc",
    mode: "dev",
    config: {
      cacheDir: "/app/node_modules/.vite",
      dev: { moduleRunnerTransform: true },
      plugins: [],
    },
    ...environmentOverrides,
  };

  return getTransform(createPlugin(resolve, () => undefined), environment);
}

/** Execute transformed ESM with mocked dynamic imports. */
const AsyncFunction = (async () => {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

async function evaluateESM(
  code: string,
  modules: Record<string, () => Promise<object>>,
) {
  const loads: string[] = [];
  const body = code
    .replaceAll("import(", "__import(")
    .replace("export function read", "function read");
  const module = new AsyncFunction("__import", `${body}\nreturn read;`);
  const read = (await module((target: string) => {
    loads.push(target);
    return modules[target]?.() ?? Promise.reject(new Error(`Cannot find module '${target}'`));
  })) as () => unknown;

  return { read, loads };
}

describe("vinext:require-condition-resolution", () => {
  it("lowers top-level literal requires in RSC ESM dependencies", async () => {
    const transform = createTransform(vi.fn());
    const result = await transform(
      `const fs = require("node:fs");\nexport default fs;`,
      "/app/node_modules/library/index.mjs",
    );

    expect(result?.code).toContain('import("node:fs")');
    expect(result?.code).toContain("__vinext_require_");
  });

  it("preserves the require export condition in RSC ESM dependencies", async () => {
    const requireTarget = "/app/node_modules/library/index.cjs";
    const importTarget = "/app/node_modules/library/index.mjs";
    const resolve = vi.fn(async (_specifier: string, _importer: string, isRequire: boolean) =>
      isRequire ? requireTarget : importTarget,
    );
    const transform = createESMTransform({}, resolve);

    const result = await transform(
      `const library = require("library");\nexport default library;`,
      "/app/node_modules/consumer/index.js",
    );

    const virtualId = `${requireTarget}.vinext-require.js`;
    expect(result?.code).toContain(JSON.stringify(virtualId));
    expect(result?.code).not.toContain('import("library")');
    expect(resolve).toHaveBeenCalledWith(
      "library",
      "/app/node_modules/consumer/index.js",
      true,
    );
    expect(resolve).toHaveBeenCalledWith(
      "library",
      "/app/node_modules/consumer/index.js",
      false,
    );
  });

  it("defers literal requires inside functions in RSC ESM dependencies", async () => {
    const transform = createTransform(vi.fn());
    const result = await transform(
      `export function read() { return require("node:fs"); }`,
      "/app/node_modules/library/index.mjs",
    );

    expect(result?.code).toContain("return __vinext_require_0__()");
    expect(result?.code).toContain('import("node:fs")');
  });

  it("does not lower lexically shadowed require calls in RSC ESM dependencies", async () => {
    const transform = createTransform(vi.fn());
    const result = await transform(
      `export function read(require) { return require("node:fs"); }`,
      "/app/node_modules/library/index.mjs",
    );

    expect(result).toBeNull();
  });

  it("does not lower ESM dependency requires outside the RSC module runner", async () => {
    const transform = createTransform(vi.fn(), undefined, { name: "ssr" });
    const result = await transform(
      `const fs = require("node:fs");\nexport default fs;`,
      "/app/node_modules/library/index.mjs",
    );

    expect(result).toBeNull();
  });

  it("preserves shebang and directives while placing required loads correctly", async () => {
    const transform = createESMTransform();
    const result = await transform(
      [
        `#!/usr/bin/env node`,
        `"use client"`,
        `import.meta.url;`,
        `const path = require("node:path");`,
        `export function read() { return require("./data.json"); }`,
        `export class Example { static value = require("./static.js"); }`,
      ].join("\n"),
      "/app/node_modules/example/index.mjs",
    );

    expect(result).not.toBeNull();
    const code = result!.code;
    expect(code.indexOf("#!/usr/bin/env node")).toBe(0);
    expect(code.indexOf('"use client"')).toBeLessThan(code.indexOf("const __vinext_require_"));
    expect(code).toContain('__vinext_require__(await import("node:path"))');
    expect(code).toContain("return __vinext_require_0__()");
    expect(code).toContain("static value = __vinext_require_1__()");
  });

  it("chooses helper names that do not collide with dependency identifiers", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `const __vinext_require_0__ = 1;\nexport function read() { return require("x"); }`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result?.code).toContain(
      'const __vinext_require_$0__ = await __vinext_require_$load__(import("x"));',
    );
    expect(result?.code).toContain("const __vinext_require_0__ = 1;");
  });

  it("places static-block require loaders before class evaluation", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `import.meta.url;\nexport class Example { static { this.value = require("./local.js"); } }`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result?.code).toContain("this.value = __vinext_require_0__()");
    expect(result).toBeDefined();
    expect(result!.code.indexOf("const __vinext_require_0__ = await")).toBeLessThan(
      result!.code.indexOf("class Example"),
    );
  });

  it("skips instance-field requires in decorated classes", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `function construct(value) { return new value(); }
@construct
export class Example {
  value = require("./local.js");
}`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result).toBeNull();
  });

  it("skips instance-field requires when a static block constructs the class", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `export class Example {
  value = require("./local.js");
  static { this.instance = new this(); }
}`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result).toBeNull();
  });

  it("skips instance-field requires when a static field constructs the class", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `export class Example {
  value = require("./local.js");
  static instance = new Example();
}`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result).toBeNull();
  });

  it("skips nested instance-field requires constructed inside a static block", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `export class Outer {
  static {
    class Inner {
      value = require("./local.js");
    }
    this.instance = new Inner();
  }
}`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result).toBeNull();
  });

  it("defers same-package instance-field requires until after class evaluation", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `import.meta.url;\nexport class Example { value = require("./local.js"); }`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result?.code).toContain("value = __vinext_require_0__()");
    expect(result).toBeDefined();
    expect(result!.code.indexOf("class Example")).toBeLessThan(
      result!.code.indexOf("const __vinext_require_0__ = await"),
    );
  });

  it("executes same-package instance-field requires during module evaluation", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `export class Example { value = require("./local.js"); }\nexport const instance = new Example();`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result).not.toBeNull();

    const body = result!.code
      .replaceAll("import(", "__import(")
      .replace("export class Example", "class Example")
      .replace("export const instance", "const instance");
    const module = new AsyncFunction(
      "__import",
      `${body}\nreturn instance.value;`,
    );

    await expect(
      module(async () => ({ default: "dependency" })),
    ).resolves.toBe("dependency");
  });

  it("executes same-package instance-field requires in class expressions during module evaluation", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `export const Example = class { value = require("./local.js"); };\nexport const instance = new Example();`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result).not.toBeNull();

    const body = result!.code
      .replaceAll("import(", "__import(")
      .replace("export const Example", "const Example")
      .replace("export const instance", "const instance");
    const module = new AsyncFunction(
      "__import",
      `${body}\nreturn instance.value;`,
    );

    await expect(
      module(async () => ({ default: "dependency" })),
    ).resolves.toBe("dependency");
  });

  it("executes shared instance-field dependencies across multiple classes", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `export class First { value = require("./local.js"); }
export const first = new First();
export class Second { value = require("./local.js"); }
export const second = new Second();`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result).not.toBeNull();

    const body = result!.code
      .replaceAll("import(", "__import(")
      .replace("export class First", "class First")
      .replace("export const first", "const first")
      .replace("export class Second", "class Second")
      .replace("export const second", "const second");
    const module = new AsyncFunction(
      "__import",
      `${body}\nreturn [first.value, second.value];`,
    );

    await expect(
      module(async () => ({ default: "dependency" })),
    ).resolves.toEqual(["dependency", "dependency"]);
  });

  it("skips instance-field requires in multi-declarator class expressions", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `const Example = class {
  value = require("./local.js");
}, instance = new Example();
export { Example, instance };`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result).toBeNull();
  });

  it("skips instance-field requires in class expressions passed to factory calls", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `export const instance = createInstance(class Example {
  value = require("./local.js");
});`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result).toBeNull();
  });

  it("skips same-package instance-field requires in immediately instantiated class expressions", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `export const instance = new (class { value = require("./local.js"); })();`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result).toBeNull();
  });

  it("skips the Vite dependency cache and Vitest environments", async () => {
    const cacheTransform = createESMTransform();
    const vitestTransform = createESMTransform({
      config: {
        cacheDir: "/app/node_modules/.vite",
        dev: { moduleRunnerTransform: true },
        plugins: [{ name: "vitest:mock" }],
      },
    });
    const code = `import.meta.url;\nexport const fs = require("node:fs");`;

    expect(await cacheTransform(code, "/app/node_modules/.vite/deps/example.mjs")).toBeNull();
    expect(await vitestTransform(code, "/app/node_modules/example/index.mjs")).toBeNull();
  });

  it("supports function-level relative requires invoked during module evaluation", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `function read() { return require("./dependency"); }\nexport const value = read();`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result).not.toBeNull();

    const body = result!.code
      .replaceAll("import(", "__import(")
      .replace("export const value", "const value");
    const module = new AsyncFunction(
      "__import",
      `${body}\nreturn value;`,
    );

    await expect(
      module(async () => ({ default: "dependency" })),
    ).resolves.toBe("dependency");
  });

  it("hoists shared relative requires used by functions and instance fields", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `function read() { return require("./dependency"); }\nexport const value = read();\nexport class Example { field = require("./dependency"); }`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result).not.toBeNull();
    const code = result!.code;
    const accessor = code.indexOf("const __vinext_require_0__ = await");
    const functionDeclaration = code.indexOf("function read");
    const classDeclaration = code.indexOf("class Example");

    expect(accessor).toBeGreaterThanOrEqual(0);
    expect(accessor).toBeLessThan(functionDeclaration);
    expect(accessor).toBeLessThan(classDeclaration);
    expect(code.match(/import\("\.\/dependency"\)/g)).toHaveLength(1);
  });

  it("preloads function-level dependencies and preserves rejected imports", async () => {
    const transform = createESMTransform();
    const result = await transform(
      `import.meta.url;\nexport function read() { return require("node:fs"); }`,
      "/app/node_modules/example/index.mjs",
    );

    expect(result?.code).toContain(
      'const __vinext_require_0__ = await __vinext_require_load__(import("node:fs"));',
    );
    expect(result?.code).toContain("return __vinext_require_0__()");
    expect(result?.code).toContain(
      "return load.then((m) => () => __vinext_require__(m), (error) => () => { throw error; });",
    );
  });

  it("executes deferred require accessors with CommonJS interop and preserved load errors", async () => {
    const transform = createESMTransform();
    const result = await transform(
      [
        `export function read() {`,
        `  let missing = "fallback";`,
        `  try { missing = require("missing"); } catch (error) { missing = error.message; }`,
        `  return { missing, cjs: require("cjs"), esm: require("esm") };`,
        `}`,
      ].join("\n"),
      "/app/node_modules/example/index.mjs",
    );

    expect(result).not.toBeNull();

    const cjs = { named: "named" };
    const esm = { default: "default", named: "named" };
    const { read, loads } = await evaluateESM(result!.code, {
      cjs: async () => ({ default: cjs, named: "named" }),
      esm: async () => esm,
    });

    // Dynamic imports begin during module evaluation, before the exported function runs.
    expect(loads).toEqual(["missing", "cjs", "esm"]);

    expect(await read()).toEqual({
      missing: "Cannot find module 'missing'",
      cjs,
      esm,
    });
    expect(loads).toEqual(["missing", "cjs", "esm"]);
  });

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
      expect(filter).toHaveBeenCalledWith(`/app/config.${extension}`);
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
