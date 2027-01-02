/**
 * With Cache Components, Next.js wraps each `import()` of its server layers in
 * `trackDynamicImport(...)` (next-swc-loader.ts, `shouldTrackDynamicImports`),
 * so its client prerender waits for them. vinext does it in the SSR
 * environment, where its client prerender runs.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import vm from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  createTrackDynamicImportsPlugin,
  trackDynamicImports,
} from "../packages/vinext/src/plugins/track-dynamic-imports.js";

type TransformHook = {
  filter: { id: { exclude: RegExp }; code: RegExp };
  handler: (code: string, id: string) => { code: string } | null;
};

describe("trackDynamicImports", () => {
  it("wraps each import() and leaves static imports alone", () => {
    const code = [
      'import { lazy } from "react";',
      'const A = lazy(() => import("./a"));',
      "const B = lazy(() => import(`./${name}`));",
    ].join("\n");
    const output = trackDynamicImports(code, "/app/host.tsx")!.code;
    expect(output).toContain('import { lazy } from "react";');
    expect(output).toContain('lazy(() => __vinext_trackDynamicImport(import("./a")))');
    expect(output).toContain("lazy(() => __vinext_trackDynamicImport(import(`./${name}`)))");
    expect(output).toContain("globalThis.__vinext_dynamicImportTracker?.track(load)");
  });

  it("writes a helper whose only free name is globalThis", () => {
    // A module may shadow any other global, such as a polyfill's own `Symbol`.
    const code = 'const Symbol = null;\nconst Object = null;\nimport("./a");';
    const output = trackDynamicImports(code, "/app/a.js")!.code;
    const helper = output.slice(output.indexOf("function __vinext_trackDynamicImport("));
    expect(helper).not.toContain("Symbol");
    expect(helper).not.toContain("Object");
  });

  it("leaves a module that declares its own globalThis untracked", () => {
    // The helper couldn't reach the global object from it.
    for (const declaration of [
      "const globalThis = {};",
      "var globalThis = {};",
      "if (ok) { var globalThis = {}; }",
      'import globalThis from "./g";',
      "export function globalThis() {}",
    ]) {
      expect(trackDynamicImports(`${declaration}\nimport("./a");`, "/app/a.js")).toBeNull();
    }
    // A binding in a nested scope doesn't shadow the helper's globalThis.
    const nested = 'function f(globalThis) {}\n{ const globalThis = 1; }\nimport("./a");';
    expect(trackDynamicImports(nested, "/app/a.js")?.code).toContain(
      '__vinext_trackDynamicImport(import("./a"))',
    );
  });

  it("keeps the directive prologue first", () => {
    const output = trackDynamicImports('"use client";\nimport("./a");\n', "/app/a.ts")!.code;
    expect(output.startsWith('"use client";')).toBe(true);
  });

  it("leaves a module without import() unchanged", () => {
    expect(trackDynamicImports("const meta = import.meta.url;", "/app/a.ts")).toBeNull();
  });

  it("tracks a module that only mentions the helper in a comment or a string", () => {
    const code =
      '// __vinext_trackDynamicImport\nconst s = "__vinext_trackDynamicImport";\nimport("./a");';
    const output = trackDynamicImports(code, "/app/a.ts")!.code;
    expect(output).toContain('__vinext_trackDynamicImport(import("./a"))');
  });

  it("names the helper apart from the module's own identifiers", () => {
    // Like Next.js's name-conflict fixture (track-dynamic-imports/3).
    const code = [
      "export function __vinext_trackDynamicImport() {}",
      "const __vinext_trackDynamic\\u0049mport1 = 1;",
      'import("./a");',
    ].join("\n");
    const output = trackDynamicImports(code, "/app/a.js")!.code;
    expect(output).toContain('__vinext_trackDynamicImport2(import("./a"))');
    expect(output).toContain("function __vinext_trackDynamicImport2(load)");
    expect(output).toContain("export function __vinext_trackDynamicImport() {}");
    const helpers = [...output.matchAll(/function (__vinext_trackDynamicImport\d*)\(/g)];
    expect(helpers.map((match) => match[1])).toEqual([
      "__vinext_trackDynamicImport",
      "__vinext_trackDynamicImport2",
    ]);
  });

  it("wraps phased imports", () => {
    const code = 'const s = import.source("./a.wasm");\nconst d = import.defer("./b");';
    const output = trackDynamicImports(code, "/app/a.js")!.code;
    expect(output).toContain('__vinext_trackDynamicImport(import.source("./a.wasm"))');
    expect(output).toContain('__vinext_trackDynamicImport(import.defer("./b"))');
  });

  it("wraps phased imports with a comment around the dot", () => {
    const code = 'import./*x*/source("./a.wasm");\nimport. /*x*/ defer("./b");';
    const output = trackDynamicImports(code, "/app/a.js")!.code;
    expect(output).toContain('__vinext_trackDynamicImport(import./*x*/source("./a.wasm"))');
    expect(output).toContain('__vinext_trackDynamicImport(import. /*x*/ defer("./b"))');
  });

  it("wraps an import() with an HTML-like comment in a script", () => {
    const code =
      'module.exports.a = () => import <!--x\n("./a");\nmodule.exports.b = () => import\n-->x\n("./b");';
    const output = trackDynamicImports(code, "/app/lib/legacy.cjs")!.code;
    expect(output).toContain('__vinext_trackDynamicImport(import <!--x\n("./a"))');
    expect(output).toContain('__vinext_trackDynamicImport(import\n-->x\n("./b"))');
  });

  it("leaves a sloppy module whose block declares function globalThis untracked", () => {
    // Annex B binds `globalThis` in the CommonJS wrapper's scope too, so the
    // helper would read `undefined.__vinext_dynamicImportTracker`.
    const code = [
      "if (false) { function globalThis() {} }",
      'module.exports.load = () => import("./a");',
    ].join("\n");
    for (const id of ["/app/lib/legacy.cjs", "/app/lib/legacy.js"]) {
      const output = trackDynamicImports(code, id)?.code ?? code;
      const load = vm.runInThisContext(`(function (module) {\n${output}\n})`) as (module: {
        exports: object;
      }) => void;
      const module = { exports: {} as { load?: () => Promise<unknown> } };
      load(module);
      // The import itself rejects here (vm has no module loader); the loader
      // must still return its promise rather than throw.
      let pending: Promise<unknown> | undefined;
      expect(() => {
        pending = module.exports.load!();
      }).not.toThrow();
      void pending?.catch(() => {});
    }
    // A function declared in a nested function's block stays there.
    const nested = 'function f() { if (x) { function globalThis() {} } }\nimport("./a");';
    expect(trackDynamicImports(nested, "/app/a.cjs")?.code).toContain(
      '__vinext_trackDynamicImport(import("./a"))',
    );
  });

  it("tracks strict code whose block declares function globalThis", () => {
    // Annex B doesn't apply to strict code: the function stays in its block,
    // and the module's globalThis is still the global object.
    const block = "if (false) { function globalThis() {} }";
    for (const [code, id] of [
      [`export {};\n${block}\nexport const W = lazy(() => import("./w"));`, "/app/a.js"],
      [`import { lazy } from "react";\n${block}\nlazy(() => import("./w"));`, "/app/a.tsx"],
      [`"use strict";\n${block}\nmodule.exports.load = () => import("./w");`, "/app/a.cjs"],
      [`${block}\nlazy(() => import("./w"));`, "/app/a.mjs"],
      [`${block}\nlazy(() => import("./w"));`, "/app/a.mjs#x"],
      [`${block}\nlazy(() => import("./w"));`, "/app/a.mts?v=1#x"],
      // Module syntax without an import or export declaration.
      [`import.meta.url;\n${block}\nlazy(() => import("./w"));`, "/app/a.js"],
      [`await 0;\n${block}\nlazy(() => import("./w"));`, "/app/a.js"],
    ]) {
      const output = trackDynamicImports(code, id)?.code;
      expect(output, id).toContain('__vinext_trackDynamicImport(import("./w"))');
      if (id.endsWith(".cjs")) {
        // Still runs: the helper reaches the global object.
        const load = vm.runInThisContext(`(function (module) {\n${output}\n})`) as (module: {
          exports: object;
        }) => void;
        const module = { exports: {} as { load?: () => Promise<unknown> } };
        load(module);
        let pending: Promise<unknown> | undefined;
        expect(() => {
          pending = module.exports.load!();
        }).not.toThrow();
        void pending?.catch(() => {});
      }
    }
  });

  it("tracks compiled MDX, parsed as JSX", () => {
    const code = 'export default () => <Lazy load={() => import("./a")} />;';
    const output = trackDynamicImports(code, "/app/page.mdx")!.code;
    expect(output).toContain('() => __vinext_trackDynamicImport(import("./a"))');
  });

  it("tracks a CommonJS module with grammar ESM rejects", () => {
    // A project-local CommonJS module reaches the SSR transform before
    // Rolldown's CommonJS pass in a production build, its top-level `return`
    // still in place.
    const code = [
      'if (typeof window !== "undefined") return;',
      'module.exports.load = () => import("./a");',
    ].join("\n");
    for (const id of ["/app/lib/legacy.js", "/app/lib/legacy.cjs"]) {
      const output = trackDynamicImports(code, id)!.code;
      expect(output).toContain('if (typeof window !== "undefined") return;');
      expect(output).toContain('() => __vinext_trackDynamicImport(import("./a"))');
      expect(output).toContain("function __vinext_trackDynamicImport(load)");
      // Still a valid CommonJS body, the helper hoisted past the `return`.
      const load = vm.runInThisContext(`(function (module) {\n${output}\n})`) as (module: {
        exports: object;
      }) => void;
      const module = { exports: {} as { load?: () => Promise<unknown> } };
      load(module);
      expect(typeof module.exports.load).toBe("function");
    }
  });
});

describe("createTrackDynamicImportsPlugin", () => {
  it("runs in the SSR environment only", () => {
    const plugin = createTrackDynamicImportsPlugin(() => true);
    const applies = plugin.applyToEnvironment as (environment: { name: string }) => boolean;
    expect(applies({ name: "ssr" })).toBe(true);
    expect(applies({ name: "rsc" })).toBe(false);
    expect(applies({ name: "client" })).toBe(false);
  });

  it("transforms only with Cache Components", () => {
    const code = 'import("./a");';
    const enabled = createTrackDynamicImportsPlugin(() => true).transform as TransformHook;
    const disabled = createTrackDynamicImportsPlugin(() => false).transform as TransformHook;
    expect(enabled.handler(code, "/app/a.ts")?.code).toContain("__vinext_trackDynamicImport(");
    expect(disabled.handler(code, "/app/a.ts")).toBeNull();
  });

  it("includes every compiled module but the framework's virtual ones", () => {
    // A custom page extension, such as `.md` compiled by the app's MDX plugin,
    // is JavaScript by the time this `post` transform runs.
    const { filter } = createTrackDynamicImportsPlugin(() => true).transform as TransformHook;
    const included = (id: string) => !filter.id.exclude.test(id);
    expect(included("/app/page.mdx")).toBe(true);
    expect(included("/app/page.mdx?import")).toBe(true);
    expect(included("/app/page.md")).toBe(true);
    expect(included("/app/host.tsx")).toBe(true);
    // An app's or a plugin's virtual module can be a Client Component.
    expect(included("\0virtual:my-plugin/widget.tsx")).toBe(true);
    expect(included("\0widget")).toBe(true);
    expect(included("\0virtual:vinext-app-ssr-entry")).toBe(false);
    expect(included("\0virtual:vinext-client-reference-group-0")).toBe(false);
    expect(included("\0vinext:empty-alias-exports:fs")).toBe(false);
    expect(included("\0vinext-image-url:/app/a.png")).toBe(false);
    expect(included("\0virtual:vite-rsc/client-references")).toBe(false);
  });

  it("tracks a third-party virtual Client Component's import()", () => {
    const plugin = createTrackDynamicImportsPlugin(() => true).transform as TransformHook;
    const code = 'import { lazy } from "react";\nexport const W = lazy(() => import("./w"));';
    expect(plugin.handler(code, "\0virtual:my-plugin/widget")?.code).toContain(
      '__vinext_trackDynamicImport(import("./w"))',
    );
  });

  it("admits phased imports to the transform, and not import.meta", () => {
    const { filter } = createTrackDynamicImportsPlugin(() => true).transform as TransformHook;
    expect(filter.code.test('import("./a")')).toBe(true);
    expect(filter.code.test('import /* x */ ("./a")')).toBe(true);
    expect(filter.code.test('import.source("./a.wasm")')).toBe(true);
    expect(filter.code.test('import . defer("./a")')).toBe(true);
    expect(filter.code.test('import./*x*/source("./a.wasm")')).toBe(true);
    expect(filter.code.test('import. /*x*/ defer("./a")')).toBe(true);
    expect(filter.code.test('import.\n// x\nsource("./a.wasm")')).toBe(true);
    // A script's HTML-like comments.
    expect(filter.code.test('import <!--x\n("./a")')).toBe(true);
    expect(filter.code.test('import.<!--x\nsource("./a.wasm")')).toBe(true);
    expect(filter.code.test('import\n-->x\n("./a")')).toBe(true);
    expect(filter.code.test("const url = import.meta.url;")).toBe(false);
    expect(filter.code.test('import a from "./a";')).toBe(false);
  });

  it("tracks a compiled Markdown page's import()", () => {
    const plugin = createTrackDynamicImportsPlugin(() => true).transform as TransformHook;
    const code = 'export default () => <Lazy load={() => import("./a")} />;';
    expect(plugin.handler(code, "/app/notes/page.md")?.code).toContain(
      '() => __vinext_trackDynamicImport(import("./a"))',
    );
  });
});

type AppSsrWorkUnitModule = typeof import("../packages/vinext/src/server/app-ssr-work-unit.js");
type DynamicImportTracker =
  import("../packages/vinext/src/server/app-ssr-work-unit.js").DynamicImportTracker;

function globalTracker(): DynamicImportTracker {
  return (globalThis as { __vinext_dynamicImportTracker?: DynamicImportTracker })
    .__vinext_dynamicImportTracker!;
}

async function freshAppSsrWorkUnitModule(): Promise<AppSsrWorkUnitModule> {
  vi.resetModules();
  return import("../packages/vinext/src/server/app-ssr-work-unit.js");
}

// Starts a client prerender whose server payload is already complete, so only
// the imports in flight hold its abort.
async function startClientPrerender(
  mod: AppSsrWorkUnitModule,
  onAbort: () => void,
): Promise<AbortSignal> {
  return mod.runWithAppSsrWorkUnit({ type: "prerender-client" }, async (client) => {
    client!.signal.addEventListener("abort", onAbort);
    const payload = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
    await client!.watchServerStream(payload).getReader().read();
    return client!.signal;
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function waitTasks(count: number): Promise<void> {
  for (let i = 0; i < count; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("the client prerender's import tracking", () => {
  it("reports the imports the transform wraps to the tracker the module installs", async () => {
    const mod = await freshAppSsrWorkUnitModule();
    const output = trackDynamicImports('import("./a");', "/app/a.js")!.code;
    const declaration = output.slice(output.indexOf("function __vinext_trackDynamicImport("));
    const trackDynamicImport = vm.runInThisContext(
      `(() => {${declaration}\nreturn __vinext_trackDynamicImport;})()`,
    ) as (load: Promise<unknown>) => Promise<unknown>;
    const load = deferred();
    void trackDynamicImport(load.promise);
    const signal = await startClientPrerender(mod, () => {});
    await waitTasks(10);
    expect(signal.aborted).toBe(false);
    load.resolve();
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
  });

  it("shares one tracker between instances of the module", async () => {
    // HMR re-evaluates the module: imports reported to the tracker the first
    // instance published still hold the second instance's prerender.
    await freshAppSsrWorkUnitModule();
    const reevaluated = await freshAppSsrWorkUnitModule();
    const load = deferred();
    globalTracker().track(load.promise);
    const signal = await startClientPrerender(reevaluated, () => {});
    await waitTasks(10);
    expect(signal.aborted).toBe(false);
    load.resolve();
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
  });

  it("resumes a waiting prerender in its own request context", async () => {
    // workerd runs a request's timers in its own context, as Node's
    // AsyncLocalStorage follows the code that registers a callback.
    const requestContext = new AsyncLocalStorage<string>();
    const mod = await freshAppSsrWorkUnitModule();
    const load = deferred();
    requestContext.run("request", () => globalTracker().track(load.promise));
    let abortedIn: string | undefined;
    const signal = await requestContext.run("prerender", () =>
      startClientPrerender(mod, () => {
        abortedIn = requestContext.getStore();
      }),
    );
    await waitTasks(10);
    requestContext.run("request", () => load.resolve());
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    expect(abortedIn).toBe("prerender");
  });

  it("keeps a tracked import alive with its request's waitUntil", async () => {
    // On workerd, a canceled request drops the continuations of its imports
    // unless waitUntil() holds them, and the count would never settle.
    await freshAppSsrWorkUnitModule();
    const { runWithExecutionContext } =
      await import("../packages/vinext/src/shims/request-context.js");
    const waited: Promise<unknown>[] = [];
    const load = deferred();
    void runWithExecutionContext({ waitUntil: (promise) => waited.push(promise) }, () =>
      globalTracker().track(load.promise),
    );
    expect(waited).toHaveLength(1);
    let kept = false;
    void waited[0].then(() => {
      kept = true;
    });
    await waitTasks(2);
    expect(kept).toBe(false);
    load.resolve();
    await vi.waitFor(() => expect(kept).toBe(true));
  });

  it("leaves a tracked import out of Node's waitUntil", async () => {
    // Node runs an import's continuations whatever becomes of its request, and
    // its waitUntil() holds a graceful shutdown, which an import that never
    // settles would block.
    const mod = await freshAppSsrWorkUnitModule();
    const { runWithExecutionContext } =
      await import("../packages/vinext/src/shims/request-context.js");
    const waited: Promise<unknown>[] = [];
    const load = deferred();
    void runWithExecutionContext(
      { hostRuntime: "node", waitUntil: (promise) => waited.push(promise) },
      () => globalTracker().track(load.promise),
    );
    expect(waited).toHaveLength(0);
    // The import still holds the prerender until it settles.
    const signal = await startClientPrerender(mod, () => {});
    await waitTasks(10);
    expect(signal.aborted).toBe(false);
    load.resolve();
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
  });
});
