/**
 * Config-driven cache adapter tests.
 *
 * Covers:
 *  - generateCacheAdaptersModule() codegen for the `virtual:vinext-cache-adapters`
 *    module across the no-config / data-only / cdn-only / both permutations,
 *    including inlined descriptor options.
 *  - The Cloudflare adapter modules: their config-time builders (kvDataAdapter,
 *    workersCacheCdnAdapter) and their runtime factory default exports.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, expectTypeOf, vi } from "vite-plus/test";
import {
  findVinextCacheConfigInPlugins,
  generateCdnCacheAdapterModule,
  loadVinextCacheConfigFromViteConfig,
  generateCacheAdaptersModule,
  canLoadCacheHandlerNatively,
  isConfiguredCdnResponsePolicyHeader,
  hasBuildIdentityResponseHeader,
  hasCacheAdapterPrerenderOutput,
  cacheAdapterPrerenderOutputHoldsPages,
  hasUncachedRequestRouting,
  hasVerbatimResponseVary,
  supportsCanonicalRscWarmup,
  cacheWarmupStatusSource,
  VINEXT_CACHE_CONFIG_PLUGIN_PROPERTY,
  VIRTUAL_CACHE_ADAPTERS,
  VIRTUAL_CDN_CACHE_ADAPTER,
} from "../packages/vinext/src/cache/cache-adapters-virtual.js";
import { generateRscEntry } from "../packages/vinext/src/entries/app-rsc-entry.js";
import { generateServerEntry } from "../packages/vinext/src/entries/pages-server-entry.js";
import {
  readAppRequestStageEntrySource,
  readAppRouterEntrySource,
  readPagesRequestStageEntrySource,
} from "./worker-entry-source.js";
import { resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import { createValidFileMatcher } from "../packages/vinext/src/routing/file-matcher.js";
import { kvDataAdapter } from "../packages/cloudflare/src/cache/kv-data-adapter.js";
import { cdnAdapter } from "../packages/cloudflare/src/cache/cdn-adapter.js";
import { workersCacheCdnAdapter } from "../packages/cloudflare/src/cache/workers-cache-cdn-adapter.js";
import { staticAssetsAdapter } from "../packages/cloudflare/src/cache/static-assets-adapter.js";
import { localPrerenderHoldsPages } from "../packages/cloudflare/src/deploy.js";
import {
  responseStoreAdapter,
  type ResponseStoreAdapterOptions,
} from "../packages/cloudflare/src/cache/response-store-adapter.js";
import createKvDataCacheAdapter, {
  KVCacheHandler,
} from "../packages/cloudflare/src/cache/kv-data-adapter.runtime.js";
import createCloudflareCdnCacheAdapter, {
  CloudflareCdnCacheAdapter,
} from "../packages/cloudflare/src/cache/cdn-adapter.runtime.js";
import { instantiateCacheAdapter } from "../packages/vinext/src/shims/cache-adapter-instantiate.js";

describe("generateCacheAdaptersModule", () => {
  it("exposes the public virtual module id", () => {
    expect(VIRTUAL_CACHE_ADAPTERS).toBe("virtual:vinext-cache-adapters");
  });

  it("emits a CDN-only registrar for request-stage graphs", () => {
    expect(VIRTUAL_CDN_CACHE_ADAPTER).toBe("virtual:vinext-cdn-cache-adapter");
    const code = generateCdnCacheAdapterModule({
      cdn: { adapter: "my-cdn-adapter" },
      data: { adapter: "my-data-adapter" },
    });
    expect(code).toContain(`import __vinextCdnAdapterFactory from "my-cdn-adapter";`);
    expect(code).not.toContain("my-data-adapter");
    expect(code).not.toContain("registerDataCacheHandler");
  });

  it("emits a no-op registrar when no adapters are configured", () => {
    for (const cache of [undefined, {}, { cdn: undefined, data: undefined }]) {
      const code = generateCacheAdaptersModule(cache);
      expect(code).toContain("export function registerConfiguredCacheAdapters() {}");
      expect(code).not.toContain("import");
      expect(code).not.toContain("registerDataCacheHandler");
      expect(code).not.toContain("registerCdnCacheAdapter");
    }
  });

  it("wires only the data adapter when only data is configured", () => {
    const code = generateCacheAdaptersModule({ data: { adapter: "my-data-adapter" } });
    expect(code).toContain(`import __vinextDataAdapterFactory from "my-data-adapter";`);
    expect(code).toContain(
      `import { registerDataCacheHandler } from "vinext/shims/cache-handler";`,
    );
    expect(code).toContain(
      'registerDataCacheHandler(() => instantiateCacheAdapter(__vinextDataAdapterFactory, { env, options: undefined }, "data"));',
    );
    expect(code).not.toContain("__vinextCdnAdapterFactory");
    expect(code).not.toContain("registerCdnCacheAdapter");
  });

  it("wires only the cdn adapter when only cdn is configured", () => {
    const code = generateCacheAdaptersModule({ cdn: { adapter: "my-cdn-adapter" } });
    expect(code).toContain(`import __vinextCdnAdapterFactory from "my-cdn-adapter";`);
    expect(code).toContain(
      `import { registerCdnCacheAdapter } from "vinext/shims/cdn-cache-state";`,
    );
    expect(code).toContain(
      'registerCdnCacheAdapter(() => instantiateCacheAdapter(__vinextCdnAdapterFactory, { env, options: undefined }, "cdn"));',
    );
    expect(code).not.toContain("__vinextDataAdapterFactory");
    expect(code).not.toContain("registerDataCacheHandler");
  });

  it("inlines descriptor options and forwards them to the factory", () => {
    const code = generateCacheAdaptersModule({
      data: { adapter: "@vinext/cloudflare/cache/kv-data-adapter", options: { binding: "MY_KV" } },
    });
    expect(code).toContain(
      `registerDataCacheHandler(() => instantiateCacheAdapter(__vinextDataAdapterFactory, { env, options: {"binding":"MY_KV"} }, "data"));`,
    );
  });

  it("adds build identity to the origin-managed adapter when the data adapter provides it", () => {
    const code = generateCacheAdaptersModule({
      data: {
        adapter: "my-data-adapter",
        capabilities: { buildIdentity: "response-header" },
      },
    });

    expect(code).toContain('import { DefaultCdnCacheAdapter } from "vinext/shims/cdn-cache";');
    expect(code).toContain(
      "process.env.__VINEXT_RSC_BUILD_IDENTITY || process.env.__VINEXT_BUILD_ID",
    );
    expect(code).toContain("registerCdnCacheAdapter(() => new DefaultCdnCacheAdapter(");
    expect(code.indexOf("registerDataCacheHandler(")).toBeLessThan(
      code.indexOf("registerCdnCacheAdapter(() => new DefaultCdnCacheAdapter("),
    );
    expect(code.indexOf("registerCdnCacheAdapter(() => new DefaultCdnCacheAdapter(")).toBeLessThan(
      code.indexOf("  } catch (error) {"),
    );
  });

  it("wires both adapters and guards against double registration", () => {
    const code = generateCacheAdaptersModule({
      cdn: { adapter: "@vinext/cloudflare/cache/workers-cache-cdn-adapter" },
      data: { adapter: "@vinext/cloudflare/cache/kv-data-adapter" },
    });
    expect(code).toContain(`from "@vinext/cloudflare/cache/workers-cache-cdn-adapter";`);
    expect(code).toContain(`from "@vinext/cloudflare/cache/kv-data-adapter";`);
    expect(code).toContain(
      "registerDataCacheHandler(() => instantiateCacheAdapter(__vinextDataAdapterFactory, ",
    );
    expect(code).toContain(
      "registerCdnCacheAdapter(() => instantiateCacheAdapter(__vinextCdnAdapterFactory, ",
    );
    expect(code).toContain(
      "if (typeof process !== 'undefined' && process.env?.__VINEXT_PRERENDER_PATH_DISCOVERY === '1') return;",
    );
    expect(code).toContain("if (__vinextCacheAdaptersRegistered) return;");
    expect(code).toContain("__vinextCacheAdaptersRegistered = true;");
  });

  it("advertises data-cache availability without importing it into the request stage", () => {
    const code = generateCdnCacheAdapterModule({
      cdn: { adapter: "my-cdn-adapter", options: { shards: 16 } },
      data: { adapter: "my-data-adapter" },
    });

    expect(code).toContain("export const hasConfiguredDataCache = true;");
    expect(code).toContain('export const configuredCdnCacheAdapterOptions = {"shards":16};');
    expect(code).toContain('from "my-cdn-adapter"');
    expect(code).not.toContain("my-data-adapter");
  });

  it("logs registration failures without printing raw Error stack traces", () => {
    const code = generateCacheAdaptersModule({
      cdn: { adapter: "@vinext/cloudflare/cache/workers-cache-cdn-adapter" },
      data: { adapter: "@vinext/cloudflare/cache/kv-data-adapter" },
    });
    expect(code).toContain("function __vinextFormatAdapterError(error)");
    expect(code).toContain(
      'console.warn("[vinext] failed to initialize the configured data cache adapter; ' +
        'using the default handler.\\n" + __vinextFormatAdapterError(error));',
    );
    expect(code).toContain(
      'console.warn("[vinext] failed to initialize the configured CDN cache adapter; ' +
        'using the default adapter.\\n" + __vinextFormatAdapterError(error));',
    );
    expect(code).not.toContain('", error);');
  });

  it("waits for a Workers env before registering an env-requiring data adapter", async () => {
    // Node runs (`vinext build` prerender, `vinext start`) call the registrar
    // without env. An adapter that needs a Workers binding cannot exist there,
    // so it must be skipped silently, and still register once env arrives.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-cache-adapters-"));
    try {
      const stub = path.join(dir, "stub.mjs");
      fs.writeFileSync(
        stub,
        [
          "export const log = { data: [], cdn: 0 };",
          "export default function factory() {}",
          "export function instantiateCacheAdapter(_factory, { env }, slot) {",
          "  if (slot === 'data' && env == null) throw new Error('missing binding');",
          "  return env;",
          "}",
          "export function registerDataCacheHandler(create) { log.data.push(create()); }",
          "export function registerCdnCacheAdapter(create) { create(); log.cdn++; }",
        ].join("\n"),
      );
      const code = generateCacheAdaptersModule({
        data: { adapter: stub, requiresEnv: true },
        cdn: { adapter: stub },
      }).replace(/"vinext\/shims\/[^"]+"/g, JSON.stringify(stub));
      const registrar = path.join(dir, "registrar.mjs");
      fs.writeFileSync(registrar, code);
      const { registerConfiguredCacheAdapters: register } = await import(registrar);
      const { log } = await import(stub);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        register();
        register(undefined);
        expect(log).toEqual({ data: [], cdn: 1 });

        const env = { VINEXT_KV_CACHE: {} };
        register(env);
        register(env);
        expect(log).toEqual({ data: [env], cdn: 1 });
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registers next.config's cacheHandler in each export shape Next.js accepts", async () => {
    // Next.js loads `cacheHandler` with interopDefault and constructs it with
    // the incremental cache's options (server/lib/incremental-cache/index.ts).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-next-cache-handler-"));
    try {
      const stub = path.join(dir, "stub.mjs");
      fs.writeFileSync(
        stub,
        [
          "export const log = [];",
          "export function registerDataCacheHandler(create) { log.push(create()); }",
        ].join("\n"),
      );
      const handlerClass = (label: string) =>
        `class Handler { constructor(options) { this.label = ${JSON.stringify(label)}; this.options = options; } async get() { return null; } async set() {} }`;
      const handlers = {
        "esm.mjs": `export default ${handlerClass("esm default export")};`,
        "cjs.cjs": `module.exports = ${handlerClass("cjs module exports")};`,
        "cjs-default.cjs": `Object.defineProperty(exports, "__esModule", { value: true });\nexports.default = ${handlerClass("cjs default export")};`,
      };
      const { log } = await import(stub);
      for (const [file, source] of Object.entries(handlers)) {
        const handlerPath = path.join(dir, file);
        fs.writeFileSync(handlerPath, source);
        const code = generateCacheAdaptersModule(undefined, {
          path: handlerPath,
          maxMemoryCacheSize: 1024,
        }).replace(/"vinext\/shims\/[^"]+"/g, JSON.stringify(stub));
        const registrar = path.join(dir, `registrar-${file}.mjs`);
        fs.writeFileSync(registrar, code);
        const { registerConfiguredCacheAdapters } = await import(registrar);
        registerConfiguredCacheAdapters();
      }
      expect(log.map((handler: { label: string }) => handler.label)).toEqual([
        "esm default export",
        "cjs module exports",
        "cjs default export",
      ]);
      expect(log[0].options).toMatchObject({ maxMemoryCacheSize: 1024, revalidatedTags: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads a CommonJS cacheHandler with Node's require inside Vite's module runner", async () => {
    // Next.js imports `cacheHandler` natively (next-server.ts
    // `dynamicImportEsmDefault`). Vite's module runner, which evaluates the
    // dev server's modules, has no `module` for a CommonJS file.
    const { runnerImport } = await import("vite");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-native-cache-handler-"));
    const globalKey = "__vinextNativeCacheHandlerLog";
    try {
      const stub = path.join(dir, "stub.mjs");
      fs.writeFileSync(
        stub,
        `export function registerDataCacheHandler(create) { (globalThis[${JSON.stringify(globalKey)}] ??= []).push(create()); }`,
      );
      const handlerPath = path.join(dir, "cache-handler.js");
      fs.writeFileSync(
        handlerPath,
        `module.exports = class Handler { constructor() { this.label = "cjs"; } async get() { return null; } async set() {} };`,
      );
      const writeRegistrar = (name: string, loadNatively: boolean) => {
        const registrar = path.join(dir, name);
        fs.writeFileSync(
          registrar,
          generateCacheAdaptersModule(undefined, { path: handlerPath, loadNatively }).replace(
            /"vinext\/shims\/[^"]+"/g,
            JSON.stringify(stub),
          ),
        );
        return registrar;
      };
      const inlineConfig = { configFile: false as const, root: dir, logLevel: "silent" as const };

      const native = await runnerImport<{ registerConfiguredCacheAdapters(): void }>(
        writeRegistrar("registrar-native.mjs", true),
        inlineConfig,
      );
      native.module.registerConfiguredCacheAdapters();
      expect(
        (Reflect.get(globalThis, globalKey) as Array<{ label: string }>).map((h) => h.label),
      ).toEqual(["cjs"]);

      // The bundled form (`import * as`) is what a build uses; the runner
      // can't evaluate the CommonJS file that way.
      await expect(
        runnerImport(writeRegistrar("registrar-bundled.mjs", false), inlineConfig),
      ).rejects.toThrow();
    } finally {
      Reflect.deleteProperty(globalThis, globalKey);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads only JavaScript cacheHandler files natively", () => {
    expect(canLoadCacheHandlerNatively("/app/cache-handler.js")).toBe(true);
    expect(canLoadCacheHandlerNatively("/app/cache-handler.cjs")).toBe(true);
    expect(canLoadCacheHandlerNatively("/app/cache-handler.mjs")).toBe(true);
    expect(canLoadCacheHandlerNatively("/app/cache-handler.ts")).toBe(false);
  });

  it("lets a cache.data adapter take the slot over next.config's cacheHandler", () => {
    const code = generateCacheAdaptersModule(
      { data: { adapter: "my-data-adapter" } },
      { path: "/app/cache-handler.js" },
    );
    expect(code).toContain(`import __vinextDataAdapterFactory from "my-data-adapter";`);
    expect(code).not.toContain("/app/cache-handler.js");
  });

  it("keeps the cdn adapter beside next.config's cacheHandler", () => {
    const code = generateCacheAdaptersModule(
      { cdn: { adapter: "my-cdn-adapter" } },
      { path: "/app/cache-handler.js" },
    );
    expect(code).toContain(
      `import * as __vinextNextCacheHandlerModule from "/app/cache-handler.js";`,
    );
    expect(code).toContain(`import __vinextCdnAdapterFactory from "my-cdn-adapter";`);
    expect(code).toContain(
      "export function registerConfiguredCacheAdapters(env) {\n  __vinextRegisterNextConfigCacheHandler();",
    );
  });

  it("escapes adapter specifiers so absolute paths are safe", () => {
    // require.resolve() yields an absolute path which may contain characters
    // that must not break the generated import statement.
    const weird = `/tmp/some path/with"quote/adapter.js`;
    const code = generateCacheAdaptersModule({ data: { adapter: weird } });
    expect(code).toContain(`import __vinextDataAdapterFactory from ${JSON.stringify(weird)};`);
  });

  it("routes every configured slot through the shared instantiation shim", () => {
    for (const cache of [
      { data: { adapter: "my-data-adapter" } },
      { cdn: { adapter: "my-cdn-adapter" } },
    ]) {
      expect(generateCacheAdaptersModule(cache)).toContain(
        `import { instantiateCacheAdapter } from "vinext/shims/cache-adapter-instantiate";`,
      );
    }
    expect(generateCdnCacheAdapterModule({ cdn: { adapter: "my-cdn-adapter" } })).toContain(
      'instantiateCacheAdapter(__vinextCdnAdapterFactory, { env, options: undefined }, "cdn")',
    );
    expect(generateCacheAdaptersModule(undefined)).not.toContain("instantiateCacheAdapter");
  });
});

describe("findVinextCacheConfigInPlugins", () => {
  it("reads cache metadata from nested plugin arrays", async () => {
    const cache = { data: { adapter: "adapter", options: { binding: "MY_KV" } } };
    const plugins = [[{ [VINEXT_CACHE_CONFIG_PLUGIN_PROPERTY]: cache }]] as unknown as Parameters<
      typeof findVinextCacheConfigInPlugins
    >[0];

    expect(await findVinextCacheConfigInPlugins(plugins)).toBe(cache);
  });

  it("reads cache metadata from promised plugin composition", async () => {
    const cache = { data: { adapter: "adapter", options: { binding: "MY_KV" } } };
    const plugins = [
      Promise.resolve([{ [VINEXT_CACHE_CONFIG_PLUGIN_PROPERTY]: cache }]),
    ] as unknown as Parameters<typeof findVinextCacheConfigInPlugins>[0];

    expect(await findVinextCacheConfigInPlugins(plugins)).toBe(cache);
  });

  it("preserves adapter-owned multi-stage output metadata", async () => {
    const cache = {
      cdn: {
        adapter: "adapter",
        output: { entry: "/adapter/worker.js", type: "multi-stage" as const },
      },
    };
    const plugins = [{ [VINEXT_CACHE_CONFIG_PLUGIN_PROPERTY]: cache }] as unknown as Parameters<
      typeof findVinextCacheConfigInPlugins
    >[0];

    expect(await findVinextCacheConfigInPlugins(plugins)).toBe(cache);
  });

  it("preserves promise-aware cache loading through the internal Vite wrapper", async () => {
    const cache = { data: { adapter: "adapter", options: { binding: "MY_KV" } } };
    const vite = {
      loadConfigFromFile: async () => ({
        config: {
          plugins: [Promise.resolve({ [VINEXT_CACHE_CONFIG_PLUGIN_PROPERTY]: cache })],
        },
      }),
    } as never;

    await expect(loadVinextCacheConfigFromViteConfig(vite, "/tmp/app")).resolves.toBe(cache);
  });
});

describe("kvDataAdapter builder", () => {
  it("resolves the runtime factory to an absolute path without touching the Workers runtime", () => {
    const descriptor = kvDataAdapter({ binding: "MY_KV", ttlSeconds: 60 });
    // `adapter` is an absolute path to the sibling runtime module (require.resolve),
    // NOT a bare specifier — so it resolves regardless of package export wiring.
    expect(path.isAbsolute(descriptor.adapter)).toBe(true);
    expect(descriptor.adapter.endsWith("kv-data-adapter.runtime.js")).toBe(true);
    expect(descriptor.options).toEqual({ binding: "MY_KV", ttlSeconds: 60 });
    expect(kvDataAdapter().options).toBeUndefined();
    expect(descriptor.capabilities).toEqual({
      buildIdentity: "response-header",
      warmup: "data-cache",
    });
    // The KV namespace only exists on the Workers runtime (#3132).
    expect(descriptor.requiresEnv).toBe(true);
    expect(hasBuildIdentityResponseHeader({ data: descriptor })).toBe(true);
    expect(cacheWarmupStatusSource({ data: descriptor })).toBe("data-cache");
    expect(
      hasBuildIdentityResponseHeader({
        cdn: { adapter: "custom-cdn" },
        data: descriptor,
      }),
    ).toBe(false);
  });

  it("validates the binding option at config time", () => {
    // @ts-expect-error — binding must be a string
    expect(() => kvDataAdapter({ binding: 123 })).toThrow(/binding/);
  });
});

describe("Cloudflare kv-data-adapter factory", () => {
  const namespace = { get: async () => null, put: async () => {}, delete: async () => {} };

  it("returns a KVCacheHandler bound to the default VINEXT_KV_CACHE namespace", () => {
    const handler = createKvDataCacheAdapter({
      env: { VINEXT_KV_CACHE: namespace },
      options: undefined,
    });
    expect(handler).toBeInstanceOf(KVCacheHandler);
  });

  it("honors a custom binding name from descriptor options", () => {
    const handler = createKvDataCacheAdapter({
      env: { MY_KV: namespace },
      options: { binding: "MY_KV" },
    });
    expect(handler).toBeInstanceOf(KVCacheHandler);
  });

  it("is accepted by the registration shim the generated module uses", () => {
    const handler = instantiateCacheAdapter(
      createKvDataCacheAdapter,
      { env: { VINEXT_KV_CACHE: namespace }, options: undefined },
      "data",
    );
    expect(handler).toBeInstanceOf(KVCacheHandler);
  });

  it("throws a helpful error when the configured binding is missing", () => {
    expect(() => createKvDataCacheAdapter({ env: {}, options: undefined })).toThrow(
      /VINEXT_KV_CACHE/,
    );
    expect(() =>
      createKvDataCacheAdapter({ env: { OTHER: namespace }, options: { binding: "MY_KV" } }),
    ).toThrow(/`MY_KV` KV namespace binding/);
    expect(() => createKvDataCacheAdapter({ env: undefined, options: undefined })).toThrow(
      /KV namespace binding/,
    );
  });
});

describe("registration is wired into every router/runtime entry", () => {
  const minimalAppRoutes = [
    {
      pattern: "/",
      patternParts: [],
      pagePath: "/tmp/test/app/page.tsx",
      routePath: null,
      layouts: ["/tmp/test/app/layout.tsx"],
      templates: [],
      parallelSlots: [],
      loadingPath: null,
      errorPath: null,
      layoutErrorPaths: [null],
      notFoundPath: null,
      notFoundPaths: [null],
      forbiddenPaths: [null],
      forbiddenPath: null,
      unauthorizedPaths: [null],
      unauthorizedPath: null,
      routeSegments: [],
      templateTreePositions: [],
      layoutTreePositions: [0],
      isDynamic: false,
      params: [],
    },
  ] as unknown as Parameters<typeof generateRscEntry>[1];

  it("App Router RSC entry imports and passes the registrar to the shared handler", () => {
    // The RSC handler is the single chokepoint for App Router on Workers, Node,
    // and dev — wiring registration here covers all three.
    const code = generateRscEntry("/tmp/test/app", minimalAppRoutes, null, [], null, "", false);
    expect(code).toContain('from "virtual:vinext-cache-adapters"');
    expect(code).toContain("registerCacheAdapters: __registerConfiguredCacheAdapters");
  });

  it("Pages Router server entry registers in renderPage and handleApiRoute", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-cache-pages-entry-"));
    try {
      const pagesDir = path.join(tmpDir, "pages");
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.writeFileSync(
        path.join(pagesDir, "index.tsx"),
        "export default function Page() { return null; }",
      );
      const code = await generateServerEntry(
        pagesDir,
        await resolveNextConfig({}),
        createValidFileMatcher(),
        null,
        null,
      );
      expect(code).toContain('from "virtual:vinext-cache-adapters"');
      // Called from both request handlers (covers Node, dev, and Workers).
      const calls = code.split("__registerConfiguredCacheAdapters();").length - 1;
      expect(calls).toBeGreaterThanOrEqual(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Pages Router worker entry registers with env", () => {
    const code = readPagesRequestStageEntrySource();
    const eagerCdnRegistration = "configuredCdnCacheAdapters.registerConfiguredCacheAdapters(env);";
    const validateCdnRequest = "await validateCdnRequest(request)";
    const lazyDataRegistration = code.match(
      /registerLazyDataCacheHandler\(async \(\) => \{[\s\S]*?\n\s*\}\);/,
    )?.[0];

    expect(code).toContain('from "virtual:vinext-cdn-cache-adapter"');
    expect(code).not.toContain('from "virtual:vinext-cache-adapters"');
    expect(code).toContain(eagerCdnRegistration);
    expect(code.indexOf(eagerCdnRegistration)).toBeLessThan(code.indexOf(validateCdnRequest));
    expect(lazyDataRegistration).toContain('await import("virtual:vinext-cache-adapters")');
    expect(lazyDataRegistration).toContain("adapters.registerConfiguredCacheAdapters(env);");
  });

  it("App request stage cannot retain the configured data adapter module", () => {
    const code = readAppRequestStageEntrySource();
    expect(code).toContain('from "virtual:vinext-cdn-cache-adapter"');
    expect(code).not.toContain('from "virtual:vinext-cache-adapters"');
  });

  it("App Router worker entry validates CDN routing after registering with env", () => {
    const code = readAppRouterEntrySource();
    expect(code).toContain("registerConfiguredCacheAdapters(env");
    expect(code).toContain("await validateCdnRequest(request)");
    expect(code.indexOf("registerConfiguredCacheAdapters(env")).toBeLessThan(
      code.indexOf("await validateCdnRequest(request)"),
    );
  });
});

describe("workersCacheCdnAdapter builder + factory", () => {
  it("builder resolves the runtime factory to an absolute path", async () => {
    expect(cdnAdapter).toBe(workersCacheCdnAdapter);
    expect(
      await import("../packages/cloudflare/src/cache/workers-cache-cdn-adapter.js"),
    ).not.toHaveProperty("cdnAdapter");
    const descriptor = workersCacheCdnAdapter();
    expect(path.isAbsolute(descriptor.adapter)).toBe(true);
    expect(descriptor.adapter.endsWith("cdn-adapter.runtime.js")).toBe(true);
    expect(descriptor.options).toBeUndefined();
    expect(descriptor.output.type).toBe("multi-stage");
    expect(path.isAbsolute(descriptor.output.entry)).toBe(true);
    expect(descriptor.output.entry.endsWith("cdn-adapter.worker.js")).toBe(true);
    expect(
      descriptor.output.transformHostEntry({
        code: 'import handler from "vinext/server/fetch-handler";\nexport default handler;',
        id: "\0virtual:cloudflare/worker-entry",
      }),
    ).toContain(
      `export { VinextCachedResponse, VinextUncachedResponse } from ${JSON.stringify(descriptor.output.entry)};`,
    );
    expect(
      descriptor.output.transformHostEntry({
        code: "export default { fetch() {} };",
        id: "/app/unrelated.ts",
      }),
    ).toBeNull();
    expect(
      descriptor.output.transformHostEntry({
        code: 'export default function Docs() { return "vinext/server/fetch-handler"; }',
        id: "/app/page.tsx",
      }),
    ).toBeNull();
    expect(
      descriptor.output.transformHostEntry({
        code: '// import handler from "vinext/server/fetch-handler";\nexport default {};',
        id: "/app/page.ts",
      }),
    ).toBeNull();
    expect(descriptor.capabilities).toEqual({
      buildIdentity: "response-header",
      isResponsePolicyHeader: expect.any(Function),
      requestRouting: "uncached-stage",
      responseVary: "verbatim",
      routeCacheability: "probe-manifest",
    });
    expect(hasBuildIdentityResponseHeader({ cdn: descriptor })).toBe(true);
    expect(hasUncachedRequestRouting({ cdn: descriptor })).toBe(true);
    expect(hasVerbatimResponseVary({ cdn: descriptor })).toBe(true);
    expect(hasBuildIdentityResponseHeader({ cdn: { adapter: "custom-cache" } })).toBe(false);
    expect(hasUncachedRequestRouting({ cdn: { adapter: "url-only-cache" } })).toBe(false);
    expect(hasVerbatimResponseVary({ cdn: { adapter: "url-only-cache" } })).toBe(false);
    const custom = {
      cdn: {
        adapter: "custom-cache",
        capabilities: {
          isResponsePolicyHeader: (name: string) =>
            name.trim().toLowerCase() === "x-example-policy",
        },
      },
    };
    expect(isConfiguredCdnResponsePolicyHeader(custom, "Cache-Control")).toBe(true);
    expect(isConfiguredCdnResponsePolicyHeader(custom, " X-Example-Policy ")).toBe(true);
    expect(isConfiguredCdnResponsePolicyHeader(custom, "X-Unrelated")).toBe(false);
  });

  it("factory returns a CloudflareCdnCacheAdapter", () => {
    const adapter = createCloudflareCdnCacheAdapter();
    expect(adapter).toBeInstanceOf(CloudflareCdnCacheAdapter);
    // Edge adapter does not own in-process background regeneration.
    expect(adapter.ownsBackgroundRevalidation).toBe(false);
  });

  it("factory is accepted by the registration shim the generated module uses", () => {
    const adapter = instantiateCacheAdapter(
      createCloudflareCdnCacheAdapter,
      { env: undefined, options: undefined },
      "cdn",
    );
    expect(adapter).toBeInstanceOf(CloudflareCdnCacheAdapter);
  });

  it("forwards a custom version metadata binding", () => {
    expect(workersCacheCdnAdapter({ versionMetadataBinding: "CUSTOM_VERSION" }).options).toEqual({
      versionMetadataBinding: "CUSTOM_VERSION",
    });
    expect(() => workersCacheCdnAdapter({ versionMetadataBinding: "" })).toThrow(
      "must be a non-empty string binding name",
    );
  });
});

describe("responseStoreAdapter builder", () => {
  it("declares single-upload, after-render warmup capabilities", () => {
    const descriptor = responseStoreAdapter();
    expect(descriptor.cdn.capabilities).toEqual({
      buildIdentity: "response-header",
      isResponsePolicyHeader: expect.any(Function),
      requestRouting: "uncached-stage",
      warmup: "response-store",
    });
    expect(hasBuildIdentityResponseHeader(descriptor)).toBe(true);
    expect(hasVerbatimResponseVary(descriptor)).toBe(false);
    expect(supportsCanonicalRscWarmup(descriptor)).toBe(false);
  });

  it("packages the build's prerender output, so deploy prerenders locally", () => {
    // The data adapter writes the fallback shells `vinext deploy` seeds
    // through the uploaded version's gateway.
    expect(typeof responseStoreAdapter().data.output.finalizePrerenderOutput).toBe("function");
    expect(hasCacheAdapterPrerenderOutput(responseStoreAdapter())).toBe(true);
  });

  // Traffic-aware route selection is pointless only when the local prerender
  // leaves every page cached. A Response Store's output holds fallback shells
  // alone, so its pages still need warming and TPR still selects them.
  it("keeps traffic-aware warming when the prerender output holds no pages", () => {
    expect(cacheAdapterPrerenderOutputHoldsPages(responseStoreAdapter())).toBe(false);
    expect(
      cacheAdapterPrerenderOutputHoldsPages({
        cdn: workersCacheCdnAdapter(),
        data: kvDataAdapter(),
      }),
    ).toBe(false);
    expect(cacheAdapterPrerenderOutputHoldsPages({ data: kvDataAdapter() })).toBe(true);
    expect(cacheAdapterPrerenderOutputHoldsPages({ cdn: staticAssetsAdapter() })).toBe(true);
    expect(cacheAdapterPrerenderOutputHoldsPages(null)).toBe(false);

    const holds = (cacheConfig: Parameters<typeof localPrerenderHoldsPages>[0]["cacheConfig"]) =>
      localPrerenderHoldsPages({ cacheConfig, nextOutput: "", shouldPrerenderLocally: true });
    expect(holds(responseStoreAdapter())).toBe(false);
    expect(holds({ data: kvDataAdapter() })).toBe(true);
    expect(
      localPrerenderHoldsPages({
        cacheConfig: responseStoreAdapter(),
        nextOutput: "export",
        shouldPrerenderLocally: true,
      }),
    ).toBe(true);
    expect(
      localPrerenderHoldsPages({
        cacheConfig: { data: kvDataAdapter() },
        nextOutput: "",
        shouldPrerenderLocally: false,
      }),
    ).toBe(false);
  });

  it("can keep Response Store inside the application Worker", () => {
    const descriptor = responseStoreAdapter({ mode: "self-contained" });
    expect(descriptor.cdn.output.entry).toMatch(
      /response-store-adapter\.self-contained\.worker\.js$/,
    );
    expect(
      descriptor.cdn.output.transformHostEntry({
        code: "export default {};",
        id: "virtual:cloudflare/worker-entry",
      }),
    ).toBe(
      `export default {};\nexport { CacheMetadata, ResponseStoreBinding, ResponseStoreRevalidator } from ${JSON.stringify(descriptor.cdn.output.entry)};\n`,
    );
  });

  it("opts into metadata sharding explicitly", () => {
    const descriptor = responseStoreAdapter({ shards: 16 });
    expect(descriptor.cdn.options).toEqual({ shards: 16 });
    expect(descriptor.data.options).toEqual({ shards: 16 });
    expect(responseStoreAdapter().cdn.options).toBeUndefined();
    expect(() => responseStoreAdapter({ shards: 1 })).toThrow(
      "Workers Response Store shards must be an integer greater than 1",
    );
  });

  it("opts into batching edge purges explicitly", () => {
    const descriptor = responseStoreAdapter({ purgeBatchWindow: 60 });
    expect(descriptor.cdn.options).toEqual({ purgeBatchWindow: 60 });
    expect(descriptor.data.options).toEqual({ purgeBatchWindow: 60 });
    for (const purgeBatchWindow of [0, 1.5, -1]) {
      expect(() => responseStoreAdapter({ purgeBatchWindow })).toThrow(
        "Workers Response Store purgeBatchWindow must be a positive integer",
      );
    }
  });

  it.each(["service-binding", "self-contained"] as const)(
    "passes a metadata location hint into %s mode",
    (mode) => {
      const descriptor = responseStoreAdapter({ locationHint: "weur", mode });
      expect(descriptor.cdn.options).toEqual({ locationHint: "weur" });
      expect(descriptor.data.options).toEqual({ locationHint: "weur" });
      expectTypeOf(descriptor.cdn.options?.locationHint).toEqualTypeOf<
        ResponseStoreAdapterOptions["locationHint"]
      >();
    },
  );

  it("rejects unsupported metadata location hints", () => {
    expect(() => responseStoreAdapter({ locationHint: "moon" as never })).toThrow(
      "Workers Response Store locationHint is not supported by Cloudflare",
    );
    expect(() => responseStoreAdapter({ locationHint: ["weur"] as never })).toThrow(
      "Workers Response Store locationHint is not supported by Cloudflare",
    );
  });
});
