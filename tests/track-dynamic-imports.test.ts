/**
 * With Cache Components, Next.js wraps each `import()` of its server layers in
 * `trackDynamicImport(...)` (next-swc-loader.ts, `shouldTrackDynamicImports`),
 * so its client prerender waits for them. vinext does it in the SSR
 * environment, where its client prerender runs.
 */
import { describe, expect, it } from "vite-plus/test";
import {
  createTrackDynamicImportsPlugin,
  trackDynamicImports,
} from "../packages/vinext/src/plugins/track-dynamic-imports.js";

type TransformHook = {
  filter: { code: RegExp };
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
    expect(output).toContain('globalThis[Symbol.for("vinext.trackPendingImport")]?.(load)');
  });

  it("keeps the directive prologue first", () => {
    const output = trackDynamicImports('"use client";\nimport("./a");\n', "/app/a.ts")!.code;
    expect(output.startsWith('"use client";')).toBe(true);
  });

  it("leaves a module without import() and a tracked module unchanged", () => {
    expect(trackDynamicImports("const meta = import.meta.url;", "/app/a.ts")).toBeNull();
    const once = trackDynamicImports('import("./a");', "/app/a.ts")!.code;
    expect(trackDynamicImports(once, "/app/a.ts")).toBeNull();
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
});
