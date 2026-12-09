/**
 * Tests the vinext user-land server function directive integration used for function-level
 * "use cache" directives. Vinext owns the directive plugin while plugin-rsc
 * provides directive transforms and aggregates independently owned server
 * reference claims.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, createHmac } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";
import { parseAst, type Plugin } from "vite";
import vinext from "../packages/vinext/src/index.js";
import { createUseCacheCallablePlugin } from "../packages/vinext/src/plugins/use-cache-callable.js";
import { injectEmptyGenerateStaticParamsErrorFactory } from "../packages/vinext/src/plugins/empty-generate-static-params.js";
import { EMPTY_GENERATE_STATIC_PARAMS_ERROR_EXPORT } from "../packages/vinext/src/shims/internal/empty-generate-static-params-error.js";
import { APP_FIXTURE_DIR, RSC_ENTRIES } from "./helpers.js";

// oxlint-disable-next-line typescript/no-explicit-any
function unwrapHook(hook: any): ((...args: any[]) => any) | undefined {
  return typeof hook === "function" ? hook : hook?.handler;
}

async function getPlugins(options: { manualRsc?: boolean } = {}): Promise<Plugin[]> {
  // oxlint-disable-next-line typescript/no-explicit-any
  const rawPlugins = (
    vinext({ appDir: APP_FIXTURE_DIR, rsc: options.manualRsc ? false : undefined }) as any[]
  ).flat(Infinity);
  if (options.manualRsc) {
    const rsc = (await import("@vitejs/plugin-rsc")).default;
    rawPlugins.push(rsc({ entries: RSC_ENTRIES }));
  }
  const resolved = await Promise.all(rawPlugins.map((plugin) => Promise.resolve(plugin)));
  return resolved.flat(Infinity).filter(Boolean) as Plugin[];
}

/** The directive plugins of an app with both an App Router and a Pages Router. */
async function getHybridAppPlugins(): Promise<Plugin[]> {
  const rsc = (await import("@vitejs/plugin-rsc")).default;
  const directivePlugins = await createUseCacheCallablePlugin({
    projectRoot: APP_FIXTURE_DIR,
    cacheRuntime: "virtual:vinext-cache-runtime",
    hasPagesRouter: () => true,
  });
  return [...rsc({ entries: RSC_ENTRIES }), ...directivePlugins];
}

const moduleId = path.join(APP_FIXTURE_DIR, "app", "unit-test-inline-cache.tsx");
const inlineCacheCode = [
  `export async function getData() {`,
  `  "use cache";`,
  `  return 1;`,
  `}`,
].join("\n");
const fileCacheCode = [
  `"use cache";`,
  `export async function getData() {`,
  `  return 1;`,
  `}`,
].join("\n");

const SECURE_CACHE_EXPORT_RE = /^\$\$vinext_cache_[0-9a-f]{64}$/;

// The generated-key cache lives under the project root; keep it out of the
// checked-in fixture.
const keyCacheRoots: string[] = [];
function createKeyCacheRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-use-cache-key-"));
  keyCacheRoots.push(root);
  return root;
}
const defaultKeyCacheRoot = createKeyCacheRoot();
afterAll(() => {
  for (const root of keyCacheRoots) fs.rmSync(root, { recursive: true, force: true });
});

async function configurePluginRsc(plugins: Plugin[], keyCacheRoot = defaultKeyCacheRoot) {
  const minimal = plugins.find((plugin) => plugin.name === "rsc:minimal")!;
  const configResolved = unwrapHook(minimal.configResolved)!;
  configResolved.call(minimal, {
    root: APP_FIXTURE_DIR,
    command: "build",
    environments: {
      rsc: { build: { outDir: path.join(APP_FIXTURE_DIR, "dist/rsc") } },
    },
  });
  const useCachePlugin = plugins.find(
    (plugin) => plugin.name === "vinext:server-function-directives",
  )!;
  unwrapHook(useCachePlugin.configResolved)!.call(useCachePlugin, {
    plugins,
    root: keyCacheRoot,
    command: "build",
  });
  // oxlint-disable-next-line typescript/no-explicit-any
  return (minimal as any).api.manager;
}

async function configureVinext(plugins: Plugin[]) {
  const configPlugin = plugins.find((plugin) => plugin.name === "vinext:config")!;
  await unwrapHook(configPlugin.config)!.call(
    configPlugin,
    { root: APP_FIXTURE_DIR },
    { command: "build", mode: "test" },
  );
}

async function transformRsc(source: string, keyCacheRoot?: string): Promise<string> {
  const plugins = await getPlugins();
  await configurePluginRsc(plugins, keyCacheRoot);
  const plugin = plugins.find(
    (candidate) => candidate.name === "vinext:server-function-directives",
  )!;
  const result = await unwrapHook(plugin.transform)!.call(
    { environment: { name: "rsc", mode: "build" } },
    source,
    moduleId,
  );
  return result!.code;
}

/** Map each registered cache function's name to its wrapper options. */
function getCacheWrapperOptionsByName(code: string): Record<string, Record<string, unknown>> {
  const options: Record<string, Record<string, unknown>> = {};
  for (const match of code.matchAll(
    /registerCachedFunction\(.*?, "[^"]*:([^":]+)", "[^"]*", (\{[^}]*\})\)/g,
  )) {
    options[match[1]!] = JSON.parse(match[2]!);
  }
  return options;
}

describe("plugin-rsc inline use-cache references", () => {
  it("supports an explicitly registered RSC plugin", async () => {
    const plugins = await getPlugins({ manualRsc: true });
    const manager = await configurePluginRsc(plugins);
    const useCacheIndex = plugins.findIndex(
      (candidate) => candidate.name === "vinext:server-function-directives",
    );
    const useServerIndex = plugins.findIndex((candidate) => candidate.name === "rsc:use-server");
    expect(useCacheIndex).toBeGreaterThanOrEqual(0);
    expect(useCacheIndex).toBeLessThan(useServerIndex);

    const transformed = await unwrapHook(plugins[useCacheIndex]!.transform)!.call(
      { environment: { name: "rsc", mode: "build" } },
      inlineCacheCode,
      moduleId,
    );
    expect(transformed!.code).toContain("registerCachedFunction");
    expect(manager.serverReferences.metaMap.get(moduleId)).toBeDefined();
  });

  it("keeps the vinext claim through the built-in use-server transform", async () => {
    const plugins = await getPlugins();
    const manager = await configurePluginRsc(plugins);
    const useCacheIndex = plugins.findIndex(
      (candidate) => candidate.name === "vinext:server-function-directives",
    );
    const useServerIndex = plugins.findIndex((candidate) => candidate.name === "rsc:use-server");
    expect(useCacheIndex).toBeLessThan(useServerIndex);

    const context = { environment: { name: "rsc", mode: "build" } };
    const transformed = await unwrapHook(plugins[useCacheIndex]!.transform)!.call(
      context,
      inlineCacheCode,
      moduleId,
    );
    expect(manager.serverReferences.metaMap.get(moduleId)).toBeDefined();

    await unwrapHook(plugins[useServerIndex]!.transform)!.call(
      context,
      transformed!.code,
      moduleId,
    );
    expect(manager.serverReferences.metaMap.get(moduleId)).toBeDefined();

    const ssrContext = { environment: { name: "ssr", mode: "build" } };
    const proxied = await unwrapHook(plugins[useCacheIndex]!.transform)!.call(
      ssrContext,
      fileCacheCode,
      moduleId,
    );
    await unwrapHook(plugins[useServerIndex]!.transform)!.call(ssrContext, proxied!.code, moduleId);
    expect(manager.serverReferences.metaMap.get(moduleId)).toMatchObject({
      importId: moduleId,
      exportNames: [expect.stringMatching(SECURE_CACHE_EXPORT_RE)],
    });
  });

  it("aggregates use-server and vinext claims", async () => {
    const plugins = await getPlugins();
    const manager = await configurePluginRsc(plugins);
    const useCachePlugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const useServerPlugin = plugins.find((candidate) => candidate.name === "rsc:use-server")!;
    const context = { environment: { name: "rsc", mode: "build" } };
    const source = [
      `export async function action() {`,
      `  "use server";`,
      `}`,
      `export async function getData() {`,
      `  "use cache";`,
      `  return 1;`,
      `}`,
    ].join("\n");

    const useCacheResult = await unwrapHook(useCachePlugin.transform)!.call(
      context,
      source,
      moduleId,
    );
    const useServerResult = await unwrapHook(useServerPlugin.transform)!.call(
      context,
      useCacheResult!.code,
      moduleId,
    );
    expect(useServerResult!.code).toContain("$$VinextReactServer.registerServerReference");
    expect(() => parseAst(useServerResult!.code)).not.toThrow();
    const claims = manager.serverReferences.claimMap.get(moduleId);
    expect([...claims.keys()]).toEqual(["vinext:server-function-directives", "rsc:use-server"]);

    const merged = manager.serverReferences.metaMap.get(moduleId)!;
    expect(merged.importId).toBe(moduleId);
    expect(merged.exportNames).toContainEqual(expect.stringMatching(/action/));
    expect(merged.exportNames).toContainEqual(expect.stringMatching(SECURE_CACHE_EXPORT_RE));
    expect(merged.exportNames).toHaveLength(new Set(merged.exportNames).size);
  });

  it("removes the vinext claim when the directive is removed", async () => {
    const plugins = await getPlugins();
    const manager = await configurePluginRsc(plugins);
    const useCachePlugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const rscContext = { environment: { name: "rsc", mode: "build" } };
    const ssrContext = { environment: { name: "ssr", mode: "build" } };

    await unwrapHook(useCachePlugin.transform)!.call(rscContext, fileCacheCode, moduleId);
    await unwrapHook(useCachePlugin.transform)!.call(ssrContext, fileCacheCode, moduleId);
    expect(manager.serverReferences.metaMap.get(moduleId)).toBeDefined();

    const source = `export async function getData() { return 1; }`;
    await unwrapHook(useCachePlugin.transform)!.call(rscContext, source, moduleId);
    await unwrapHook(useCachePlugin.transform)!.call(ssrContext, source, moduleId);
    expect(manager.serverReferences.metaMap.get(moduleId)).toBeUndefined();
  });

  it("only asks plugin-rsc to delete a claim vinext holds", async () => {
    const plugins = await getPlugins();
    const manager = await configurePluginRsc(plugins);
    const useCachePlugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const rscContext = { environment: { name: "rsc", mode: "build" } };
    const deleteClaim = vi.spyOn(manager.serverReferences, "deleteClaim");
    const plainSource = `export async function getData() { return 1; }`;

    try {
      // Never claimed: plugin-rsc's reference map is left as it is.
      await unwrapHook(useCachePlugin.transform)!.call(rscContext, plainSource, moduleId);
      expect(deleteClaim).not.toHaveBeenCalled();
      expect(manager.serverReferences.metaMap.get(moduleId)).toBeUndefined();

      await unwrapHook(useCachePlugin.transform)!.call(rscContext, fileCacheCode, moduleId);
      expect(manager.serverReferences.metaMap.get(moduleId)).toBeDefined();

      // Claimed, then the directive goes away: the claim is deleted once.
      await unwrapHook(useCachePlugin.transform)!.call(rscContext, plainSource, moduleId);
      await unwrapHook(useCachePlugin.transform)!.call(rscContext, plainSource, moduleId);
      expect(deleteClaim.mock.calls).toEqual([["vinext:server-function-directives", moduleId]]);
      expect(manager.serverReferences.metaMap.get(moduleId)).toBeUndefined();
    } finally {
      deleteClaim.mockRestore();
    }
  });

  it("hands a file-level reference between vinext and rsc:use-server", async () => {
    const plugins = await getPlugins();
    const manager = await configurePluginRsc(plugins);
    const useCachePlugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const useServerPlugin = plugins.find((candidate) => candidate.name === "rsc:use-server")!;
    const context = { environment: { name: "rsc", mode: "build" } };
    const useServerCode = [
      `"use server";`,
      `export async function getData() {`,
      `  return 1;`,
      `}`,
    ].join("\n");

    const transform = async (source: string) => {
      const useCacheResult = await unwrapHook(useCachePlugin.transform)!.call(
        context,
        source,
        moduleId,
      );
      await unwrapHook(useServerPlugin.transform)!.call(
        context,
        useCacheResult?.code ?? source,
        moduleId,
      );
    };

    await transform(fileCacheCode);
    expect([...manager.serverReferences.claimMap.get(moduleId).keys()]).toEqual([
      "vinext:server-function-directives",
    ]);

    await transform(useServerCode);
    expect([...manager.serverReferences.claimMap.get(moduleId).keys()]).toEqual(["rsc:use-server"]);

    await transform(fileCacheCode);
    expect([...manager.serverReferences.claimMap.get(moduleId).keys()]).toEqual([
      "vinext:server-function-directives",
    ]);
  });

  it("matches Vite's dev reference key for files outside the project root", async () => {
    const plugins = await getPlugins();
    const manager = await configurePluginRsc(plugins);
    manager.config.command = "serve";
    manager.server = {
      environments: {
        rsc: {
          config: { root: APP_FIXTURE_DIR },
          moduleGraph: { getModuleById: () => undefined },
        },
      },
    };
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const externalId = import.meta.filename;
    const result = await unwrapHook(plugin.transform)!.call(
      { environment: { name: "rsc", mode: "dev" } },
      inlineCacheCode,
      externalId,
    );
    const expectedKey = path.posix.join("/@fs/", externalId);
    expect(result!.code).toContain(JSON.stringify(expectedKey));
    expect(manager.serverReferences.metaMap.get(externalId)!.referenceKey).toBe(expectedKey);
  });

  it("wraps and registers inline cache functions with plugin-rsc's build reference key", async () => {
    const plugins = await getPlugins();
    const manager = await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const transform = unwrapHook(plugin.transform)!;
    const result = await transform.call(
      { environment: { name: "rsc", mode: "build" } },
      inlineCacheCode,
      moduleId,
    );
    expect(result).not.toBeNull();

    const expectedKey = createHash("sha256")
      .update(manager.toRelativeId(moduleId))
      .digest("hex")
      .slice(0, 12);
    expect(result!.code).toContain("$$VinextReactServer.registerServerReference");
    expect(result!.code).toContain("registerCachedFunction");
    expect(result!.code).toContain(JSON.stringify(expectedKey));
    const [secureExportName] = manager.serverReferences.metaMap.get(moduleId)!.exportNames;
    expect(secureExportName).toMatch(SECURE_CACHE_EXPORT_RE);
    expect(result!.code).toContain(
      JSON.stringify({
        acceptsSecondArgument: false,
        argumentCount: 0,
        serverReferenceId: `${expectedKey}#${secureExportName}`,
      }),
    );
    expect(manager.serverReferences.metaMap.get(moduleId)).toEqual({
      importId: moduleId,
      referenceKey: expectedKey,
      exportNames: [secureExportName],
    });
    expect(result!.code).not.toContain(`${expectedKey}#$$hoist_0_getData`);
  });

  it("keys reference names on NEXT_SERVER_ACTIONS_ENCRYPTION_KEY, else a cached generated key", async () => {
    // Each call configures a fresh plugin instance, i.e. a separate build.
    const buildSecureExportName = async (keyCacheRoot: string) => {
      const code = await transformRsc(inlineCacheCode, keyCacheRoot);
      return code.match(/\$\$vinext_cache_[0-9a-f]{64}/)![0];
    };
    const key = Buffer.alloc(32, 7).toString("base64");

    vi.stubEnv("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "");
    try {
      // Without a key, builds sharing a project reuse its cached generated
      // key, while another project's names can't be derived from them.
      const project = createKeyCacheRoot();
      const generated = await buildSecureExportName(project);
      expect(await buildSecureExportName(project)).toBe(generated);
      expect(await buildSecureExportName(createKeyCacheRoot())).not.toBe(generated);

      // Ported from Next.js: crates/next-custom-transforms/src/transforms/server_actions.rs
      // (hash_salt is NEXT_SERVER_ACTIONS_ENCRYPTION_KEY). A pinned key makes
      // rebuilds of identical source emit identical names, derived under a
      // label rather than from the raw key.
      vi.stubEnv("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", key);
      const keyed = await buildSecureExportName(createKeyCacheRoot());
      expect(await buildSecureExportName(createKeyCacheRoot())).toBe(keyed);
      const relativeImportId = (await configurePluginRsc(await getPlugins())).toRelativeId(
        moduleId,
      );
      const referenceSecret = createHmac("sha256", key)
        .update("vinext use cache reference")
        .digest();
      expect(keyed).toBe(
        `$$vinext_cache_${createHmac("sha256", referenceSecret)
          .update(relativeImportId)
          .update("\0")
          .update("$$hoist_0_getData")
          .digest("hex")}`,
      );

      vi.stubEnv("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", Buffer.alloc(32, 8).toString("base64"));
      expect(await buildSecureExportName(project)).not.toBe(keyed);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("removes its claim when the directive is removed", async () => {
    const plugins = await getPlugins();
    const manager = await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const transform = unwrapHook(plugin.transform)!;
    const useServerPlugin = plugins.find((candidate) => candidate.name === "rsc:use-server")!;
    const context = { environment: { name: "rsc", mode: "build" } };
    await transform.call(context, inlineCacheCode, moduleId);
    expect(manager.serverReferences.metaMap.get(moduleId)).toBeDefined();
    const source = `export async function getData() { return 1; }`;
    const useServerResult = await unwrapHook(useServerPlugin.transform)!.call(
      context,
      source,
      moduleId,
    );
    await transform.call(context, useServerResult?.code ?? source, moduleId);
    expect(manager.serverReferences.metaMap.get(moduleId)).toBeUndefined();
  });

  it("encrypts closure captures through the cache runtime envelope", async () => {
    const plugins = await getPlugins();
    await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const transform = unwrapHook(plugin.transform)!;
    const closureCode = [
      `export async function CachedSection() {`,
      `  "use cache";`,
      `  const capturedSecret = "do-not-leak";`,
      `  const getMessage = async () => {`,
      `    "use cache";`,
      `    return "message:" + capturedSecret;`,
      `  };`,
      `  return getMessage;`,
      `}`,
    ].join("\n");

    const result = await transform.call(
      { environment: { name: "rsc", mode: "build" } },
      closureCode,
      moduleId,
    );
    expect(result).not.toBeNull();
    const boundRegistration = result!.code.match(
      /registerCachedFunction\(\$\$hoist_[^,]+_getMessage\$\$impl,[^)]*\)/,
    )?.[0];
    expect(boundRegistration).toBeDefined();
    expect(boundRegistration).toContain('"argumentCount":0');
    // The wrapper must require the encrypted captures, bound to this reference.
    expect(boundRegistration).toContain('"captureCount":1');
    const referenceId = boundRegistration!.match(/"serverReferenceId":("[^"]+")/)?.[1];
    expect(referenceId).toBeDefined();
    expect(result!.code).toContain(
      `.bind(null, $$cacheRuntime.encryptCacheCaptures(${referenceId}, [capturedSecret]))`,
    );
    expect(result!.code).not.toMatch(/\.bind\(null,\s*capturedSecret\)/);
    expect(result!.code).toContain("const [capturedSecret] = $$hoist_encoded");
    // The enclosing cached component has no captures.
    const outerRegistration = result!.code.match(
      /registerCachedFunction\(\$\$hoist_[^,]+_CachedSection\$\$impl,[^)]*\)/,
    )?.[0];
    expect(outerRegistration).toBeDefined();
    expect(outerRegistration).not.toContain("captureCount");
  });

  it("binds each inline function's exact captures to its own reference", async () => {
    const plugins = await getPlugins();
    await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const transform = unwrapHook(plugin.transform)!;
    const code = [
      `export async function Page({ tenant, label }) {`,
      `  async function getOrders() {`,
      `    "use cache";`,
      `    return [tenant.id, tenant.region, label];`,
      `  }`,
      `  async function getStatic() {`,
      `    "use cache";`,
      `    return 1;`,
      `  }`,
      `  async function getLabel() {`,
      `    "use cache";`,
      `    return label;`,
      `  }`,
      `  return [getOrders, getStatic, getLabel];`,
      `}`,
    ].join("\n");

    const result = await transform.call(
      { environment: { name: "rsc", mode: "build" } },
      code,
      moduleId,
    );
    const referenceIdOf = (name: string) =>
      result!.code
        .match(
          new RegExp(`registerCachedFunction\\(\\$\\$hoist_\\d+_${name}\\$\\$impl,[^)]*\\)`),
        )?.[0]
        .match(/"serverReferenceId":("[^"]+")/)?.[1];
    const orders = referenceIdOf("getOrders");
    const label = referenceIdOf("getLabel");
    expect(orders).toBeDefined();
    expect(label).toBeDefined();
    expect(orders).not.toBe(label);
    // A partially captured object is one capture.
    const ordersCall = result!.code.slice(
      result!.code.indexOf(`encryptCacheCaptures(${orders}, [`),
    );
    expect(ordersCall).toMatch(/^encryptCacheCaptures\("[^"]+", \[\{[^\]]*\}, label\]\)/);
    expect(result!.code).toContain(`encryptCacheCaptures(${label}, [label])`);
    const captureCounts = [...result!.code.matchAll(/"captureCount":(\d+)/g)].map(
      (match) => match[1],
    );
    expect(captureCounts).toEqual(["2", "1"]);
  });

  it.each(["ssr", "client"])(
    "rejects standalone inline cache functions in the %s graph",
    async (environmentName) => {
      const plugins = await getPlugins();
      await configurePluginRsc(plugins);
      const plugin = plugins.find(
        (candidate) => candidate.name === "vinext:server-function-directives",
      )!;
      const transform = unwrapHook(plugin.transform)!;

      await expect(
        transform.call(
          { environment: { name: environmentName, mode: "build" } },
          inlineCacheCode,
          moduleId,
        ),
      ).rejects.toThrow(/inline "use cache".*Client Component/);
    },
  );

  // Next.js fails the build with this error for a Client Component or any
  // module it imports, including modules without a directive of their own.
  it.each(["ssr", "client"])(
    "rejects inline use-server functions in the %s graph",
    async (environmentName) => {
      const plugins = await getPlugins();
      await configurePluginRsc(plugins);
      const plugin = plugins.find(
        (candidate) => candidate.name === "vinext:server-function-directives",
      )!;
      const transform = unwrapHook(plugin.transform)!;
      const source = [
        `export async function action(value) {`,
        `  "use server";`,
        `  return value;`,
        `}`,
        `export const label = "label";`,
      ].join("\n");

      await expect(
        transform.call({ environment: { name: environmentName, mode: "build" } }, source, moduleId),
      ).rejects.toThrow(
        'It is not allowed to define inline "use server" annotated Server Actions in Client Components.\nTo use Server Actions in a Client Component, you can either export them from a separate file with "use server" at the top, or pass them down through props from a Server Component.',
      );
    },
  );

  it("leaves use-server functions to plugin-rsc in the rsc graph and in use-server modules", async () => {
    const plugins = await getPlugins();
    await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const transform = unwrapHook(plugin.transform)!;
    const inlineSource = [`export async function action() {`, `  "use server";`, `}`].join("\n");

    await expect(
      transform.call({ environment: { name: "rsc", mode: "build" } }, inlineSource, moduleId),
    ).resolves.toBeUndefined();
    await expect(
      transform.call(
        { environment: { name: "client", mode: "build" } },
        `"use server";\n${inlineSource}`,
        moduleId,
      ),
    ).resolves.toBeUndefined();
  });

  // Next.js ignores these directives in object literal getters and setters and
  // in class constructors, though not in functions nested inside them.
  it.each(["use server", "use cache"])(
    "rejects inline %s functions only where Next.js compiles the directive",
    async (directive) => {
      const plugins = await getPlugins();
      await configurePluginRsc(plugins);
      const plugin = plugins.find(
        (candidate) => candidate.name === "vinext:server-function-directives",
      )!;
      const transform = unwrapHook(plugin.transform)!;
      const environment = { name: "client", mode: "build" };
      const ignored = [
        `export const value = {`,
        `  get x() { "${directive}"; return 1; },`,
        `  set x(value) { "${directive}"; },`,
        `};`,
        `export class Value { constructor() { "${directive}"; } }`,
      ].join("\n");

      await expect(transform.call({ environment }, ignored, moduleId)).resolves.toBeUndefined();
      await expect(
        transform.call(
          { environment },
          `export const value = { get x() { return async () => { "${directive}"; }; } };`,
          moduleId,
        ),
      ).rejects.toThrow(/It is not allowed to define inline/);
      await expect(
        transform.call(
          { environment },
          `${ignored}\nexport class Later { async x() { "${directive}"; } }`,
          moduleId,
        ),
      ).rejects.toThrow(/It is not allowed to define inline/);
    },
  );

  // Next.js's server function transform skips these modules.
  it.each([".mts", ".cts"])(
    "leaves inline server functions in %s modules outside the rsc graph",
    async (extension) => {
      const plugins = await getPlugins();
      await configurePluginRsc(plugins);
      const plugin = plugins.find(
        (candidate) => candidate.name === "vinext:server-function-directives",
      )!;
      const transform = unwrapHook(plugin.transform)!;
      const id = path.join(APP_FIXTURE_DIR, "lib", `unit-test-inline${extension}`);
      const environment = { name: "client", mode: "build" };

      await expect(
        transform.call(
          { environment },
          `export async function action() {\n  "use server";\n}`,
          `${id}?v=1`,
        ),
      ).resolves.toBeUndefined();
      await expect(transform.call({ environment }, inlineCacheCode, id)).resolves.toBeUndefined();
    },
  );

  // In an app that also has a Pages Router, the browser and SSR graphs hold
  // Pages Router modules too, which Next.js compiles outside its App Router
  // layers and never rejects.
  describe("with a Pages Router", () => {
    const inlineServerCode = [`export async function action() {`, `  "use server";`, `}`].join(
      "\n",
    );
    const clientReferenceId = path.join(APP_FIXTURE_DIR, "app", "unit-test-client.tsx");
    const sharedId = path.join(APP_FIXTURE_DIR, "lib", "unit-test-shared.ts");
    const pagesOnlyId = path.join(APP_FIXTURE_DIR, "lib", "unit-test-pages-only.ts");

    async function setup() {
      const plugins = await getHybridAppPlugins();
      const manager = await configurePluginRsc(plugins);
      manager.clientReferenceMetaMap[clientReferenceId] = {};
      const plugin = plugins.find(
        (candidate) => candidate.name === "vinext:server-function-directives",
      )!;
      return { transform: unwrapHook(plugin.transform)!, buildEnd: unwrapHook(plugin.buildEnd)! };
    }

    it("rejects a build's inline server functions only in modules its App Router graph reaches", async () => {
      const { transform, buildEnd } = await setup();
      const environment = { name: "client", mode: "build" };
      await transform.call({ environment }, inlineServerCode, sharedId);
      await transform.call({ environment }, inlineCacheCode, pagesOnlyId);
      const imports: Record<string, string[]> = {
        [clientReferenceId]: [],
        [sharedId]: [],
        [pagesOnlyId]: [],
      };
      const context = {
        environment,
        getModuleInfo: (id: string) =>
          imports[id] && { importedIds: imports[id], dynamicallyImportedIds: [] },
        error: (error: { message: string; id: string }) => {
          throw Object.assign(new Error(error.message), { id: error.id });
        },
      };

      expect(() => buildEnd.call(context)).not.toThrow();
      imports[clientReferenceId] = [sharedId];
      expect(() => buildEnd.call(context)).toThrow(
        expect.objectContaining({
          id: sharedId,
          message: expect.stringContaining(
            'It is not allowed to define inline "use server" annotated Server Actions in Client Components.',
          ),
        }),
      );
      imports[clientReferenceId] = [pagesOnlyId];
      expect(() => buildEnd.call(context)).toThrow(/inline "use cache".*Client Component/);
      // Rebuilt without the inline function, the module is no longer rejected.
      await transform.call({ environment }, `export const value = 1;\n"use cache";`, pagesOnlyId);
      expect(() => buildEnd.call(context)).not.toThrow();
    });

    it("rejects inline server functions in dev once an App Router importer is known", async () => {
      const { transform } = await setup();
      const importers = new Map<string, string[]>([[sharedId, []]]);
      const environment = {
        name: "client",
        mode: "dev",
        moduleGraph: {
          getModuleById: (id: string) => ({
            importers: new Set((importers.get(id) ?? []).map((importer) => ({ id: importer }))),
          }),
        },
      };

      await expect(
        transform.call({ environment }, inlineServerCode, sharedId),
      ).resolves.toBeUndefined();
      importers.set(sharedId, [pagesOnlyId]);
      importers.set(pagesOnlyId, [clientReferenceId]);
      await expect(transform.call({ environment }, inlineServerCode, sharedId)).rejects.toThrow(
        /inline "use server" annotated Server Actions in Client Components/,
      );
      await expect(
        transform.call({ environment }, inlineCacheCode, clientReferenceId),
      ).rejects.toThrow(/inline "use cache".*Client Component/);
    });
  });

  it("checks Web Worker modules only in an app without a Pages Router", async () => {
    const appPlugins = await getPlugins();
    await configurePluginRsc(appPlugins);
    const hybridPlugins = await getHybridAppPlugins();
    await configurePluginRsc(hybridPlugins);
    const workerApi = (plugins: Plugin[]) =>
      // oxlint-disable-next-line typescript/no-explicit-any
      (plugins.find((plugin) => plugin.name === "vinext:server-function-directives") as any).api;
    const code = `export async function action() {\n  "use server";\n}`;

    expect(() => workerApi(appPlugins).checkWorkerModule(parseAst(code), "/app/worker.ts")).toThrow(
      /inline "use server" annotated Server Actions in Client Components/,
    );
    expect(() =>
      workerApi(hybridPlugins).checkWorkerModule(parseAst(code), "/app/worker.ts"),
    ).not.toThrow();
    await expect(
      workerApi(hybridPlugins).transformWorkerModule(inlineCacheCode, "/app/worker.ts", () => ""),
    ).resolves.toBeUndefined();
  });

  it("supports destructured file-level exports", async () => {
    const plugins = await getPlugins();
    await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const transform = unwrapHook(plugin.transform)!;
    const result = await transform.call(
      { environment: { name: "rsc", mode: "build" } },
      [`"use cache";`, `export const { value: getData } = { value: async () => 1 };`].join("\n"),
      moduleId,
    );
    expect(result!.code).toContain("registerCachedFunction(getData");
  });

  it("supports named re-exports from file-level cache modules", async () => {
    const plugins = await getPlugins();
    await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const transform = unwrapHook(plugin.transform)!;
    const result = await transform.call(
      { environment: { name: "rsc", mode: "build" } },
      [`"use cache";`, `export { getData } from "./data";`].join("\n"),
      moduleId,
    );
    expect(result!.code).toContain("registerCachedFunction($$import_getData");
  });

  it("wraps a file-level cached layout's default export, like Next.js", async () => {
    const plugins = await getPlugins();
    await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const transform = unwrapHook(plugin.transform)!;
    const result = await transform.call(
      { environment: { name: "rsc", mode: "build" } },
      [
        `"use cache";`,
        `export default async function Layout({ children }) { return children; }`,
      ].join("\n"),
      path.join(APP_FIXTURE_DIR, "app", "cached-layout", "layout.tsx"),
    );
    expect(result!.code).toContain("registerCachedFunction(Layout");
  });

  it("compiles cache modules shipped inside node_modules", async () => {
    const plugins = await getPlugins();
    await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives:node-modules",
    )!;
    const packageId = path.join(APP_FIXTURE_DIR, "node_modules", "my-pkg", "index.js");
    const { filter } = plugin.transform as {
      filter: { id: { include: RegExp; exclude: RegExp }; code: RegExp };
    };
    expect(filter.id.include.test(packageId)).toBe(true);
    for (const extension of [".mjs", ".mts", ".jsx", ".ts", ".tsx"]) {
      expect(filter.id.include.test(packageId.replace(/\.js$/, extension))).toBe(true);
    }
    // CommonJS modules: the transform emits ES module syntax.
    for (const extension of [".cjs", ".cts"]) {
      expect(filter.id.include.test(packageId.replace(/\.js$/, extension))).toBe(false);
    }
    expect(filter.id.include.test(moduleId)).toBe(false);
    expect(filter.id.exclude.test(packageId)).toBe(false);
    expect(filter.code.test(fileCacheCode)).toBe(true);
    expect(filter.code.test(`export const value = 1;`)).toBe(false);
    const result = await unwrapHook(plugin.transform)!.call(
      { environment: { name: "rsc", mode: "build" } },
      fileCacheCode,
      packageId,
    );
    expect(result!.code).toContain("registerCachedFunction(getData");
  });

  it("rejects inline use-server functions shipped inside node_modules outside the rsc graph", async () => {
    const plugins = await getPlugins();
    await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives:node-modules",
    )!;
    const packageId = path.join(APP_FIXTURE_DIR, "node_modules", "my-pkg", "index.js");
    const source = [`export async function action() {`, `  "use server";`, `}`].join("\n");
    const { filter } = plugin.transform as { filter: { code: RegExp } };
    expect(filter.code.test(source)).toBe(true);
    const transform = unwrapHook(plugin.transform)!;

    await expect(
      transform.call({ environment: { name: "client", mode: "build" } }, source, packageId),
    ).rejects.toThrow(/inline "use server" annotated Server Actions in Client Components/);
    await expect(
      transform.call({ environment: { name: "rsc", mode: "build" } }, source, packageId),
    ).resolves.toBeUndefined();
  });

  it("compiles app source modules of every ES module extension", async () => {
    const plugins = await getPlugins();
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const { filter } = plugin.transform as { filter: { id: { include: RegExp } } };
    for (const extension of [".js", ".mjs", ".mts", ".jsx", ".ts", ".tsx"]) {
      expect(filter.id.include.test(moduleId.replace(/\.tsx$/, extension))).toBe(true);
    }
    // CommonJS modules: the transform emits ES module syntax.
    for (const extension of [".cjs", ".cts"]) {
      expect(filter.id.include.test(moduleId.replace(/\.tsx$/, extension))).toBe(false);
    }
  });

  it("accepts configured cache kinds containing punctuation", async () => {
    const plugins = await getPlugins();
    await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const transform = unwrapHook(plugin.transform)!;
    const result = await transform.call(
      { environment: { name: "rsc", mode: "build" } },
      [`export async function getData() {`, `  "use cache: durable-cache";`, `}`].join("\n"),
      moduleId,
    );
    expect(result?.code).toContain('"durable-cache"');
  });

  it("wraps mixed file-level export forms", async () => {
    const plugins = await getPlugins();
    const manager = await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const transform = unwrapHook(plugin.transform)!;
    const result = await transform.call(
      { environment: { name: "rsc", mode: "build" } },
      [
        `"use cache";`,
        `const imported = async () => 1;`,
        `export const direct = async () => 2;`,
        `export const alias = imported;`,
        `const named = async function named() { return 3; };`,
        `export { named, imported as renamed };`,
        `export default imported;`,
      ].join("\n"),
      moduleId,
    );
    expect(result!.code).toContain("registerCachedFunction(direct");
    expect(result!.code).toContain("registerCachedFunction(alias");
    expect(result!.code).toContain("registerCachedFunction(named");
    expect(result!.code).toContain("registerCachedFunction(imported");
    const exportNames = manager.serverReferences.metaMap.get(moduleId)!.exportNames;
    expect(exportNames).toHaveLength(5);
    for (const exportName of exportNames) expect(exportName).toMatch(SECURE_CACHE_EXPORT_RE);
    expect(new Set(exportNames).size).toBe(5);
  });

  it("rejects statically known synchronous inline cached functions", async () => {
    const plugins = await getPlugins();
    await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const transform = unwrapHook(plugin.transform)!;
    await expect(
      transform.call(
        { environment: { name: "rsc", mode: "build" } },
        [`export function getData() {`, `  "use cache";`, `}`].join("\n"),
        moduleId,
      ),
    ).rejects.toThrow(/non async function/);
  });

  it.each(["rsc", "ssr", "client"])(
    "rejects synchronous exports from file-level cache modules in the %s graph",
    async (environmentName) => {
      // Ported from Next.js: crates/next-custom-transforms/tests/errors/server-actions/server-graph/14/input.js
      // https://github.com/vercel/next.js/blob/canary/crates/next-custom-transforms/tests/errors/server-actions/server-graph/14/input.js
      const plugins = await getPlugins();
      await configurePluginRsc(plugins);
      const plugin = plugins.find(
        (candidate) => candidate.name === "vinext:server-function-directives",
      )!;
      const transform = unwrapHook(plugin.transform)!;
      await expect(
        transform.call(
          { environment: { name: environmentName, mode: "build" } },
          [`"use cache";`, `export function getData() { return 1; }`].join("\n"),
          moduleId,
        ),
      ).rejects.toThrow(/non async function/);
    },
  );

  it("leaves the empty generateStaticParams error factory of a file-level cache page alone", async () => {
    // Next.js appends the factory after its server actions pass
    // (chain_transforms.rs:317 then 362), so the module's "use cache" never
    // sees it. vinext appends it first, in a pre transform.
    const injected = injectEmptyGenerateStaticParamsErrorFactory(
      [
        `"use cache";`,
        `export async function generateStaticParams() { return [{ slug: "a" }]; }`,
        `export default async function Page() { return null; }`,
      ].join("\n"),
      moduleId,
    );
    expect(injected!.code).toContain(`export const ${EMPTY_GENERATE_STATIC_PARAMS_ERROR_EXPORT} =`);

    const code = await transformRsc(injected!.code);
    expect(code).toContain(`export const ${EMPTY_GENERATE_STATIC_PARAMS_ERROR_EXPORT} =`);
    expect(code).not.toMatch(
      new RegExp(
        `registerCachedFunction\\([^;]*"[^"]*:${EMPTY_GENERATE_STATIC_PARAMS_ERROR_EXPORT}"`,
      ),
    );
    expect(Object.keys(getCacheWrapperOptionsByName(code)).sort()).toEqual([
      "default",
      "generateStaticParams",
    ]);
  });

  it("leaves the empty generateStaticParams error factory alone in the ssr graph", async () => {
    // The factory is injected for every server consumer, the SSR graph's
    // included, whose proxy compile validates exports separately.
    const injected = injectEmptyGenerateStaticParamsErrorFactory(
      [
        `"use cache";`,
        `export async function generateStaticParams() { return [{ slug: "a" }]; }`,
        `export default async function Page() { return null; }`,
      ].join("\n"),
      moduleId,
    );
    const plugins = await getPlugins();
    await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    // Before the fix this rejected with "unsupported non async function".
    const result = await unwrapHook(plugin.transform)!.call(
      { environment: { name: "ssr", mode: "build" } },
      injected!.code,
      moduleId,
    );
    expect(result?.code ?? "").not.toMatch(
      /registerServerReference[^;]*__next_create_empty_gsp_error/,
    );
  });

  it.each(["rsc", "ssr", "client"])(
    "allows scalar route segment config exports from file-level cache pages in the %s graph",
    async (environmentName) => {
      // Ported from Next.js: vercel/next.js#97181
      // https://github.com/vercel/next.js/commit/c0c64a0ab154853f4c792fb7b22a81d1b04ce073
      const plugins = await getPlugins();
      const manager = await configurePluginRsc(plugins);
      const plugin = plugins.find(
        (candidate) => candidate.name === "vinext:server-function-directives",
      )!;
      const transform = unwrapHook(plugin.transform)!;
      const pageModuleId = path.join(APP_FIXTURE_DIR, "app", "cached-page", "page.tsx");
      const result = await transform.call(
        { environment: { name: environmentName, mode: "build" } },
        [
          `"use cache";`,
          `export const revalidate = 60;`,
          `export const dynamic = "force-static";`,
          `export const metadata = { title: "Cached page" };`,
          `export default async function Page() { return null; }`,
        ].join("\n"),
        pageModuleId,
      );

      if (environmentName === "rsc") {
        expect(result!.code).toContain(`export const revalidate = 60;`);
        expect(result!.code).toContain(`export const dynamic = "force-static";`);
        expect(result!.code).toContain(`export const metadata = { title: "Cached page" };`);
      } else {
        // Non-RSC graphs contain only callable server-reference proxies. Route
        // config and metadata stay server-only and must not become references.
        expect(result!.code).not.toContain("#revalidate");
        expect(result!.code).not.toContain("#dynamic");
        expect(result!.code).not.toContain("#metadata");
      }
      expect(manager.serverReferences.metaMap.get(pageModuleId)!.exportNames).not.toEqual(
        expect.arrayContaining(["revalidate", "dynamic", "metadata"]),
      );
    },
  );

  it.each(["rsc", "ssr", "client"])(
    "still rejects class exports from file-level cache modules in the %s graph",
    async (environmentName) => {
      // Next.js continues to reject class declarations in file-level cache modules.
      // https://github.com/vercel/next.js/blob/c0c64a0ab154853f4c792fb7b22a81d1b04ce073/crates/next-custom-transforms/src/transforms/server_actions.rs#L1954-L1960
      const plugins = await getPlugins();
      await configurePluginRsc(plugins);
      const plugin = plugins.find(
        (candidate) => candidate.name === "vinext:server-function-directives",
      )!;
      const transform = unwrapHook(plugin.transform)!;

      await expect(
        transform.call(
          { environment: { name: environmentName, mode: "build" } },
          [`"use cache";`, `export class Config {}`].join("\n"),
          moduleId,
        ),
      ).rejects.toThrow(/non async function/);
    },
  );

  it.each(["rsc", "ssr", "client"])(
    "still rejects default scalar exports from file-level cache modules in the %s graph",
    async (environmentName) => {
      // Next.js only relaxes named variable literals; non-function defaults remain invalid.
      // https://github.com/vercel/next.js/blob/c0c64a0ab154853f4c792fb7b22a81d1b04ce073/crates/next-custom-transforms/src/transforms/server_actions.rs#L2081-L2107
      const plugins = await getPlugins();
      await configurePluginRsc(plugins);
      const plugin = plugins.find(
        (candidate) => candidate.name === "vinext:server-function-directives",
      )!;
      const transform = unwrapHook(plugin.transform)!;

      await expect(
        transform.call(
          { environment: { name: environmentName, mode: "build" } },
          [`"use cache";`, `export default 1;`].join("\n"),
          moduleId,
        ),
      ).rejects.toThrow(/non async function/);
    },
  );

  it.each(["use cache:remote", "use cache remote", "use cache : remote"])(
    "rejects malformed cache directive %s",
    async (directive) => {
      const plugins = await getPlugins();
      await configurePluginRsc(plugins);
      const plugin = plugins.find(
        (candidate) => candidate.name === "vinext:server-function-directives",
      )!;
      const transform = unwrapHook(plugin.transform)!;
      await expect(
        transform.call(
          { environment: { name: "rsc", mode: "build" } },
          [`export async function getData() {`, `  ${JSON.stringify(directive)};`, `}`].join("\n"),
          moduleId,
        ),
      ).rejects.toThrow(/Invalid cache directive/);
    },
  );

  it("composes inline cache semantics with a module-level use-server boundary", async () => {
    const plugins = await getPlugins();
    const manager = await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const useServerPlugin = plugins.find((candidate) => candidate.name === "rsc:use-server")!;
    const context = { environment: { name: "rsc", mode: "build" } };
    const source = [
      `"use server";`,
      `export async function getData() {`,
      `  "use cache";`,
      `  return 1;`,
      `}`,
    ].join("\n");
    const result = await unwrapHook(plugin.transform)!.call(context, source, moduleId);
    expect(result?.code).toContain("registerCachedFunction");
    expect(result?.code).toMatch(/^"use server";\nimport /);

    const useServerResult = await unwrapHook(useServerPlugin.transform)!.call(
      context,
      result!.code,
      moduleId,
    );
    expect(useServerResult?.code).toContain("$$VinextReactServer.registerServerReference");
    expect(() => parseAst(useServerResult!.code)).not.toThrow();
    expect([...manager.serverReferences.claimMap.get(moduleId).keys()]).toEqual([
      "vinext:server-function-directives",
      "rsc:use-server",
    ]);
    const exportNames = manager.serverReferences.metaMap.get(moduleId)!.exportNames;
    expect(exportNames).toContainEqual(expect.stringMatching(/getData/));
    expect(exportNames).toHaveLength(new Set(exportNames).size);
  });

  it("leaves inline use-server exports to plugin-rsc inside a file-level cache boundary", async () => {
    const plugins = await getPlugins();
    const manager = await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const useServerPlugin = plugins.find((candidate) => candidate.name === "rsc:use-server")!;
    const context = { environment: { name: "rsc", mode: "build" } };
    const source = [
      `"use cache";`,
      `export async function cached() {}`,
      `export async function uncached() {`,
      `  "use server";`,
      `}`,
    ].join("\n");

    const result = await unwrapHook(plugin.transform)!.call(context, source, moduleId);
    expect(result?.code).toContain("registerCachedFunction(cached");
    expect(result?.code).not.toContain("registerCachedFunction(uncached");
    expect(result?.code).toMatch(/^"use cache";\nimport /);

    const useServerResult = await unwrapHook(useServerPlugin.transform)!.call(
      context,
      result!.code,
      moduleId,
    );
    expect(() => parseAst(useServerResult!.code)).not.toThrow();
    expect([...manager.serverReferences.claimMap.get(moduleId).keys()]).toEqual([
      "vinext:server-function-directives",
      "rsc:use-server",
    ]);
    const exportNames = manager.serverReferences.metaMap.get(moduleId)!.exportNames;
    expect(exportNames).toContainEqual(expect.stringMatching(SECURE_CACHE_EXPORT_RE));
    expect(exportNames).toContainEqual(expect.stringMatching(/uncached/));
    expect(exportNames).toHaveLength(new Set(exportNames).size);

    const ssrContext = { environment: { name: "ssr", mode: "build" } };
    const proxyResult = await unwrapHook(plugin.transform)!.call(ssrContext, source, moduleId);
    expect(proxyResult?.code).toContain("createServerReference");
    expect(proxyResult?.code).toContain("#uncached");
    expect(proxyResult?.code.match(/[$]{2}vinext_cache_[0-9a-f]{64}/g)).toHaveLength(1);
    expect(() => parseAst(proxyResult!.code)).not.toThrow();
    expect(manager.serverReferences.claimMap.get(moduleId).get(plugin.name).exportNames).toEqual([
      expect.stringMatching(SECURE_CACHE_EXPORT_RE),
      "uncached",
    ]);
  });

  it("rejects conflicting file-level cache and use-server directives", async () => {
    const plugins = await getPlugins();
    await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const transform = unwrapHook(plugin.transform)!;
    await expect(
      transform.call(
        { environment: { name: "rsc", mode: "build" } },
        [`"use server";`, `"use cache";`, `export async function getData() {}`].join("\n"),
        moduleId,
      ),
    ).rejects.toThrow(/cannot contain both/);
  });

  it("still rejects scalar exports from file-level use-server modules", async () => {
    // Next.js keeps this restriction because every export from a "use server"
    // file becomes a callable server reference.
    // https://github.com/vercel/next.js/commit/c0c64a0ab154853f4c792fb7b22a81d1b04ce073
    const plugins = await getPlugins();
    await configurePluginRsc(plugins);
    const useServerPlugin = plugins.find((candidate) => candidate.name === "rsc:use-server")!;
    const transform = unwrapHook(useServerPlugin.transform)!;

    await expect(
      transform.call(
        {
          environment: { name: "rsc", mode: "build" },
          error(error: unknown): never {
            throw error;
          },
        },
        [`"use server";`, `export const value = 1;`].join("\n"),
        moduleId,
      ),
    ).rejects.toThrow(/non async function/);
  });

  it("returns a source map for transformed modules", async () => {
    const plugins = await getPlugins();
    await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const result = await unwrapHook(plugin.transform)!.call(
      { environment: { name: "rsc", mode: "build" } },
      inlineCacheCode,
      moduleId,
    );
    expect(result?.map).toBeTruthy();
  });

  it("wraps and registers file-level cache exports in the RSC graph", async () => {
    const plugins = await getPlugins();
    const manager = await configurePluginRsc(plugins);
    const plugin = plugins.find(
      (candidate) => candidate.name === "vinext:server-function-directives",
    )!;
    const transform = unwrapHook(plugin.transform)!;
    const result = await transform.call(
      { environment: { name: "rsc", mode: "build" } },
      fileCacheCode,
      moduleId,
    );
    expect(result).not.toBeNull();
    expect(result!.code).toContain("$$VinextReactServer.registerServerReference");
    expect(result!.code).toContain("registerCachedFunction");
    expect(result!.code).toContain('"use cache";');
    const claim = manager.serverReferences.metaMap.get(moduleId)!;
    expect(claim.exportNames).toEqual([expect.stringMatching(SECURE_CACHE_EXPORT_RE)]);

    // The runtime recognizes cache functions, including bound ones, by this
    // server reference id (`registerServerReference` sets `$$id`).
    const { isUseCacheFunctionReference } =
      await import("../packages/vinext/src/shims/internal/app-page-props-cache-key.js");
    const reference = Object.assign(async () => null, {
      $$typeof: Symbol.for("react.server.reference"),
      $$id: `${claim.referenceKey}#${claim.exportNames[0]}`,
    });
    expect(isUseCacheFunctionReference(reference)).toBe(true);
  });

  // Like Next.js (use-cache-wrapper.ts `isPageSegmentFunction`), page
  // semantics come only from the `$$isPage` invocation marker. A cache function
  // defined in a page module but called directly, without the marker, is an
  // ordinary cache call: its key and Response Store replay args keep
  // searchParams, so different queries do not collide.
  it.each([
    [
      "file-level",
      [
        `"use cache";`,
        `export async function generateMetadata(props) { return {}; }`,
        `export default async function Page(props) { return null; }`,
      ].join("\n"),
      ["default", "generateMetadata"],
    ],
    [
      "inline",
      [
        `export async function generateMetadata(props) { "use cache"; return {}; }`,
        `export default async function Page(props) { "use cache"; return null; }`,
      ].join("\n"),
      ["$$hoist_0_generateMetadata", "$$hoist_1_Page"],
    ],
  ])(
    "keeps searchParams for unmarked direct calls of %s page module cache functions",
    async (_label, code, expectedNames) => {
      const plugins = await getPlugins();
      await configureVinext(plugins);
      await configurePluginRsc(plugins);
      const plugin = plugins.find(
        (candidate) => candidate.name === "vinext:server-function-directives",
      )!;
      const pageId = path.join(APP_FIXTURE_DIR, "app", "direct-call", "page.tsx");
      const result = await unwrapHook(plugin.transform)!.call(
        { environment: { name: "rsc", mode: "build" } },
        code,
        pageId,
      );

      // The transform emits no page-specific wrapper metadata.
      const wrapperOptions = getCacheWrapperOptionsByName(result!.code);
      expect(Object.keys(wrapperOptions).sort()).toEqual(expectedNames);
      for (const options of Object.values(wrapperOptions)) {
        expect(Object.keys(options).sort()).toEqual([
          "acceptsSecondArgument",
          "argumentCount",
          "serverReferenceId",
        ]);
      }

      const { registerCachedFunction } =
        await import("../packages/vinext/src/shims/cache-runtime.js");
      const { setCacheHandler, MemoryCacheHandler } =
        await import("../packages/vinext/src/shims/cache.js");
      const { makeThenableParams } =
        await import("../packages/vinext/src/shims/thenable-params.js");
      setCacheHandler(new MemoryCacheHandler());
      for (const [name, options] of Object.entries(wrapperOptions)) {
        let calls = 0;
        const cached = registerCachedFunction(
          async (props: { searchParams: Promise<Record<string, string>> }) => {
            calls++;
            return (await props.searchParams).q;
          },
          `${pageId}:${name}`,
          "",
          options,
        );
        const pageProps = (q: string) => ({
          params: makeThenableParams({}),
          searchParams: makeThenableParams({ q }),
        });

        await expect(cached(pageProps("first"))).resolves.toBe("first");
        await expect(cached(pageProps("second"))).resolves.toBe("second");
        expect(calls).toBe(2);
      }
    },
    // vinext:config scans the whole app-basic fixture (its app/ alone holds
    // hundreds of routes): measured at 6-15 s on a loaded machine, past the
    // 5 s default, while the cache calls take under 200 ms.
    30_000,
  );

  it.each(["ssr", "client"])(
    "emits server-reference proxies for file-level cache exports in the %s graph",
    async (environmentName) => {
      const plugins = await getPlugins();
      await configurePluginRsc(plugins);
      const plugin = plugins.find(
        (candidate) => candidate.name === "vinext:server-function-directives",
      )!;
      const transform = unwrapHook(plugin.transform)!;
      const result = await transform.call(
        { environment: { name: environmentName, mode: "build" } },
        fileCacheCode,
        moduleId,
      );
      expect(result).not.toBeNull();
      expect(result!.code).toContain("createServerReference");
      expect(result!.code).toMatch(/#[$]{2}vinext_cache_[0-9a-f]{64}/);
      expect(result!.code).not.toContain("#getData");
      expect(result!.code).not.toContain("registerCachedFunction");
      expect(result!.code).not.toContain("registerCachedServerReference");
    },
  );

  it.each([
    {
      name: "a default parameter",
      parameters: "_props, parent = fallbackParent",
    },
    {
      name: "a rest parameter",
      parameters: "...args",
    },
  ])(
    "records second-argument usage for an inline cached function with $name",
    async ({ parameters }) => {
      const code = await transformRsc(
        `export async function generateMetadata(${parameters}) {\n  "use cache";\n  return {};\n}`,
      );
      expect(code).toContain('"acceptsSecondArgument":true');
    },
  );

  it("records second-argument usage for file-level cached exports", async () => {
    const code = await transformRsc(
      `"use cache";\nexport async function generateMetadata(_props, parent = fallbackParent) {\n  return {};\n}`,
    );
    expect(code).toContain('"acceptsSecondArgument":true');
  });

  it("conservatively records second-argument usage for opaque re-exports", async () => {
    const code = await transformRsc(
      `"use cache";\nexport { generateMetadata } from "./metadata.js";`,
    );
    expect(code).toContain('"acceptsSecondArgument":true');
  });

  it("records the arity of file-level cached const functions exported by name", async () => {
    const code = await transformRsc(
      [
        `"use cache";`,
        `const getRandomValue = async () => Math.random();`,
        `const getValue = async (previousState, formData) => formData;`,
        `async function reassigned() {}`,
        `reassigned = async (previousState, formData) => formData;`,
        `export { getRandomValue, getValue as aliased, reassigned };`,
      ].join("\n"),
    );
    const options = getCacheWrapperOptionsByName(code);
    expect(options.getRandomValue).toMatchObject({
      argumentCount: 0,
      acceptsSecondArgument: false,
    });
    expect(options.aliased).toMatchObject({ argumentCount: 2, acceptsSecondArgument: true });
    // A function declaration is a mutable binding, so its arity stays unknown.
    expect(options.reassigned).toEqual(
      expect.not.objectContaining({ argumentCount: expect.anything() }),
    );
    expect(options.reassigned).toMatchObject({ acceptsSecondArgument: true });
  });

  it("records when a cached function omits the second argument", async () => {
    const code = await transformRsc(
      `export async function generateMetadata() {\n  "use cache";\n  return {};\n}`,
    );
    expect(code).toContain('"acceptsSecondArgument":false');
  });
});
