/**
 * With Cache Components, Next.js wraps each `import()` of its server layers in
 * `trackDynamicImport(...)` (next-swc-loader.ts, `shouldTrackDynamicImports`),
 * so its client prerender waits for them. vinext does it in the SSR
 * environment, where its client prerender runs.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vite-plus/test";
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
    expect(output).toContain('globalThis[Symbol.for("vinext.dynamicImportTracker")]?.track(load)');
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

type AppSsrWorkUnitModule = typeof import("../packages/vinext/src/server/app-ssr-work-unit.js");
type DynamicImportTracker =
  import("../packages/vinext/src/server/app-ssr-work-unit.js").DynamicImportTracker;

const DYNAMIC_IMPORT_TRACKER_KEY = Symbol.for("vinext.dynamicImportTracker");

function globalTracker(): DynamicImportTracker {
  return (globalThis as { [DYNAMIC_IMPORT_TRACKER_KEY]?: DynamicImportTracker })[
    DYNAMIC_IMPORT_TRACKER_KEY
  ]!;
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
});
