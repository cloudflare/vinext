import { describe, expect, it } from "vite-plus/test";
import { parseSync } from "vite";
import {
  generateAppRouterViteConfig,
  generatePagesRouterViteConfig,
  generateResponseStoreWranglerConfig,
  generateWranglerConfig,
  getWranglerImagesBinding,
  getWranglerVersionMetadataBinding,
  updateViteConfigForCssModules,
  updateViteConfigForCloudflare,
  updateWranglerConfigForCloudflare,
} from "../packages/vinext/src/init-cloudflare.js";
import { readPagesRouterEntrySource } from "./worker-entry-source.js";

const DEFAULT_RUN_WORKER_FIRST = ["/*", "!/_next/static/*", "!/*/_next/static/*"];

function expectValidConfig(output: string): void {
  const parsed = parseSync("vite.config.ts", output, {
    astType: "ts",
    lang: "ts",
    sourceType: "module",
  });
  expect(parsed.errors.filter((diagnostic) => diagnostic.severity === "Error")).toEqual([]);
}

describe("CSS Modules configuration", () => {
  it.each([
    generateAppRouterViteConfig(
      undefined,
      undefined,
      "IMAGES",
      "CF_VERSION_METADATA",
      false,
      "ASSETS",
      "dist/client",
      true,
    ),
    generatePagesRouterViteConfig(undefined, "IMAGES", "CF_VERSION_METADATA", false, true),
  ])("generates a default-only plugin and stable scoped names", (config) => {
    expectValidConfig(config);
    expect(config).toContain('patchCssModules({ exportMode: "default" })');
    expect(config).toContain("generateScopedName(name: string, filename: string)");
    expect(config.match(/import path from "node:path"/g)).toHaveLength(1);
  });

  it.each(['import "node:path";', 'import { resolve } from "node:path";'])(
    "adds a separate default path import for %s",
    (existingImport) => {
      const output = updateViteConfigForCssModules(
        "vite.config.ts",
        `${existingImport}\nexport default { plugins: [vinext()] };\n`,
      ).code;

      expectValidConfig(output);
      expect(output).toContain(existingImport);
      expect(output).toContain('import path from "node:path";');
      expect(output).toContain("path.relative(");
    },
  );

  it("allocates collision-free bindings for inserted imports", () => {
    const output = updateViteConfigForCssModules(
      "vite.config.ts",
      "const path = 1; const createHash = 2; export default { plugins: [vinext()] };\n",
    ).code;

    expectValidConfig(output);
    expect(output).toContain('import path2 from "node:path"');
    expect(output).toContain('import { createHash as createHash2 } from "node:crypto"');
    expect(output).toContain("path2.relative(");
    expect(output).toContain('createHash2("sha256")');
  });

  it("patches a literal Vite config idempotently without dropping options", () => {
    const input =
      'import { defineConfig } from "vite";\nexport default defineConfig({ plugins: [vinext()], css: { modules: { localsConvention: "camelCase" } } });';
    const first = updateViteConfigForCssModules("vite.config.ts", input);
    expectValidConfig(first.code);
    expect(first.code).toContain('patchCssModules({ exportMode: "default" })');
    expect(first.code).toContain('localsConvention: "camelCase"');
    expect(updateViteConfigForCssModules("vite.config.ts", first.code).code).toBe(first.code);
  });

  it("keeps punctuation and import quotes when adding CSS Modules to an inline config", () => {
    const input = `import { cloudflare } from '@cloudflare/vite-plugin';
import vinext from 'vinext';
import { defineConfig } from 'vite';
export default defineConfig({ plugins: [vinext(), cloudflare()], server: { port: 3902 } });
`;
    const output = updateViteConfigForCssModules("vite.config.ts", input).code;

    expectValidConfig(output);
    expect(output).toContain("defineConfig({\n  plugins:");
    expect(output).toContain("],\n  server: { port: 3902 },\n  css:");
    expect(output).toContain("import { createHash } from 'node:crypto';");
    expect(output).toContain("import path from 'node:path';");
    expect(updateViteConfigForCssModules("vite.config.ts", output).code).toBe(output);
  });

  it("rejects reassigned config objects and incomplete existing plugins", () => {
    expect(() =>
      updateViteConfigForCssModules(
        "vite.config.ts",
        "const config = { plugins: [] }; config.plugins = [vinext()]; export default config;",
      ),
    ).toThrow("inline Vite config object");
    expect(() =>
      updateViteConfigForCssModules(
        "vite.config.ts",
        'import { patchCssModules } from "vite-css-modules"; export default { plugins: [patchCssModules()] };',
      ),
    ).toThrow('exportMode: "default"');
    expect(() =>
      updateViteConfigForCssModules(
        "vite.config.ts",
        'import * as modules from "vite-css-modules"; export default { plugins: [modules.patchCssModules()] };',
      ),
    ).toThrow('exportMode: "default"');
  });

  it("preserves trailing comments when adding a property", () => {
    const input =
      'export default { css: { modules: { generateScopedName: "x_[local]" } }, /* note */ };';
    const result = updateViteConfigForCssModules("vite.config.ts", input);
    expectValidConfig(result.code);
    expect(result.code).toContain("/* note */");
    expect(result.code).toContain('patchCssModules({ exportMode: "default" })');
  });

  it("recognizes a trailing comma when another property contains a URL", () => {
    const input = 'export default { plugins: [vinext()], base: "https://example.com/", };';
    const result = updateViteConfigForCssModules("vite.config.js", input);
    expectValidConfig(result.code);
    expect(result.code).toContain('base: "https://example.com/"');
  });

  it.each([
    'get generateScopedName() { return "[name]_[hash]" }',
    "set generateScopedName(value) {}",
  ])("rejects CSS Modules accessor properties", (property) => {
    const input = `export default { css: { modules: { ${property} } } };`;
    expect(() => updateViteConfigForCssModules("vite.config.js", input)).toThrow("accessors");
  });

  it.each([
    'function patchCssModules(options) { return options }; export default { plugins: [patchCssModules({ exportMode: "default" })] };',
    'const other = {}; export default { plugins: [other.patchCssModules({ exportMode: "default" })] };',
  ])("rejects a plugin not imported from vite-css-modules", (input) => {
    expect(() => updateViteConfigForCssModules("vite.config.ts", input)).toThrow(
      'Import patchCssModules from "vite-css-modules"',
    );
  });

  it("rejects duplicate exportMode options", () => {
    const input =
      'import { patchCssModules } from "vite-css-modules"; export default { plugins: [patchCssModules({ exportMode: "default", exportMode: "both" })] };';
    expect(() => updateViteConfigForCssModules("vite.config.ts", input)).toThrow(
      "duplicate properties",
    );
  });

  it("rejects spreads instead of silently replacing plugin or CSS settings", () => {
    expect(() =>
      updateViteConfigForCssModules(
        "vite.config.ts",
        "export default { ...shared, plugins: [], css: { modules: {} } };",
      ),
    ).toThrow("spreads");
  });

  it("keeps an explicit scoped-name function without rewriting it", () => {
    const input =
      "export default { plugins: [], css: { modules: { generateScopedName: (name, file) => name + file } } };";
    const result = updateViteConfigForCssModules("vite.config.ts", input);
    expect(result.preservedExistingGenerateScopedName).toBe(true);
    expect(result.code).not.toContain('from "node:crypto"');
  });
});

describe("generateWranglerConfig", () => {
  it.each(["none", "static-assets"] as const)(
    "routes public files, but not the build output, through the Worker (CDN cache: %s)",
    (cdnCache) => {
      const output = generateWranglerConfig(
        {
          root: "/tmp/my-app",
          projectName: "my-app",
          isAppRouter: true,
          hasISR: false,
          hasMDX: false,
        },
        { cdnCache, dataCache: "none", imageOptimization: "none" },
      );
      // `/*` also covers the private Static Assets cache directory.
      expect(JSON.parse(output).assets.run_worker_first).toEqual(DEFAULT_RUN_WORKER_FIRST);
    },
  );

  it.each([
    { cdnCache: "none" as const, expected: undefined },
    { cdnCache: "static-assets" as const, expected: ["/_vinext/static-cache/*"] },
  ])(
    "keeps asset-first serving for a static export (CDN cache: $cdnCache)",
    ({ cdnCache, expected }) => {
      const output = generateWranglerConfig(
        {
          root: "/tmp/my-app",
          projectName: "my-app",
          isAppRouter: true,
          hasISR: false,
          hasMDX: false,
          isStaticExport: true,
        },
        { cdnCache, dataCache: "none", imageOptimization: "none" },
      );
      const { assets } = JSON.parse(output);
      expect(assets.html_handling).toBeUndefined();
      expect(assets.run_worker_first).toEqual(expected);
    },
  );

  it.each(["service-binding", "self-contained"] as const)(
    "pretty-prints the generated %s Response Store config",
    (responseStoreMode) => {
      const output = generateWranglerConfig(
        {
          root: "/tmp/my-app",
          projectName: "my-app",
          isAppRouter: true,
          hasISR: true,
          hasMDX: false,
        },
        {
          dataCache: "none",
          cdnCache: "response-store",
          imageOptimization: "cloudflare-images",
          responseStoreMode,
        },
        "2026-09-14",
      );

      expect(output).toBe(`${JSON.stringify(JSON.parse(output), null, 2)}\n`);
    },
  );
});

describe("updateViteConfigForCloudflare", () => {
  it("keeps a compact config's comma attached to its last property and matches import quotes", () => {
    const input = `import { defineConfig } from 'vite';
export default { server: { port: 3902 } };
`;
    const options = {
      isAppRouter: false,
      cache: { dataCache: "none", cdnCache: "none", imageOptimization: "none" } as const,
    };
    const output = updateViteConfigForCloudflare("vite.config.ts", input, options);

    expectValidConfig(output);
    expect(output).toContain("export default {\n  server: { port: 3902 },\n  plugins:");
    expect(output).toContain("import vinext from 'vinext';");
    expect(updateViteConfigForCloudflare("vite.config.ts", output, options)).toBe(output);
  });

  it("keeps all options when several properties are inserted into a compact object", () => {
    const input = `import vinext from "vinext";
export default { plugins: [vinext({ custom: true })] };
`;
    const options = {
      isAppRouter: false,
      cache: {
        dataCache: "kv" as const,
        cdnCache: "workers-cache" as const,
        imageOptimization: "cloudflare-images" as const,
      },
    };
    const output = updateViteConfigForCloudflare("vite.config.ts", input, options);
    const config = output.slice(output.indexOf("export default"));

    expectValidConfig(output);
    expect(config).toContain("custom: true");
    expect(config).toContain("cache: {");
    expect(config).toContain("kvDataAdapter()");
    expect(config).toContain("workersCacheCdnAdapter()");
    expect(config).toContain("images: { optimizer: imagesOptimizer() }");
    expect(updateViteConfigForCloudflare("vite.config.ts", output, options)).toBe(output);
  });

  it("adds multiple properties to a compact object with no spaces", () => {
    const options = {
      isAppRouter: false,
      cache: {
        dataCache: "kv" as const,
        cdnCache: "workers-cache" as const,
        imageOptimization: "cloudflare-images" as const,
      },
    };
    for (const suffix of ["", " /* keep */"]) {
      const input = `import vinext from "vinext"; export default {plugins:[vinext({custom:true${suffix}})]};`;
      const output = updateViteConfigForCloudflare("vite.config.ts", input, options);

      expectValidConfig(output);
      expect(output).toContain("custom:true,");
      expect(output).toContain(suffix);
      expect(output).toContain("cache: {");
      expect(output).toContain("images: { optimizer: imagesOptimizer() }");
      expect(updateViteConfigForCloudflare("vite.config.ts", output, options)).toBe(output);
    }
  });

  it("formats a compact config without spaces after the braces", () => {
    const input = "export default {plugins: [vinext()]};";
    const output = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: false,
    });

    expectValidConfig(output);
    expect(output).toContain("export default {\n  plugins: [\n    vinext(");
    expect(output).toContain("  ]\n};");
    expect(
      updateViteConfigForCloudflare("vite.config.ts", output, {
        isAppRouter: false,
      }),
    ).toBe(output);
  });

  it("keeps trailing comments after the last property without adding a second comma", () => {
    const input = `import vinext from "vinext";
export default {
  server: { port: 3902 }, /* keep server comment */
};
`;
    const output = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: false,
    });

    expectValidConfig(output);
    expect(output).toMatch(/server: \{ port: 3902 \}, \/\* keep server comment \*\/\s+plugins: \[/);
    expect(output).not.toContain("*/,");
  });

  it("does not configure caching by default", () => {
    const output = generateAppRouterViteConfig();
    expectValidConfig(output);
    expect(output).not.toContain("responseStoreAdapter");
    expect(output).not.toContain("kvDataAdapter");
    expect(output).not.toContain("workersCacheCdnAdapter");
    expect(output).not.toContain("cache:");
  });

  it("adds Workers Response Store to an existing bare vinext config", () => {
    const input = `import vinext from "vinext";
export default { plugins: [vinext()] };
`;
    const options = {
      isAppRouter: false,
      cache: {
        dataCache: "none" as const,
        cdnCache: "response-store" as const,
        imageOptimization: "none" as const,
      },
    };
    const output = updateViteConfigForCloudflare("vite.config.ts", input, options);
    expectValidConfig(output);
    expect(output).toContain("vinext({\n    cache: responseStoreAdapter(),\n  })");
    expect(updateViteConfigForCloudflare("vite.config.ts", output, options)).toBe(output);
  });

  it("configures a self-contained Workers Response Store", () => {
    const output = generateAppRouterViteConfig(undefined, {
      dataCache: "none",
      cdnCache: "response-store",
      imageOptimization: "none",
      responseStoreMode: "self-contained",
    });

    expectValidConfig(output);
    expect(output).toContain('cache: responseStoreAdapter({ mode: "self-contained" })');
  });

  it("configures build-time prerendering for the Static Assets cache", () => {
    const options = {
      dataCache: "none" as const,
      cdnCache: "static-assets" as const,
      imageOptimization: "none" as const,
    };
    const generated = generateAppRouterViteConfig(undefined, options);
    expectValidConfig(generated);
    expect(generated).toContain(
      'import { staticAssetsAdapter } from "@vinext/cloudflare/cache/static-assets-adapter";',
    );
    expect(generated).toContain("cache: { cdn: staticAssetsAdapter() }");
    expect(generated).toContain('prerender: { routes: "*" }');

    const input = `import vinext from "vinext";
export default { plugins: [vinext()] };
`;
    const updated = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: true,
      cache: options,
    });
    expectValidConfig(updated);
    expect(updated).toContain("cache: { cdn: staticAssetsAdapter() }");
    expect(updated).toContain('prerender: { routes: "*" }');
    expect(
      updateViteConfigForCloudflare("vite.config.ts", updated, {
        isAppRouter: true,
        cache: options,
      }),
    ).toBe(updated);
  });

  it("enables prerendering when adding Static Assets to an existing vinext config", () => {
    const input = `import vinext from "vinext";
export default { plugins: [vinext({ prerender: false })] };
`;
    const output = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: true,
      cache: {
        dataCache: "kv",
        cdnCache: "static-assets",
        imageOptimization: "none",
      },
    });
    expectValidConfig(output);
    expect(output).toContain("data: kvDataAdapter()");
    expect(output).toContain("cdn: staticAssetsAdapter()");
    expect(output).toContain('prerender: { routes: "*" }');
    expect(output).not.toContain("prerender: false");
  });

  it("aligns Static Assets with a custom Wrangler assets binding", () => {
    const input = `import vinext from "vinext";
import { staticAssetsAdapter } from "@vinext/cloudflare/cache/static-assets-adapter";
export default { plugins: [vinext({ cache: { cdn: staticAssetsAdapter() } })] };
`;
    const options = {
      isAppRouter: true,
      cache: {
        dataCache: "none" as const,
        cdnCache: "static-assets" as const,
        imageOptimization: "none" as const,
      },
      assetsBinding: "STATIC",
      assetsDirectory: "build/client",
    };
    const output = updateViteConfigForCloudflare("vite.config.ts", input, options);
    expectValidConfig(output);
    expect(output).toContain('cdn: staticAssetsAdapter({ binding: "STATIC" })');
    expect(output).toContain('clientOutDir: "build/client"');
    expect(updateViteConfigForCloudflare("vite.config.ts", output, options)).toBe(output);
  });

  it("rejects a Static Assets output directory mismatch", () => {
    const input = `import vinext from "vinext";
export default { plugins: [vinext({ clientOutDir: "build/client" })] };
`;
    expect(() =>
      updateViteConfigForCloudflare("vite.config.ts", input, {
        isAppRouter: true,
        cache: {
          dataCache: "none",
          cdnCache: "static-assets",
          imageOptimization: "none",
        },
        assetsDirectory: "dist/client",
      }),
    ).toThrow("must match Wrangler assets.directory");
  });

  it("rejects replacing a custom CDN adapter with Static Assets", () => {
    const input = `import vinext from "vinext";
import { customCdn } from "./custom-cache.js";
export default { plugins: [vinext({ cache: { cdn: customCdn() } })] };
`;
    expect(() =>
      updateViteConfigForCloudflare("vite.config.ts", input, {
        isAppRouter: true,
        cache: {
          dataCache: "none",
          cdnCache: "static-assets",
          imageOptimization: "none",
        },
      }),
    ).toThrow("does not match the selected Static Assets cache");
  });

  it("configures the application and separate Response Store Workers", () => {
    const options = {
      dataCache: "none" as const,
      cdnCache: "response-store" as const,
      imageOptimization: "none" as const,
      responseStoreMode: "service-binding" as const,
    };
    const app = updateWranglerConfigForCloudflare(
      `{ "name": "my-app", "compatibility_date": "2026-09-14", "exports": { "Other": { "type": "worker" } } }\n`,
      options,
      { root: "/tmp/vinext-missing-response-store-config" },
    );
    const appConfig = JSON.parse(app);
    expect(appConfig).toMatchObject({
      cache: { enabled: false },
      services: [
        {
          binding: "RESPONSE_STORE",
          service: "my-app-response-store",
          entrypoint: "ResponseStoreService",
        },
      ],
      version_metadata: { binding: "CF_VERSION_METADATA" },
    });
    expect(appConfig.exports).toEqual({ Other: { type: "worker" } });
    expect(appConfig.r2_buckets).toBeUndefined();
    expect(appConfig.durable_objects).toBeUndefined();

    const service = JSON.parse(
      generateResponseStoreWranglerConfig(app, "/tmp/vinext-missing-response-store-config"),
    );
    expect(service).toMatchObject({
      name: "my-app-response-store",
      main: "./node_modules/@cloudflare/workers-response-store/dist/service.js",
      cache: { enabled: false },
      exports: {
        default: { type: "worker", cache: { enabled: false } },
        ResponseStoreBinding: { type: "worker", cache: { enabled: true } },
        CacheMetadata: { type: "durable-object", storage: "sqlite" },
      },
      r2_buckets: [{ binding: "CACHE_BODIES", bucket_name: "my-app-response-store-cache-bodies" }],
      durable_objects: {
        bindings: [{ name: "CACHE_METADATA", class_name: "CacheMetadata" }],
      },
    });
    expect(service.migrations).toBeUndefined();
    expect(service.compatibility_flags).toBeUndefined();
  });

  it("enables Node.js compatibility on Response Store Workers with older compatibility dates", () => {
    const flagsFor = (date: string) =>
      JSON.parse(
        generateResponseStoreWranglerConfig(
          JSON.stringify({ name: "my-app", compatibility_date: date }),
          "/tmp/vinext-missing-response-store-config",
        ),
      ).compatibility_flags;
    expect(flagsFor("2026-08-04")).toBeUndefined();
    expect(flagsFor("2026-08-03")).toEqual(["nodejs_compat"]);
    expect(flagsFor("2025-11-16")).toEqual(["nodejs_compat", "enable_ctx_exports"]);
  });

  it("puts Response Store resources on the application only in self-contained mode", () => {
    const selfContained = updateWranglerConfigForCloudflare(
      `{ "name": "my-app", "compatibility_date": "2026-09-14", "exports": { "Other": { "type": "worker" } } }\n`,
      {
        dataCache: "none",
        cdnCache: "response-store",
        imageOptimization: "none",
        responseStoreMode: "self-contained",
      },
      { root: "/tmp/vinext-missing-response-store-config" },
    );
    expect(JSON.parse(selfContained)).toMatchObject({
      cache: { enabled: false },
      exports: {
        Other: { type: "worker", cache: { enabled: false } },
        ResponseStoreBinding: { type: "worker", cache: { enabled: true } },
        CacheMetadata: { type: "durable-object", storage: "sqlite" },
      },
      r2_buckets: [{ binding: "CACHE_BODIES" }],
      durable_objects: {
        bindings: [{ name: "CACHE_METADATA", class_name: "CacheMetadata" }],
      },
    });

    const serviceBinding = JSON.parse(
      updateWranglerConfigForCloudflare(
        selfContained,
        {
          dataCache: "none",
          cdnCache: "response-store",
          imageOptimization: "none",
          responseStoreMode: "service-binding",
        },
        { root: "/tmp/vinext-missing-response-store-config" },
      ),
    );
    expect(serviceBinding.cache).toEqual({ enabled: false });
    expect(serviceBinding.exports.ResponseStoreBinding).toBeUndefined();
    expect(serviceBinding.exports.CacheMetadata).toBeUndefined();
    expect(serviceBinding.exports.Other).toEqual({
      type: "worker",
      cache: { enabled: false },
    });
    expect(serviceBinding.r2_buckets).toEqual([]);
    expect(serviceBinding.durable_objects.bindings).toEqual([]);
    expect(serviceBinding.migrations).toBeUndefined();
  });

  it("rejects self-contained mode alongside unrelated Durable Object migrations", () => {
    expect(() =>
      updateWranglerConfigForCloudflare(
        JSON.stringify({
          name: "my-app",
          compatibility_date: "2026-09-14",
          migrations: [{ tag: "v1", new_classes: ["OtherDurableObject"] }],
        }),
        {
          dataCache: "none",
          cdnCache: "response-store",
          imageOptimization: "none",
          responseStoreMode: "self-contained",
        },
        { root: "/tmp/vinext-missing-response-store-config" },
      ),
    ).toThrow("cannot be combined with migration-based Durable Objects");
  });

  it("rejects a conflicting Response Store service binding", () => {
    expect(() =>
      updateWranglerConfigForCloudflare(
        `{ "name": "my-app", "services": [{ "binding": "RESPONSE_STORE", "service": "other" }] }\n`,
        {
          dataCache: "none",
          cdnCache: "response-store",
          imageOptimization: "none",
          responseStoreMode: "service-binding",
        },
        { root: "/tmp/vinext-missing-response-store-config" },
      ),
    ).toThrow("RESPONSE_STORE service binding uses a different entrypoint");
  });

  it.each([
    [
      "R2",
      { r2_buckets: [{ binding: "CACHE_BODIES", bucket_name: "application-bucket" }] },
      "CACHE_BODIES is already used by an application-owned R2 binding",
    ],
    [
      "Durable Object",
      {
        durable_objects: {
          bindings: [{ name: "CACHE_METADATA", class_name: "ApplicationMetadata" }],
        },
      },
      "CACHE_METADATA is already used by an application-owned Durable Object binding",
    ],
  ])("does not remove an application-owned %s binding", (_kind, bindings, message) => {
    expect(() =>
      updateWranglerConfigForCloudflare(
        JSON.stringify({ name: "my-app", compatibility_date: "2026-09-14", ...bindings }),
        {
          dataCache: "none",
          cdnCache: "response-store",
          imageOptimization: "none",
          responseStoreMode: "service-binding",
        },
        { root: "/tmp/vinext-missing-response-store-config" },
      ),
    ).toThrow(message);
  });

  it("updates the mode of an existing Workers Response Store", () => {
    const input = `import vinext from "vinext";
import { responseStoreAdapter } from "@vinext/cloudflare/cache/response-store-adapter";
export default { plugins: [vinext({ cache: responseStoreAdapter() })] };
`;
    const options = {
      isAppRouter: false,
      cache: {
        dataCache: "none" as const,
        cdnCache: "response-store" as const,
        imageOptimization: "none" as const,
        responseStoreMode: "self-contained" as const,
      },
    };

    const selfContained = updateViteConfigForCloudflare("vite.config.ts", input, options);
    expect(selfContained).toContain('cache: responseStoreAdapter({ mode: "self-contained" })');
    const serviceBinding = updateViteConfigForCloudflare("vite.config.ts", selfContained, {
      ...options,
      cache: { ...options.cache, responseStoreMode: "service-binding" },
    });
    expect(serviceBinding).toContain('cache: responseStoreAdapter({ mode: "service-binding" })');
  });

  it("expands a shorthand Response Store mode when updating it", () => {
    const input = `import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";
import { responseStoreAdapter } from "@vinext/cloudflare/cache/response-store-adapter";
const mode = "service-binding";
export default { plugins: [vinext({ cache: responseStoreAdapter({ mode }) }), cloudflare()] };
`;
    const output = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: false,
      cache: {
        dataCache: "none",
        cdnCache: "response-store",
        imageOptimization: "none",
        responseStoreMode: "self-contained",
      },
    });

    expectValidConfig(output);
    expect(output).toContain('responseStoreAdapter({ mode: "self-contained" })');
  });

  it("preserves Response Store sharding when updating its deployment mode", () => {
    const input = `import vinext from "vinext";
import { responseStoreAdapter } from "@vinext/cloudflare/cache/response-store-adapter";
export default { plugins: [vinext({ cache: responseStoreAdapter({ shards: 16 }) })] };
`;
    const output = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: false,
      cache: {
        dataCache: "none",
        cdnCache: "response-store",
        imageOptimization: "none",
        responseStoreMode: "self-contained",
      },
    });

    expectValidConfig(output);
    expect(output).toMatch(
      /responseStoreAdapter\(\{\s*shards:\s*16\s*,\s*mode:\s*"self-contained"/,
    );
  });

  it("rejects disabling an existing cache configuration without removing it", () => {
    const input = `import vinext from "vinext";
import { responseStoreAdapter } from "@vinext/cloudflare/cache/response-store-adapter";
export default { plugins: [vinext({ cache: responseStoreAdapter() })] };
`;

    expect(() =>
      updateViteConfigForCloudflare("vite.config.ts", input, {
        isAppRouter: false,
        cache: {
          dataCache: "none",
          cdnCache: "none",
          imageOptimization: "none",
        },
      }),
    ).toThrow("does not match the selected cache options");
  });

  it("rejects disabling an existing data cache without removing it", () => {
    const input = `import vinext from "vinext";
export default { plugins: [vinext({ cache: { data: customData() } })] };
`;

    expect(() =>
      updateViteConfigForCloudflare("vite.config.ts", input, {
        isAppRouter: false,
        cache: {
          dataCache: "none",
          cdnCache: "none",
          imageOptimization: "none",
        },
      }),
    ).toThrow("does not match the selected cache options");
  });

  it("rejects replacing an existing cache configuration with Workers Response Store", () => {
    const input = `import vinext from "vinext";
import { workersCacheCdnAdapter } from "@vinext/cloudflare/cache/workers-cache-cdn-adapter";
export default { plugins: [vinext({ cache: { cdn: workersCacheCdnAdapter() } })] };
`;

    expect(() =>
      updateViteConfigForCloudflare("vite.config.ts", input, {
        isAppRouter: false,
        cache: {
          dataCache: "none",
          cdnCache: "response-store",
          imageOptimization: "none",
        },
      }),
    ).toThrow(
      "The vinext() cache option is already configured. Remove it before configuring Workers Response Store.",
    );
  });

  it("updates an existing ESM App Router config without replacing user code", () => {
    const input = `import { defineConfig } from "vite";
import vinext from "vinext";
import custom from "./custom.js";

export default defineConfig({
  plugins: [custom(), vinext()],
  server: { port: 4000 },
});
`;

    const output = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: true,
    });

    expect(output).toContain('import custom from "./custom.js"');
    expect(output).toContain("server: { port: 4000 }");
    expect(output).toContain('import { cloudflare } from "@cloudflare/vite-plugin"');
    expect(output).toContain('childEnvironments: ["ssr"]');
  });

  it("adds viteEnvironment to an existing bare cloudflare() call", () => {
    const input = `import { defineConfig } from "vite";
import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  plugins: [vinext(), cloudflare()],
});
`;

    const output = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: true,
    });

    expectValidConfig(output);
    expect(output).toContain('childEnvironments: ["ssr"]');
    expect(output.match(/cloudflare\(/g)).toHaveLength(1);
    expect(
      updateViteConfigForCloudflare("vite.config.ts", output, {
        isAppRouter: true,
      }),
    ).toBe(output);
  });

  it("adds viteEnvironment to an existing configured cloudflare() call", () => {
    const input = `import { defineConfig } from "vite";
import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  plugins: [vinext(), cloudflare({ configPath: "./wrangler.jsonc" })],
});
`;

    const output = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: true,
    });

    expectValidConfig(output);
    expect(output).toContain('configPath: "./wrangler.jsonc"');
    expect(output).toContain('childEnvironments: ["ssr"]');
  });

  it("rejects dynamic cloudflare() options instead of leaving App Router misconfigured", () => {
    const input = `import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";
const cloudflareOptions = {};
export default { plugins: [vinext(), cloudflare(cloudflareOptions)] };
`;

    expect(() =>
      updateViteConfigForCloudflare("vite.config.ts", input, {
        isAppRouter: true,
        cache: {
          dataCache: "none",
          cdnCache: "data-cache",
          imageOptimization: "none",
        },
      }),
    ).toThrow("cloudflare() plugin options must be a static object");
  });

  it("rejects an incomplete existing viteEnvironment", () => {
    const input = `import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";
export default { plugins: [vinext(), cloudflare({ viteEnvironment: {} })] };
`;

    expect(() =>
      updateViteConfigForCloudflare("vite.config.ts", input, {
        isAppRouter: true,
      }),
    ).toThrow('viteEnvironment option must statically set name: "rsc"');
  });

  it("preserves a complete existing viteEnvironment", () => {
    const input = `import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";
export default { plugins: [vinext(), cloudflare({
  viteEnvironment: { name: "rsc", childEnvironments: ["ssr", "other"] },
})] };
`;

    expect(
      updateViteConfigForCloudflare("vite.config.ts", input, {
        isAppRouter: true,
        cache: {
          dataCache: "none",
          cdnCache: "data-cache",
          imageOptimization: "none",
        },
      }),
    ).toBe(input);
  });

  it("leaves an existing cloudflare() call alone for the Pages Router", () => {
    const input = `import { defineConfig } from "vite";
import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  plugins: [vinext(), cloudflare()],
});
`;

    const output = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: false,
    });

    expect(output).not.toContain("viteEnvironment");
  });

  describe("legacy Wrangler Pages Router Worker output", () => {
    const options = {
      isAppRouter: false,
      cache: {
        dataCache: "none",
        cdnCache: "none",
        imageOptimization: "none",
        legacyWrangler: true,
      } as const,
    };

    it("builds an added cloudflare() Worker to dist/server, where the legacy scripts look", () => {
      const input = `import vinext from "vinext";
export default { plugins: [vinext()] };
`;
      const workerOutput: { dir?: string } = {};
      const output = updateViteConfigForCloudflare("vite.config.ts", input, {
        ...options,
        workerOutput,
      });

      expectValidConfig(output);
      expect(output).toContain('cloudflare({ viteEnvironment: { name: "ssr" } })');
      expect(output).toContain('environments: { ssr: { build: { outDir: "dist/server" } } }');
      expect(workerOutput.dir).toBe("dist/server");
      const warnings: string[] = [];
      expect(
        updateViteConfigForCloudflare("vite.config.ts", output, { ...options, warnings }),
      ).toBe(output);
      expect(warnings).toEqual([]);
    });

    it("adds the Worker output directory inside existing environment options", () => {
      const input = `import vinext from "vinext";
export default {
  environments: {
    client: { build: { outDir: "dist/client" } },
    ssr: { build: { sourcemap: true } },
  },
  plugins: [vinext()],
};
`;
      const output = updateViteConfigForCloudflare("vite.config.ts", input, options);

      expectValidConfig(output);
      expect(output.match(/\benvironments\s*:/g)).toHaveLength(1);
      expect(output).toContain('ssr: { build: { sourcemap: true, outDir: "dist/server" } }');
      expect(output).toContain('client: { build: { outDir: "dist/client" } }');
    });

    it("pins the Worker without changes when the config already builds ssr to dist/server", () => {
      const input = `import vinext from "vinext";
export default {
  environments: { ssr: { build: { outDir: "./dist/server/" } } },
  plugins: [vinext()],
};
`;
      const warnings: string[] = [];
      const output = updateViteConfigForCloudflare("vite.config.ts", input, {
        ...options,
        warnings,
      });

      expectValidConfig(output);
      expect(output).toContain('cloudflare({ viteEnvironment: { name: "ssr" } })');
      expect(output.match(/\boutDir\s*:/g)).toHaveLength(1);
      expect(warnings).toEqual([]);
    });

    it.each([
      [
        "an outDir the scripts can't name",
        'environments: { ssr: { build: { outDir: "build worker" } } },',
      ],
      [
        "an outDir the CLIs would read as an option",
        'environments: { ssr: { build: { outDir: "./-build/worker" } } },',
      ],
      ["spread environments", "environments: { ...shared },"],
      ["dynamic environments", "environments: shared,"],
      ["a dynamic ssr outDir", "environments: { ssr: { build: { outDir: shared.outDir } } },"],
      [
        "a computed ssr outDir key",
        'environments: { ssr: { build: { ["outDir"]: "build/worker" } } },',
      ],
      ["a computed environments key", '["environments"]: { ssr: {} },'],
      ["a root outside the package", 'root: "../app",'],
      ["a dynamic root", "root: shared.root,"],
      ["an absolute root", 'root: "/srv/app",'],
      // The plugin would look for src/wrangler.jsonc, and outDir would move under src/.
      ["a nested root", 'root: "./src/",'],
    ])(
      "keeps the bare cloudflare() call and warns for %s, which init can't follow",
      (_name, environments) => {
        const input = `import vinext from "vinext";
const shared = {};
export default {
  ${environments}
  plugins: [vinext()],
};
`;
        const warnings: string[] = [];
        const workerOutput: { dir?: string } = {};
        const output = updateViteConfigForCloudflare("vite.config.ts", input, {
          ...options,
          warnings,
          workerOutput,
        });

        expectValidConfig(output);
        expect(output).toContain("cloudflare()");
        expect(output).not.toContain("viteEnvironment");
        expect(output).not.toContain("dist/server");
        expect(output).toContain(environments);
        expect(workerOutput.dir).toBeUndefined();
        const warning = warnings.join("\n");
        expect(warning).toContain("does not build the Cloudflare Worker to dist/server");
        expect(warning).toContain("A Vite root other than this");
        expect(warning).toContain("looks for wrangler.jsonc");

        // A rerun finds the bare call init added and keeps saying so.
        const rerunWarnings: string[] = [];
        expect(
          updateViteConfigForCloudflare("vite.config.ts", output, {
            ...options,
            warnings: rerunWarnings,
          }),
        ).toBe(output);
        expect(rerunWarnings).toEqual(warnings);
      },
    );

    it.each([
      ["an ssr outDir elsewhere", "build/worker", "build/worker"],
      ["a normalized ssr outDir", "./build/worker/", "build/worker"],
    ])(
      "pins the Worker and reports where it builds for %s, for the scripts to follow",
      (_name, outDir, dir) => {
        const input = `import vinext from "vinext";
export default {
  environments: { ssr: { build: { outDir: "${outDir}" } } },
  plugins: [vinext()],
};
`;
        const warnings: string[] = [];
        const workerOutput: { dir?: string } = {};
        const output = updateViteConfigForCloudflare("vite.config.ts", input, {
          ...options,
          warnings,
          workerOutput,
        });

        expectValidConfig(output);
        expect(output).toContain('cloudflare({ viteEnvironment: { name: "ssr" } })');
        expect(output.match(/\boutDir\s*:/g)).toHaveLength(1);
        expect(output).toContain(`outDir: "${outDir}"`);
        expect(workerOutput.dir).toBe(dir);
        expect(warnings).toEqual([]);
        expect(updateViteConfigForCloudflare("vite.config.ts", output, options)).toBe(output);
      },
    );

    it.each([
      ["no cloudflare() call", "vinext()"],
      ["a pinned cloudflare() call", 'vinext(), cloudflare({ viteEnvironment: { name: "ssr" } })'],
    ])("leaves a config with a nested root and %s as it is, and warns", (_name, plugins) => {
      // Even an outDir that reaches dist/server leaves the plugin looking for
      // src/wrangler.jsonc, while init writes wrangler.jsonc beside package.json.
      const input = `import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";
export default {
  root: "src",
  environments: { ssr: { build: { outDir: "../dist/server" } } },
  plugins: [${plugins}],
};
`;
      const warnings: string[] = [];
      const workerOutput: { dir?: string } = {};
      const output = updateViteConfigForCloudflare("vite.config.ts", input, {
        ...options,
        warnings,
        workerOutput,
      });

      expectValidConfig(output);
      // Init adds no viteEnvironment and no outDir of its own.
      expect(output.match(/\boutDir\s*:/g)).toHaveLength(1);
      expect(output.match(/viteEnvironment/g)?.length ?? 0).toBe(
        input.match(/viteEnvironment/g)?.length ?? 0,
      );
      expect(workerOutput.dir).toBeUndefined();
      expect(warnings.join("\n")).toContain("does not build the Cloudflare Worker to dist/server");
    });

    it.each([
      ["build/worker", false],
      ["./dist/server/", true],
    ])(
      "with cache warming, pins an ssr outDir of %s only when it is dist/server (pinned: %s)",
      (outDir, pinned) => {
        // Two-stage warming deploys only a generated config under the Vite build directory.
        const input = `import vinext from "vinext";
export default {
  environments: { ssr: { build: { outDir: "${outDir}" } } },
  plugins: [vinext()],
};
`;
        const warnings: string[] = [];
        const workerOutput: { dir?: string } = {};
        const output = updateViteConfigForCloudflare("vite.config.ts", input, {
          ...options,
          cache: { ...options.cache, cdnCache: "workers-cache", warmCdnCache: true },
          warnings,
          workerOutput,
        });

        expectValidConfig(output);
        expect(output.includes('viteEnvironment: { name: "ssr" }')).toBe(pinned);
        expect(workerOutput.dir).toBe(pinned ? "dist/server" : undefined);
        expect(warnings.length > 0).toBe(!pinned);
      },
    );

    it.each([
      ["build/ with an ssr outDir of dist/server", '"build"', `"dist/server"`, false],
      ["build/ with no ssr outDir", '"build"', undefined, false],
      ["a dynamic build directory", "process.env.OUT_DIR", undefined, false],
      ["dist/ with an ssr outDir of dist/server", '"./dist/"', `"dist/server"`, true],
      ["dist/ with no ssr outDir", '"dist"', undefined, true],
    ])(
      "with cache warming and a top-level build outDir of %s, pins the Worker only under dist",
      (_name, buildOutDir, ssrOutDir, pinned) => {
        // Two-stage warming rejects a generated config outside the top-level build.outDir.
        const environments = ssrOutDir
          ? `  environments: { ssr: { build: { outDir: ${ssrOutDir} } } },\n`
          : "";
        const input = `import vinext from "vinext";
export default {
  build: { outDir: ${buildOutDir} },
${environments}  plugins: [vinext()],
};
`;
        const warnings: string[] = [];
        const workerOutput: { dir?: string } = {};
        const output = updateViteConfigForCloudflare("vite.config.ts", input, {
          ...options,
          cache: { ...options.cache, cdnCache: "workers-cache", warmCdnCache: true },
          warnings,
          workerOutput,
        });

        expectValidConfig(output);
        expect(output.includes('viteEnvironment: { name: "ssr" }')).toBe(pinned);
        expect(output.match(/\boutDir\s*:/g)).toHaveLength(ssrOutDir || pinned ? 2 : 1);
        expect(workerOutput.dir).toBe(pinned ? "dist/server" : undefined);
        expect(warnings.join("\n")).toEqual(
          pinned ? "" : expect.stringContaining("does not build the Cloudflare Worker"),
        );

        // Without cache warming, the top-level build directory doesn't matter.
        const unwarmedOutput: { dir?: string } = {};
        updateViteConfigForCloudflare("vite.config.ts", input, {
          ...options,
          workerOutput: unwarmedOutput,
        });
        expect(unwarmedOutput.dir).toBe("dist/server");
      },
    );

    it("adds environments next to the plugins init adds to a one-line config", () => {
      const input = `export default { build: {} /* keep */ };
`;
      const output = updateViteConfigForCloudflare("vite.config.ts", input, options);

      expectValidConfig(output);
      expect(output).toContain('cloudflare({ viteEnvironment: { name: "ssr" } })');
      expect(output).toContain('environments: { ssr: { build: { outDir: "dist/server" } } }');
      expect(output).toContain("/* keep */");
      expect(updateViteConfigForCloudflare("vite.config.ts", output, options)).toBe(output);
    });

    it("pins the Worker when root names the package directory", () => {
      const input = `import vinext from "vinext";
export default { root: "./", plugins: [vinext()] };
`;
      const warnings: string[] = [];
      const output = updateViteConfigForCloudflare("vite.config.ts", input, {
        ...options,
        warnings,
      });

      expectValidConfig(output);
      expect(output).toContain('cloudflare({ viteEnvironment: { name: "ssr" } })');
      expect(output).toContain('environments: { ssr: { build: { outDir: "dist/server" } } }');
      expect(warnings).toEqual([]);
    });

    it.each([
      ["cloudflare()", 'cloudflare({ viteEnvironment: { name: "ssr" } })'],
      [
        "cloudflare({ persistState: false })",
        'cloudflare({ persistState: false, viteEnvironment: { name: "ssr" } })',
      ],
    ])(
      "names the ssr Worker environment on an existing %s call, as init does for the App Router",
      (call, pinned) => {
        const input = `import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";
export default { plugins: [vinext(), ${call}] };
`;
        const warnings: string[] = [];
        const workerOutput: { dir?: string } = {};
        const output = updateViteConfigForCloudflare("vite.config.ts", input, {
          ...options,
          warnings,
          workerOutput,
        });

        expectValidConfig(output);
        expect(output).toContain(pinned);
        expect(output).toContain('environments: { ssr: { build: { outDir: "dist/server" } } }');
        expect(workerOutput.dir).toBe("dist/server");
        expect(warnings).toEqual([]);
        expect(updateViteConfigForCloudflare("vite.config.ts", output, options)).toBe(output);
      },
    );

    it.each([
      ["another Worker environment", 'cloudflare({ viteEnvironment: { name: "worker" } })'],
      ["options init can't read", "cloudflare(shared)"],
    ])("leaves an existing cloudflare() call with %s alone and warns", (_name, call) => {
      const input = `import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";
const shared = {};
export default { plugins: [vinext(), ${call}] };
`;
      const warnings: string[] = [];
      const workerOutput: { dir?: string } = {};
      const output = updateViteConfigForCloudflare("vite.config.ts", input, {
        ...options,
        warnings,
        workerOutput,
      });

      expect(output).toBe(input);
      expect(workerOutput.dir).toBeUndefined();
      expect(warnings.join("\n")).toContain("does not build the Cloudflare Worker to dist/server");
    });

    it("accepts an existing cloudflare() call that already builds ssr to dist/server", () => {
      const input = `import vinext from "vinext";
import { cloudflare } from "@cloudflare/vite-plugin";
export default {
  environments: { ssr: { build: { outDir: "dist/server" } } },
  plugins: [vinext(), cloudflare({ viteEnvironment: { name: "ssr" } })],
};
`;
      const warnings: string[] = [];
      const output = updateViteConfigForCloudflare("vite.config.ts", input, {
        ...options,
        warnings,
      });

      expect(output).toBe(input);
      expect(warnings).toEqual([]);
    });
  });

  it("updates a CommonJS Pages Router config", () => {
    const input = `const { defineConfig } = require("vite");
const vinext = require("vinext");

module.exports = defineConfig({ plugins: [vinext()] });
`;

    const output = updateViteConfigForCloudflare("vite.config.cjs", input, {
      isAppRouter: false,
    });

    expect(output).toContain('const { cloudflare } = require("@cloudflare/vite-plugin");');
    expect(output).toContain("cloudflare()");
  });

  it("adds both plugins to an empty config with one plugins property", () => {
    const output = updateViteConfigForCloudflare("vite.config.ts", "export default {};\n", {
      isAppRouter: false,
    });

    expectValidConfig(output);
    expect(output.match(/\bplugins\s*:/g)).toHaveLength(1);
    expect(output).toContain("vinext()");
    expect(output).toContain("cloudflare()");
  });

  it("preserves populated plugin arrays while adding both missing plugins", () => {
    const output = updateViteConfigForCloudflare(
      "vite.config.ts",
      'import custom from "./custom.js";\nexport default { plugins: [custom()] };\n',
      { isAppRouter: false },
    );

    expectValidConfig(output);
    expect(output.match(/\bplugins\s*:/g)).toHaveLength(1);
    expect(output).toContain("custom()");
    expect(output).toContain("vinext()");
    expect(output).toContain("cloudflare()");
  });

  it("wraps inline plugin arrays while preserving comments", () => {
    const input = `import first from "./first.js";
import second from "./second.js";
export default { plugins: [first(), /* keep second */ second()] };
`;
    const output = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: false,
      cache: {
        dataCache: "none",
        cdnCache: "data-cache",
        imageOptimization: "none",
      },
    });
    expectValidConfig(output);
    expect(output).toContain(
      "plugins: [\n    first(),\n    /* keep second */\n    second(),\n    vinext(),\n    cloudflare(),\n  ]",
    );
    expect(
      updateViteConfigForCloudflare("vite.config.ts", output, {
        isAppRouter: false,
        cache: {
          dataCache: "none",
          cdnCache: "data-cache",
          imageOptimization: "none",
        },
      }),
    ).toBe(output);
  });

  it("preserves comments in existing plugin arrays", () => {
    const input = `import custom from "./custom.js";
export default {
  plugins: [
    // Keep this plugin first.
    custom(),
  ],
};
`;
    const output = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: false,
    });

    expectValidConfig(output);
    expect(output).toContain("// Keep this plugin first.");
    expect(output).toContain("custom()");
    expect(output).toContain("vinext()");
    expect(output).toContain("cloudflare()");
  });

  it("handles long comment-like plugin array suffixes without regex backtracking", () => {
    const suffix = "*//*".repeat(10_000);
    const output = updateViteConfigForCloudflare(
      "vite.config.ts",
      `import custom from "./custom.js";\nexport default { plugins: [custom(), /*${suffix}*/] };\n`,
      { isAppRouter: false },
    );
    expectValidConfig(output);
    expect(output).toContain("vinext()");
    expect(output).toContain("cloudflare()");
  });

  it.each(['custom("/*")', "custom(`//`)"])(
    "ignores comment markers inside the final plugin expression: %s",
    (expression) => {
      const output = updateViteConfigForCloudflare(
        "vite.config.ts",
        `import custom from "./custom.js";\nexport default { plugins: [${expression},] };\n`,
        { isAppRouter: false },
      );
      expectValidConfig(output);
      expect(output).not.toContain(`${expression},,`);
      expect(output).toContain("vinext()");
      expect(output).toContain("cloudflare()");
    },
  );

  it("allocates collision-free bindings for inserted imports", () => {
    const output = updateViteConfigForCloudflare(
      "vite.config.ts",
      "const vinext = 1; const cloudflare = 2; export default {};\n",
      { isAppRouter: false },
    );

    expectValidConfig(output);
    expect(output).toContain('import vinext2 from "vinext"');
    expect(output).toContain('import { cloudflare as cloudflare2 } from "@cloudflare/vite-plugin"');
    expect(output).toContain("vinext2()");
    expect(output).toContain("cloudflare2()");
  });

  it("uses the collision-free Response Store adapter binding", () => {
    const output = updateViteConfigForCloudflare(
      "vite.config.ts",
      "const responseStoreAdapter = customFactory; export default { plugins: [] };\n",
      {
        isAppRouter: false,
        cache: {
          dataCache: "none",
          cdnCache: "response-store",
          imageOptimization: "none",
        },
      },
    );

    expectValidConfig(output);
    expect(output).toContain(
      'import { responseStoreAdapter as responseStoreAdapter2 } from "@vinext/cloudflare/cache/response-store-adapter"',
    );
    expect(output).toContain("cache: responseStoreAdapter2()");
  });

  it.each([
    ["enum cloudflare { Existing }", "cloudflare2"],
    ["namespace vinext { export const existing = true }", "vinext2"],
  ])("avoids TypeScript runtime binding collisions from %s", (declaration, binding) => {
    const output = updateViteConfigForCloudflare(
      "vite.config.ts",
      `${declaration}\nexport default {};\n`,
      { isAppRouter: false },
    );

    expectValidConfig(output);
    expect(output).toContain(`${binding}()`);
  });

  it.each([
    ['import "vinext";', 'import vinext from "vinext";'],
    ['import { something } from "vinext";', 'import vinext from "vinext";'],
  ])("adds a separate default vinext import for %s", (existingImport, expectedImport) => {
    const output = updateViteConfigForCloudflare(
      "vite.config.ts",
      `${existingImport}\nexport default {};\n`,
      { isAppRouter: false },
    );

    expectValidConfig(output);
    expect(output).toContain(existingImport);
    expect(output).toContain(expectedImport);
    expect(output).toContain("vinext()");
  });

  it("is idempotent", () => {
    const input = `import vinext from "vinext";
export default { plugins: [vinext()] };
`;
    const once = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: false,
    });
    const twice = updateViteConfigForCloudflare("vite.config.ts", once, {
      isAppRouter: false,
    });
    expectValidConfig(twice);
    expect(twice).toBe(once);
  });

  it("adds cache and image options to the same existing vinext call", () => {
    const output = updateViteConfigForCloudflare(
      "vite.config.ts",
      `import vinext from "vinext";\nexport default { plugins: [vinext()] };\n`,
      {
        isAppRouter: false,
        cache: {
          dataCache: "kv",
          cdnCache: "workers-cache",
          imageOptimization: "cloudflare-images",
        },
      },
    );
    expectValidConfig(output);
    expect(output).toContain(
      "vinext({\n    cache: { data: kvDataAdapter(), cdn: workersCacheCdnAdapter() },\n    images: { optimizer: imagesOptimizer() },\n  })",
    );
  });

  it("preserves an existing user-authored prerender option", () => {
    const input = `import vinext from "vinext";
export default { plugins: [vinext({ prerender: true })] };
`;
    const output = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: false,
      cache: { dataCache: "none", cdnCache: "data-cache", imageOptimization: "none" },
    });
    expectValidConfig(output);
    expect(output.match(/prerender/g)).toHaveLength(1);
    expect(output).toContain("prerender: true");
  });

  it.each(["undefined", "null"])("replaces an unusable %s image optimizer", (value) => {
    const output = updateViteConfigForCloudflare(
      "vite.config.ts",
      `import vinext from "vinext";\nexport default { plugins: [vinext({ images: { optimizer: ${value} } })] };\n`,
      {
        isAppRouter: false,
        cache: {
          dataCache: "none",
          cdnCache: "workers-cache",
          imageOptimization: "cloudflare-images",
        },
      },
    );
    expectValidConfig(output);
    expect(output).toContain("optimizer: imagesOptimizer()");
  });

  it("updates an existing Cloudflare images optimizer to match a custom Wrangler binding", () => {
    const output = updateViteConfigForCloudflare(
      "vite.config.ts",
      `import vinext from "vinext";\nimport { imagesOptimizer } from "@vinext/cloudflare/images/images-optimizer";\nexport default { plugins: [vinext({ images: { optimizer: imagesOptimizer() } })] };\n`,
      {
        isAppRouter: false,
        imagesBinding: "CUSTOM_IMAGES",
        cache: {
          dataCache: "none",
          cdnCache: "workers-cache",
          imageOptimization: "cloudflare-images",
        },
      },
    );
    expectValidConfig(output);
    expect(output).toContain('optimizer: imagesOptimizer({ binding: "CUSTOM_IMAGES" })');
  });

  it("preserves an unrelated custom image optimizer", () => {
    const output = updateViteConfigForCloudflare(
      "vite.config.ts",
      `import vinext from "vinext";\nexport default { plugins: [vinext({ images: { optimizer: customOptimizer() } })] };\n`,
      {
        isAppRouter: false,
        imagesBinding: "CUSTOM_IMAGES",
        cache: {
          dataCache: "none",
          cdnCache: "workers-cache",
          imageOptimization: "cloudflare-images",
        },
      },
    );
    expect(output).toContain("optimizer: customOptimizer()");
    expect(output).not.toContain("imagesOptimizer");
  });

  // vinext does not stub native modules, so init has no alias to add (#4196).
  it("leaves resolve.alias alone", () => {
    const output = updateViteConfigForCloudflare(
      "vite.config.ts",
      `import vinext from "vinext";
export default { plugins: [vinext()], resolve: { alias: { existing: "/tmp/existing" } } };
`,
      { isAppRouter: false },
    );

    expect(output).toContain('resolve: { alias: { existing: "/tmp/existing" } }');
    expect(output).not.toContain("node:path");
  });

  it("rejects dynamic plugin arrays", () => {
    expect(() =>
      updateViteConfigForCloudflare(
        "vite.config.ts",
        `const plugins = []; export default { plugins };`,
        { isAppRouter: false },
      ),
    ).toThrow("plugins option must be an array");
  });

  it("adds only missing cache slots to an existing vinext config", () => {
    const input = `import vinext from "vinext";
import { existingData } from "./cache.js";
export default { plugins: [vinext({ cache: { data: existingData() } })] };
`;
    const output = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: false,
      cache: { dataCache: "kv", cdnCache: "workers-cache", imageOptimization: "cloudflare-images" },
    });
    expectValidConfig(output);
    expect(output).toContain("data: existingData()");
    expect(output).toContain("cdn: workersCacheCdnAdapter()");
    expect(output).not.toContain("kvDataAdapter");
  });

  it("falls through to the data cache and omits image optimization", () => {
    const output = updateViteConfigForCloudflare("vite.config.ts", "export default {};\n", {
      isAppRouter: false,
      cache: { dataCache: "none", cdnCache: "data-cache", imageOptimization: "none" },
    });
    expectValidConfig(output);
    expect(output).not.toContain("data:");
    expect(output).not.toContain("cdn:");
    expect(output).not.toContain("imagesOptimizer");
    expect(output).not.toContain("images:");
  });

  it("configures image optimization independently of cache adapters", () => {
    const output = updateViteConfigForCloudflare("vite.config.ts", "export default {};\n", {
      isAppRouter: false,
      cache: {
        dataCache: "none",
        cdnCache: "data-cache",
        imageOptimization: "cloudflare-images",
      },
    });
    expectValidConfig(output);
    expect(output).not.toContain("cache:");
    expect(output).toContain("images: { optimizer: imagesOptimizer() }");
  });

  it("omits a CDN adapter without replacing existing image config", () => {
    const input = `import vinext from "vinext";
export default { plugins: [vinext({ imageOptimization: true })] };
`;
    const output = updateViteConfigForCloudflare("vite.config.ts", input, {
      isAppRouter: false,
      cache: { dataCache: "none", cdnCache: "data-cache", imageOptimization: "none" },
    });
    expectValidConfig(output);
    expect(output).not.toContain("cdn:");
    expect(output).toContain("imageOptimization: true");
    expect(output).not.toContain("imagesOptimizer");
  });

  it("additively updates Wrangler JSONC", () => {
    const input = `{
  // keep this comment
  "name": "existing",
  "kv_namespaces": [{ "binding": "OTHER", "id": "other" }]
}\n`;
    const output = updateWranglerConfigForCloudflare(input, {
      dataCache: "kv",
      cdnCache: "workers-cache",
      imageOptimization: "cloudflare-images",
    });
    expect(output).toContain("// keep this comment");
    expect(JSON.parse(output.replace("// keep this comment", "")).kv_namespaces).toEqual([
      { binding: "OTHER", id: "other" },
      { binding: "VINEXT_KV_CACHE" },
    ]);
    expect(output).toContain('"images": { "binding": "IMAGES" }');
    expect(
      updateWranglerConfigForCloudflare(output, {
        dataCache: "kv",
        cdnCache: "workers-cache",
        imageOptimization: "cloudflare-images",
      }),
    ).toBe(output);
  });

  it("rejects a Wrangler config whose kv_namespaces is not an array", () => {
    const input = `{\n  "name": "existing",\n  "kv_namespaces": { "binding": "OTHER" }\n}\n`;
    expect(() =>
      updateWranglerConfigForCloudflare(input, {
        dataCache: "kv",
        cdnCache: "none",
        imageOptimization: "none",
      }),
    ).toThrow("invalid kv_namespaces value");
  });

  it("rejects a Wrangler config with a kv_namespaces entry that is not an object", () => {
    const input = `{\n  "name": "existing",\n  "kv_namespaces": [null]\n}\n`;
    expect(() =>
      updateWranglerConfigForCloudflare(input, {
        dataCache: "kv",
        cdnCache: "none",
        imageOptimization: "none",
      }),
    ).toThrow("invalid kv_namespaces value");
  });

  it("rejects a Wrangler config that is not an object", () => {
    expect(() =>
      updateWranglerConfigForCloudflare("null\n", {
        dataCache: "kv",
        cdnCache: "none",
        imageOptimization: "none",
      }),
    ).toThrow("must be an object");
  });

  it("adds a Worker entry and assets to an existing Wrangler config", () => {
    const options = {
      dataCache: "none" as const,
      cdnCache: "data-cache" as const,
      imageOptimization: "none" as const,
    };
    const output = updateWranglerConfigForCloudflare(`{ "name": "existing" }\n`, options);
    expect(JSON.parse(output)).toEqual({
      name: "existing",
      main: "vinext/server/fetch-handler",
      assets: {
        directory: "dist/client",
        html_handling: "none",
        not_found_handling: "none",
        binding: "ASSETS",
        run_worker_first: DEFAULT_RUN_WORKER_FIRST,
      },
    });
    expect(updateWranglerConfigForCloudflare(output, options)).toBe(output);
  });

  it("adds asset-first assets to an existing static export Wrangler config", () => {
    const output = updateWranglerConfigForCloudflare(
      `{ "name": "existing" }\n`,
      { dataCache: "none", cdnCache: "none", imageOptimization: "none" },
      { isStaticExport: true },
    );
    expect(JSON.parse(output).assets).toEqual({
      directory: "dist/client",
      not_found_handling: "none",
      binding: "ASSETS",
    });
  });

  it("preserves an existing Worker entry and assets", () => {
    const input = `{
  "main": "./worker/index.ts",
  "assets": { "not_found_handling": "none", "binding": "ASSETS" }
}\n`;
    const output = updateWranglerConfigForCloudflare(input, {
      dataCache: "none",
      cdnCache: "data-cache",
      imageOptimization: "none",
    });
    expect(output).toBe(input);
  });

  it("adds the default binding to existing assets used by the Static Assets cache", () => {
    const output = updateWranglerConfigForCloudflare(
      `{ "assets": { "directory": "dist/client", "not_found_handling": "none" } }\n`,
      {
        dataCache: "none",
        cdnCache: "static-assets",
        imageOptimization: "none",
      },
    );
    expect(JSON.parse(output).assets).toEqual({
      directory: "dist/client",
      not_found_handling: "none",
      binding: "ASSETS",
      run_worker_first: ["/_vinext/static-cache/*"],
    });
    expect(
      updateWranglerConfigForCloudflare(output, {
        dataCache: "none",
        cdnCache: "static-assets",
        imageOptimization: "none",
      }),
    ).toBe(output);
  });

  it("repairs a missing Static Assets directory", () => {
    const output = updateWranglerConfigForCloudflare(`{ "assets": { "binding": "STATIC" } }\n`, {
      dataCache: "none",
      cdnCache: "static-assets",
      imageOptimization: "none",
    });
    expect(JSON.parse(output).assets).toEqual({
      binding: "STATIC",
      directory: "dist/client",
      run_worker_first: ["/_vinext/static-cache/*"],
    });
  });

  it.each([
    { assets: undefined, expected: DEFAULT_RUN_WORKER_FIRST },
    {
      assets: { directory: "build/client", binding: "STATIC" },
      expected: ["/_vinext/static-cache/*"],
    },
    { assets: { run_worker_first: false }, expected: ["/_vinext/static-cache/*"] },
    { assets: { run_worker_first: true }, expected: true },
    { assets: { run_worker_first: ["/api/*"] }, expected: ["/api/*", "/_vinext/static-cache/*"] },
    {
      assets: { run_worker_first: ["/_vinext/static-cache/*"] },
      expected: ["/_vinext/static-cache/*"],
    },
    {
      assets: { run_worker_first: DEFAULT_RUN_WORKER_FIRST },
      expected: DEFAULT_RUN_WORKER_FIRST,
    },
    {
      assets: { run_worker_first: ["/api/*", "!/_next/static/*"] },
      expected: ["/api/*", "!/_next/static/*", "/_vinext/static-cache/*"],
    },
  ])("protects Static Assets when updating $assets", ({ assets, expected }) => {
    const options = {
      cdnCache: "static-assets" as const,
      dataCache: "none" as const,
      imageOptimization: "none" as const,
    };
    const output = updateWranglerConfigForCloudflare(JSON.stringify({ assets }), options);
    expect(JSON.parse(output).assets.run_worker_first).toEqual(expected);
    expect(updateWranglerConfigForCloudflare(output, options)).toBe(output);
  });

  it("rejects Worker-first exclusions that could expose private Static Assets", () => {
    expect(() =>
      updateWranglerConfigForCloudflare(
        JSON.stringify({ assets: { run_worker_first: ["/*", "!/_vinext/*"] } }),
        { cdnCache: "static-assets", dataCache: "none", imageOptimization: "none" },
      ),
    ).toThrow("Static Assets cache requires run_worker_first without exclusion patterns");
  });

  it("rejects an existing Cloudflare Pages config instead of adding an incompatible main", () => {
    const input = `{ "pages_build_output_dir": "./dist/client" }\n`;

    expect(() =>
      updateWranglerConfigForCloudflare(input, {
        dataCache: "none",
        cdnCache: "data-cache",
        imageOptimization: "none",
      }),
    ).toThrow('"pages_build_output_dir", which cannot be combined with the Worker "main"');
  });

  it("keeps additive Wrangler JSON updates valid strict JSON", () => {
    const output = updateWranglerConfigForCloudflare(`{ "name": "existing" }\n`, {
      dataCache: "kv",
      cdnCache: "workers-cache",
      imageOptimization: "cloudflare-images",
    });
    expect(JSON.parse(output).cache).toBeUndefined();
    expect(JSON.parse(output)).toMatchObject({
      name: "existing",
      images: { binding: "IMAGES" },
      kv_namespaces: [{ binding: "VINEXT_KV_CACHE" }],
      version_metadata: { binding: "CF_VERSION_METADATA" },
    });
  });

  it("updates a comment-only Wrangler JSONC root without a leading comma", () => {
    const input = `{
  // keep this comment
}\n`;
    const options = {
      dataCache: "none" as const,
      cdnCache: "data-cache" as const,
      imageOptimization: "cloudflare-images" as const,
    };
    const output = updateWranglerConfigForCloudflare(input, options);
    expect(output).toContain("// keep this comment");
    expect(JSON.parse(output.replace("  // keep this comment\n", ""))).toEqual({
      main: "vinext/server/fetch-handler",
      assets: {
        directory: "dist/client",
        html_handling: "none",
        not_found_handling: "none",
        binding: "ASSETS",
        run_worker_first: DEFAULT_RUN_WORKER_FIRST,
      },
      images: { binding: "IMAGES" },
    });
    expect(updateWranglerConfigForCloudflare(output, options)).toBe(output);
  });

  it("disables a Worker-wide cache for Workers Cache, whose adapter enables only its own entrypoint", () => {
    const output = updateWranglerConfigForCloudflare(`{ "cache": { "enabled": true } }\n`, {
      dataCache: "none",
      cdnCache: "workers-cache",
      imageOptimization: "none",
    });
    expect(JSON.parse(output)).toEqual({
      main: "vinext/server/fetch-handler",
      assets: {
        directory: "dist/client",
        html_handling: "none",
        not_found_handling: "none",
        binding: "ASSETS",
        run_worker_first: DEFAULT_RUN_WORKER_FIRST,
      },
      cache: { enabled: false },
      version_metadata: { binding: "CF_VERSION_METADATA" },
    });
  });

  it.each(["static-assets", "data-cache", "none"] as const)(
    "disables a Workers Cache config left by an earlier setup when switching to %s",
    (cdnCache) => {
      const options = { dataCache: "none" as const, cdnCache, imageOptimization: "none" as const };
      const input = `{
  "main": "vinext/server/fetch-handler",
  "assets": { "directory": "dist/client", "binding": "ASSETS", "run_worker_first": ["/*"] },
  "cache": {
    // keep this comment
    "enabled": /* before */ true /* after */, // trailing
    "cross_version_cache": true
  }
}\n`;
      const output = updateWranglerConfigForCloudflare(input, options);
      expect(output).toBe(input.replace("*/ true /*", "*/ false /*"));
      expect(updateWranglerConfigForCloudflare(output, options)).toBe(output);
    },
  );

  it("disables the Worker-wide cache for Response Store", () => {
    const output = updateWranglerConfigForCloudflare(`{ "cache": { "enabled": true } }\n`, {
      dataCache: "none",
      cdnCache: "response-store",
      responseStoreMode: "self-contained",
      imageOptimization: "none",
    });
    expect(JSON.parse(output).cache).toEqual({ enabled: false });
  });

  it("preserves a custom Wrangler version metadata binding for the CDN adapter", () => {
    const input = `{ "version_metadata": { "binding": "CUSTOM_VERSION" } }\n`;
    const output = updateWranglerConfigForCloudflare(input, {
      dataCache: "none",
      cdnCache: "workers-cache",
      imageOptimization: "none",
    });

    expect(getWranglerVersionMetadataBinding(output)).toBe("CUSTOM_VERSION");
    expect(
      generateAppRouterViteConfig(
        undefined,
        {
          dataCache: "none",
          cdnCache: "workers-cache",
          imageOptimization: "none",
        },
        "IMAGES",
        "CUSTOM_VERSION",
      ),
    ).toContain('workersCacheCdnAdapter({ versionMetadataBinding: "CUSTOM_VERSION" })');
  });

  it.each([
    ["workers-cache-cdn-adapter", "workersCacheCdnAdapter"],
    ["cdn-adapter", "cdnAdapter"],
  ])(
    "aligns an existing %s import of %s with a custom version metadata binding",
    (source, adapter) => {
      const input = `import { defineConfig } from "vite";
import vinext from "vinext";
import { ${adapter} } from "@vinext/cloudflare/cache/${source}";

export default defineConfig({
  plugins: [vinext({ cache: { cdn: ${adapter}() } })],
});
`;
      const output = updateViteConfigForCloudflare("vite.config.ts", input, {
        isAppRouter: false,
        cache: {
          dataCache: "none",
          cdnCache: "workers-cache",
          imageOptimization: "none",
        },
        versionMetadataBinding: "CUSTOM_VERSION",
      });

      expectValidConfig(output);
      expect(output).toContain(`cdn: ${adapter}({ versionMetadataBinding: "CUSTOM_VERSION" })`);
      expect(
        updateViteConfigForCloudflare("vite.config.ts", output, {
          isAppRouter: false,
          cache: {
            dataCache: "none",
            cdnCache: "workers-cache",
            imageOptimization: "none",
          },
          versionMetadataBinding: "CUSTOM_VERSION",
        }),
      ).toBe(output);
    },
  );

  it("preserves a custom Wrangler Images binding for the Vite adapter", () => {
    const options = {
      dataCache: "kv" as const,
      cdnCache: "workers-cache" as const,
      imageOptimization: "cloudflare-images" as const,
    };
    const input = `{ "images": { "binding": "CUSTOM_IMAGES" } }\n`;
    const output = updateWranglerConfigForCloudflare(input, {
      dataCache: "none",
      cdnCache: "workers-cache",
      imageOptimization: "cloudflare-images",
    });
    expect(output).toContain('"images": { "binding": "CUSTOM_IMAGES" }');
    expect(output).not.toContain('"cache"');
    expect(getWranglerImagesBinding(output)).toBe("CUSTOM_IMAGES");
    const vite = generateAppRouterViteConfig(undefined, options, "CUSTOM_IMAGES");
    expect(vite).toContain('imagesOptimizer({ binding: "CUSTOM_IMAGES" })');
  });

  it("repairs an unusable Wrangler Images binding", () => {
    const output = updateWranglerConfigForCloudflare(`{ "images": null }\n`, {
      dataCache: "none",
      cdnCache: "workers-cache",
      imageOptimization: "cloudflare-images",
    });
    expect(output).toContain('"images": { "binding": "IMAGES" }');
  });

  it("handles JSONC comments inside Wrangler property values", () => {
    const input = `{
  "images": { /* } ], */ "binding": "CUSTOM_IMAGES" },
  "kv_namespaces": [
    // }, ],
    { "binding": "OTHER", "id": "other" }
  ]
}\n`;
    const output = updateWranglerConfigForCloudflare(input, {
      dataCache: "kv",
      cdnCache: "workers-cache",
      imageOptimization: "cloudflare-images",
    });
    expect(output).toContain('"binding": "CUSTOM_IMAGES"');
    expect(output).toContain('"binding": "VINEXT_KV_CACHE"');
  });

  it("keeps Pages Router adapter plumbing independent of the selected backend", () => {
    const output = readPagesRouterEntrySource();
    expect(output).not.toContain("IMAGES");
    expect(output).not.toContain("handleImageOptimization");
    expect(output).toContain("handleConfiguredImageOptimization");
    expect(output).toContain("runPagesRequest(request, deps)");
  });
});
