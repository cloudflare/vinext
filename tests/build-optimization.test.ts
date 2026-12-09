/**
 * Build optimization tests — verifies tree-shaking and chunking configuration
 * is correctly applied to client builds.
 *
 * Tests the treeshake config, manualChunks function, and minimum chunk sizing
 * to ensure large barrel-exporting libraries (e.g. mermaid) produce smaller bundles.
 */
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it, expect, beforeEach, afterEach, vi } from "vite-plus/test";
import {
  createBuilder,
  createLogger,
  defaultClientConditions,
  defaultServerConditions,
  mergeConfig,
  parseAst,
  resolveConfig,
} from "vite";
import { augmentSsrManifestFromBundle as _augmentSsrManifestFromBundle } from "../packages/vinext/src/build/ssr-manifest.js";
import {
  EXPORT_ALL_CANDIDATE_FILTER as _EXPORT_ALL_CANDIDATE_FILTER,
  hasExportAllCandidate as _hasExportAllCandidate,
  hasServerExportCandidate as _hasServerExportCandidate,
  stripServerExports as _stripServerExportsImpl,
  validatePageExports as _validatePageExports,
} from "../packages/vinext/src/plugins/strip-server-exports.js";
import {
  createClientManualChunks,
  getClientTreeshakeConfig,
  createRscFrameworkChunkOutputConfig,
  createMultiStageCodeSplittingConfig,
  createMultiStageChunkFileNames,
  RSC_FRAMEWORK_CHUNK_TEST,
  sanitizeRscChunkFileName,
  isRscFrameworkModule,
} from "../packages/vinext/src/build/client-build-config.js";
import {
  computeDynamicImportPreloads,
  computeLazyChunks,
} from "../packages/vinext/src/utils/lazy-chunks.js";
import {
  createDynamicPreloadMetadataPlugin,
  transformNextDynamicPreloadMetadata as _transformNextDynamicPreloadMetadata,
} from "../packages/vinext/src/plugins/dynamic-preload-metadata.js";
import {
  collectAssetTags,
  getSharedChunkFiles,
} from "../packages/vinext/src/server/pages-asset-tags.js";
import { setPagesClientAssets } from "../packages/vinext/src/server/pages-client-assets.js";
import { computeClientRuntimeMetadata } from "../packages/vinext/src/utils/client-runtime-metadata.js";
import {
  manifestFileWithBase,
  SSR_MANIFEST_SHARED_CHUNKS_KEY,
} from "../packages/vinext/src/utils/manifest-paths.js";
import { asyncHooksStubPlugin as _asyncHooksStubPlugin } from "../packages/vinext/src/plugins/async-hooks-stub.js";
import { aliasEntriesToRecord } from "./helpers.js";
import { injectPregeneratedConcretePaths } from "../packages/vinext/src/build/inject-pregenerated-paths.js";

// `stripServerExports` returns `{ code, map }`; these tests assert on the
// transformed source, so unwrap to the code string (null is preserved).
const _stripServerExports = (code: string): string | null =>
  _stripServerExportsImpl(code)?.code ?? null;

// Create a clientManualChunks instance with a test shims directory.
// The exact path doesn't matter for the node_modules-focused tests;
// shims-chunk tests would need a real path.
const clientManualChunks = createClientManualChunks("/vinext/shims/");
const appClientManualChunks = createClientManualChunks("/vinext/shims/", true);
const appOnlyClientManualChunks = createClientManualChunks("/vinext/shims/", true, false);

// The vinext config hook mutates process.env.NODE_ENV as a side effect (matching
// Next.js behavior). Save/restore globally so tests that call config() don't
// pollute each other — this affects optimizeDeps, treeshake, and NODE_ENV tests.
//
// We write through Reflect rather than direct assignment because Next.js's
// global.d.ts augments NodeJS.ProcessEnv to make NODE_ENV readonly at the type
// level. Node itself has no such restriction at runtime — the production code
// under test relies on being able to set NODE_ENV directly.
let originalNodeEnv: string | undefined;

beforeEach(() => {
  originalNodeEnv = process.env.NODE_ENV;
});

afterEach(() => {
  if (originalNodeEnv === undefined) {
    Reflect.deleteProperty(process.env, "NODE_ENV");
  } else {
    Reflect.set(process.env, "NODE_ENV", originalNodeEnv);
  }
});

function getBuildBundlerOptions(result: any) {
  return result.build?.rolldownOptions;
}

function getEnvBuildBundlerOptions(env: any) {
  return env?.build?.rolldownOptions;
}

// ─── clientManualChunks ───────────────────────────────────────────────────────

describe("clientManualChunks", () => {
  it("groups react into 'framework' chunk", () => {
    expect(clientManualChunks("/node_modules/react/index.js")).toBe("framework");
  });

  it("groups react-dom into 'framework' chunk", () => {
    expect(clientManualChunks("/node_modules/react-dom/client.js")).toBe("framework");
  });

  it("splits the react-dom server renderer into its own 'react-dom-server' chunk", () => {
    // Next.js supports these APIs in client components:
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/rsc-basic/rsc-basic.test.ts
    // Their Fizz implementation must not ride in the always-loaded framework
    // chunk when only some client routes import it.
    expect(clientManualChunks("/node_modules/react-dom/server.js")).toBe("react-dom-server");
    expect(clientManualChunks("/node_modules/react-dom/server.browser.js")).toBe(
      "react-dom-server",
    );
    expect(clientManualChunks("/node_modules/react-dom/server.edge.js")).toBe("react-dom-server");
    expect(clientManualChunks("/node_modules/react-dom/static.browser.js")).toBe(
      "react-dom-server",
    );
    expect(clientManualChunks("/node_modules/react-dom/static.edge.js")).toBe("react-dom-server");
    expect(
      clientManualChunks("/node_modules/react-dom/cjs/react-dom-server.browser.production.js"),
    ).toBe("react-dom-server");
    expect(
      clientManualChunks(
        "/node_modules/react-dom/cjs/react-dom-server-legacy.browser.production.js",
      ),
    ).toBe("react-dom-server");
    expect(clientManualChunks("/node_modules/react-dom/server.browser.js?commonjs-entry")).toBe(
      "react-dom-server",
    );
  });

  it("keeps react-dom client + shared internals + server stub in 'framework'", () => {
    expect(clientManualChunks("/node_modules/react-dom/index.js")).toBe("framework");
    expect(clientManualChunks("/node_modules/react-dom/cjs/react-dom-client.production.js")).toBe(
      "framework",
    );
    expect(clientManualChunks("/node_modules/react-dom/cjs/react-dom.production.js")).toBe(
      "framework",
    );
    // The client-side stub that throws if server APIs are called — stays with the client.
    expect(clientManualChunks("/node_modules/react-dom/server-rendering-stub.js")).toBe(
      "framework",
    );
  });

  // Bundler ids carry backslashes only on Windows, where `toSlash` is active.
  it.runIf(process.platform === "win32")(
    "classifies Windows-style backslash ids for the react-dom server split",
    () => {
      expect(clientManualChunks("C:\\proj\\node_modules\\react-dom\\server.browser.js")).toBe(
        "react-dom-server",
      );
      expect(
        clientManualChunks(
          "C:\\proj\\node_modules\\react-dom\\cjs\\react-dom-server.browser.production.js",
        ),
      ).toBe("react-dom-server");
      expect(clientManualChunks("C:\\proj\\node_modules\\react-dom\\client.js")).toBe("framework");
      expect(
        clientManualChunks("C:\\proj\\node_modules\\react-dom\\server-rendering-stub.js"),
      ).toBe("framework");
    },
  );

  it("groups scheduler into 'framework' chunk", () => {
    expect(clientManualChunks("/node_modules/scheduler/index.js")).toBe("framework");
  });

  it("returns undefined for other node_modules (default graph splitting)", () => {
    expect(clientManualChunks("/node_modules/mermaid/dist/mermaid.js")).toBeUndefined();
    expect(clientManualChunks("/node_modules/lodash-es/lodash.js")).toBeUndefined();
    expect(clientManualChunks("/node_modules/@mui/material/index.js")).toBeUndefined();
    expect(clientManualChunks("/node_modules/d3-selection/src/index.js")).toBeUndefined();
  });

  it("returns undefined for user source files", () => {
    expect(clientManualChunks("/src/components/App.tsx")).toBeUndefined();
    expect(clientManualChunks("/src/pages/index.tsx")).toBeUndefined();
  });

  it("keeps shared vinext shims in the runtime chunk", () => {
    expect(clientManualChunks("/vinext/shims/link.js")).toBe("vinext");
    expect(appClientManualChunks("/vinext/shims/navigation.js")).toBe("vinext");
  });

  it("leaves Pages Router page-owned client shims to the pages that import them", () => {
    expect(clientManualChunks("/vinext/shims/dynamic.js")).toBeUndefined();
    expect(clientManualChunks("/vinext/shims/dynamic-preload-chunks.tsx")).toBeUndefined();
    expect(clientManualChunks("/vinext/shims/form.tsx")).toBeUndefined();
    expect(clientManualChunks("/vinext/shims/image.tsx?client")).toBeUndefined();
    expect(clientManualChunks("/vinext/shims/image-config.ts")).toBeUndefined();
    expect(clientManualChunks("/vinext/shims/image-props.js")).toBeUndefined();
    expect(clientManualChunks("/vinext/shims/legacy-image.tsx")).toBeUndefined();
    expect(clientManualChunks("/vinext/shims/offline.ts")).toBeUndefined();
    expect(clientManualChunks("/vinext/shims/script.tsx")).toBeUndefined();
    expect(clientManualChunks("/vinext/shims/web-vitals.ts")).toBeUndefined();
    // The Pages client entry imports these, so they stay in the runtime chunk.
    expect(clientManualChunks("/vinext/shims/router.ts")).toBe("vinext");
    expect(clientManualChunks("/vinext/shims/head.ts")).toBe("vinext");
  });

  it("gives the App Router navigation runtime its own chunk when there are Pages Router pages", () => {
    for (const shim of [
      "app-router-navigation.ts",
      "app-router-scroll-state.ts",
      "internal/app-prefetch-rsc-request.ts",
    ]) {
      expect(clientManualChunks(`/vinext/shims/${shim}`)).toBe("vinext-app-router");
      expect(appClientManualChunks(`/vinext/shims/${shim}`)).toBe("vinext-app-router");
      // Every App-only page loads the runtime, so it stays in "vinext".
      expect(appOnlyClientManualChunks(`/vinext/shims/${shim}`)).toBe("vinext");
    }
    // next/link, next/router and the config matchers import these too, so
    // they stay out of the runtime chunk.
    for (const id of [
      "client/navigation-runtime.js",
      "server/headers.js",
      "utils/external-url.js",
      "utils/html-limited-bots.js",
    ]) {
      expect(clientManualChunks(`/vinext/${id}`)).toBe("vinext");
      expect(appClientManualChunks(`/vinext/${id}`)).toBe("vinext");
    }
    expect(appClientManualChunks("/vinext/server/navigation-planner.js")).toBeUndefined();
  });

  it("gives the next/navigation hooks their own chunk in Pages Router builds", () => {
    for (const shim of [
      "internal/navigation-untracked.ts",
      "internal/pages-router-accessor.ts",
      "navigation.ts",
      "navigation-context-state.ts",
      "navigation-errors.ts",
      "ppr-fallback-shell.ts",
      "readonly-url-search-params.ts",
      "unrecognized-action-error.ts",
    ]) {
      expect(clientManualChunks(`/vinext/shims/${shim}`)).toBe("vinext-navigation");
      expect(appClientManualChunks(`/vinext/shims/${shim}`)).toBe("vinext");
    }
    // next/error imports next/navigation, so it loads only with the pages that use it.
    expect(clientManualChunks("/vinext/shims/error.tsx")).toBeUndefined();
    // The Pages router lazily loads config matchers through this module's imports.
    expect(clientManualChunks("/vinext/shims/internal/hybrid-client-route-owner.ts")).toBe(
      "vinext",
    );
  });

  it("keeps the shared client instrumentation state in the runtime chunk", () => {
    // Both client entries import it, and so does next/navigation: outside
    // "vinext", the navigation chunk would import the entry chunk.
    expect(clientManualChunks("/vinext/client/instrumentation-client-state.js")).toBe("vinext");
    expect(appClientManualChunks("/vinext/client/instrumentation-client-state.js")).toBe("vinext");
    expect(clientManualChunks("/vinext/client/instrumentation-client.js")).toBeUndefined();
  });

  it("leaves App Router route-owned client shims behind their dynamic boundaries", () => {
    expect(appClientManualChunks("/vinext/shims/app-router-tree-context.js")).toBeUndefined();
    expect(appClientManualChunks("/vinext/shims/compat-router.js")).toBeUndefined();
    expect(appClientManualChunks("/vinext/shims/dynamic.js")).toBeUndefined();
    expect(appClientManualChunks("/vinext/shims/link.js")).toBeUndefined();
    expect(appClientManualChunks("/vinext/shims/loadable-context.js")).toBeUndefined();
    expect(appClientManualChunks("/vinext/shims/router.ts")).toBeUndefined();
    expect(appClientManualChunks("/vinext/shims/image.tsx?client")).toBeUndefined();
    expect(appClientManualChunks("/vinext/shims/image-config.ts")).toBeUndefined();
    expect(appClientManualChunks("/vinext/shims/image-props.js")).toBeUndefined();
    expect(
      appClientManualChunks("/vinext/shims/internal/hybrid-client-route-owner.js"),
    ).toBeUndefined();
    expect(appClientManualChunks("/vinext/shims/legacy-image.tsx")).toBeUndefined();
    expect(appClientManualChunks("/vinext/shims/layout-segment-context.js")).toBeUndefined();
    expect(appClientManualChunks("/vinext/shims/web-vitals.ts")).toBeUndefined();
  });

  // `next/link` and the other public entries resolve to `shims/next/<shim>`,
  // the facade a Server Component's import names as its client reference.
  it("chunks a public next/* facade as its shim", () => {
    expect(appClientManualChunks("/vinext/shims/next/link.ts")).toBeUndefined();
    expect(appClientManualChunks("/vinext/shims/next/form.ts")).toBeUndefined();
    expect(appClientManualChunks("/vinext/shims/next/image.ts")).toBeUndefined();
    expect(appClientManualChunks("/vinext/shims/next/script.ts")).toBeUndefined();
    expect(clientManualChunks("/vinext/shims/next/form.ts")).toBeUndefined();
    expect(clientManualChunks("/vinext/shims/next/link.ts")).toBe("vinext");
    expect(clientManualChunks("/vinext/shims/next/navigation.ts")).toBe("vinext-navigation");
    expect(appClientManualChunks("/vinext/shims/next/headers.ts")).toBe("vinext");
  });

  it("handles pnpm-style nested node_modules paths", () => {
    const pnpmPath = "/node_modules/.pnpm/react@19.0.0/node_modules/react/index.js";
    expect(clientManualChunks(pnpmPath)).toBe("framework");
  });

  it("handles scoped package names correctly", () => {
    // Scoped packages should not be grouped into framework
    expect(clientManualChunks("/node_modules/@tanstack/react-query/index.js")).toBeUndefined();
  });
});

describe("App Router client build chunks", () => {
  it.each([
    // Every App-only page loads the runtime, so it stays in "vinext".
    ["app-layout-error", "vinext"],
    ["app-basic", "vinext-app-router"],
  ])("puts the navigation runtime of %s in %s", async (fixture, chunkName) => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const mainPlugin = vinext().find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    const result = await (mainPlugin as any).config(
      { root: path.resolve(import.meta.dirname, "fixtures", fixture), build: {}, plugins: [] },
      { command: "build" },
    );
    const { groups } = result.environments.client.build.rolldownOptions.output.codeSplitting as {
      groups: { name(id: string): string | null }[];
    };
    const runtimeId = path.resolve(
      import.meta.dirname,
      "../packages/vinext/src/shims/app-router-navigation.ts",
    );
    expect(groups.map((group) => group.name(runtimeId)).filter(Boolean)).toEqual([chunkName]);
  });
});

describe("createClientManualChunks (installed layout)", () => {
  // The shimsDir MUST contain node_modules — that's the regression: an installed
  // copy's shims were swallowed by the node_modules early return.
  const installedShimsDir = "/app/node_modules/vinext/dist/shims/";

  it("groups shims under node_modules into the vinext chunk", () => {
    const chunks = createClientManualChunks(installedShimsDir);
    expect(chunks("/app/node_modules/vinext/dist/shims/slot.js")).toBe("vinext");
    expect(chunks("/app/node_modules/vinext/dist/shims/internal/router-context.js")).toBe("vinext");
    expect(chunks("/app/node_modules/vinext/dist/shims/slot.js?v=abc")).toBe("vinext");
  });

  it("still excludes route-owned shims when preserving route boundaries", () => {
    const chunks = createClientManualChunks(installedShimsDir, true);
    expect(chunks("/app/node_modules/vinext/dist/shims/link.js")).toBeUndefined();
    expect(
      chunks("/app/node_modules/vinext/dist/shims/internal/hybrid-client-route-owner.js"),
    ).toBeUndefined();
    expect(chunks("/app/node_modules/vinext/dist/shims/slot.js")).toBe("vinext");
  });

  it("leaves framework and vendor grouping untouched", () => {
    const chunks = createClientManualChunks(installedShimsDir);
    expect(chunks("/app/node_modules/react/index.js")).toBe("framework");
    expect(chunks("/app/node_modules/scheduler/index.js")).toBe("framework");
    expect(chunks("/app/node_modules/react-dom/client.js")).toBe("framework");
    expect(chunks("/app/node_modules/react-dom/server.browser.js")).toBe("react-dom-server");
    expect(chunks("/app/node_modules/.pnpm/react@19.2.8/node_modules/react/index.js")).toBe(
      "framework",
    );
    expect(chunks("/app/node_modules/lodash/map.js")).toBeUndefined();
    expect(chunks("/app/src/components/Button.tsx")).toBeUndefined();
  });
});

describe.each([false, true])("generated .vinext files (bundled dev: %s)", (bundledDev) => {
  it.each([undefined, "**/user-cache/**", [/user-cache/, "**/other-cache/**"]])(
    "excludes generated files from watching and preserves user ignores (%j)",
    async (ignored) => {
      const { default: vinext } = await import("../packages/vinext/src/index.js");
      const config = await resolveConfig(
        {
          root: path.resolve(import.meta.dirname, "fixtures/pages-basic"),
          configFile: false,
          plugins: [vinext()],
          experimental: { bundledDev },
          server: { watch: { ignored, exclude: ignored, usePolling: true } },
        },
        "serve",
      );
      expect(config.server.watch?.ignored).toEqual([
        ...(ignored === undefined ? [] : Array.isArray(ignored) ? ignored : [ignored]),
        /(?:^|[/\\])\.vinext(?:[/\\]|$)/,
      ]);
      expect(config.server.watch?.exclude).toEqual([
        ...(ignored === undefined ? [] : Array.isArray(ignored) ? ignored : [ignored]),
        /(?:^|[/\\])\.vinext(?:[/\\]|$)/,
      ]);
      expect(config.server.watch?.usePolling).toBe(true);
    },
  );

  it("preserves an explicitly disabled watcher", async () => {
    const { default: vinext } = await import("../packages/vinext/src/index.js");
    const config = await resolveConfig(
      {
        root: path.resolve(import.meta.dirname, "fixtures/pages-basic"),
        configFile: false,
        plugins: [vinext()],
        experimental: { bundledDev },
        server: { watch: null },
      },
      "serve",
    );
    expect(config.server.watch).toBeNull();
  });
});

// ─── optimizeDeps.exclude — prevents esbuild scanning virtual module imports ─

describe("next-intl dependency optimization", () => {
  const dependencies = [
    "@formatjs/intl-localematcher",
    "negotiator",
    "@formatjs/fast-memoize",
    "intl-messageformat",
  ];
  const clientDependencies = ["next-intl > use-intl", "next-intl > use-intl/react"];
  const legacyClientDependencies = [
    "next-intl > use-intl/_IntlProvider",
    "next-intl > use-intl/_useLocale",
  ];

  it.each([
    { scenario: "Cloudflare dev", expected: dependencies, clientExpected: clientDependencies },
    { scenario: "Node dev", cloudflare: false, expected: [], clientExpected: clientDependencies },
    { scenario: "production", command: "build", expected: [], clientExpected: [] },
    { scenario: "without next-intl", nextIntl: false, expected: [], clientExpected: [] },
    {
      scenario: "resolvable but undeclared next-intl without request config",
      declared: false,
      requestConfig: false,
      expected: [],
      clientExpected: [],
    },
    {
      scenario: "without request config",
      requestConfig: false,
      expected: [],
      clientExpected: clientDependencies,
    },
    {
      scenario: "request config without a direct declaration",
      declared: false,
      expected: dependencies,
      clientExpected: clientDependencies,
    },
    {
      scenario: "next-intl 3.x exports",
      legacy: true,
      expected: dependencies,
      clientExpected: [...clientDependencies, ...legacyClientDependencies],
    },
    {
      scenario: "top-level noDiscovery",
      topLevelNoDiscovery: true,
      expected: [],
      clientExpected: [],
    },
    {
      scenario: "environment discovery overrides top-level noDiscovery",
      topLevelNoDiscovery: true,
      noDiscovery: false,
      clientNoDiscovery: false,
      expected: dependencies,
      clientExpected: clientDependencies,
    },
    {
      scenario: "RSC noDiscovery",
      noDiscovery: true,
      expected: [],
      clientExpected: clientDependencies,
    },
    {
      scenario: "client noDiscovery",
      clientNoDiscovery: true,
      expected: dependencies,
      clientExpected: [],
    },
    {
      scenario: "client exclusions",
      clientExcluded: true,
      expected: dependencies,
      clientExpected: ["next-intl > use-intl"],
    },
    {
      scenario: "explicit exclusions",
      excluded: true,
      expected: ["@formatjs/intl-localematcher", "intl-messageformat"],
      clientExpected: [],
    },
    {
      scenario: "dependencies unavailable from root",
      missing: true,
      expected: ["@formatjs/intl-localematcher", "negotiator"],
      clientExpected: clientDependencies,
    },
  ])("preserves optimizer behavior for $scenario", async (options) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-next-intl-optimizer-"));
    try {
      await fsp.mkdir(path.join(root, "app"));
      await fsp.writeFile(path.join(root, "app/page.tsx"), "export default function Page() {}");
      await fsp.writeFile(path.join(root, "next.config.mjs"), "export default {};");
      await fsp.writeFile(
        path.join(root, "package.json"),
        JSON.stringify({
          dependencies:
            options.nextIntl === false || options.declared === false ? {} : { "next-intl": "*" },
        }),
      );
      await fsp.mkdir(path.join(root, "i18n"));
      if (options.requestConfig !== false)
        await fsp.writeFile(path.join(root, "i18n/request.ts"), "export default {};");
      // Only config resolution runs here. Mock installed packages with actual
      // files so missing/isolated dependencies exercise Node's resolver.
      const installed = options.missing ? dependencies.slice(0, 2) : dependencies;
      for (const name of [...installed, ...(options.nextIntl === false ? [] : ["next-intl"])]) {
        const dir = path.join(root, "node_modules", name);
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(
          path.join(dir, "package.json"),
          JSON.stringify({ name, main: "index.js" }),
        );
        await fsp.writeFile(path.join(dir, "index.js"), "module.exports = {};");
      }
      if (options.nextIntl !== false) {
        // use-intl is nested under next-intl, as with an isolated installation.
        const dir = path.join(root, "node_modules/next-intl/node_modules/use-intl");
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(
          path.join(dir, "package.json"),
          JSON.stringify({
            name: "use-intl",
            exports: {
              ".": "./index.js",
              "./react": "./react.js",
              ...(options.legacy
                ? { "./_IntlProvider": "./index.js", "./_useLocale": "./react.js" }
                : {}),
            },
          }),
        );
        for (const file of ["index.js", "react.js"])
          await fsp.writeFile(path.join(dir, file), "module.exports = {};");
      }
      const vinext = (await import("../packages/vinext/src/index.js")).default;
      const main = vinext({ rsc: false }).find((plugin: any) => plugin.name === "vinext:config");
      const result = await (main as any).config(
        {
          root,
          build: {},
          plugins: options.cloudflare === false ? [] : [{ name: "vite-plugin-cloudflare" }],
          optimizeDeps: {
            noDiscovery: options.topLevelNoDiscovery,
            include: ["user-selected"],
            exclude: options.excluded ? ["negotiator", "use-intl"] : [],
          },
          environments: {
            client: {
              optimizeDeps: {
                noDiscovery: options.clientNoDiscovery,
                exclude: options.clientExcluded ? ["use-intl/react"] : [],
              },
            },
            rsc: {
              optimizeDeps: {
                noDiscovery: options.noDiscovery,
                exclude: options.excluded ? ["@formatjs/fast-memoize"] : [],
              },
            },
          },
        },
        { command: options.command ?? "serve" },
      );
      const includes = result.environments.rsc.optimizeDeps.include;
      expect(includes).toContain("user-selected");
      expect(dependencies.filter((id) => includes.includes(id))).toEqual(options.expected);
      const clientIncludes = result.environments.client.optimizeDeps.include;
      expect(
        [...clientDependencies, ...legacyClientDependencies].filter((id) =>
          clientIncludes.includes(id),
        ),
      ).toEqual(options.clientExpected);
      // An optimized next/link would carry its own copy of vinext's navigation state.
      expect(clientIncludes).not.toContain("next/link");
      for (const name of ["client", "ssr"]) {
        const otherIncludes = result.environments[name].optimizeDeps.include ?? [];
        expect(dependencies.filter((id) => otherIncludes.includes(id))).toEqual([]);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("optimizeDeps.exclude for vinext", () => {
  const rscClientShimExcludes = [
    "vinext/shims/error-boundary",
    "vinext/shims/form",
    "vinext/shims/layout-segment-context",
    "vinext/shims/link",
    "vinext/shims/script",
    "vinext/shims/slot",
    "vinext/shims/offline",
  ];
  // Bare specifiers vinext resolves to its shims. An installed vinext lives in
  // node_modules, so the optimizer would otherwise pre-bundle a second copy.
  const nextShimExcludes = [
    "next/link",
    "next/link.js",
    "next/navigation",
    "next/navigation.js",
    "next/error",
    "next/form",
    "next/script",
    "next/router",
    "next/headers",
    "next/dist/client/components/navigation",
    "next/dist/shared/lib/app-router-context.shared-runtime",
  ];

  it("excludes vinext at top level for Pages Router builds", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();

    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-ts-test-optdeps-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");

    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      const mockConfig = {
        root: tmpDir,
        build: {},
        plugins: [],
        optimizeDeps: { exclude: ["@lingui/macro"] },
      };
      const result = await (mainPlugin as any).config(mockConfig, {
        command: "build",
      });
      expect(result.optimizeDeps?.exclude).toContain("vinext");
      expect(result.optimizeDeps?.exclude).toContain("@vercel/og");
      for (const shimExclude of nextShimExcludes) {
        // The Pages Router client pre-bundles its runtime with the shims.
        expect(result.optimizeDeps?.exclude).not.toContain(shimExclude);
        expect(result.environments.ssr.optimizeDeps?.exclude).toContain(shimExclude);
      }
      // Incoming excludes from other plugins must survive the merge
      expect(result.optimizeDeps?.exclude).toContain("@lingui/macro");
      // No duplicates
      expect(new Set(result.optimizeDeps.exclude).size).toBe(result.optimizeDeps.exclude.length);
      expect(result.environments.ssr.resolve.external).toContain("typescript");
      expect(result.define?.["process.env.__VINEXT_HAS_PAGES_ROUTER"]).toBe('"true"');
      expect(
        aliasEntriesToRecord(result.resolve.alias)["vinext/server/pages-client-assets"],
      ).toMatch(/server\/pages-client-assets\.ts$/);
      // Dep optimizers resolve only through resolve.alias, so a pre-bundled
      // library's next/image import must still reach the shim.
      expect(aliasEntriesToRecord(result.resolve.alias)["next/image"]).toMatch(
        /shims[\\/]next[\\/]image$/,
      );
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("merges top-level optimizeDeps.exclude from other plugins into per-environment configs", async () => {
    // Simulates plugins like @lingui/vite-plugin that add entries to
    // config.optimizeDeps.exclude before vinext's config hook runs.
    // See: https://github.com/cloudflare/vinext/issues/538
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();

    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-ts-test-optdeps-merge-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");

    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "layout.tsx"),
      `export default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      const mockConfig = {
        root: tmpDir,
        build: {},
        plugins: [],
        optimizeDeps: {
          // Include "vinext" to simulate overlap with vinext's own excludes
          exclude: ["@lingui/macro", "@lingui/core/macro", "vinext"],
          include: ["some-lib"],
        },
      };
      const result = await (mainPlugin as any).config(mockConfig, {
        command: "build",
      });

      // All environments should contain the incoming excludes
      for (const envName of ["rsc", "ssr", "client"]) {
        const envExclude = result.environments[envName].optimizeDeps?.exclude;
        expect(envExclude, `${envName} should contain @lingui/macro`).toContain("@lingui/macro");
        expect(envExclude, `${envName} should contain @lingui/core/macro`).toContain(
          "@lingui/core/macro",
        );
        // vinext's own excludes should still be present
        expect(envExclude, `${envName} should contain vinext`).toContain("vinext");
        expect(envExclude, `${envName} should contain @vercel/og`).toContain("@vercel/og");
        // Verify no duplicates exist (Set-based dedup works correctly even
        // when incoming config overlaps with vinext's own entries)
        expect(new Set(envExclude).size, `${envName} should have no duplicate excludes`).toBe(
          envExclude.length,
        );
      }

      // Client environment should merge incoming includes
      const clientInclude = result.environments.client.optimizeDeps?.include;
      expect(clientInclude).toContain("some-lib");
      expect(clientInclude).toContain("react");
      expect(clientInclude).toContain("react-dom");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  // https://github.com/cloudflare/vinext/issues/3236: a dual CJS/ESM server
  // external such as `file-type` breaks the dependency optimizer's interop, so
  // no environment may pre-bundle `serverExternalPackages`.
  it("excludes serverExternalPackages from the rsc and ssr optimizers too", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const mainPlugin = vinext().find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-optdeps-server-external-"));
    await fsp.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(tmpDir, "node_modules"),
      "junction",
    );
    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "layout.tsx"),
      `export default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "next.config.mjs"),
      `export default { serverExternalPackages: ["file-type"] };`,
    );
    try {
      const result = await (mainPlugin as any).config(
        { root: tmpDir, build: {}, plugins: [] },
        { command: "serve" },
      );
      for (const envName of ["rsc", "ssr", "client"]) {
        expect(
          result.environments[envName].optimizeDeps?.exclude,
          `${envName} should not pre-bundle file-type`,
        ).toContain("file-type");
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  // https://github.com/cloudflare/vinext/issues/3485: `transpilePackages`
  // bundles React into the SSR build instead of leaving it external.
  it("lets transpilePackages bundle react and react-dom into the ssr build", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const mainPlugin = vinext().find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-ssr-transpile-react-"));
    await fsp.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(tmpDir, "node_modules"),
      "junction",
    );
    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "layout.tsx"),
      `export default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "next.config.mjs"),
      `export default { transpilePackages: ["react", "react-dom"] };`,
    );
    try {
      const result = await (mainPlugin as any).config(
        { root: tmpDir, build: {}, plugins: [] },
        { command: "build" },
      );
      const external = result.environments.ssr.resolve.external;
      expect(external).not.toContain("react");
      expect(external).not.toContain("react-dom");
      expect(external).not.toContain("react-dom/server");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("excludes vinext in all environments for App Router builds", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();

    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-ts-test-optdeps-app-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");

    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "layout.tsx"),
      `export default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      const mockConfig = { root: tmpDir, build: {}, plugins: [] };
      const result = await (mainPlugin as any).config(mockConfig, {
        command: "build",
      });

      // Top-level
      expect(result.optimizeDeps?.exclude).toContain("vinext");
      // Per-environment
      expect(result.environments.rsc.optimizeDeps?.exclude).toContain("vinext");
      expect(result.environments.ssr.optimizeDeps?.exclude).toContain("vinext");
      expect(result.environments.client.optimizeDeps?.exclude).toContain("vinext");
      expect(result.define?.["process.env.__VINEXT_HAS_PAGES_ROUTER"]).toBe('"false"');
      for (const shimExclude of [...rscClientShimExcludes, ...nextShimExcludes]) {
        expect(result.optimizeDeps?.exclude).toContain(shimExclude);
        expect(result.environments.rsc.optimizeDeps?.exclude).toContain(shimExclude);
        expect(result.environments.ssr.optimizeDeps?.exclude).toContain(shimExclude);
        expect(result.environments.client.optimizeDeps?.exclude).toContain(shimExclude);
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("does not externalize the built App Router request handler from a source checkout", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const mainPlugin = vinext().find(
      (plugin: any) => plugin.name === "vinext:config" && typeof plugin.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-rsc-handler-source-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");
    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "layout.tsx"),
      `export default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );

    try {
      const devConfig = await (mainPlugin as any).config(
        { root: tmpDir, build: {}, plugins: [] },
        { command: "serve" },
      );
      expect(devConfig.environments.rsc.resolve.external).not.toContain(
        "vinext/server/app-rsc-handler",
      );
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  // Regression for #1103: when the user sets `ssr.external: true`, plugin-rsc's
  // crawlFrameworkPkgs adds React to environments.ssr.optimizeDeps.include and
  // Vite pre-bundles a second React copy into deps_ssr/. Externalized callers
  // (vinext's runtime) and SSR-transformed 'use client' modules then end up
  // with two distinct React module records, leaving React.H null and crashing
  // every useContext / useSyncExternalStore call. The fix excludes React from
  // the SSR optimizer so deps_ssr/ stays React-free.
  const ssrExternalReactEntries = [
    "react",
    "react-dom",
    "react-dom/server",
    "react-dom/server.edge",
    "react-dom/static",
    "react-dom/static.edge",
    "react/jsx-runtime",
    "react/jsx-dev-runtime",
    "react-server-dom-webpack/client.edge",
  ];

  async function setupAppRouterConfigTest(prefix: string) {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const mainPlugin = vinext().find(
      (plugin: any) => plugin.name === "vinext:config" && typeof plugin.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const root = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    await fsp.symlink(
      path.resolve(import.meta.dirname, "../node_modules"),
      path.join(root, "node_modules"),
      "junction",
    );
    await fsp.mkdir(path.join(root, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(root, "app", "layout.tsx"),
      `export default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }`,
    );
    await fsp.writeFile(
      path.join(root, "app", "page.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(root, "next.config.mjs"), `export default {};`);

    return {
      config(userConfig: Record<string, unknown> = {}, command: "serve" | "build" = "serve") {
        return (mainPlugin as any).config(
          { root, build: {}, plugins: [], ...userConfig },
          { command },
        );
      },
      cleanup: () => fsp.rm(root, { recursive: true, force: true }),
    };
  }

  it("excludes React from ssr optimizeDeps when ssr.external: true (App Router)", async () => {
    const fixture = await setupAppRouterConfigTest("vinext-optdeps-react-true-");

    try {
      const result = await fixture.config({ ssr: { external: true } });

      const ssrExclude = result.environments.ssr.optimizeDeps?.exclude ?? [];
      for (const entry of ssrExternalReactEntries) {
        expect(ssrExclude, `ssr exclude should contain ${entry}`).toContain(entry);
      }
      // RSC env still needs the react-server condition pre-bundled, so React
      // must NOT be excluded there.
      const rscExclude = result.environments.rsc.optimizeDeps?.exclude ?? [];
      expect(rscExclude).not.toContain("react");
      expect(rscExclude).not.toContain("react-dom");
      // Top-level ssr.noExternal: true also needs to be skipped — Vite
      // applies top-level ssr.* as defaults for environments.ssr.*, so
      // setting noExternal: true here would force-bundle React despite
      // external: true and recreate the duplicate-React bug.
      expect(result.ssr?.noExternal).not.toBe(true);
      expect(result.ssr?.noExternal).not.toContain("react");
      expect(result.ssr?.external).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  }, 15000);

  // @vercel/og 1.x throws on native import; it only runs once
  // vinext:og-harfbuzz has transformed it, so `ssr.external: true` must not
  // externalize it in any Node server environment.
  it("keeps @vercel/og in the transform pipeline when ssr.external: true", async () => {
    const fixture = await setupAppRouterConfigTest("vinext-og-no-external-");

    try {
      const result = await fixture.config({ ssr: { external: true } });

      expect(result.ssr.noExternal).toEqual(["@vercel/og"]);
      expect(result.environments.rsc.resolve.external).toBe(true);
      // RSC also bundles the default optimizePackageImports barrels, so they
      // can be rewritten instead of loaded whole (cloudflare/vinext#4552).
      expect(result.environments.rsc.resolve.noExternal).toContain("@vercel/og");
      expect(result.environments.ssr.resolve.external).toBe(true);
      expect(result.environments.ssr.resolve.noExternal).toEqual(["@vercel/og"]);
    } finally {
      await fixture.cleanup();
    }
  }, 15000);

  it("externalizes React from the SSR transform graph only in default Node dev", async () => {
    const fixture = await setupAppRouterConfigTest("vinext-optdeps-react-default-");

    try {
      const devResult = await fixture.config();

      const devExternal = devResult.environments.ssr.resolve.external ?? [];
      const devExclude = devResult.environments.ssr.optimizeDeps?.exclude ?? [];
      for (const entry of ssrExternalReactEntries) {
        expect(devExternal, `dev SSR external should contain ${entry}`).toContain(entry);
        expect(devExclude, `dev SSR exclude should contain ${entry}`).toContain(entry);
      }

      const buildResult = await fixture.config({}, "build");
      const buildExternal = buildResult.environments.ssr.resolve.external ?? [];
      const buildExclude = buildResult.environments.ssr.optimizeDeps?.exclude ?? [];
      for (const entry of ssrExternalReactEntries) {
        expect(buildExternal, `build SSR external should NOT contain ${entry}`).not.toContain(
          entry,
        );
        expect(buildExclude, `build SSR exclude should NOT contain ${entry}`).not.toContain(entry);
      }
    } finally {
      await fixture.cleanup();
    }
  }, 15000);

  it("does not externalize React from adapter-managed SSR environments", async () => {
    const fixture = await setupAppRouterConfigTest("vinext-ssr-react-adapter-");

    try {
      const result = await fixture.config({
        plugins: [{ name: "vite-plugin-cloudflare" }],
      });

      const ssrExclude = result.environments.ssr.optimizeDeps?.exclude ?? [];
      for (const entry of ssrExternalReactEntries) {
        expect(ssrExclude, `adapter SSR exclude should NOT contain ${entry}`).not.toContain(entry);
      }
      expect(result.environments.ssr.resolve).toBeUndefined();
    } finally {
      await fixture.cleanup();
    }
  }, 15000);

  it("preserves user SSR externals while externalizing React in Node dev", async () => {
    const fixture = await setupAppRouterConfigTest("vinext-optdeps-react-array-");

    try {
      const result = await fixture.config({ ssr: { external: ["pg"] } });

      const ssrExternal = result.environments.ssr.resolve.external ?? [];
      const ssrExclude = result.environments.ssr.optimizeDeps?.exclude ?? [];
      expect(ssrExternal).toContain("pg");
      for (const entry of ssrExternalReactEntries) {
        expect(ssrExternal, `ssr external should contain ${entry}`).toContain(entry);
        expect(ssrExclude, `ssr exclude should contain ${entry}`).toContain(entry);
      }
    } finally {
      await fixture.cleanup();
    }
  }, 15000);

  // Regression: `ipaddr.js` is imported by the next/image client shim for
  // server-side private-IP validation. Dev keeps it in ssr.resolve.external,
  // but the SSR dep optimizer would still pre-bundle it on first request,
  // producing a `(ssr) ✨ new dependencies optimized: ipaddr.js` log and the
  // accompanying full reload. Excluding it from the SSR optimizer avoids the
  // reload; runtime resolution still works via resolve.external (Node) or the
  // worker bundle (Cloudflare/Nitro).
  it("excludes ipaddr.js from the SSR optimizer (App Router)", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();
    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-ts-test-optdeps-ipaddr-app-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");
    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "layout.tsx"),
      `export default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      const mockConfig = { root: tmpDir, build: {}, plugins: [] };
      const result = await (mainPlugin as any).config(mockConfig, {
        command: "serve",
      });

      const ssrExclude = result.environments.ssr.optimizeDeps?.exclude ?? [];
      expect(ssrExclude).toContain("ipaddr.js");

      // The client environment must NOT exclude ipaddr.js — next/image is a
      // 'use client' component and the browser optimizer still needs to
      // pre-bundle the CJS module into ESM for client-side validation.
      const clientExclude = result.environments.client.optimizeDeps?.exclude ?? [];
      expect(clientExclude).not.toContain("ipaddr.js");

      // RSC env doesn't render the client image shim, so we leave its
      // optimizer alone — ipaddr.js shouldn't appear in either direction.
      const rscExclude = result.environments.rsc.optimizeDeps?.exclude ?? [];
      expect(rscExclude).not.toContain("ipaddr.js");

      // Dev loads the UMD module natively, but production builds must bundle
      // it: a bare import in dist/server is not resolvable from the app under
      // pnpm's strict layout.
      expect(result.ssr.external).toContain("ipaddr.js");
      expect(result.environments.ssr.resolve.external).toContain("ipaddr.js");
      const buildPlugin = vinext().find(
        (p: any) => p.name === "vinext:config" && typeof p.config === "function",
      );
      const buildResult = await (buildPlugin as any).config(
        { root: tmpDir, build: {}, plugins: [] },
        { command: "build" },
      );
      expect(buildResult.ssr.external).not.toContain("ipaddr.js");
      expect(buildResult.environments.ssr.resolve.external).not.toContain("ipaddr.js");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("excludes ipaddr.js from the SSR optimizer (Pages Router on Node)", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();
    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");

    const tmpDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "vinext-ts-test-optdeps-ipaddr-pages-"),
    );
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");
    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      const mockConfig = { root: tmpDir, build: {}, plugins: [] };
      const result = await (mainPlugin as any).config(mockConfig, {
        command: "serve",
      });

      const ssrExclude = result.environments?.ssr?.optimizeDeps?.exclude ?? [];
      expect(ssrExclude).toContain("ipaddr.js");
      expect(
        result.environments?.ssr?.optimizeDeps?.rolldownOptions?.transform?.define?.[
          "process.env.NODE_ENV"
        ],
      ).toBe(JSON.stringify("development"));

      expect(result.environments.ssr.resolve.external).toContain("ipaddr.js");
      const buildPlugin = vinext().find(
        (p: any) => p.name === "vinext:config" && typeof p.config === "function",
      );
      const buildResult = await (buildPlugin as any).config(
        { root: tmpDir, build: {}, plugins: [] },
        { command: "build" },
      );
      expect(buildResult.environments.ssr.resolve.external).not.toContain("ipaddr.js");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("seeds Cloudflare Pages Router worker optimizer entries during dev", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();
    const mainPlugin = plugins.find(
      (p: any) =>
        p.name === "vinext:config" &&
        typeof p.config === "function" &&
        typeof p.configEnvironment === "function",
    );
    expect(mainPlugin).toBeDefined();

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-cf-pages-dev-optdeps-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");
    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      await (mainPlugin as any).config(
        {
          root: tmpDir,
          build: {},
          plugins: [{ name: "vite-plugin-cloudflare" }],
        },
        { command: "serve" },
      );

      const workerEnvConfig = {
        optimizeDeps: {
          entries: ["already-present.ts"],
          include: ["already-included"],
          exclude: ["already-excluded"],
        },
      };
      // Vite passes the ConfigEnv to every configEnvironment hook.
      (mainPlugin as any).configEnvironment("worker", workerEnvConfig, { command: "serve" });
      await (mainPlugin as any).configResolved({
        cacheDir: path.join(tmpDir, ".vite"),
        command: "serve",
        configFile: false,
        environments: { worker: workerEnvConfig },
        logger: createLogger("silent"),
        plugins: [],
      });

      expect(workerEnvConfig.optimizeDeps.entries).toContain("already-present.ts");
      expect(workerEnvConfig.optimizeDeps.entries).toEqual(
        expect.arrayContaining(["pages/**/*.{tsx,jsx,js}", "pages/**/!(.*|*.d).ts"]),
      );
      expect(workerEnvConfig.optimizeDeps.include).toContain("already-included");
      expect(workerEnvConfig.optimizeDeps.include).toContain("react");
      expect(workerEnvConfig.optimizeDeps.include).toContain("react-dom");
      expect(workerEnvConfig.optimizeDeps.include).toContain("react-dom/server.edge");
      expect(workerEnvConfig.optimizeDeps.include).toContain(
        "use-sync-external-store/with-selector",
      );
      expect(workerEnvConfig.optimizeDeps.include).toContain(
        "vinext > @vitejs/plugin-rsc/react/rsc",
      );
      // next/image shim deps, discovered mid-startup otherwise.
      expect(workerEnvConfig.optimizeDeps.include).toContain("vinext > @unpic/react");
      expect(workerEnvConfig.optimizeDeps.include).toContain("vinext > ipaddr.js");
      expect(workerEnvConfig.optimizeDeps.exclude).toContain("already-excluded");
      expect(workerEnvConfig.optimizeDeps.exclude).toContain("vinext");
      expect(workerEnvConfig.optimizeDeps.exclude).toContain("vinext/server/fetch-handler");
      expect(workerEnvConfig.optimizeDeps.exclude).toContain("vinext/server/pages-router-entry");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  // The App Router Worker's request path imports vinext's image server modules
  // and through the image-config shim ipaddr.js, which a cold start otherwise
  // discovers on the first request, re-optimizing the rsc deps under it.
  it("pre-bundles ipaddr.js for the App Router Cloudflare rsc environment in dev", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();
    const mainPlugin = plugins.find(
      (p: any) =>
        p.name === "vinext:config" &&
        typeof p.config === "function" &&
        typeof p.configEnvironment === "function",
    );
    expect(mainPlugin).toBeDefined();

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-cf-app-dev-optdeps-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");
    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "layout.tsx"),
      `export default function Layout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      await (mainPlugin as any).config(
        {
          root: tmpDir,
          build: {},
          plugins: [{ name: "vite-plugin-cloudflare" }],
        },
        { command: "serve" },
      );

      const environment = () => ({
        optimizeDeps: { include: [] as string[], exclude: [] as string[] },
        resolve: { preserveSymlinks: false },
      });
      const rsc = environment();
      const rscNoDiscovery = {
        ...environment(),
        optimizeDeps: { include: ["react"], exclude: [] as string[], noDiscovery: true },
      };
      await (mainPlugin as any).configResolved({
        root: tmpDir,
        cacheDir: path.join(tmpDir, ".vite"),
        command: "serve",
        configFile: false,
        resolve: { alias: [] },
        server: {},
        environments: { rsc },
        logger: createLogger("silent"),
        plugins: [],
      });
      expect(rsc.optimizeDeps.include).toContain("vinext > ipaddr.js");

      // An app that turns discovery off keeps only its own includes.
      await (mainPlugin as any).configResolved({
        root: tmpDir,
        cacheDir: path.join(tmpDir, ".vite"),
        command: "serve",
        configFile: false,
        resolve: { alias: [] },
        server: {},
        environments: { rsc: rscNoDiscovery },
        logger: createLogger("silent"),
        plugins: [],
      });
      expect(rscNoDiscovery.optimizeDeps.include).not.toContain("vinext > ipaddr.js");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("drops shim specifiers from explicit dev optimizer includes", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();
    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.configResolved === "function",
    );
    expect(mainPlugin).toBeDefined();

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-shim-include-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");
    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      await (mainPlugin as any).config({ root: tmpDir, build: {} }, { command: "serve" });

      // Vite pre-bundles included specifiers even when they are excluded.
      const client = {
        consumer: "client",
        optimizeDeps: {
          include: [
            "next/link",
            "next/navigation.js",
            "some-lib > next/link",
            "vinext/shims/link",
            "some-lib",
            "some-lib > nested-dep",
            // Vite expands globs later, from the installed package's files.
            "next/*",
            "vinext/shims/**",
            "some-lib > next/{link,image}",
            "some-lib/*",
            "@scope/lib/*",
            "next/dist/compiled/semver/*.js",
          ],
        },
      };
      const ssr = { consumer: "server", optimizeDeps: { include: ["next/headers", "some-lib"] } };
      // Client environments that other plugins create get the same treatment.
      const browser = { consumer: "client", optimizeDeps: { include: ["next/link"] } };
      await (mainPlugin as any).configResolved({
        cacheDir: path.join(tmpDir, ".vite"),
        command: "serve",
        configFile: false,
        environments: { client, ssr, browser },
        logger: createLogger("silent"),
        plugins: [],
      });

      expect(client.optimizeDeps.include).toEqual([
        "some-lib",
        "some-lib > nested-dep",
        "some-lib/*",
        "@scope/lib/*",
        "next/dist/compiled/semver/*.js",
        "use-sync-external-store/shim",
        "use-sync-external-store/shim/index.js",
        "use-sync-external-store/shim/with-selector",
        "use-sync-external-store/shim/with-selector.js",
        "use-sync-external-store/with-selector",
        "use-sync-external-store/with-selector.js",
        "vinext > @unpic/react",
        "vinext > ipaddr.js",
        "vinext > web-vitals",
      ]);
      expect(ssr.optimizeDeps.include).toEqual(["some-lib"]);
      expect(browser.optimizeDeps.include).not.toContain("next/link");
      expect(browser.optimizeDeps.include).toContain("vinext > ipaddr.js");

      // A filtered next/image include no longer pre-bundles the shim's
      // dependencies, so noDiscovery keeps them while the optimizer runs.
      const noDiscoveryClient = { optimizeDeps: { noDiscovery: true, include: ["next/image"] } };
      const disabledClient = { optimizeDeps: { noDiscovery: true } };
      for (const environment of [noDiscoveryClient, disabledClient]) {
        await (mainPlugin as any).configResolved({
          cacheDir: path.join(tmpDir, ".vite"),
          command: "serve",
          configFile: false,
          environments: { client: environment },
          logger: createLogger("silent"),
          plugins: [],
        });
      }
      expect(noDiscoveryClient.optimizeDeps.include).toEqual([
        "vinext > @unpic/react",
        "vinext > ipaddr.js",
        "vinext > web-vitals",
      ]);
      expect(disabledClient.optimizeDeps).toEqual({ noDiscovery: true });
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  // Only the generated private-next-instrumentation-client module imports an
  // inject, and the dependency scan never crawls it, so a bare inject would be
  // discovered on the first request, re-optimized and reloaded.
  it("pre-bundles bare instrumentationClientInject packages for the client", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();
    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.configResolved === "function",
    );
    expect(mainPlugin).toBeDefined();

    // app-basic injects two relative files and the bare fake-instrumentation-inject.
    const root = path.resolve(import.meta.dirname, "fixtures/app-basic");
    await (mainPlugin as any).config({ root, build: {} }, { command: "serve" });

    const client = { consumer: "client", optimizeDeps: {} as { include?: string[] } };
    const noDiscoveryClient = {
      consumer: "client",
      optimizeDeps: { noDiscovery: true, include: ["some-lib"] } as {
        include?: string[];
        noDiscovery: boolean;
      },
    };
    const ssr = { consumer: "server", optimizeDeps: {} as { include?: string[] } };
    await (mainPlugin as any).configResolved({
      cacheDir: path.join(root, "node_modules/.vite"),
      command: "serve",
      configFile: false,
      environments: { client, noDiscoveryClient, ssr },
      logger: createLogger("silent"),
      plugins: [],
    });

    expect(client.optimizeDeps.include).toContain("fake-instrumentation-inject");
    expect(
      client.optimizeDeps.include?.filter((id) => id.includes("instrumentation-client-inject")),
    ).toEqual([]);
    expect(noDiscoveryClient.optimizeDeps.include).not.toContain("fake-instrumentation-inject");
    expect(ssr.optimizeDeps.include ?? []).not.toContain("fake-instrumentation-inject");
  }, 15000);

  it("leaves the Pages Router client optimizer's shim includes alone", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();
    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.configResolved === "function",
    );
    expect(mainPlugin).toBeDefined();

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-shim-include-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");
    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      await (mainPlugin as any).config({ root: tmpDir, build: {} }, { command: "serve" });

      // The client pre-bundles the shims with the Pages Router runtime, so
      // they share one copy of their module state.
      const client = { consumer: "client", optimizeDeps: { include: ["next/link", "some-lib"] } };
      const ssr = { consumer: "server", optimizeDeps: { include: ["next/link", "some-lib"] } };
      await (mainPlugin as any).configResolved({
        cacheDir: path.join(tmpDir, ".vite"),
        command: "serve",
        configFile: false,
        environments: { client, ssr },
        logger: createLogger("silent"),
        plugins: [],
      });

      expect(client.optimizeDeps.include).toEqual(["next/link", "some-lib"]);
      expect(ssr.optimizeDeps.include).toEqual(["some-lib"]);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("keeps shims out of optimizers that other plugins create", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();
    const mainPlugin = plugins.find(
      (p: any) =>
        p.name === "vinext:config" &&
        typeof p.config === "function" &&
        typeof p.configEnvironment === "function",
    );
    expect(mainPlugin).toBeDefined();

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-custom-server-env-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");
    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      await (mainPlugin as any).config({ root: tmpDir, build: {} }, { command: "serve" });

      const userPlugin = { name: "user-optimizer-plugin" };
      const custom: any = {
        consumer: "server",
        optimizeDeps: {
          exclude: ["already-excluded"],
          rolldownOptions: { plugins: [userPlugin] },
        },
      };
      const client: any = { consumer: "client", optimizeDeps: {} };
      const browser: any = { consumer: "client" };
      const env = { command: "serve" };
      (mainPlugin as any).configEnvironment("custom-worker", custom, env);
      (mainPlugin as any).configEnvironment("client", client, env);
      (mainPlugin as any).configEnvironment("browser", browser, env);

      expect(custom.optimizeDeps.exclude).toEqual(
        expect.arrayContaining(["already-excluded", "vinext", "next/link", "next/headers"]),
      );
      const pluginNames = custom.optimizeDeps.rolldownOptions.plugins.map((p: any) => p.name);
      expect(pluginNames).toContain("user-optimizer-plugin");
      expect(pluginNames).toContain("builtin:esm-external-require");
      // The browser optimizer already turns require() of excluded ids into imports.
      expect(client.optimizeDeps.rolldownOptions).toBeUndefined();
      // App Router client environments load the shims raw, like the runtime.
      expect(browser.optimizeDeps.exclude).toEqual(
        expect.arrayContaining(["vinext", "next/link", "next/navigation"]),
      );
      expect(browser.optimizeDeps.rolldownOptions).toBeUndefined();
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("resolves React's edge Fizz entries in Cloudflare server environments", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();
    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    const edgePlugin = plugins.find((p: any) => p.name === "vinext:cloudflare-react-dom-edge");
    expect(mainPlugin).toBeDefined();
    expect(edgePlugin).toBeDefined();

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-cf-react-dom-edge-"));
    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      const resolveIn = async (consumer: "client" | "server", id: string, name = "ssr") => {
        const resolve = vi.fn(async (target: string) => ({ id: target }));
        const result = await (edgePlugin as any).resolveId.handler.call(
          { environment: { name, config: { consumer } }, resolve },
          id,
          "/app/entry.ts",
          {},
        );
        return { result, resolve };
      };

      // Without the Cloudflare plugin, React's exports map picks the build.
      expect((await resolveIn("server", "react-dom/server")).result).toBeUndefined();

      await (mainPlugin as any).config(
        { root: tmpDir, build: {}, plugins: [{ name: "vite-plugin-cloudflare" }] },
        { command: "build" },
      );

      for (const id of ["react-dom/server", "react-dom/static"]) {
        const { result, resolve } = await resolveIn("server", id);
        expect(result).toEqual({ id: `${id}.edge` });
        expect(resolve).toHaveBeenCalledWith(`${id}.edge`, "/app/entry.ts", { skipSelf: true });
      }
      // The Pages Router Worker environment is named after the Worker.
      expect((await resolveIn("server", "react-dom/server", "my_worker")).result).toEqual({
        id: "react-dom/server.edge",
      });
      // Server Components keep React's react-server entries, and browser code
      // keeps React's browser build.
      expect((await resolveIn("server", "react-dom/server", "rsc")).result).toBeUndefined();
      expect((await resolveIn("client", "react-dom/server")).result).toBeUndefined();
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("uses server package conditions in RSC and SSR environments", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();
    const conditionsPlugin = plugins.find(
      (p: any) =>
        p.name === "vinext:server-conditions" && typeof p.configEnvironment === "function",
    );
    expect(conditionsPlugin).toBeDefined();

    for (const environmentName of ["rsc", "ssr"]) {
      const workerConfig = {
        resolve: {
          conditions: ["workerd", "worker", "module", "browser", "development|production"],
        },
        optimizeDeps: {
          rolldownOptions: {
            resolve: {
              conditionNames: ["workerd", "worker", "module", "browser", "development"],
            },
          },
        },
      };
      (conditionsPlugin as any).configEnvironment(environmentName, workerConfig);
      expect(workerConfig.resolve.conditions).toEqual([
        "workerd",
        "worker",
        "module",
        "development|production",
      ]);
      expect(workerConfig.optimizeDeps.rolldownOptions.resolve.conditionNames).toEqual([
        "workerd",
        "worker",
        "module",
        "development",
      ]);
    }

    const clientConfig = {
      resolve: { conditions: ["module", "browser"] },
      optimizeDeps: {
        rolldownOptions: { resolve: { conditionNames: ["module", "browser"] } },
      },
    };
    (conditionsPlugin as any).configEnvironment("client", clientConfig);
    expect(clientConfig.resolve.conditions).toEqual(["module", "browser"]);
    expect(clientConfig.optimizeDeps.rolldownOptions.resolve.conditionNames).toEqual([
      "module",
      "browser",
    ]);

    const auxiliaryWorkerConfig = {
      resolve: { conditions: ["workerd", "worker", "module", "browser"] },
      optimizeDeps: {
        rolldownOptions: {
          resolve: { conditionNames: ["workerd", "worker", "module", "browser"] },
        },
      },
    };
    (conditionsPlugin as any).configEnvironment("auxiliary-worker", auxiliaryWorkerConfig);
    expect(auxiliaryWorkerConfig.resolve.conditions).toContain("browser");
    expect(auxiliaryWorkerConfig.optimizeDeps.rolldownOptions.resolve.conditionNames).toContain(
      "browser",
    );
  }, 15000);

  // tests/next-condition.test.ts, ported from Next.js, covers the dev server
  // and the Node and Cloudflare Workers builds.
  it("adds the next-js condition to Next.js environments with Cache Components", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();
    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    const serverConditionsPlugin = plugins.find((p: any) => p.name === "vinext:server-conditions");
    const nextJsPlugin = plugins.find((p: any) => p.name === "vinext:next-js-condition");
    expect(mainPlugin).toBeDefined();
    expect(serverConditionsPlugin).toBeDefined();
    expect(nextJsPlugin).toBeDefined();

    const previousCacheComponents = process.env.VINEXT_TEST_CACHE_COMPONENTS;
    process.env.VINEXT_TEST_CACHE_COMPONENTS = "true";
    try {
      await (mainPlugin as any).config(
        { root: path.resolve(import.meta.dirname, "fixtures/next-condition"), build: {} },
        { command: "build" },
      );
      // Vite runs vinext's other hooks first; the next-js one is post-ordered.
      const configEnvironment = (name: string, config: any, isSsrTargetWebworker = false) => {
        const env = { command: "build", mode: "production", isSsrTargetWebworker };
        (serverConditionsPlugin as any).configEnvironment(name, config, env);
        (nextJsPlugin as any).configEnvironment.handler(name, config, env);
      };

      // Cloudflare Workers environments carry explicit resolver and optimizer conditions.
      for (const environmentName of ["rsc", "ssr"]) {
        const workerConfig = {
          resolve: {
            conditions: ["workerd", "worker", "module", "browser", "development|production"],
          },
          optimizeDeps: {
            rolldownOptions: {
              resolve: {
                conditionNames: ["workerd", "worker", "module", "browser", "development"],
              },
            },
          },
        };
        configEnvironment(environmentName, workerConfig);
        expect(workerConfig.resolve.conditions).toEqual([
          "workerd",
          "worker",
          "module",
          "development|production",
          "next-js",
        ]);
        expect(workerConfig.optimizeDeps.rolldownOptions.resolve.conditionNames).toEqual([
          "workerd",
          "worker",
          "module",
          "development",
          "next-js",
        ]);
      }

      // Without explicit conditions, extend the defaults Vite would have used.
      const client: any = {};
      configEnvironment("client", client);
      expect(client.resolve.conditions).toEqual([...defaultClientConditions, "next-js"]);
      const ssr: any = {};
      configEnvironment("ssr", ssr);
      expect(ssr.resolve.conditions).toEqual([...defaultServerConditions, "next-js"]);
      const webworkerSsr: any = {};
      configEnvironment("ssr", webworkerSsr, true);
      expect(webworkerSsr.resolve.conditions).toEqual([...defaultClientConditions, "next-js"]);
      // Rolldown adds its platform's condition to a list, but not the
      // `module` it matches without one.
      for (const config of [client, ssr, webworkerSsr]) {
        expect(config.optimizeDeps.rolldownOptions.resolve.conditionNames).toEqual([
          "module",
          "next-js",
        ]);
      }
      const neutralSsr: any = { optimizeDeps: { rolldownOptions: { platform: "neutral" } } };
      configEnvironment("ssr", neutralSsr);
      expect(neutralSsr.optimizeDeps.rolldownOptions.resolve.conditionNames).toEqual(["next-js"]);
      // Deprecated esbuild optimizer conditions an app set are kept.
      const esbuildSsr: any = { optimizeDeps: { esbuildOptions: { conditions: ["custom"] } } };
      configEnvironment("ssr", esbuildSsr);
      expect(esbuildSsr.optimizeDeps.rolldownOptions.resolve.conditionNames).toEqual([
        "custom",
        "next-js",
      ]);

      // A condition the app already configured is not repeated.
      const configured = { resolve: { conditions: ["react-server", "next-js"] } };
      configEnvironment("rsc", configured);
      expect(configured.resolve.conditions).toEqual(["react-server", "next-js"]);
      expect((configured as any).optimizeDeps.rolldownOptions.resolve.conditionNames).toEqual([
        "module",
        "next-js",
      ]);

      // Auxiliary Workers do not run Next.js code.
      const auxiliaryWorker = { resolve: { conditions: ["workerd", "worker", "module"] } };
      configEnvironment("auxiliary-worker", auxiliaryWorker);
      expect(auxiliaryWorker.resolve.conditions).toEqual(["workerd", "worker", "module"]);
    } finally {
      if (previousCacheComponents === undefined) delete process.env.VINEXT_TEST_CACHE_COMPONENTS;
      else process.env.VINEXT_TEST_CACHE_COMPONENTS = previousCacheComponents;
    }
  }, 15000);

  it.each([
    { include: [], exclude: ["@vitejs/plugin-rsc"] },
    { include: ["@vitejs/plugin-rsc/react/rsc"], exclude: [] },
  ])(
    "respects worker opt-outs of the nested plugin-rsc include (%o)",
    async ({ include, exclude }) => {
      const vinext = (await import("../packages/vinext/src/index.js")).default;
      const plugins = vinext();
      const mainPlugin = plugins.find(
        (p: any) =>
          p.name === "vinext:config" &&
          typeof p.config === "function" &&
          typeof p.configResolved === "function",
      );
      expect(mainPlugin).toBeDefined();

      const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-cf-pages-dev-rsc-include-"));
      await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
      await fsp.writeFile(
        path.join(tmpDir, "pages", "index.tsx"),
        `export default function Home() { return <h1>Home</h1>; }`,
      );
      await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

      try {
        await (mainPlugin as any).config(
          {
            root: tmpDir,
            build: {},
            plugins: [{ name: "vite-plugin-cloudflare" }],
          },
          { command: "serve" },
        );

        const workerConfig = { optimizeDeps: { include: [...include], exclude: [...exclude] } };
        (mainPlugin as any).configEnvironment("worker", workerConfig, { command: "serve" });
        await (mainPlugin as any).configResolved({
          cacheDir: path.join(tmpDir, "node_modules", ".vite"),
          command: "serve",
          configFile: false,
          environments: { worker: workerConfig },
          logger: createLogger("silent"),
          plugins: [],
        });

        expect(workerConfig.optimizeDeps.include).not.toContain(
          "vinext > @vitejs/plugin-rsc/react/rsc",
        );
      } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    15000,
  );

  it.each([false, true])(
    "scopes optional worker warnings (explicit include: %s)",
    async (explicit) => {
      const vinext = (await import("../packages/vinext/src/index.js")).default;
      const plugins = vinext();
      const mainPlugin = plugins.find(
        (p: any) =>
          p.name === "vinext:config" &&
          typeof p.config === "function" &&
          typeof p.configResolved === "function",
      );
      expect(mainPlugin).toBeDefined();

      const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-cf-pages-dev-optwarn-"));
      await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
      await fsp.writeFile(
        path.join(tmpDir, "pages", "index.tsx"),
        `export default function Home() { return <h1>Home</h1>; }`,
      );
      await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

      try {
        await (mainPlugin as any).config(
          {
            root: tmpDir,
            build: {},
            plugins: [{ name: "vite-plugin-cloudflare" }],
          },
          { command: "serve" },
        );

        const workerConfig = {
          optimizeDeps: {
            include: explicit ? ["use-sync-external-store/with-selector"] : [],
          },
        };
        (mainPlugin as any).configEnvironment("worker", workerConfig, { command: "serve" });
        const warned: string[] = [];
        const logger = {
          hasWarned: false,
          info() {},
          warn(msg: string) {
            warned.push(msg);
          },
          warnOnce(msg: string) {
            warned.push(msg);
          },
          error() {},
          clearScreen() {},
          hasErrorLogged() {
            return false;
          },
        };

        const resolvedConfig = {
          cacheDir: path.join(tmpDir, "node_modules", ".vite"),
          command: "serve",
          configFile: false,
          environments: { worker: workerConfig },
          logger,
          plugins: [],
        };
        await (mainPlugin as any).configResolved(resolvedConfig);

        const optionalWarnings = [
          "Failed to resolve dependency: use-sync-external-store/with-selector, present in worker 'optimizeDeps.include'",
          "Failed to resolve dependency: \x1b[36muse-sync-external-store/with-selector\x1b[39m, present in worker 'optimizeDeps.include'",
        ];
        const actionableWarnings = [
          "Failed to resolve dependency: other-package, present in worker 'optimizeDeps.include'",
          "Failed to resolve dependency: use-sync-external-store/with-selector, present in client 'optimizeDeps.include'",
        ];
        for (const warning of [...optionalWarnings, ...actionableWarnings])
          resolvedConfig.logger.warn(warning);

        expect(warned).toEqual([...(explicit ? optionalWarnings : []), ...actionableWarnings]);
      } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    15000,
  );

  it.each([
    { name: "automatic entries", config: {}, visibleClientIds: [] },
    {
      name: "explicit top-level include",
      config: { optimizeDeps: { include: ["use-sync-external-store/shim"] } },
      visibleClientIds: ["use-sync-external-store/shim"],
    },
    {
      name: "explicit client include",
      config: {
        environments: {
          client: { optimizeDeps: { include: ["use-sync-external-store/shim"] } },
        },
      },
      visibleClientIds: ["use-sync-external-store/shim"],
    },
    {
      name: "disabled automatic entries",
      config: {
        optimizeDeps: { noDiscovery: true, include: ["use-sync-external-store/shim"] },
      },
      visibleClientIds: "all" as const,
    },
  ])(
    "scopes optional client optimizer warnings: $name",
    async (options) => {
      const vinext = (await import("../packages/vinext/src/index.js")).default;
      const plugins = vinext();
      const mainPlugin = plugins.find(
        (p: any) =>
          p.name === "vinext:config" &&
          typeof p.config === "function" &&
          typeof p.configResolved === "function",
      );
      expect(mainPlugin).toBeDefined();

      const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-app-dev-optwarn-"));
      const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
      await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
      await fsp.writeFile(
        path.join(tmpDir, "app", "page.tsx"),
        `export default function Home() { return <h1>Home</h1>; }`,
      );
      await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

      try {
        const config = mergeConfig(
          options.config,
          await (mainPlugin as any).config(
            { root: tmpDir, build: {}, plugins: [], ...options.config },
            { command: "serve" },
          ),
        );
        const clientConfig = mergeConfig(
          { optimizeDeps: config.optimizeDeps },
          config.environments.client,
        );

        const warned: string[] = [];
        const logger = {
          hasWarned: false,
          info() {},
          warn(msg: string) {
            warned.push(msg);
          },
          warnOnce(msg: string) {
            warned.push(msg);
          },
          error() {},
          clearScreen() {},
          hasErrorLogged() {
            return false;
          },
        };

        const resolvedConfig = {
          cacheDir: path.join(tmpDir, "node_modules", ".vite"),
          command: "serve",
          configFile: false,
          environments: { client: clientConfig },
          logger,
          plugins: [],
        };
        await (mainPlugin as any).configResolved(resolvedConfig);

        const expectedWarnings: string[] = [];
        for (const id of [
          "use-sync-external-store/shim",
          "use-sync-external-store/shim/index.js",
          "use-sync-external-store/shim/with-selector",
          "use-sync-external-store/shim/with-selector.js",
          "use-sync-external-store/with-selector",
          "use-sync-external-store/with-selector.js",
        ]) {
          for (const specifier of [id, `\x1b[36m${id}\x1b[39m`]) {
            const warning = `Failed to resolve dependency: ${specifier}, present in client 'optimizeDeps.include'`;
            resolvedConfig.logger.warn(warning);
            if (
              options.visibleClientIds === "all" ||
              options.visibleClientIds.some((visible) => visible === id)
            ) {
              expectedWarnings.push(warning);
            }
          }
        }

        const actionableWarnings = [
          "Failed to resolve dependency: use-sync-external-store/shim, present in ssr 'optimizeDeps.include'",
          "Failed to resolve dependency: other-package, present in client 'optimizeDeps.include'",
          "Failed to resolve dependency: use-sync-external-store/shim/unknown, present in client 'optimizeDeps.include'",
          "Failed to resolve dependency: other-package > use-sync-external-store/shim, present in client 'optimizeDeps.include'",
          "Cannot optimize dependency: use-sync-external-store/shim, present in client 'optimizeDeps.include'",
        ];
        for (const warning of actionableWarnings) resolvedConfig.logger.warn(warning);

        expect(warned).toEqual([...expectedWarnings, ...actionableWarnings]);
      } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    15000,
  );

  it.each([
    { name: "dev defaults", expected: true },
    { name: "production", command: "build", expected: false },
    { name: "top-level noDiscovery", topLevel: { noDiscovery: true }, expected: false },
    { name: "client noDiscovery", client: { noDiscovery: true }, expected: false },
    {
      name: "client discovery override",
      topLevel: { noDiscovery: true },
      client: { noDiscovery: false },
      expected: true,
    },
    {
      name: "package exclusion",
      topLevel: { exclude: ["use-sync-external-store"] },
      expected: false,
    },
    {
      name: "client package exclusion",
      client: { exclude: ["use-sync-external-store"] },
      expected: false,
    },
    {
      name: "subpath exclusion",
      client: { exclude: ["use-sync-external-store/shim"] },
      expected: false,
      selectorExpected: true,
    },
  ])("respects optional client optimizer settings: $name", async (options) => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugin = vinext().find((p: any) => p.name === "vinext:config") as any;
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-store-optdeps-"));
    await fsp.mkdir(path.join(root, "app"));
    await fsp.writeFile(path.join(root, "app/page.tsx"), "export default () => null;");
    try {
      const nestedInclude = "example-lib > use-sync-external-store/shim";
      const config = await plugin.config(
        {
          root,
          build: {},
          optimizeDeps: { ...options.topLevel, include: [nestedInclude] },
          environments: { client: { optimizeDeps: options.client } },
        },
        { command: options.command ?? "serve" },
      );
      const clientConfig = mergeConfig(
        { optimizeDeps: options.topLevel },
        mergeConfig(config.environments.client, { optimizeDeps: options.client }),
      );
      await plugin.configResolved({
        cacheDir: path.join(root, ".vite"),
        command: options.command ?? "serve",
        configFile: false,
        environments: { client: clientConfig },
        logger: createLogger("silent"),
        plugins: [],
      });
      const includes = clientConfig.optimizeDeps.include as string[];
      expect(includes).toContain(nestedInclude);
      expect(includes.includes("use-sync-external-store/shim")).toBe(options.expected);
      expect(includes.includes("use-sync-external-store/shim/index.js")).toBe(options.expected);
      expect(includes.includes("use-sync-external-store/with-selector")).toBe(
        options.selectorExpected ?? options.expected,
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

// ─── process.env.NODE_ENV define ─────────────────────────────────────────────

describe("process.env.NODE_ENV define", () => {
  // Ported from Next.js: test/production/pages-dir/production/test/process-env.ts
  // https://github.com/vercel/next.js/blob/canary/test/production/pages-dir/production/test/process-env.ts
  // Helper: create a temp Pages Router project and return the vinext:config plugin
  async function setupTmpProject() {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();
    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-node-env-test-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");

    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    return { mainPlugin: mainPlugin as any, plugins, tmpDir, fsp };
  }

  it("is injected as production for build", async () => {
    const { mainPlugin, tmpDir, fsp } = await setupTmpProject();
    try {
      const mockConfig = { root: tmpDir, build: {}, plugins: [] };
      const result = await mainPlugin.config(mockConfig, {
        command: "build",
        mode: "production",
      });

      expect(result.define?.["process.env.NODE_ENV"]).toBe(JSON.stringify("production"));
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("keeps NODE_ENV production for builds using test mode", async () => {
    const { mainPlugin, tmpDir, fsp } = await setupTmpProject();
    try {
      const mockConfig = { root: tmpDir, build: {}, plugins: [] };
      const result = await mainPlugin.config(mockConfig, {
        command: "build",
        mode: "test",
      });

      expect(result.define?.["process.env.NODE_ENV"]).toBe(JSON.stringify("production"));
      expect(process.env.NODE_ENV).toBe("production");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("is injected as production for build without explicit mode", async () => {
    // Other tests in this file pass { command: "build" } with no mode.
    // The mode defaults to "development" via env?.mode ?? "development",
    // but command is "build" so resolvedNodeEnv should still be "production".
    const { mainPlugin, tmpDir, fsp } = await setupTmpProject();
    try {
      const mockConfig = { root: tmpDir, build: {}, plugins: [] };
      const result = await mainPlugin.config(mockConfig, { command: "build" });

      expect(result.define?.["process.env.NODE_ENV"]).toBe(JSON.stringify("production"));
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("is injected as development for serve", async () => {
    const { mainPlugin, tmpDir, fsp } = await setupTmpProject();
    try {
      const mockConfig = { root: tmpDir, build: {}, plugins: [] };
      const result = await mainPlugin.config(mockConfig, {
        command: "serve",
        mode: "development",
      });

      expect(result.define?.["process.env.NODE_ENV"]).toBe(JSON.stringify("development"));
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("is injected as production for preview", async () => {
    const { mainPlugin, tmpDir, fsp } = await setupTmpProject();
    try {
      const mockConfig = { root: tmpDir, build: {}, plugins: [] };
      const result = await mainPlugin.config(mockConfig, {
        command: "serve",
        mode: "production",
        isPreview: true,
      });

      expect(result.define?.["process.env.NODE_ENV"]).toBe(JSON.stringify("production"));
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("respects user-defined process.env.NODE_ENV in config.define", async () => {
    const { mainPlugin, tmpDir, fsp } = await setupTmpProject();
    try {
      const mockConfig = {
        root: tmpDir,
        build: {},
        plugins: [],
        define: { "process.env.NODE_ENV": JSON.stringify("staging") },
      };
      const result = await mainPlugin.config(mockConfig, {
        command: "build",
        mode: "production",
      });

      // Should NOT override the user's explicit define
      expect(result.define?.["process.env.NODE_ENV"]).toBeUndefined();
      expect(
        result.optimizeDeps?.rolldownOptions?.transform?.define?.["process.env.NODE_ENV"],
      ).toBe(JSON.stringify("staging"));
      expect(
        result.environments?.ssr?.optimizeDeps?.rolldownOptions?.transform?.define?.[
          "process.env.NODE_ENV"
        ],
      ).toBe(JSON.stringify("staging"));
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);
});

// ─── Treeshake config applied to Vite builds ──────────────────────────────────

// Ported from Next.js: test/unit/next-babel-loader-prod.test.ts
// https://github.com/vercel/next.js/blob/v16.2.6/test/unit/next-babel-loader-prod.test.ts
describe("process.browser define", () => {
  it("uses the consumer type across client, RSC, SSR, and Worker environments", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugin = vinext().find((candidate: any) => candidate.name === "vinext:typeof-window") as
      | { configEnvironment: (name: string, environment: { consumer: string }) => any }
      | undefined;
    expect(plugin).toBeDefined();

    for (const [name, consumer, expected] of [
      ["client", "client", "true"],
      ["rsc", "server", "false"],
      ["ssr", "server", "false"],
      ["worker", "server", "false"],
    ] as const) {
      const result = plugin!.configEnvironment(name, { consumer });
      expect(result.define["process.browser"], name).toBe(expected);
      expect(
        result.optimizeDeps.rolldownOptions.transform.define["process.browser"],
        `${name} optimizer`,
      ).toBe(expected);
    }
  });

  it("survives Vite's environment config merge with optimizer defaults", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-process-browser-env-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");
    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "layout.tsx"),
      `export default function Layout({ children }) { return <html><body>{children}</body></html> }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `export default function Page() { return <p>home</p> }`,
    );

    try {
      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
      });
      for (const [name, expected] of [
        ["client", "true"],
        ["rsc", "false"],
        ["ssr", "false"],
      ] as const) {
        const config = builder.environments[name].config;
        expect(config.define?.["process.browser"], name).toBe(expected);
        expect(
          config.optimizeDeps.rolldownOptions?.transform?.define?.["process.browser"],
          `${name} optimizer`,
        ).toBe(expected);
        // The consumer define must merge with, not replace, the shared
        // optimizer policy assembled by vinext:config.
        expect(
          config.optimizeDeps.rolldownOptions?.transform?.define?.["process.env.NODE_ENV"],
          `${name} NODE_ENV optimizer`,
        ).toBeDefined();
        expect(
          config.optimizeDeps.rolldownOptions?.moduleTypes?.[".js"],
          `${name} JSX optimizer`,
        ).toBe("jsx");
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 30_000);

  // Ported from Next.js: test/production/pages-dir/production/test/process-env.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/production/pages-dir/production/test/process-env.ts
  it("prunes the opposite branch from production RSC, SSR, and client bundles", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-process-browser-build-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    const nodeModules = path.join(tmpDir, "node_modules");
    await fsp.mkdir(nodeModules);
    for (const entry of await fsp.readdir(rootNodeModules)) {
      if (
        entry === ".vite" ||
        entry === ".cache" ||
        entry === "process-browser-probe" ||
        entry === "browser-only-probe" ||
        entry === "universal-effect-probe"
      ) {
        continue;
      }
      await fsp.symlink(
        path.join(rootNodeModules, entry),
        path.join(nodeModules, entry),
        "junction",
      );
    }
    const dependency = path.join(nodeModules, "process-browser-probe");
    await fsp.mkdir(dependency, { recursive: true });
    await fsp.writeFile(
      path.join(dependency, "package.json"),
      JSON.stringify({ name: "process-browser-probe", version: "1.0.0", type: "module" }),
    );
    await fsp.writeFile(
      path.join(dependency, "index.js"),
      `export const dependencyBranch = process.browser ? "__DEP_BROWSER__" : "__DEP_SERVER__";`,
    );
    const browserOnlyDependency = path.join(nodeModules, "browser-only-probe");
    await fsp.mkdir(browserOnlyDependency);
    await fsp.writeFile(
      path.join(browserOnlyDependency, "package.json"),
      JSON.stringify({
        name: "browser-only-probe",
        version: "1.0.0",
        type: "module",
        exports: { ".": { browser: "./browser.js", default: null } },
      }),
    );
    await fsp.writeFile(
      path.join(browserOnlyDependency, "browser.js"),
      `export const browserOnly = "__BROWSER_ONLY_MODULE__";`,
    );
    const universalEffectDependency = path.join(nodeModules, "universal-effect-probe");
    await fsp.mkdir(universalEffectDependency);
    await fsp.writeFile(
      path.join(universalEffectDependency, "package.json"),
      JSON.stringify({
        name: "universal-effect-probe",
        version: "1.0.0",
        type: "module",
        exports: "./index.js",
      }),
    );
    await fsp.writeFile(
      path.join(universalEffectDependency, "index.js"),
      `globalThis.__UNIVERSAL_EFFECT_MODULE__ = true;
export const effect = true;`,
    );
    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "layout.tsx"),
      `export default function Layout({ children }) { return <html><body>{children}</body></html> }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "app", "client.tsx"),
      `"use client";
import { dependencyBranch } from "process-browser-probe";
if (process.browser) void import("browser-only-probe");
export function ClientProbe() {
  return <p>{process.browser ? "__CLIENT_BROWSER__" : "__CLIENT_SERVER__"}:{dependencyBranch}</p>;
}`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `import { ClientProbe } from "./client";
if (Date.now() > 0 && process?.browser) void import("browser-only-probe");
if (process["browser"]) void import("browser-only-probe");
if (process.brow\\u0073er) void import("browser-only-probe");
if (process["brow\\u0073er"]) void import("browser-only-probe");
if (proce\\u0073s.browser) void import("browser-only-probe");
if (process /* comment */ . browser) void import("browser-only-probe");
import("universal-effect-probe") && process.browser && import("browser-only-probe");
if (Date.now() > 0 || !process.browser) {
  if (process.browser) void import("browser-only-probe");
}
export default function Page() {
  return <main>{process.browser ? "__RSC_BROWSER__" : "__RSC_SERVER__"}<ClientProbe /></main>;
}`,
    );

    const readJs = async (directory: string, excludedPrefix?: string): Promise<string> => {
      const chunks: string[] = [];
      for (const entry of await fsp.readdir(directory, { recursive: true })) {
        const relative = entry.toString().replaceAll("\\", "/");
        if (excludedPrefix && relative.startsWith(excludedPrefix)) continue;
        if (!/\.m?js$/.test(relative)) continue;
        chunks.push(await fsp.readFile(path.join(directory, relative), "utf8"));
      }
      return chunks.join("\n");
    };

    try {
      const builder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
      });
      await builder.buildApp();

      const client = await readJs(path.join(tmpDir, "dist", "client"));
      const rsc = await readJs(path.join(tmpDir, "dist", "server"), "ssr/");
      const ssr = await readJs(path.join(tmpDir, "dist", "server", "ssr"));
      expect(client).toContain("__CLIENT_BROWSER__");
      expect(client).toContain("__DEP_BROWSER__");
      expect(client).toContain("__BROWSER_ONLY_MODULE__");
      expect(client).not.toContain("__CLIENT_SERVER__");
      expect(client).not.toContain("__DEP_SERVER__");
      expect(rsc).toContain("__RSC_SERVER__");
      expect(rsc).not.toContain("__RSC_BROWSER__");
      expect(rsc).not.toContain("__BROWSER_ONLY_MODULE__");
      expect(rsc).toContain("__UNIVERSAL_EFFECT_MODULE__");
      expect(ssr).toContain("__CLIENT_SERVER__");
      expect(ssr).toContain("__DEP_SERVER__");
      expect(ssr).not.toContain("__CLIENT_BROWSER__");
      expect(ssr).not.toContain("__DEP_BROWSER__");
      expect(ssr).not.toContain("__BROWSER_ONLY_MODULE__");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 60_000);
});

// ─── Remaining treeshake config integration ─────────────────────────────

describe("treeshake config integration", () => {
  it("plugin config hook applies treeshake to non-SSR builds", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();

    // Find the main vinext plugin (has a config hook)
    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    // Simulate a client build config (no build.ssr)
    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-ts-test-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");

    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      const mockConfig = {
        root: tmpDir,
        build: {},
        plugins: [],
      };
      const result = await (mainPlugin as any).config(mockConfig, {
        command: "build",
      });

      // treeshake should be set on bundler options for non-SSR builds
      expect(getBuildBundlerOptions(result).treeshake).toEqual({
        moduleSideEffects: "no-external",
      });
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("plugin config hook does NOT apply treeshake to SSR builds", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();

    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-ts-test-ssr-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");

    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      const mockConfig = {
        root: tmpDir,
        build: { ssr: "virtual:vinext-server-entry" },
        plugins: [],
      };
      const result = await (mainPlugin as any).config(mockConfig, {
        command: "build",
      });

      // treeshake should NOT be set for SSR builds
      expect(getBuildBundlerOptions(result).treeshake).toBeUndefined();
      expect(result.ssr.external).toContain("typescript");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it.each([
    ["top-level build", (output: object) => ({ build: { rolldownOptions: { output } } })],
    [
      "client environment",
      (output: object) => ({
        environments: { client: { build: { rolldownOptions: { output } } } },
      }),
    ],
  ])(
    "honors user client file names from the %s config",
    async (_label, toUserConfig) => {
      const vinext = (await import("../packages/vinext/src/index.js")).default;
      const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-client-file-names-"));
      const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
      await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");
      await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
      await fsp.writeFile(
        path.join(tmpDir, "app", "layout.tsx"),
        `export default function Layout({ children }) { return <html><body>{children}</body></html> }`,
      );
      await fsp.writeFile(
        path.join(tmpDir, "app", "page.tsx"),
        `export default function Page() { return <p>home</p> }`,
      );

      try {
        const defaultBuilder = await createBuilder({
          root: tmpDir,
          configFile: false,
          plugins: [vinext({ appDir: tmpDir })],
          logLevel: "silent",
        });
        const defaultOutput = defaultBuilder.environments.client.config.build.rolldownOptions
          .output as Record<string, unknown>;
        expect(defaultOutput.entryFileNames).toBe("_next/static/chunks/[hash].js");
        expect(defaultOutput.chunkFileNames).toBe("_next/static/chunks/[hash].js");
        expect(defaultOutput.assetFileNames).toEqual(expect.any(Function));

        const builder = await createBuilder({
          root: tmpDir,
          configFile: false,
          plugins: [vinext({ appDir: tmpDir })],
          logLevel: "silent",
          ...toUserConfig({
            entryFileNames: "_next/static/chunks/[name]-[hash].js",
            chunkFileNames: "_next/static/chunks/[name]-[hash].js",
          }),
        });
        const output = builder.environments.client.config.build.rolldownOptions.output as Record<
          string,
          unknown
        >;
        expect(output.entryFileNames).toBe("_next/static/chunks/[name]-[hash].js");
        expect(output.chunkFileNames).toBe("_next/static/chunks/[name]-[hash].js");
        // Unset names keep vinext's defaults, and chunk grouping is preserved.
        expect(output.assetFileNames).toEqual(expect.any(Function));
        expect(output.codeSplitting).toMatchObject({ minSize: 10_000 });

        // Server environments emit asset URLs too, so they must follow the
        // user's asset names even when those are set only on the client.
        const assetBuilder = await createBuilder({
          root: tmpDir,
          configFile: false,
          plugins: [vinext({ appDir: tmpDir })],
          logLevel: "silent",
          ...toUserConfig({ assetFileNames: "_next/static/media/[hash][extname]" }),
        });
        for (const name of ["client", "rsc", "ssr"]) {
          const envOutput = assetBuilder.environments[name].config.build.rolldownOptions
            .output as Record<string, unknown>;
          expect(envOutput.assetFileNames).toBe("_next/static/media/[hash][extname]");
        }

        // A client-environment override also replaces an inherited top-level
        // name, while an explicit server-environment name is kept.
        const layeredBuilder = await createBuilder({
          root: tmpDir,
          configFile: false,
          plugins: [vinext({ appDir: tmpDir })],
          logLevel: "silent",
          build: {
            rolldownOptions: {
              output: { assetFileNames: "_next/static/media/top-[hash][extname]" },
            },
          },
          environments: {
            client: {
              build: {
                rolldownOptions: {
                  output: { assetFileNames: "_next/static/media/client-[hash][extname]" },
                },
              },
            },
            ssr: {
              build: {
                rolldownOptions: {
                  output: { assetFileNames: "_next/static/media/top-[hash][extname]" },
                },
              },
            },
          },
        });
        const layeredAssetFileNames = (name: string) =>
          (
            layeredBuilder.environments[name].config.build.rolldownOptions.output as Record<
              string,
              unknown
            >
          ).assetFileNames;
        expect(layeredAssetFileNames("client")).toBe("_next/static/media/client-[hash][extname]");
        expect(layeredAssetFileNames("rsc")).toBe("_next/static/media/client-[hash][extname]");
        // Kept even though it equals the inherited top-level name.
        expect(layeredAssetFileNames("ssr")).toBe("_next/static/media/top-[hash][extname]");
      } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    },
    30_000,
  );

  it("warns when user client file names are outside the assets directory, unhashed or not .js", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();
    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    const clientAssetsDefaultsPlugin = plugins.find(
      (p: any) =>
        p.name === "vinext:css-url-assets-defaults" && typeof p.configEnvironment === "function",
    );
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-client-file-names-warn-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");
    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await (mainPlugin as any).config(
        { root: tmpDir, build: {}, plugins: [] },
        { command: "build" },
      );
      const result = (clientAssetsDefaultsPlugin as any).configEnvironment(
        "client",
        {
          build: {
            rolldownOptions: {
              output: {
                chunkFileNames: "[hash].js",
                entryFileNames: () => "entry.js",
                assetFileNames: "_next/static/media/[name]",
              },
            },
          },
        },
        { command: "build" },
      );

      // Every name is user-provided, so vinext adds no output defaults.
      expect(result.build.rolldownOptions).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0]?.[0]);
      expect(message).toContain('chunkFileNames: "[hash].js" (outside "_next/static/")');
      expect(message).toContain(
        'assetFileNames: "_next/static/media/[name]" (no [hash], not ending in [extname], basename not starting with "[name]." or "[name]-")',
      );
      expect(message).not.toContain("entryFileNames");

      warn.mockClear();
      (clientAssetsDefaultsPlugin as any).configEnvironment(
        "client",
        {
          build: {
            rolldownOptions: {
              output: {
                entryFileNames: "_next/static/chunks/[hash].mjs",
                chunkFileNames: "_next/static/chunks/[name]-[hash].js",
                assetFileNames: "_next/static/media/[name]-[hash].[ext]",
              },
            },
          },
        },
        { command: "build" },
      );
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        'entryFileNames: "_next/static/chunks/[hash].mjs" (not ".js")',
      );
      expect(String(warn.mock.calls[0]?.[0])).not.toContain("chunkFileNames");
      expect(String(warn.mock.calls[0]?.[0])).not.toContain("assetFileNames");

      for (const assetFileNames of [
        "_next/static/media/[hash][extname]",
        "_next/static/media/[name]_[hash][extname]",
        "_next/static/media/[hash]-[name][extname]",
      ]) {
        warn.mockClear();
        (clientAssetsDefaultsPlugin as any).configEnvironment(
          "client",
          { build: { rolldownOptions: { output: { assetFileNames } } } },
          { command: "build" },
        );
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain(
          `assetFileNames: ${JSON.stringify(assetFileNames)} (basename not starting with "[name]." or "[name]-")`,
        );
      }

      // Plain Pages SSR keeps the server naming it used to inherit from the
      // top-level client output, as defaults that yield to user config.
      expect(
        (clientAssetsDefaultsPlugin as any).configEnvironment("ssr", {}, { command: "build" }),
      ).toEqual({
        build: {
          rolldownOptions: {
            output: {
              assetFileNames: expect.any(Function),
              chunkFileNames: "_next/static/chunks/[name]-[hash].js",
            },
          },
        },
      });
      expect(
        (clientAssetsDefaultsPlugin as any).configEnvironment(
          "ssr",
          { build: { rolldownOptions: { output: { chunkFileNames: "server/[name].js" } } } },
          { command: "build" },
        ).build.rolldownOptions.output,
      ).toEqual({ assetFileNames: expect.any(Function) });
    } finally {
      warn.mockRestore();
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("multi-env build scopes treeshake to client environment only", async () => {
    // In App Router builds (multi-env), treeshake must NOT be set globally
    // (which would leak into RSC/SSR) — it should only appear on the client
    // environment's bundler options.
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();

    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    const clientAssetsDefaultsPlugin = plugins.find(
      (p: any) =>
        p.name === "vinext:css-url-assets-defaults" && typeof p.configEnvironment === "function",
    );
    expect(mainPlugin).toBeDefined();
    expect(clientAssetsDefaultsPlugin).toBeDefined();

    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-ts-test-multienv-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");

    // Create an app/ directory to trigger multi-env mode (hasAppDir = true)
    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "layout.tsx"),
      `export default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      const mockConfig = {
        root: tmpDir,
        build: {},
        plugins: [],
      };
      const result = await (mainPlugin as any).config(mockConfig, {
        command: "build",
      });

      // Global bundler options should NOT have treeshake (would leak into RSC/SSR)
      expect(getBuildBundlerOptions(result).treeshake).toBeUndefined();
      expect(result.build.assetsInlineLimit).toBeUndefined();

      // Client environment should have treeshake
      expect(getEnvBuildBundlerOptions(result.environments.client).treeshake).toEqual({
        moduleSideEffects: "no-external",
      });
      expect(result.environments.client.build.assetsInlineLimit).toBe(0);

      // RSC and SSR environments should NOT have treeshake
      expect(getEnvBuildBundlerOptions(result.environments.rsc)?.treeshake).toBeUndefined();
      expect(getEnvBuildBundlerOptions(result.environments.ssr)?.treeshake).toBeUndefined();
      expect(result.environments.rsc.build.assetsInlineLimit).toBeUndefined();
      expect(result.environments.ssr.build.assetsInlineLimit).toBeUndefined();

      expect(
        (clientAssetsDefaultsPlugin as any).configEnvironment("client", {}, { command: "build" }),
      ).toEqual({
        build: {
          assetsInlineLimit: 0,
          rolldownOptions: {
            output: {
              entryFileNames: "_next/static/chunks/[hash].js",
              chunkFileNames: "_next/static/chunks/[hash].js",
              assetFileNames: expect.any(Function),
            },
          },
        },
      });
      expect(
        (clientAssetsDefaultsPlugin as any).configEnvironment("ssr", {}, { command: "build" }),
      ).toEqual({
        build: {
          rolldownOptions: {
            output: {
              assetFileNames: expect.any(Function),
            },
          },
        },
      });
      const customAssetFileNames = "custom/[name][extname]";
      expect(
        (clientAssetsDefaultsPlugin as any).configEnvironment(
          "ssr",
          {
            build: {
              rolldownOptions: { output: { assetFileNames: customAssetFileNames } },
            },
          },
          { command: "build" },
        ),
      ).toBeNull();
      expect(
        (clientAssetsDefaultsPlugin as any).configEnvironment(
          "ssr",
          {
            build: {
              rolldownOptions: {
                output: [{ entryFileNames: "first.js" }, { chunkFileNames: "second.js" }],
              },
            },
          },
          { command: "build" },
        ),
      ).toBeNull();
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("resolves CSS URL asset inline defaults through Vite's builder lifecycle", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-css-assets-env-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");

    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "layout.tsx"),
      `export default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );

    try {
      const defaultBuilder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
      });

      expect(defaultBuilder.environments.client.config.build.assetsInlineLimit).toBe(0);
      expect(defaultBuilder.environments.rsc.config.build.assetsInlineLimit).not.toBe(0);
      expect(defaultBuilder.environments.ssr.config.build.assetsInlineLimit).not.toBe(0);

      const userAssetsInlineLimit = 1234;
      const userBuilder = await createBuilder({
        root: tmpDir,
        configFile: false,
        plugins: [vinext({ appDir: tmpDir })],
        logLevel: "silent",
        build: {
          assetsInlineLimit: userAssetsInlineLimit,
        },
      });

      expect(userBuilder.environments.client.config.build.assetsInlineLimit).toBe(
        userAssetsInlineLimit,
      );
      expect(userBuilder.environments.rsc.config.build.assetsInlineLimit).toBe(
        userAssetsInlineLimit,
      );
      expect(userBuilder.environments.ssr.config.build.assetsInlineLimit).toBe(
        userAssetsInlineLimit,
      );
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 30_000);

  it("client output config includes minimum chunk sizing", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();

    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-ts-test-mcs-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");

    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      const mockConfig = {
        root: tmpDir,
        build: {},
        plugins: [],
      };
      const result = await (mainPlugin as any).config(mockConfig, {
        command: "build",
      });

      // For standalone client builds (non-SSR, non-multi-env),
      // output config should include the min chunk size setting.
      const output = getBuildBundlerOptions(result).output;
      expect(output).toBeDefined();
      // File names are client-environment defaults that yield to user config.
      expect(output.entryFileNames).toBeUndefined();
      expect(output.chunkFileNames).toBeUndefined();
      if (output.codeSplitting) {
        expect(output.codeSplitting.minSize).toBe(10_000);
      } else {
        expect(output.experimentalMinChunkSize).toBe(10_000);
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("App Router client env gets manifest: true for dynamic preload metadata", async () => {
    // App Router production rendering uses Vite's client manifest to map
    // next/dynamic module IDs to the chunk files that need rendered preload
    // hints. Cloudflare builds also read it during closeBundle to inject those
    // globals into the Worker entry.
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();

    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-ts-test-cf-manifest-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");

    // Create an app/ directory to trigger App Router multi-env mode
    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "layout.tsx"),
      `export default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      // Simulate having the Cloudflare plugin in the plugin list.
      // The vinext config hook detects it by checking plugin names.
      const fakeCloudflarePlugin = { name: "vite-plugin-cloudflare" };
      const mockConfig = {
        root: tmpDir,
        build: {},
        plugins: [fakeCloudflarePlugin],
      };
      const result = await (mainPlugin as any).config(mockConfig, {
        command: "build",
      });

      // Client environment should have manifest: true for lazy chunk detection
      // and rendered next/dynamic preload metadata.
      expect(result.environments).toBeDefined();
      expect(result.environments.client).toBeDefined();
      expect(result.environments.client.build.manifest).toBe(true);

      // Node production App Router needs the same manifest at startProdServer()
      // time, so this is no longer Cloudflare-only.
      const resultNoCf = await (mainPlugin as any).config(
        {
          root: tmpDir,
          build: {},
          plugins: [],
        },
        { command: "build" },
      );

      expect(resultNoCf.environments.client.build.manifest).toBe(true);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);

  it("App Router client env also emits the Pages client entry when pages/ exists", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugins = vinext();

    const mainPlugin = plugins.find(
      (p: any) => p.name === "vinext:config" && typeof p.config === "function",
    );
    expect(mainPlugin).toBeDefined();

    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-ts-test-hybrid-entry-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");

    await fsp.mkdir(path.join(tmpDir, "app"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "app", "layout.tsx"),
      `export default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }`,
    );
    await fsp.writeFile(
      path.join(tmpDir, "app", "page.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );
    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "legacy.tsx"),
      `export default function Legacy() { return <h1>Legacy</h1>; }`,
    );
    await fsp.writeFile(path.join(tmpDir, "next.config.mjs"), `export default {};`);

    try {
      const result = await (mainPlugin as any).config(
        {
          root: tmpDir,
          build: {},
          plugins: [],
        },
        { command: "build" },
      );

      expect(result.environments.client.build.manifest).toBe(true);
      expect(result.environments.client.build.ssrManifest).toBe(true);
      expect(getEnvBuildBundlerOptions(result.environments.client).input).toEqual({
        index: "virtual:vinext-app-browser-entry",
        "vinext-client-entry": "virtual:vinext-client-entry",
      });
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);
});

// ─── computeLazyChunks ────────────────────────────────────────────────────────

describe("computeLazyChunks", () => {
  it("returns empty array for manifest with only entry chunks", () => {
    const manifest = {
      "src/main.ts": {
        file: "assets/main-abc123.js",
        isEntry: true,
        imports: [],
      },
    };
    expect(computeLazyChunks(manifest)).toEqual([]);
  });

  it("excludes statically imported chunks from lazy set", () => {
    const manifest = {
      "src/main.ts": {
        file: "assets/main-abc123.js",
        isEntry: true,
        imports: ["src/utils.ts"],
      },
      "src/utils.ts": {
        file: "assets/utils-def456.js",
      },
    };
    expect(computeLazyChunks(manifest)).toEqual([]);
  });

  it("identifies dynamically-imported-only chunks as lazy", () => {
    const manifest = {
      "src/main.ts": {
        file: "assets/main-abc123.js",
        isEntry: true,
        imports: ["src/framework.ts"],
        dynamicImports: ["src/mermaid.ts"],
      },
      "src/framework.ts": {
        file: "assets/framework-abc.js",
      },
      "src/mermaid.ts": {
        file: "assets/mermaid-NOHMQCX5.js",
        isDynamicEntry: true,
      },
    };
    const lazy = computeLazyChunks(manifest);
    expect(lazy).toContain("assets/mermaid-NOHMQCX5.js");
    expect(lazy).not.toContain("assets/main-abc123.js");
    expect(lazy).not.toContain("assets/framework-abc.js");
  });

  it("handles transitive static imports from entry", () => {
    // entry -> A -> B (all static) — none should be lazy
    const manifest = {
      "src/main.ts": {
        file: "assets/main.js",
        isEntry: true,
        imports: ["src/a.ts"],
      },
      "src/a.ts": {
        file: "assets/a.js",
        imports: ["src/b.ts"],
      },
      "src/b.ts": {
        file: "assets/b.js",
      },
    };
    expect(computeLazyChunks(manifest)).toEqual([]);
  });

  it("handles transitive dynamic imports as lazy", () => {
    // entry -> A (static) -> B (dynamic) -> C (static from B)
    // B and C should be lazy (B is only reachable via dynamic import)
    // But C is statically imported by B, which is a dynamic entry
    // Since B is not an entry, C is only reachable through B which is lazy
    const manifest = {
      "src/main.ts": {
        file: "assets/main.js",
        isEntry: true,
        imports: ["src/a.ts"],
      },
      "src/a.ts": {
        file: "assets/a.js",
        dynamicImports: ["src/b.ts"],
      },
      "src/b.ts": {
        file: "assets/b.js",
        isDynamicEntry: true,
        imports: ["src/c.ts"],
      },
      "src/c.ts": {
        file: "assets/c.js",
      },
    };
    const lazy = computeLazyChunks(manifest);
    expect(lazy).toContain("assets/b.js");
    expect(lazy).toContain("assets/c.js");
    expect(lazy).not.toContain("assets/main.js");
    expect(lazy).not.toContain("assets/a.js");
  });

  it("does not mark CSS files as lazy", () => {
    const manifest = {
      "src/main.ts": {
        file: "assets/main.js",
        isEntry: true,
        dynamicImports: ["src/lazy.ts"],
      },
      "src/lazy.ts": {
        file: "assets/lazy.js",
        isDynamicEntry: true,
        css: ["assets/lazy-styles.css"],
      },
    };
    const lazy = computeLazyChunks(manifest);
    expect(lazy).toContain("assets/lazy.js");
    // CSS files are never in the lazy list (only .js files)
    expect(lazy).not.toContain("assets/lazy-styles.css");
  });

  it("handles chunk shared between static and dynamic paths as eager", () => {
    // If a chunk is statically imported by one module AND dynamically by another,
    // it should NOT be lazy (it's reachable statically)
    const manifest = {
      "src/main.ts": {
        file: "assets/main.js",
        isEntry: true,
        imports: ["src/shared.ts"],
        dynamicImports: ["src/lazy.ts"],
      },
      "src/shared.ts": {
        file: "assets/shared.js",
      },
      "src/lazy.ts": {
        file: "assets/lazy.js",
        isDynamicEntry: true,
        imports: ["src/shared.ts"],
      },
    };
    const lazy = computeLazyChunks(manifest);
    expect(lazy).toContain("assets/lazy.js");
    expect(lazy).not.toContain("assets/shared.js");
    expect(lazy).not.toContain("assets/main.js");
  });

  it("treats Pages Router page and _app chunks as eager, keeping their dynamic imports lazy", () => {
    const manifest = {
      "virtual:vinext-client-entry": {
        file: "assets/entry.js",
        src: "virtual:vinext-client-entry",
        isEntry: true,
        dynamicImports: ["pages/index.tsx", "pages/_app.tsx"],
      },
      "pages/index.tsx": {
        file: "assets/index.js",
        isDynamicEntry: true,
        imports: ["_shared.js"],
        dynamicImports: ["components/heavy.tsx"],
      },
      "pages/_app.tsx": {
        file: "assets/app.js",
        isDynamicEntry: true,
      },
      "_shared.js": {
        file: "assets/shared.js",
      },
      "components/heavy.tsx": {
        file: "assets/heavy.js",
        isDynamicEntry: true,
      },
      "virtual:vinext-app-browser-entry": {
        file: "assets/app-browser-entry.js",
        isEntry: true,
        dynamicImports: ["components/client-reference.tsx"],
      },
      "components/client-reference.tsx": {
        file: "assets/client-reference.js",
        isDynamicEntry: true,
      },
    };
    expect(computeLazyChunks(manifest).sort()).toEqual([
      "assets/client-reference.js",
      "assets/heavy.js",
    ]);
  });

  it("returns empty array for empty manifest", () => {
    expect(computeLazyChunks({})).toEqual([]);
  });

  it("handles circular static imports without infinite loop", () => {
    const manifest = {
      "src/entry.ts": {
        file: "assets/entry.js",
        isEntry: true,
        imports: ["src/a.ts"],
      },
      "src/a.ts": {
        file: "assets/a.js",
        imports: ["src/b.ts"],
      },
      "src/b.ts": {
        file: "assets/b.js",
        imports: ["src/a.ts"], // circular: b -> a -> b -> ...
      },
    };
    const lazy = computeLazyChunks(manifest);
    expect(lazy).toEqual([]);
    // All three are statically reachable from entry
  });

  it("handles multiple entry points", () => {
    const manifest = {
      "src/main.ts": {
        file: "assets/main.js",
        isEntry: true,
        imports: ["src/a.ts"],
      },
      "src/other-entry.ts": {
        file: "assets/other.js",
        isEntry: true,
        imports: ["src/b.ts"],
      },
      "src/a.ts": {
        file: "assets/a.js",
      },
      "src/b.ts": {
        file: "assets/b.js",
        dynamicImports: ["src/lazy.ts"],
      },
      "src/lazy.ts": {
        file: "assets/lazy.js",
        isDynamicEntry: true,
      },
    };
    const lazy = computeLazyChunks(manifest);
    expect(lazy).toContain("assets/lazy.js");
    expect(lazy).not.toContain("assets/main.js");
    expect(lazy).not.toContain("assets/other.js");
    expect(lazy).not.toContain("assets/a.js");
    expect(lazy).not.toContain("assets/b.js");
  });

  it("handles manifest with no entry chunks (all chunks marked lazy)", () => {
    // If no chunks have isEntry, the BFS starts with an empty queue
    // and all JS files should be classified as lazy
    const manifest = {
      "src/orphan.ts": {
        file: "assets/orphan.js",
        imports: [],
      },
      "src/other.ts": {
        file: "assets/other.js",
      },
    };
    const lazy = computeLazyChunks(manifest);
    expect(lazy).toContain("assets/orphan.js");
    expect(lazy).toContain("assets/other.js");
  });

  it("handles realistic mermaid-like scenario", () => {
    // Simulates: client entry -> page (dynamic) -> streamdown (static from page)
    //            streamdown -> mermaid (dynamic via React.lazy)
    // The page is a route loader of the Pages client entry, so it and its
    // static imports are eager, but mermaid is dynamic from streamdown — mermaid
    // should be lazy
    const manifest = {
      "virtual:vinext-client-entry": {
        file: "assets/vinext-client-entry-abc.js",
        isEntry: true,
        imports: ["node_modules/react/index.js", "node_modules/react-dom/client.js"],
        dynamicImports: ["src/pages/index.tsx", "src/pages/about.tsx"],
      },
      "node_modules/react/index.js": {
        file: "assets/framework-xyz.js",
      },
      "node_modules/react-dom/client.js": {
        file: "assets/framework-xyz.js", // same chunk (manualChunks)
      },
      "src/pages/index.tsx": {
        file: "assets/index-page.js",
        isDynamicEntry: true,
        imports: ["node_modules/streamdown/index.js"],
        dynamicImports: [],
      },
      "src/pages/about.tsx": {
        file: "assets/about-page.js",
        isDynamicEntry: true,
      },
      "node_modules/streamdown/index.js": {
        file: "assets/streamdown-chunk.js",
        dynamicImports: ["node_modules/mermaid/dist/mermaid.js"],
      },
      "node_modules/mermaid/dist/mermaid.js": {
        file: "assets/mermaid-NOHMQCX5.js",
        isDynamicEntry: true,
      },
    };
    const lazy = computeLazyChunks(manifest);
    // Mermaid should be lazy — only reachable through dynamic imports
    expect(lazy).toContain("assets/mermaid-NOHMQCX5.js");
    // Page chunks and their static imports load with the page's HTML
    expect(lazy).not.toContain("assets/index-page.js");
    expect(lazy).not.toContain("assets/about-page.js");
    expect(lazy).not.toContain("assets/streamdown-chunk.js");
    // Framework and entry should NOT be lazy
    expect(lazy).not.toContain("assets/vinext-client-entry-abc.js");
    expect(lazy).not.toContain("assets/framework-xyz.js");
  });
});

describe("computeDynamicImportPreloads", () => {
  it("maps each dynamic import to its own JS and static dependency files", () => {
    const manifest = {
      "virtual:vinext-app-browser-entry": {
        file: "_next/static/app-entry.js",
        isEntry: true,
        imports: ["node_modules/react/index.js"],
        dynamicImports: ["app/dynamic/widget.tsx"],
      },
      "node_modules/react/index.js": {
        file: "_next/static/framework.js",
      },
      "app/dynamic/widget.tsx": {
        file: "_next/static/widget.js",
        isDynamicEntry: true,
        imports: ["app/dynamic/widget-helper.ts"],
        css: ["_next/static/widget.css"],
      },
      "app/dynamic/widget-helper.ts": {
        file: "_next/static/widget-helper.js",
      },
      "app/dynamic/unrelated.tsx": {
        file: "_next/static/unrelated.js",
        isDynamicEntry: true,
      },
    };

    expect(computeDynamicImportPreloads(manifest)).toEqual({
      "app/dynamic/widget.tsx": [
        "_next/static/widget-helper.js",
        "_next/static/widget.js",
        "_next/static/widget.css",
      ],
    });
  });

  it("does not pull nested dynamic imports into the parent boundary", () => {
    const manifest = {
      "app/page.tsx": {
        file: "_next/static/page.js",
        isEntry: true,
        dynamicImports: ["app/dynamic/chart.tsx"],
      },
      "app/dynamic/chart.tsx": {
        file: "_next/static/chart.js",
        isDynamicEntry: true,
        dynamicImports: ["app/dynamic/heavy-vendor.ts"],
      },
      "app/dynamic/heavy-vendor.ts": {
        file: "_next/static/heavy-vendor.js",
        isDynamicEntry: true,
      },
    };

    expect(computeDynamicImportPreloads(manifest)).toEqual({
      "app/dynamic/chart.tsx": ["_next/static/chart.js"],
      "app/dynamic/heavy-vendor.ts": ["_next/static/heavy-vendor.js"],
    });
  });
});

// Returns the AST node-type of each argument of the FIRST `dynamic(...)` call in
// `code`. Used to prove the loader is preserved as argument 0 (not collapsed
// into a SequenceExpression) after the options object is injected.
function firstDynamicCallArgTypes(code: string): (string | undefined)[] {
  let call: { arguments?: { type?: string }[] } | undefined;
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const n = node as Record<string, unknown>;
    const callee = n.callee as Record<string, unknown> | undefined;
    if (n.type === "CallExpression" && callee?.type === "Identifier" && callee.name === "dynamic") {
      call ??= n as { arguments?: { type?: string }[] };
    }
    for (const value of Object.values(n)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") visit(value);
    }
  };
  visit(parseAst(code));
  return (call?.arguments ?? []).map((a) => a?.type);
}

describe("next/dynamic preload metadata transform", () => {
  const root = path.resolve("/repo");
  const importer = path.join(root, "app/page.tsx");
  const resolveDynamicImport = async (specifier: string) =>
    specifier === "./dynamic-widget"
      ? path.join(root, "app/dynamic-widget.tsx")
      : specifier === "./named"
        ? path.join(root, "app/named.tsx")
        : specifier === "./ignored"
          ? path.join(root, "app/ignored.tsx")
          : null;

  // Ported from cloudflare/vinext#2935: an Edge route's own module copy keys
  // its preloads by the source module, not the runtime-qualified id.
  it("transforms runtime-qualified modules using their canonical source id", async () => {
    const plugin = createDynamicPreloadMetadataPlugin(() => []);
    const transform = plugin.transform as {
      filter: { id: RegExp };
      handler: Function;
    };
    const qualifiedImporter = `${importer}?__vinext_app_runtime=edge`;
    expect(transform.filter.id.test(qualifiedImporter)).toBe(true);
    expect(transform.filter.id.test(`${importer}?raw`)).toBe(false);
    (plugin.configResolved as Function)({ root });

    const result = await transform.handler.call(
      {
        resolve: async (specifier: string) => {
          const resolved = await resolveDynamicImport(specifier);
          return resolved ? { id: resolved } : null;
        },
      },
      `import dynamic from "next/dynamic"; const Widget = dynamic(() => import("./dynamic-widget"));`,
      qualifiedImporter,
    );
    expect(result?.code).toContain(`modules: ["app/dynamic-widget.tsx"]`);
    expect(result?.code).not.toContain("__vinext_app_runtime");
  });

  it("adds loadableGenerated modules to dynamic loader calls", async () => {
    const result = await _transformNextDynamicPreloadMetadata(
      [
        `import dynamic from "next/dynamic";`,
        `const Widget = dynamic(() => import("./dynamic-widget"), { loading: Loading });`,
      ].join("\n"),
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["app/dynamic-widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );
  });

  // Next.js keys react-loadable modules by `importer -> specifier`, so the
  // server and the browser agree on __NEXT_DATA__.dynamicIds even when they
  // resolve the import to different files (or the server can't resolve it).
  it("keys the call site the same way however the import resolves", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `const Player = dynamic(() => import("player-lib"));`,
    ].join("\n");
    const server = await _transformNextDynamicPreloadMetadata(code, importer, root, async () =>
      path.join(root, "node_modules/player-lib/dist/node.js"),
    );
    const browser = await _transformNextDynamicPreloadMetadata(code, importer, root, async () =>
      path.join(root, "node_modules/player-lib/dist/browser.js"),
    );
    const unresolved = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      async () => null,
    );

    const keys = `loadableKeys: ["app/page.tsx -> player-lib"]`;
    expect(server?.code).toContain(keys);
    expect(browser?.code).toContain(keys);
    expect(unresolved?.code).toContain(`loadableGenerated: { modules: [], ${keys} }`);
  });

  it("preserves existing explicit loadableGenerated metadata and adds the call-site keys", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `const Widget = dynamic(() => import("./dynamic-widget"), { loadableGenerated: { modules: ["custom"] } });`,
    ].join("\n");
    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["custom"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );
  });

  // Next.js's own client output carries `webpack` instead of `modules`; the
  // Pages Router still needs keys to preload the call site before hydrating.
  it("adds modules and keys to precompiled webpack loadableGenerated metadata", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `const Widget = dynamic(() => import("./dynamic-widget"), { loadableGenerated: { webpack: () => [require.resolveWeak("./dynamic-widget")] } });`,
    ].join("\n");
    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { webpack: () => [require.resolveWeak("./dynamic-widget")], modules: ["app/dynamic-widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );
  });

  it("leaves complete existing loadableGenerated metadata alone", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `const Widget = dynamic(() => import("./dynamic-widget"), { loadableGenerated: { modules: ["custom"], loadableKeys: ["custom-key"] } });`,
    ].join("\n");
    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result).toBeNull();
  });

  // From cloudflare/vinext#2360: a project Babel config running next/babel
  // writes react-loadable's server ids (`"file -> " + specifier`) before
  // vinext sees the call. They are replaced, not kept beside vinext's ids.
  it("replaces next/babel server loadableGenerated metadata", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `const Widget = dynamic(() => import("./dynamic-widget"), {`,
      `  loadableGenerated: { modules: ["page.tsx -> " + "./dynamic-widget"] },`,
      `});`,
    ].join("\n");
    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["app/dynamic-widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );
    expect(result?.code).not.toContain(`"page.tsx -> "`);
  });

  it("keeps custom webpack loadableGenerated metadata and adds the missing ids", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `const Widget = dynamic(() => import("./dynamic-widget"), {`,
      `  loadableGenerated: { webpack: () => ["custom-chunk"] },`,
      `});`,
    ].join("\n");
    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { webpack: () => ["custom-chunk"], modules: ["app/dynamic-widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );
  });

  it("keeps custom binary-expression loadableGenerated modules", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `const prefix = "custom:";`,
      `const Widget = dynamic(() => import("./dynamic-widget"), {`,
      `  loadableGenerated: { modules: [prefix + "dynamic-widget"] },`,
      `});`,
    ].join("\n");
    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: [prefix + "dynamic-widget"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );
  });

  it("supports the object loader form", async () => {
    const result = await _transformNextDynamicPreloadMetadata(
      [
        `import dynamic from "next/dynamic";`,
        `const Widget = dynamic({ loader: () => import("./named"), ssr: true });`,
      ].join("\n"),
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["app/named.tsx"], loadableKeys: ["app/page.tsx -> ./named"] }`,
    );
  });

  it("does not transform a function parameter that shadows the next/dynamic import", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `function makeThing(dynamic) {`,
      `  return dynamic(() => import("./dynamic-widget"));`,
      `}`,
    ].join("\n");
    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result).toBeNull();
  });

  it("does not transform an arrow parameter that shadows the next/dynamic import", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `const makeThing = (dynamic) => dynamic(() => import("./dynamic-widget"));`,
    ].join("\n");
    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result).toBeNull();
  });

  it("does not transform a block binding that shadows the next/dynamic import", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `{`,
      `  const dynamic = customFactory;`,
      `  dynamic(() => import("./dynamic-widget"));`,
      `}`,
    ].join("\n");
    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result).toBeNull();
  });

  it("does not transform a switch case binding that shadows the next/dynamic import", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `switch (kind) {`,
      `  case "x":`,
      `    const dynamic = customFactory;`,
      `    dynamic(() => import("./dynamic-widget"));`,
      `}`,
    ].join("\n");
    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result).toBeNull();
  });

  it("does not validate a static block binding that shadows the next/dynamic import", async () => {
    for (const kind of ["const", "var"]) {
      const code = [
        `import dynamic from "next/dynamic";`,
        `class C {`,
        `  static {`,
        `    ${kind} dynamic = customFactory;`,
        `    dynamic(() => import("./dynamic-widget"), options);`,
        `  }`,
        `}`,
      ].join("\n");
      const result = await _transformNextDynamicPreloadMetadata(
        code,
        importer,
        root,
        resolveDynamicImport,
      );

      expect(result).toBeNull();
    }
  });

  it("does not transform inside a named class expression that shadows the next/dynamic import", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `const Component = class dynamic {`,
      `  static Widget = dynamic(() => import("./dynamic-widget"));`,
      `};`,
    ].join("\n");
    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result).toBeNull();
  });

  it("transforms renamed next/dynamic imports", async () => {
    const result = await _transformNextDynamicPreloadMetadata(
      [
        `import loadDynamic from "next/dynamic";`,
        `const Widget = loadDynamic(() => import("./dynamic-widget"));`,
      ].join("\n"),
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["app/dynamic-widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );
  });

  it("only records the object-form loader import", async () => {
    const result = await _transformNextDynamicPreloadMetadata(
      [
        `import dynamic from "next/dynamic";`,
        `const Widget = dynamic({`,
        `  loader: () => import("./dynamic-widget"),`,
        `  debugOnly: () => import("./ignored"),`,
        `});`,
      ].join("\n"),
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["app/dynamic-widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );
    expect(result?.code).not.toContain("app/ignored.tsx");
  });

  it("transforms dynamic imports with whitespace between import and paren", async () => {
    const result = await _transformNextDynamicPreloadMetadata(
      [
        `import dynamic from "next/dynamic";`,
        `const Widget = dynamic(() => import ("./dynamic_widget"), { loading: Loading });`,
      ].join("\n"),
      importer,
      root,
      async (specifier) =>
        specifier === "./dynamic_widget" ? path.join(root, "app/dynamic_widget.tsx") : null,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["app/dynamic_widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic_widget"] }`,
    );
  });

  it("transforms generic next/dynamic calls in TSX-shaped source after type stripping", async () => {
    // Vite's built-in TS transform strips type annotations and JSX before
    // the transform hook runs, so dynamic<Props>(args) becomes dynamic(args)
    // and { loading: () => <div /> } becomes { loading: () => ... }.
    // This test verifies the post-strip JS passes through parseAst correctly.
    const result = await _transformNextDynamicPreloadMetadata(
      [
        `import dynamic from "next/dynamic";`,
        `const Widget = dynamic(`,
        `  () => import("./dynamic-widget"),`,
        `  { loading: () => null },`,
        `);`,
      ].join("\n"),
      importer,
      root,
      async (specifier) =>
        specifier === "./dynamic-widget" ? path.join(root, "app/dynamic-widget.tsx") : null,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["app/dynamic-widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );
  });

  it("preserves existing loadableGenerated metadata in object-form dynamic options and adds the keys", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `const Widget = dynamic({`,
      `  loader: () => import("./dynamic-widget"),`,
      `  loadableGenerated: { modules: ["custom"] },`,
      `});`,
    ].join("\n");

    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["custom"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );
  });

  it("injects metadata into nested dynamic() calls without clobbering each other", async () => {
    // Guards the MagicString disjoint-region invariant: the inner call edits a
    // region inside the outer call's options object; both must land intact.
    const code = [
      `import dynamic from "next/dynamic";`,
      `const Outer = dynamic(() => import("./dynamic-widget"), {`,
      `  loading: dynamic(() => import("./named")),`,
      `});`,
    ].join("\n");

    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["app/dynamic-widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );
    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["app/named.tsx"], loadableKeys: ["app/page.tsx -> ./named"] }`,
    );
    // The output must still parse (disjoint edits produced valid JS).
    expect(() => parseAst(result!.code)).not.toThrow();
  });

  it("throws when a dynamic() call has more than 2 arguments (Next.js parity)", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `const W = dynamic(() => import("./dynamic-widget"), {}, "extra");`,
    ].join("\n");

    await expect(
      _transformNextDynamicPreloadMetadata(code, importer, root, resolveDynamicImport),
    ).rejects.toThrow(/only accepts 2 arguments/);
  });

  it("keys a template literal import without interpolations, like Next.js", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      "const W = dynamic(() => import(`./dynamic-widget`));",
    ].join("\n");

    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );
    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["app/dynamic-widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );
  });

  // crates/next-custom-transforms/tests/errors/next-dynamic/options-as-variable
  it("throws when dynamic() options are not an object literal (Next.js parity)", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `const options = { ssr: false };`,
      `const W = dynamic(() => import("./dynamic-widget"), options);`,
    ].join("\n");

    await expect(
      _transformNextDynamicPreloadMetadata(code, importer, root, resolveDynamicImport),
    ).rejects.toThrow(/options must be an object literal/);
  });

  it("adds metadata to options that spread another object", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `const W = dynamic(() => import("./dynamic-widget"), { ...base });`,
    ].join("\n");

    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );
    expect(result?.code).toContain(
      `{ ...base, loadableGenerated: { modules: ["app/dynamic-widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] } }`,
    );
  });

  it("preserves a comment containing a comma between the loader and close paren", async () => {
    // Regression: the previous substring-`,` scan overwrote this region and ate
    // the comment. The comment-aware trailing-comma check now leaves it intact.
    const code = [
      `import dynamic from "next/dynamic";`,
      `const W = dynamic(() => import("./dynamic-widget") /* trailing , comment */);`,
    ].join("\n");

    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["app/dynamic-widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );
    expect(result?.code).toContain(`/* trailing , comment */`);
    expect(() => parseAst(result!.code)).not.toThrow();
  });

  it("does not corrupt a parenthesized loader into a sequence expression", async () => {
    // Regression guard: oxc reports an arrow's `end` BEFORE a wrapping paren, so
    // inserting the options at firstArg.end lands inside the parens and collapses
    // the loader into a sequence expression (dropping it). Insertion must happen
    // at the call's closing paren instead.
    const code = [
      `import dynamic from "next/dynamic";`,
      `const W = dynamic((() => import("./dynamic-widget")));`,
    ].join("\n");

    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["app/dynamic-widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );

    // The dynamic() call must still receive TWO arguments and the first must be
    // the loader (an arrow), not a SequenceExpression.
    expect(firstDynamicCallArgTypes(result!.code)).toEqual([
      "ArrowFunctionExpression",
      "ObjectExpression",
    ]);
  });

  it("supports the bare-promise loader form dynamic(import(...))", async () => {
    // The only shape that drives an ImportExpression (not an arrow/object) into
    // the close-paren insertion path. The loader must stay arg 0.
    const result = await _transformNextDynamicPreloadMetadata(
      [
        `import dynamic from "next/dynamic";`,
        `const W = dynamic(import("./dynamic-widget"));`,
      ].join("\n"),
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["app/dynamic-widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );
    expect(firstDynamicCallArgTypes(result!.code)).toEqual([
      "ImportExpression",
      "ObjectExpression",
    ]);
  });

  it("supports a parenthesized bare-promise loader dynamic((import(...)))", async () => {
    const result = await _transformNextDynamicPreloadMetadata(
      [
        `import dynamic from "next/dynamic";`,
        `const W = dynamic((import("./dynamic-widget")));`,
      ].join("\n"),
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["app/dynamic-widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] }`,
    );
    expect(firstDynamicCallArgTypes(result!.code)).toEqual([
      "ImportExpression",
      "ObjectExpression",
    ]);
  });

  it("does not emit a double comma when the loader already has a trailing comma", async () => {
    const code = [
      `import dynamic from "next/dynamic";`,
      `const W = dynamic(() => import("./dynamic-widget"),);`,
    ].join("\n");

    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    // Exact output isolates the comment-aware separator choice: a naive
    // always-`", "` separator would emit `…,)`->`…, { … },)` (double comma); the
    // pre-existing trailing comma must instead be consumed as the separator.
    expect(result?.code).toBe(
      [
        `import dynamic from "next/dynamic";`,
        `const W = dynamic(() => import("./dynamic-widget"), { loadableGenerated: { modules: ["app/dynamic-widget.tsx"], loadableKeys: ["app/page.tsx -> ./dynamic-widget"] } });`,
      ].join("\n"),
    );
    expect(firstDynamicCallArgTypes(result!.code)).toEqual([
      "ArrowFunctionExpression",
      "ObjectExpression",
    ]);
  });

  it("does not throw on >2 args when the dynamic binding is shadowed", async () => {
    // The >2-argument throw must apply ONLY to the real next/dynamic import, not
    // a shadowed local binding of the same name.
    const code = [
      `import dynamic from "next/dynamic";`,
      `function make(dynamic) { return dynamic(a, b, c); }`,
    ].join("\n");

    const result = await _transformNextDynamicPreloadMetadata(
      code,
      importer,
      root,
      resolveDynamicImport,
    );

    expect(result).toBeNull();
  });

  it("normalises a symlinked resolved path to the real root-relative manifest key", async () => {
    // pnpm/Cloudflare resolve modules through symlinks; the resolved id may not
    // share the (possibly symlinked) root prefix. Without realpath normalisation
    // it would get a `../` key that misses the manifest key, and the preload
    // would silently disappear.
    const realRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-dpm-real-"));
    const linkParent = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-dpm-link-"));
    const linkRoot = path.join(linkParent, "root");
    try {
      await fsp.mkdir(path.join(realRoot, "app"), { recursive: true });
      await fsp.writeFile(path.join(realRoot, "app", "widget.tsx"), "export default () => null;");
      await fsp.symlink(realRoot, linkRoot, "dir");

      const code = [
        `import dynamic from "next/dynamic";`,
        `const W = dynamic(() => import("./app/widget"));`,
      ].join("\n");

      // root = SYMLINK path; resolver returns the REAL path (the mismatch case).
      const result = await _transformNextDynamicPreloadMetadata(
        code,
        path.join(linkRoot, "page.tsx"),
        linkRoot,
        async () => path.join(realRoot, "app", "widget.tsx"),
      );

      expect(result?.code).toContain(
        `loadableGenerated: { modules: ["app/widget.tsx"], loadableKeys: ["page.tsx -> ./app/widget"] }`,
      );
    } finally {
      await fsp.rm(realRoot, { recursive: true, force: true });
      await fsp.rm(linkParent, { recursive: true, force: true });
    }
  });

  it("keys a module outside the root like Vite's manifest, with `../` segments", async () => {
    // Monorepo workspace package (https://github.com/cloudflare/vinext/issues/3723):
    // Vite keys the dynamic entry `path.relative(config.root, id)`, so dropping
    // the escaping key would leave the boundary without preload/CSS links.
    const workspaceRoot = path.resolve("/monorepo");
    const appRoot = path.join(workspaceRoot, "apps/web");
    const code = [
      `import dynamic from "next/dynamic";`,
      `const HeroBanner = dynamic(() => import("@acme/ui/hero-banner"));`,
    ].join("\n");

    const result = await _transformNextDynamicPreloadMetadata(
      code,
      path.join(appRoot, "app/page.tsx"),
      appRoot,
      async () => path.join(workspaceRoot, "packages/ui/src/hero-banner.tsx?v=1"),
    );

    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["../../packages/ui/src/hero-banner.tsx"], loadableKeys: ["app/page.tsx -> @acme/ui/hero-banner"] }`,
    );
  });
});

describe("next/dynamic preload metadata plugin: node_modules call sites", () => {
  const root = path.resolve("/repo");
  const code = [
    `import dynamic from "next/dynamic";`,
    `const Widget = dynamic(() => import("./widget.js"));`,
  ].join("\n");

  async function transformAs(command: "build" | "serve", id: string) {
    const plugin = createDynamicPreloadMetadataPlugin(() => ["transpiled-lib"]);
    (plugin.configResolved as (config: { root: string; command: string }) => void)({
      root,
      command,
    });
    const { handler } = plugin.transform as {
      handler: (this: unknown, code: string, id: string) => Promise<{ code: string } | null>;
    };
    return handler.call(
      {
        resolve: async (_specifier: string, importer: string) => ({
          id: path.join(path.dirname(importer), "widget.js"),
        }),
      },
      code,
      id,
    );
  }

  // Turbopack (Next.js 16's default bundler) treats node_modules as foreign code
  // unless the package is in transpilePackages, and only runs its next/dynamic
  // transform on non-foreign code: crates/next-core/src/util.rs
  // (foreign_code_context_condition) and next_{client,server}/transforms.rs.
  it("adds metadata to a call site in a transpilePackages dependency", async () => {
    const result = await transformAs(
      "build",
      path.join(
        root,
        "node_modules/.pnpm/transpiled-lib@1.0.0/node_modules/transpiled-lib/host.js",
      ),
    );
    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["node_modules/.pnpm/transpiled-lib@1.0.0/node_modules/transpiled-lib/widget.js"], loadableKeys: ["node_modules/.pnpm/transpiled-lib@1.0.0/node_modules/transpiled-lib/host.js -> ./widget.js"] }`,
    );
  });

  it("leaves a call site in a foreign dependency untouched", async () => {
    const result = await transformAs("build", path.join(root, "node_modules/foreign-lib/host.js"));
    expect(result).toBeNull();
  });

  // Pages Router hydration in dev preloads by loadableKeys too.
  it("adds metadata to a transpilePackages dependency in dev", async () => {
    const result = await transformAs(
      "serve",
      path.join(root, "node_modules/transpiled-lib/host.js"),
    );
    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["node_modules/transpiled-lib/widget.js"], loadableKeys: ["node_modules/transpiled-lib/host.js -> ./widget.js"] }`,
    );
  });

  // In dev, the browser environment adds `?v=` to node_modules files it
  // serves without pre-bundling. The key must match the server's (no query).
  it("adds metadata to a transpilePackages dependency served with a version query", async () => {
    const result = await transformAs(
      "serve",
      path.join(root, "node_modules/transpiled-lib/host.js") + "?v=1a2b3c4d",
    );
    expect(result?.code).toContain(
      `loadableKeys: ["node_modules/transpiled-lib/host.js -> ./widget.js"]`,
    );
  });

  it("transforms .mts modules but not other queries", async () => {
    expect(await transformAs("build", path.join(root, "pages/post.mts"))).not.toBeNull();
    expect(await transformAs("build", path.join(root, "pages/post.js?raw"))).toBeNull();
  });

  // MDX compiles to JS in a `pre` plugin, before this transform runs.
  it("adds metadata to a call site in a compiled .mdx page", async () => {
    const result = await transformAs("build", path.join(root, "pages/post.mdx"));
    expect(result?.code).toContain(
      `loadableGenerated: { modules: ["pages/widget.js"], loadableKeys: ["pages/post.mdx -> ./widget.js"] }`,
    );
  });

  it("leaves foreign and pre-bundled dependencies untouched in dev", async () => {
    expect(
      await transformAs("serve", path.join(root, "node_modules/foreign-lib/host.js")),
    ).toBeNull();
    expect(
      await transformAs("serve", path.join(root, "node_modules/.vite/deps/transpiled-lib.js")),
    ).toBeNull();
  });
});

describe("augmentSsrManifestFromBundle", () => {
  it("backfills inlined page modules with the containing entry chunk", () => {
    const bundle = {
      "assets/vinext-client-entry.js": {
        type: "chunk" as const,
        fileName: "assets/vinext-client-entry.js",
        imports: ["assets/vinext.js", "assets/framework.js"],
        modules: {
          "\0virtual:vinext-client-entry": {},
          "/app/pages/counter.tsx": {},
        },
      },
    };

    const ssrManifest = {
      "pages/counter.tsx": [],
    };

    const augmented = _augmentSsrManifestFromBundle(ssrManifest, bundle, "/app");

    expect(augmented["pages/counter.tsx"]).toEqual([
      "assets/vinext-client-entry.js",
      "assets/vinext.js",
      "assets/framework.js",
    ]);
  });

  it("lists transitive static imports and records the Pages entry's import graph as shared", () => {
    const bundle = {
      "assets/entry.js": {
        type: "chunk" as const,
        fileName: "assets/entry.js",
        isEntry: true,
        facadeModuleId: "\0virtual:vinext-client-entry",
        imports: ["assets/runtime.js"],
        modules: { "\0virtual:vinext-client-entry": {} },
      },
      "assets/runtime.js": {
        type: "chunk" as const,
        fileName: "assets/runtime.js",
        imports: ["assets/helpers.js"],
        modules: { "/app/lib/runtime.ts": {} },
      },
      "assets/helpers.js": {
        type: "chunk" as const,
        fileName: "assets/helpers.js",
        imports: ["assets/runtime.js"],
        modules: { "/app/lib/helpers.ts": {} },
      },
      "assets/about.js": {
        type: "chunk" as const,
        fileName: "assets/about.js",
        imports: ["assets/runtime.js"],
        modules: { "/app/pages/about.tsx": {} },
      },
    };

    const augmented = _augmentSsrManifestFromBundle({}, bundle, "/app");

    expect(augmented["pages/about.tsx"]).toEqual([
      "assets/about.js",
      "assets/runtime.js",
      "assets/helpers.js",
    ]);
    expect(augmented[SSR_MANIFEST_SHARED_CHUNKS_KEY]).toEqual([
      "assets/entry.js",
      "assets/runtime.js",
      "assets/helpers.js",
    ]);
  });

  it("records shared runtime chunks by chunk name for hash-only file names", () => {
    const bundle = {
      "_next/static/chunks/aB3_x-9Z.js": {
        type: "chunk" as const,
        fileName: "_next/static/chunks/aB3_x-9Z.js",
        name: "vinext-client-entry",
        isEntry: true,
        facadeModuleId: "\0virtual:vinext-client-entry",
        modules: { "/app/pages/index.tsx": {} },
      },
      "_next/static/chunks/Qw1-2eR_.js": {
        type: "chunk" as const,
        fileName: "_next/static/chunks/Qw1-2eR_.js",
        name: "index",
        isEntry: true,
        facadeModuleId: "\0virtual:vinext-client-entry",
        modules: {},
      },
      "_next/static/chunks/Fr4m3w0k.js": {
        type: "chunk" as const,
        fileName: "_next/static/chunks/Fr4m3w0k.js",
        name: "framework",
        modules: {},
      },
      "_next/static/chunks/V1n3xtRt.js": {
        type: "chunk" as const,
        fileName: "_next/static/chunks/V1n3xtRt.js",
        name: "vinext",
        modules: {},
      },
      "_next/static/chunks/Ab0utPg1.js": {
        type: "chunk" as const,
        fileName: "_next/static/chunks/Ab0utPg1.js",
        name: "about",
        modules: { "/app/pages/about.tsx": {} },
      },
      // An application chunk whose name merely contains the entry name is
      // not part of the shared runtime.
      "_next/static/chunks/D3bugCh1.js": {
        type: "chunk" as const,
        fileName: "_next/static/chunks/D3bugCh1.js",
        name: "vinext-client-entry-debug",
        modules: { "/app/lib/vinext-client-entry-debug.ts": {} },
      },
      // Hybrid builds also emit the App Router browser entry, which Pages
      // documents must not load.
      "_next/static/chunks/4ppEntry.js": {
        type: "chunk" as const,
        fileName: "_next/static/chunks/4ppEntry.js",
        name: "index",
        isEntry: true,
        facadeModuleId: "\0virtual:vinext-app-browser-entry",
        modules: {},
      },
    };

    const augmented = _augmentSsrManifestFromBundle({}, bundle, "/app", "/docs/");

    expect(augmented[SSR_MANIFEST_SHARED_CHUNKS_KEY]).toEqual([
      "docs/_next/static/chunks/aB3_x-9Z.js",
      "docs/_next/static/chunks/Qw1-2eR_.js",
      "docs/_next/static/chunks/Fr4m3w0k.js",
      "docs/_next/static/chunks/V1n3xtRt.js",
    ]);
    expect(getSharedChunkFiles(augmented)).toBe(augmented[SSR_MANIFEST_SHARED_CHUNKS_KEY]);
  });

  it("omits the shared runtime chunk key when no shared chunks are emitted", () => {
    const bundle = {
      "assets/about.js": {
        type: "chunk" as const,
        fileName: "assets/about.js",
        name: "about",
        modules: { "/app/pages/about.tsx": {} },
      },
    };

    const augmented = _augmentSsrManifestFromBundle({}, bundle, "/app");

    expect(augmented).not.toHaveProperty([SSR_MANIFEST_SHARED_CHUNKS_KEY]);
  });

  it("adds CSS and asset metadata from the containing chunk", () => {
    const bundle = {
      "assets/about.js": {
        type: "chunk" as const,
        fileName: "assets/about.js",
        imports: [],
        modules: {
          "/app/pages/about.tsx": {},
        },
        viteMetadata: {
          importedCss: new Set(["assets/about.css"]),
          importedAssets: new Set(["assets/logo.svg"]),
        },
      },
    };

    const augmented = _augmentSsrManifestFromBundle({}, bundle, "/app");

    expect(augmented["pages/about.tsx"]).toEqual([
      "assets/about.js",
      "assets/about.css",
      "assets/logo.svg",
    ]);
  });

  it("preserves the configured base prefix and normalizes Windows paths", () => {
    const bundle = {
      "assets/counter.js": {
        type: "chunk" as const,
        fileName: "assets/counter.js",
        imports: ["assets/framework.js"],
        modules: {
          "C:\\app\\pages\\counter.tsx": {},
        },
        viteMetadata: {
          importedCss: new Set(["assets/counter.css"]),
        },
      },
    };

    const augmented = _augmentSsrManifestFromBundle({}, bundle, "C:\\app", "/docs/");

    expect(augmented["pages/counter.tsx"]).toEqual([
      "docs/assets/counter.js",
      "docs/assets/framework.js",
      "docs/assets/counter.css",
    ]);
  });

  it("preserves existing SSR manifest files while normalizing leading slashes", () => {
    const bundle = {
      "assets/about.js": {
        type: "chunk" as const,
        fileName: "assets/about.js",
        imports: [],
        modules: {
          "/app/pages/about.tsx": {},
        },
      },
    };

    const ssrManifest = {
      "pages/about.tsx": ["/assets/about.js", "/assets/about.css"],
    };

    const augmented = _augmentSsrManifestFromBundle(ssrManifest, bundle, "/app");

    expect(augmented["pages/about.tsx"]).toEqual(["assets/about.js", "assets/about.css"]);
  });

  it("collapses a basePath that Vite duplicated in the SSR manifest", () => {
    // basePath baked into fileNames + reapplied by Vite yields a doubled URL
    // that 404s; both sources must dedupe to one single-base path here.
    const bundle = {
      "docs/_next/static/_slug_.js": {
        type: "chunk" as const,
        fileName: "docs/_next/static/_slug_.js",
        imports: [],
        modules: {
          "/proj/pages/[slug].tsx": {},
        },
      },
    };

    const ssrManifest = {
      "pages/[slug].tsx": ["docs/docs/_next/static/_slug_.js"],
    };

    const augmented = _augmentSsrManifestFromBundle(ssrManifest, bundle, "/proj", "/docs/");

    expect(augmented["pages/[slug].tsx"]).toEqual(["docs/_next/static/_slug_.js"]);
  });

  it("leaves a single basePath prefix untouched (no over-collapse)", () => {
    // Guards the collapse logic against rewriting a correctly single-prefixed
    // entry (e.g. when the bundler does not bake base into fileNames).
    const ssrManifest = {
      "pages/index.tsx": ["docs/_next/static/index.js"],
    };

    const augmented = _augmentSsrManifestFromBundle(ssrManifest, {}, "/proj", "/docs/");

    expect(augmented["pages/index.tsx"]).toEqual(["docs/_next/static/index.js"]);
  });

  it("normalizes existing absolute manifest keys before merging bundle metadata", () => {
    const bundle = {
      "assets/counter.js": {
        type: "chunk" as const,
        fileName: "assets/counter.js",
        imports: [],
        modules: {
          "/app/pages/counter.tsx": {},
        },
        viteMetadata: {
          importedCss: new Set(["assets/counter.css"]),
        },
      },
    };

    const ssrManifest = {
      "/app/pages/counter.tsx": ["/assets/counter.js"],
    };

    const augmented = _augmentSsrManifestFromBundle(ssrManifest, bundle, "/app");

    expect(augmented["pages/counter.tsx"]).toEqual(["assets/counter.js", "assets/counter.css"]);
    expect(augmented["/app/pages/counter.tsx"]).toBeUndefined();
  });

  it("normalizes manifest keys across symlinked project roots", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-manifest-root-"));
    const realRoot = path.join(tmpDir, "real");
    const aliasRoot = path.join(tmpDir, "alias");
    const realModulePath = path.join(realRoot, "pages", "counter.tsx");

    await fsp.mkdir(path.join(realRoot, "pages"), { recursive: true });
    await fsp.writeFile(realModulePath, "export default function Counter() { return null; }\n");
    await fsp.symlink(realRoot, aliasRoot, "junction");

    const escapedAliasKey = path.relative(aliasRoot, realModulePath).replace(/\\/g, "/");
    const bundle = {
      "assets/counter.js": {
        type: "chunk" as const,
        fileName: "assets/counter.js",
        imports: [],
        modules: {
          [realModulePath]: {},
        },
        viteMetadata: {
          importedCss: new Set(["assets/counter.css"]),
        },
      },
    };

    const ssrManifest = {
      [escapedAliasKey]: ["/assets/counter.js"],
    };

    try {
      const augmented = _augmentSsrManifestFromBundle(ssrManifest, bundle, aliasRoot);

      expect(augmented["pages/counter.tsx"]).toEqual(["assets/counter.js", "assets/counter.css"]);
      expect(augmented[escapedAliasKey]).toBeUndefined();
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// ─── collectAssetTags lazy filtering (integration) ────────────────────────────

describe("collectAssetTags lazy chunk filtering", () => {
  // Drive the REAL exported `collectAssetTags` (server/pages-asset-tags.ts) so
  // these tests can't drift from production. The thin adapter keeps the original
  // `(ssrManifestFiles, lazyChunks) -> string[]` shape: it wires the lazy set
  // through the runtime asset registry the function actually reads, feeds the
  // files as a single page module, and disables optimized
  // loading (no `defer`) to match the legacy assertions.
  function simulateAssetTagFiltering(ssrManifestFiles: string[], lazyChunks: string[]): string[] {
    setPagesClientAssets({ lazyChunks });
    try {
      const html = collectAssetTags({
        manifest: { "page.js": ssrManifestFiles },
        moduleIds: ["page.js"],
        disableOptimizedLoading: true,
      });
      return html ? html.split("\n  ") : [];
    } finally {
      setPagesClientAssets(undefined);
    }
  }

  it("excludes lazy JS chunks from modulepreload and script tags", () => {
    const buildManifest = {
      "virtual:vinext-client-entry": {
        file: "assets/entry.js",
        isEntry: true,
        imports: ["node_modules/react/index.js"],
        dynamicImports: ["src/pages/index.tsx"],
      },
      "node_modules/react/index.js": {
        file: "assets/framework.js",
      },
      "src/pages/index.tsx": {
        file: "assets/page-index.js",
        isDynamicEntry: true,
        dynamicImports: ["node_modules/mermaid/dist/mermaid.js"],
      },
      "node_modules/mermaid/dist/mermaid.js": {
        file: "assets/mermaid-big.js",
        isDynamicEntry: true,
      },
    };

    const lazyChunks = computeLazyChunks(buildManifest);

    // SSR manifest for the index page would include these files
    const ssrFiles = [
      "assets/entry.js",
      "assets/framework.js",
      "assets/page-index.js",
      "assets/mermaid-big.js",
    ];

    const tags = simulateAssetTagFiltering(ssrFiles, lazyChunks);

    // Entry, framework and the rendered page chunk should have modulepreload + script tags
    expect(tags).toContain('<link rel="modulepreload" href="/assets/entry.js" />');
    expect(tags).toContain('<script type="module" src="/assets/entry.js" crossorigin></script>');
    expect(tags).toContain('<link rel="modulepreload" href="/assets/framework.js" />');
    expect(tags).toContain('<link rel="modulepreload" href="/assets/page-index.js" />');

    // Mermaid is lazy — should have NO tags at all
    expect(tags.join("\n")).not.toContain("mermaid-big.js");
  });

  it("always includes CSS files even for lazy chunks", () => {
    const buildManifest = {
      "src/entry.ts": {
        file: "assets/entry.js",
        isEntry: true,
        dynamicImports: ["src/lazy.ts"],
      },
      "src/lazy.ts": {
        file: "assets/lazy.js",
        isDynamicEntry: true,
        css: ["assets/lazy.css"],
      },
    };

    const lazyChunks = computeLazyChunks(buildManifest);
    const ssrFiles = ["assets/entry.js", "assets/lazy.js", "assets/lazy.css"];
    const tags = simulateAssetTagFiltering(ssrFiles, lazyChunks);

    // CSS always included (prevents FOUC)
    expect(tags).toContain('<link rel="stylesheet" href="/assets/lazy.css" />');
    // Lazy JS excluded
    expect(tags.join("\n")).not.toContain("lazy.js");
    // Entry included
    expect(tags).toContain('<link rel="modulepreload" href="/assets/entry.js" />');
  });

  it("includes all chunks when lazy list is empty", () => {
    const buildManifest = {
      "src/entry.ts": {
        file: "assets/entry.js",
        isEntry: true,
        imports: ["src/utils.ts"],
      },
      "src/utils.ts": {
        file: "assets/utils.js",
      },
    };

    const lazyChunks = computeLazyChunks(buildManifest);
    expect(lazyChunks).toEqual([]); // nothing is lazy

    const ssrFiles = ["assets/entry.js", "assets/utils.js"];
    const tags = simulateAssetTagFiltering(ssrFiles, lazyChunks);

    // Both should be present
    expect(tags).toContain('<link rel="modulepreload" href="/assets/entry.js" />');
    expect(tags).toContain('<link rel="modulepreload" href="/assets/utils.js" />');
    expect(tags).toContain('<script type="module" src="/assets/entry.js" crossorigin></script>');
    expect(tags).toContain('<script type="module" src="/assets/utils.js" crossorigin></script>');
  });

  it("normalizes leading slashes from SSR manifest values", () => {
    // Vite's SSR manifest values include a leading "/" (from joinUrlSegments
    // with base="/"), e.g. "/assets/framework-AbCd.js". Without normalization,
    // prepending "/" produces protocol-relative URLs "//assets/..." which
    // browsers interpret as https://assets/... (wrong host).
    const buildManifest = {
      "src/entry.ts": {
        file: "assets/entry.js",
        isEntry: true,
        imports: ["node_modules/react/index.js"],
        dynamicImports: ["src/pages/index.tsx"],
      },
      "node_modules/react/index.js": {
        file: "assets/framework.js",
      },
      "src/pages/index.tsx": {
        file: "assets/page-index.js",
        isDynamicEntry: true,
      },
    };

    const lazyChunks = computeLazyChunks(buildManifest);

    // Simulate SSR manifest values WITH leading slashes (real Vite output)
    const ssrFilesWithLeadingSlash = [
      "/assets/entry.js",
      "/assets/framework.js",
      "/assets/page-index.js",
    ];

    const tags = simulateAssetTagFiltering(ssrFilesWithLeadingSlash, lazyChunks);

    // All URLs should have exactly one leading slash, not double
    for (const tag of tags) {
      expect(tag).not.toContain('href="//');
      expect(tag).not.toContain('src="//');
    }

    // Entry and framework should be present with correct single-slash paths
    expect(tags).toContain('<link rel="modulepreload" href="/assets/entry.js" />');
    expect(tags).toContain('<script type="module" src="/assets/entry.js" crossorigin></script>');
    expect(tags).toContain('<link rel="modulepreload" href="/assets/framework.js" />');

    // Page chunk is lazy — should be excluded even with leading-slash input
    expect(tags.join("\n")).not.toContain("page-index.js");
  });

  it("filters base-prefixed lazy chunks against base-prefixed SSR manifest values", () => {
    const buildManifest = {
      "src/entry.ts": {
        file: "assets/entry.js",
        isEntry: true,
        imports: ["node_modules/react/index.js"],
        dynamicImports: ["src/pages/index.tsx"],
      },
      "node_modules/react/index.js": {
        file: "assets/framework.js",
      },
      "src/pages/index.tsx": {
        file: "assets/page-index.js",
        isDynamicEntry: true,
      },
    };

    const lazyChunks = computeLazyChunks(buildManifest).map((file) => `docs/${file}`);
    const ssrFiles = [
      "docs/assets/entry.js",
      "docs/assets/framework.js",
      "docs/assets/page-index.js",
    ];
    const tags = simulateAssetTagFiltering(ssrFiles, lazyChunks);

    expect(tags).toContain('<link rel="modulepreload" href="/docs/assets/entry.js" />');
    expect(tags).toContain(
      '<script type="module" src="/docs/assets/entry.js" crossorigin></script>',
    );
    expect(tags).toContain('<link rel="modulepreload" href="/docs/assets/framework.js" />');
    expect(tags.join("\n")).not.toContain("page-index.js");
  });

  it("deduplicates entries when SSR manifest has leading slashes and client entry does not", () => {
    // The client entry from the Pages client asset descriptor uses values without
    // leading slashes ("assets/entry.js"), while SSR manifest values have
    // them ("/assets/entry.js"). After normalization, both should resolve
    // to the same key and the entry should appear only once.
    const ssrFiles = [
      "assets/entry.js", // added first (e.g. from client entry)
      "/assets/entry.js", // same file from SSR manifest with leading slash
      "/assets/framework.js",
    ];

    const tags = simulateAssetTagFiltering(ssrFiles, []);

    // entry.js should appear exactly once in modulepreload tags
    const entryPreloads = tags.filter((t) => t.includes("entry.js") && t.includes("modulepreload"));
    expect(entryPreloads).toHaveLength(1);

    // framework.js should also appear with correct path
    expect(tags).toContain('<link rel="modulepreload" href="/assets/framework.js" />');
  });

  it("excludes lazy chunks from modulepreload end-to-end under basePath + assetPrefix", async () => {
    // Round-trip regression guard for the lazy-chunk key-space fix. It wires the
    // real PRODUCER (computeClientRuntimeMetadata, reading a manifest from disk)
    // to the real CONSUMER (collectAssetTags). If lazy chunks were ever
    // asset-prefixed again, their key-space would diverge from the base-relative
    // SSR-manifest values and the lazy chunk would leak into <link rel=modulepreload>.
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-roundtrip-"));
    const clientDir = path.join(tmpDir, "client");
    await fsp.mkdir(path.join(clientDir, ".vite"), { recursive: true });
    // A real assetPrefix build bakes the prefix into the manifest `file` fields
    // (build.assetsDir = "<prefix>/_next/static").
    const manifest = {
      "virtual:vinext-client-entry": {
        file: "cdn/_next/static/chunks/entry-abc.js",
        isEntry: true,
        dynamicImports: ["pages/index.tsx"],
      },
      "pages/index.tsx": {
        file: "cdn/_next/static/chunks/page-index.js",
        isDynamicEntry: true,
        dynamicImports: ["src/widget.tsx"],
      },
      "src/widget.tsx": {
        file: "cdn/_next/static/chunks/widget-def.js",
        isDynamicEntry: true,
      },
    };
    await fsp.writeFile(path.join(clientDir, ".vite", "manifest.json"), JSON.stringify(manifest));
    try {
      const metadata = computeClientRuntimeMetadata({
        clientDir,
        assetBase: "/docs/",
        assetPrefix: "/cdn",
      });
      // Producer: lazy chunks are base-only (NOT asset-prefixed) — the on-disk
      // file already carries the cdn prefix and base "/docs/" is prepended.
      expect(metadata.lazyChunks).toEqual(["docs/cdn/_next/static/chunks/widget-def.js"]);

      // The SSR manifest stores the SAME base-normalized values (the backfill
      // uses manifestFileWithBase(file, base)); derive them identically.
      const ssrFiles = [
        manifestFileWithBase(manifest["virtual:vinext-client-entry"].file, "/docs/"),
        manifestFileWithBase(manifest["src/widget.tsx"].file, "/docs/"),
      ];

      // Consumer: the real collectAssetTags must exclude the lazy widget chunk
      // while keeping the eager entry chunk. Assert by basename (presence /
      // absence), NOT the exact href: the precise URL collectAssetTags renders
      // for the basePath+path-assetPrefix combo is subject to a separate,
      // pre-existing asset-URL bug (it emits the base+prefix form rather than the
      // assetPrefix-only form), which is out of scope for this lazy-exclusion
      // guard.
      const tags = simulateAssetTagFiltering(ssrFiles, metadata.lazyChunks!);
      expect(tags.some((t) => t.includes("modulepreload") && t.includes("entry-abc.js"))).toBe(
        true,
      );
      expect(tags.some((t) => t.includes("widget-def.js"))).toBe(false);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// ─── vinext:async-hooks-stub ───────────────────────────────────────────────────

describe("vinext:react-server-dom-node", () => {
  type ResolveIdHandler = (
    this: unknown,
    id: string,
    importer: string | undefined,
    options: object,
  ) => unknown;

  // Returns the id the Flight server entry is resolved to in a server
  // environment with these conditions, whose SSR environment (where Fizz
  // renders) has `ssrConditions`, `ssrExternal` and `ssrExternalConditions`
  // (Vite's default unless given), or undefined when it is left alone.
  async function resolvedFlightEntry(
    id: string,
    conditions: string[],
    ssrConditions: string[] | null = conditions,
    environmentName = "rsc",
    ssrExternal: true | string[] = [],
    ssrExternalConditions: string[] = ["node", "module-sync"],
  ) {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugin = (vinext() as any[])
      .flat(Infinity)
      .find((p: any) => p?.name === "vinext:react-server-dom-node");
    let resolved: string | undefined;
    await (plugin.resolveId as { handler: ResolveIdHandler }).handler.call(
      {
        environment: {
          name: environmentName,
          config: { consumer: "server", resolve: { conditions } },
          getTopLevelConfig: () => ({
            environments: ssrConditions
              ? {
                  ssr: {
                    resolve: {
                      conditions: ssrConditions,
                      external: ssrExternal,
                      externalConditions: ssrExternalConditions,
                    },
                  },
                }
              : {},
          }),
        },
        resolve: async (target: string) => {
          resolved = target;
          return { id: target };
        },
      },
      id,
      "/app/entry.js",
      {},
    );
    return resolved;
  }

  const SERVER = "@vitejs/plugin-rsc/vendor/react-server-dom/server.edge";
  const STATIC = "react-server-dom-webpack/static.edge";

  it("pairs the Flight server with react-dom's Node build on Node", async () => {
    expect(await resolvedFlightEntry(SERVER, ["module", "node"])).toBe(
      "@vitejs/plugin-rsc/vendor/react-server-dom/server.node",
    );
    expect(await resolvedFlightEntry(STATIC, ["module", "node"])).toBe(
      "react-server-dom-webpack/static.node",
    );
  });

  // react-dom maps `deno` to server.node.js but to static.browser.js.
  it("follows react-dom's own map for the deno condition", async () => {
    expect(await resolvedFlightEntry(SERVER, ["deno", "node"])).toBe(
      "@vitejs/plugin-rsc/vendor/react-server-dom/server.node",
    );
    expect(await resolvedFlightEntry(SERVER, ["deno"])).toBe(
      "@vitejs/plugin-rsc/vendor/react-server-dom/server.node",
    );
    expect(await resolvedFlightEntry(STATIC, ["deno", "node"])).toBeUndefined();
  });

  it("keeps the edge build where react-dom's Fizz build is not Node's", async () => {
    // react-dom/server's Bun and edge builds schedule with setTimeout, as the
    // Flight server's edge build does.
    expect(await resolvedFlightEntry(SERVER, ["bun", "node"])).toBeUndefined();
    expect(await resolvedFlightEntry(STATIC, ["bun", "node"])).toBe(
      "react-server-dom-webpack/static.node",
    );
    expect(await resolvedFlightEntry(SERVER, ["workerd", "node"])).toBeUndefined();
    expect(await resolvedFlightEntry(STATIC, ["edge-light"])).toBeUndefined();
  });

  // Fizz renders in the SSR environment, whose conditions are its own.
  it("follows the SSR environment's conditions, not the RSC environment's", async () => {
    // react-dom maps `worker` to its browser builds.
    expect(await resolvedFlightEntry(SERVER, ["node"], ["worker", "node"])).toBeUndefined();
    expect(await resolvedFlightEntry(STATIC, ["node"], ["worker", "node"])).toBeUndefined();
    expect(await resolvedFlightEntry(SERVER, ["workerd"], ["node"])).toBe(
      "@vitejs/plugin-rsc/vendor/react-server-dom/server.node",
    );
    // Without an SSR environment, the environment's own conditions decide.
    expect(await resolvedFlightEntry(SERVER, ["node"], null)).toBe(
      "@vitejs/plugin-rsc/vendor/react-server-dom/server.node",
    );
  });

  // As in Node dev, where vinext externalizes React for the SSR environment.
  it("follows Node's own resolution of an externalized react-dom", async () => {
    expect(
      await resolvedFlightEntry(SERVER, ["node"], ["worker", "node"], "rsc", ["react-dom"]),
    ).toBe("@vitejs/plugin-rsc/vendor/react-server-dom/server.node");
    expect(await resolvedFlightEntry(STATIC, ["node"], ["worker", "node"], "rsc", true)).toBe(
      "react-server-dom-webpack/static.node",
    );
    // An entry's own subpath externalizes only that entry.
    expect(
      await resolvedFlightEntry(SERVER, ["node"], ["worker", "node"], "rsc", ["react-dom/server"]),
    ).toBe("@vitejs/plugin-rsc/vendor/react-server-dom/server.node");
    expect(
      await resolvedFlightEntry(STATIC, ["node"], ["worker", "node"], "rsc", ["react-dom/server"]),
    ).toBeUndefined();
    expect(
      await resolvedFlightEntry(STATIC, ["node"], ["worker", "node"], "rsc", ["react-dom/static"]),
    ).toBe("react-server-dom-webpack/static.node");
    expect(
      await resolvedFlightEntry(SERVER, ["node"], ["worker", "node"], "rsc", ["react-dom/static"]),
    ).toBeUndefined();
  });

  // The server runs with the conditions Vite resolves externals with, which
  // can name another runtime than the one building.
  it("follows the SSR environment's externalConditions for an externalized react-dom", async () => {
    expect(
      await resolvedFlightEntry(SERVER, ["node"], ["node"], "rsc", true, ["bun", "node"]),
    ).toBeUndefined();
    expect(
      await resolvedFlightEntry(SERVER, ["node"], ["node"], "rsc", true, ["worker", "node"]),
    ).toBeUndefined();
    expect(
      await resolvedFlightEntry(STATIC, ["node"], ["node"], "rsc", true, ["bun", "node"]),
    ).toBe("react-server-dom-webpack/static.node");
  });

  // Vite's default externalConditions name no runtime, so the one building
  // stands in for it, but an explicit target decides.
  it("follows the building runtime only where externalConditions are Vite's default", async () => {
    Object.defineProperty(process.versions, "bun", { value: "1.3.0", configurable: true });
    try {
      expect(await resolvedFlightEntry(SERVER, ["node"], ["node"], "rsc", true)).toBeUndefined();
      expect(await resolvedFlightEntry(SERVER, ["node"], ["node"], "rsc", true, ["node"])).toBe(
        "@vitejs/plugin-rsc/vendor/react-server-dom/server.node",
      );
    } finally {
      Reflect.deleteProperty(process.versions, "bun");
    }
    expect(await resolvedFlightEntry(SERVER, ["node"], ["node"], "rsc", true)).toBe(
      "@vitejs/plugin-rsc/vendor/react-server-dom/server.node",
    );
  });

  // plugin-rsc imports the Flight server in the RSC environment only.
  it("keeps an edge Flight server import in any other server environment", async () => {
    expect(await resolvedFlightEntry(SERVER, ["node"], ["node"], "ssr")).toBeUndefined();
    expect(await resolvedFlightEntry(STATIC, ["node"], ["node"], "custom")).toBeUndefined();
  });
});

describe("vinext:async-hooks-stub", () => {
  const VIRTUAL_ID = "\0vinext:async-hooks-stub";

  // The resolveId handler uses `this.environment?.name`, so we call it with a
  // mock context to control which environment is being simulated.
  function resolveId(id: string, environmentName: string | undefined): string | undefined {
    const handler = (
      _asyncHooksStubPlugin.resolveId as {
        handler: (id: string) => string | undefined;
      }
    ).handler;
    return handler.call(
      { environment: environmentName ? { name: environmentName } : undefined },
      id,
    );
  }

  function load(id: string): string | undefined {
    const handler = (
      _asyncHooksStubPlugin.load as {
        handler: (id: string) => string | undefined;
      }
    ).handler;
    return handler.call({}, id);
  }

  describe("resolveId", () => {
    it("resolves node:async_hooks to virtual module in client env", () => {
      expect(resolveId("node:async_hooks", "client")).toBe(VIRTUAL_ID);
    });

    it("resolves bare async_hooks to virtual module in client env", () => {
      expect(resolveId("async_hooks", "client")).toBe(VIRTUAL_ID);
    });

    it("returns undefined in ssr environment", () => {
      expect(resolveId("node:async_hooks", "ssr")).toBeUndefined();
    });

    it("returns undefined in rsc environment", () => {
      expect(resolveId("node:async_hooks", "rsc")).toBeUndefined();
    });

    it("returns undefined when environment is undefined", () => {
      expect(resolveId("node:async_hooks", undefined)).toBeUndefined();
    });
  });

  describe("load", () => {
    it("returns undefined for other module ids", () => {
      expect(load("some-other-module")).toBeUndefined();
    });

    it("stub getStore() returns undefined and run() passes through callback return value", () => {
      const source = load(VIRTUAL_ID)!;
      // Evaluate the generated source to test actual runtime behavior, not just
      // string shape. This catches subtle syntax errors that string matching misses.
      // Strip the ES module `export` keyword so we can evaluate with new Function.
      const cjsSource = source.replace(/^export\s+/m, "") + "\nreturn AsyncLocalStorage;";
      // oxlint-disable-next-line no-new-func, @typescript-eslint/no-implied-eval -- evaluating generated source is the behavior under test
      const ALS = new Function(cjsSource)() as new () => {
        getStore(): unknown;
        run(store: unknown, fn: Function, ...args: unknown[]): unknown;
        exit(fn: () => unknown): unknown;
      };
      const als = new ALS();
      expect(als.getStore()).toBeUndefined();
      expect(als.run(42, () => "result")).toBe("result");
      expect(als.run(42, (a: number, b: number) => a + b, 3, 4)).toBe(7);
      expect(als.exit(() => "exit-result")).toBe("exit-result");
    });
  });
});

// ─── stripServerExports ───────────────────────────────────────────────────────

// Note: stripServerExports runs in Vite's transform pipeline AFTER JSX and
// TypeScript have been compiled to plain JavaScript by esbuild/SWC. All test
// inputs use post-compiled JS (no JSX, no TS type annotations).
// Ported from Next.js: test/unit/babel-plugin-next-ssg-transform.test.ts
// https://github.com/vercel/next.js/blob/canary/test/unit/babel-plugin-next-ssg-transform.test.ts
describe("stripServerExports", () => {
  it("cheaply identifies modules that can contain server data exports", () => {
    expect(
      _hasServerExportCandidate("export const getServerSideProps = () => ({ props: {} })"),
    ).toBe(true);
    expect(_hasServerExportCandidate("export default function Page() {}")).toBe(false);
  });

  it("cheaply identifies export-all syntax without matching multiplication", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const plugin = vinext().find((p: any) => p.name === "vinext:validate-page-exports") as any;
    const codeFilter = plugin?.transform?.filter?.code;
    expect(codeFilter).toBe(_EXPORT_ALL_CANDIDATE_FILTER);

    for (const code of [
      `export * from './other-page';`,
      `export\n*\nfrom './other-page';`,
      `export /* comment */ * from './other-page';`,
      `export // comment\n* from './other-page';`,
    ]) {
      expect(_hasExportAllCandidate(code)).toBe(true);
      expect(codeFilter.test(code)).toBe(true);
    }
    const multiplication = `export const area = width * height;`;
    expect(_hasExportAllCandidate(multiplication)).toBe(false);
    expect(codeFilter.test(multiplication)).toBe(false);
  });

  it("rejects export-all declarations in page modules", () => {
    // Ported from Next.js: test/production/re-export-all-exports-from-page-disallowed/
    // re-export-all-exports-from-page-disallowed.test.ts
    expect(() => _stripServerExports(`export * from './other-page';`)).toThrow(
      "Using `export * from '...'` in a page is disallowed.",
    );
    expect(() => _validatePageExports(`export\n*\nfrom './other-page';`)).toThrow(
      "Using `export * from '...'` in a page is disallowed.",
    );
    expect(() => _validatePageExports(`export /* comment */ * from './other-page';`)).toThrow(
      "Using `export * from '...'` in a page is disallowed.",
    );
  });

  it("allows export-star text that is not an export-all declaration", () => {
    expect(() =>
      _validatePageExports(`const message = "export * from './not-code'";`),
    ).not.toThrow();
  });

  it("rejects mixed getServerSideProps and static data exports", () => {
    // Ported from Next.js: test/unit/babel-plugin-next-ssg-transform.test.ts
    const message =
      "You can not use getStaticProps or getStaticPaths with getServerSideProps. To use SSG, please remove getServerSideProps";
    expect(() =>
      _stripServerExports(`
export function getStaticProps() {}
export function getServerSideProps() {}
`),
    ).toThrow(message);
    expect(() =>
      _stripServerExports(`
export { getServerSideProps } from './ssr';
export { getStaticPaths } from './ssg';
`),
    ).toThrow(message);
  });

  it("returns null when code has no server exports", () => {
    const code = `
export default function Page({ data }) {
  return data;
}
`;
    expect(_stripServerExports(code)).toBeNull();
  });

  it("strips export async function getServerSideProps", () => {
    const code = `
import db from './db';

export default function Page({ data }) {
  return data;
}

export async function getServerSideProps(ctx) {
  const data = await db.query('SELECT * FROM posts');
  return { props: { data } };
}
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).toContain("export default function Page");
    expect(result).not.toContain("db.query");
    expect(result).not.toContain("getServerSideProps");
  });

  it("preserves sibling declarators in exported variable declarations", () => {
    // Ported from Next.js:
    // crates/next-custom-transforms/tests/fixture/strip-page-exports/getStaticProps/support-multiple-export-var-decl
    const result = _stripServerExports(`
export const other = 0,
  getStaticProps = async () => {};
`);
    expect(result).toContain("export const other = 0;");
    expect(result).not.toContain("getStaticProps");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("strips export function getStaticProps", () => {
    const code = `
export default function Page({ items }) {
  return items;
}

export function getStaticProps() {
  return { props: { items: ['a', 'b'] }, revalidate: 60 };
}
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("getStaticProps");
    expect(result).not.toContain("revalidate: 60");
  });

  it("strips export async function getStaticPaths", () => {
    const code = `
export default function Post({ id }) {
  return id;
}

export async function getStaticPaths() {
  const paths = [{ params: { id: '1' } }, { params: { id: '2' } }];
  return { paths, fallback: false };
}

export async function getStaticProps({ params }) {
  return { props: { id: params.id } };
}
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("fallback: false");
    expect(result).not.toContain("getStaticPaths");
    expect(result).not.toContain("getStaticProps");
  });

  it("strips export const getServerSideProps = arrow function", () => {
    const code = `
export default function Page({ data }) {
  return data;
}

export const getServerSideProps = async (ctx) => {
  const res = await fetch('https://api.example.com/data');
  const data = await res.json();
  return { props: { data } };
};
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("getServerSideProps");
    expect(result).not.toContain("api.example.com");
  });

  it("strips export const getServerSideProps = simple reference", () => {
    const code = `
import { fetchPageData } from '../lib/data';

export default function Page({ data }) {
  return data;
}

export const getServerSideProps = fetchPageData;
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("getServerSideProps");
  });

  it("preserves the default export and non-server exports", () => {
    const code = `
import React from 'react';

export const config = { runtime: 'edge' };

export default function Page({ data }) {
  return data;
}

export async function getServerSideProps() {
  return { props: { data: 'hello' } };
}
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).toContain("export const config");
    expect(result).toContain("export default function Page");
    expect(result).not.toContain("getServerSideProps");
    expect(result).not.toContain("data: 'hello'");
  });

  it("handles nested braces in function body", () => {
    const code = `
export default function Page({ items }) {
  return items;
}

export async function getServerSideProps() {
  const items = [];
  for (let i = 0; i < 10; i++) {
    if (i % 2 === 0) {
      items.push({ id: i, nested: { deep: true } });
    }
  }
  return { props: { items } };
}
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("getServerSideProps");
    expect(result).not.toContain("nested: { deep: true }");
  });

  it("handles function expressions (= function() {})", () => {
    // This pattern broke the old regex approach because it didn't match
    // function expressions, only arrow functions.
    const code = `
export default function Page({ data }) {
  return data;
}

export const getStaticProps = function() {
  const data = fetchData();
  return { props: { data } };
};
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("getStaticProps");
    expect(result).not.toContain("fetchData");
  });

  it("handles async named function expressions", () => {
    const code = `
export default function Page({ data }) {
  return data;
}

export const getServerSideProps = async function fetchData() {
  const data = await db.query();
  return { props: { data } };
};
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("getServerSideProps");
    expect(result).not.toContain("db.query");
  });

  it("handles export { name } re-export syntax", () => {
    // This pattern was completely unhandled by the old regex approach.
    //
    // Regression test for #1354: emitting `export const getServerSideProps =
    // undefined;` here collides with the existing local `const
    // getServerSideProps` binding and triggers a parse error under
    // OXC/Rolldown. We must drop the specifier without adding a stub.
    const code = `
const getServerSideProps = async () => {
  return { props: { data: 'secret' } };
};

export default function Page() {
  return null;
}

export { getServerSideProps };
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    // The `export { getServerSideProps }` statement must be removed entirely
    // — no stub declaration is added.
    expect(result).not.toContain("export { getServerSideProps }");
    expect(result).not.toContain("export const getServerSideProps");
    // Next.js removes the now-unreferenced local declaration in the same
    // transform pass rather than relying on bundler tree-shaking.
    const constMatches = result!.match(/const getServerSideProps\b/g) ?? [];
    expect(constMatches).toHaveLength(0);
    // The transformed code must be valid JS (no redeclaration).
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("handles export { name } with other specifiers", () => {
    const code = `
const getServerSideProps = async () => {
  return { props: {} };
};
const config = { runtime: 'edge' };

export default function Page() {
  return null;
}

export { getServerSideProps, config };
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    // config should be preserved, getServerSideProps specifier dropped.
    expect(result).toContain("export { config }");
    expect(result).not.toContain("export { getServerSideProps");
    expect(result).not.toContain("export const getServerSideProps");
    expect(() => parseAst(result!)).not.toThrow();
  });

  // Regression test for #1354: every supported declaration form must
  // produce parseable output when combined with `export { name }`.
  it("does not redeclare identifiers for function-declaration + named export", () => {
    const code = `
async function getServerSideProps() {
  return { props: {} };
}

export default function Page() {
  return null;
}

export { getServerSideProps };
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("export const getServerSideProps");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("rejects mixed named getServerSideProps and getStaticProps exports", () => {
    const code = `
const getServerSideProps = async () => ({ props: {} });
const getStaticProps = async () => ({ props: {} });

export default function Page() {
  return null;
}

export { getServerSideProps, getStaticProps };
`;
    expect(() => _stripServerExports(code)).toThrow(
      "You can not use getStaticProps or getStaticPaths with getServerSideProps. To use SSG, please remove getServerSideProps",
    );
  });

  it("does not redeclare identifiers when local `let` binding is re-exported", () => {
    const code = `
let getStaticPaths = async () => ({ paths: [], fallback: false });

export default function Page() {
  return null;
}

export { getStaticPaths };
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("export const getStaticPaths");
    // Must not introduce a `const getStaticPaths` next to the `let`.
    expect(result).not.toMatch(/const\s+getStaticPaths/);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("handles aliased named export (export { local as getServerSideProps })", () => {
    const code = `
const fetchData = async () => ({ props: {} });

export default function Page() {
  return null;
}

export { fetchData as getServerSideProps };
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("getServerSideProps");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("preserves aliased data-export bindings still used by client code", () => {
    // Matches Next.js next-ssg-transform: the export edge is removed, but the
    // local binding remains when the default export still references it.
    const code = `
const loader = () => 'visible';
export { loader as getServerSideProps };
export default function Page() { return loader(); }
`;
    const result = _stripServerExports(code);
    expect(result).toContain("const loader");
    expect(result).toContain("return loader()");
    expect(result).not.toContain("getServerSideProps");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("preserves aliased data-export bindings with another named export", () => {
    const code = `
function loader() { return 'visible'; }
export { loader as getStaticProps, loader as helper };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toContain("function loader()");
    expect(result).toContain("export { loader as helper }");
    expect(result).not.toContain("getStaticProps");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("strips server data exports re-exported from another module", () => {
    // Ported from Next.js: test/unit/babel-plugin-next-ssg-transform.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/unit/babel-plugin-next-ssg-transform.test.ts
    const code = `
export { getStaticPaths, loadPage as getStaticProps, default } from './server-page';
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).toContain("export { default }");
    expect(result).not.toContain("getStaticPaths");
    expect(result).not.toContain("getStaticProps");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a re-export statement containing only server data exports", () => {
    const code = `
export { getServerSideProps } from './server-props';
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("./server-props");
    expect(result).toContain("export default function Page");
  });

  it("strips legacy server data export names", () => {
    const code = `
export { unstable_getServerProps, unstable_getStaticProps } from './legacy-data';
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("legacy-data");
  });

  it("sweeps imports and helpers used only by a direct server export", () => {
    // Ported from Next.js: test/unit/babel-plugin-next-ssg-transform.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/unit/babel-plugin-next-ssg-transform.test.ts
    const code = `
import secretDb, { shared as keepShared, serverOnly as dropServerOnly } from './db';

function loadSecret() {
  return secretDb.query(dropServerOnly);
}

export default function Page() {
  return keepShared;
}

export async function getServerSideProps() {
  return { props: { secret: await loadSecret() } };
}
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).toContain("shared as keepShared");
    expect(result).not.toContain("secretDb");
    expect(result).not.toContain("dropServerOnly");
    expect(result).not.toContain("loadSecret");
    expect(result).not.toContain(".query");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("sweeps recursive arrow helpers used only by a server export", () => {
    const result = _stripServerExports(`
const recurse = () => recurse();

export function getStaticProps() {
  recurse();
  return { props: {} };
}

export default function Page() { return null; }
`);
    expect(result).not.toContain("recurse");
    expect(result).toContain("export default function Page");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("sweeps mutually recursive arrow helpers used only by a server export", () => {
    const result = _stripServerExports(`
const first = () => second();
const second = () => first();

export function getStaticProps() {
  first();
  return { props: {} };
}

export default function Page() { return null; }
`);
    expect(result).not.toContain("first");
    expect(result).not.toContain("second");
    expect(result).toContain("export default function Page");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("sweeps dependencies of locally declared re-exported data functions", () => {
    const code = `
import { PRIVATE_TOKEN } from './secrets';

const buildProps = () => ({ props: { token: PRIVATE_TOKEN } });
const getServerSideProps = () => buildProps();

export default function Page() { return null; }
export { getServerSideProps };
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("PRIVATE_TOKEN");
    expect(result).not.toContain("./secrets");
    expect(result).not.toContain("buildProps");
    expect(result).not.toContain("export { getServerSideProps }");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("does not treat shadowed client identifiers as live server references", () => {
    const code = `
import { PRIVATE_TOKEN } from './secrets';

export default function Page(PRIVATE_TOKEN) {
  return PRIVATE_TOKEN;
}

export function getServerSideProps() {
  return { props: { token: PRIVATE_TOKEN } };
}
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("./secrets");
    expect(result).toContain("function Page(PRIVATE_TOKEN)");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("resolves nested class and named-function-expression shadowing", () => {
    const code = `
import { PRIVATE_TOKEN } from './secrets';

export default function Page() {
  class PRIVATE_TOKEN {}
  const factory = function PRIVATE_TOKEN() { return PRIVATE_TOKEN; };
  return [PRIVATE_TOKEN, factory];
}

export function getServerSideProps() {
  return { props: { token: PRIVATE_TOKEN } };
}
`;
    const result = _stripServerExports(code);
    expect(result).not.toContain("./secrets");
    expect(result).toContain("class PRIVATE_TOKEN");
    expect(result).toContain("function PRIVATE_TOKEN()");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("does not over-remove bindings shadowed in loop scope", () => {
    const code = `
import { PRIVATE_TOKEN } from './secrets';

export default function Page() {
  for (const PRIVATE_TOKEN of ['visible']) {
    console.log(PRIVATE_TOKEN);
  }
  return null;
}

export function getServerSideProps() {
  return { props: { token: PRIVATE_TOKEN } };
}
`;
    const result = _stripServerExports(code);
    expect(result).not.toContain("./secrets");
    expect(result).toContain("const PRIVATE_TOKEN of");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("retains computed assignment-key dependencies in preserved code", () => {
    const code = `
import { sharedKey, serverOnly } from './data';
const target = {};
target[sharedKey] = 'visible';
export default function Page() { return target; }
export function getStaticProps() { return { props: { serverOnly } }; }
`;
    const result = _stripServerExports(code);
    expect(result).toContain("sharedKey");
    expect(result).not.toContain("serverOnly");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes classes used only by server data functions", () => {
    const code = `
import secretBase from './secret-base';

class SecretLoader extends secretBase {
  load() { return 'secret'; }
}

export function getServerSideProps() {
  return { props: { value: new SecretLoader().load() } };
}

export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("SecretLoader");
    expect(result).not.toContain("secret-base");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("does not treat class field keys as references to same-named helpers", () => {
    const code = `
import { Component } from 'react';
import { loader, query } from '../lib/db';

async function getPosts() {
  return query('select id, title from posts');
}

export async function getServerSideProps() {
  return { props: { posts: await getPosts(), extra: await loader() } };
}

export default class PostsPage extends Component {
  getPosts = () => this.props.posts;
  static query;
  accessor loader = null;
  render() { return this.getPosts(); }
}
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("../lib/db");
    expect(result).not.toContain("async function getPosts");
    expect(result).toContain("getPosts = () => this.props.posts");
    expect(result).toContain("static query;");
    expect(result).toContain("accessor loader = null;");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps a helper referenced from a computed class field key", () => {
    const code = `
import { query } from '../lib/db';

function getPosts() { return query('posts'); }

export async function getServerSideProps() {
  return { props: { posts: await getPosts() } };
}

export default class PostsPage {
  [getPosts] = true;
}
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).toContain("../lib/db");
    expect(result).toContain("function getPosts()");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("does not treat meta properties or import attribute keys as references", () => {
    const code = `
import data from './data.json' with { type: 'json' };
import { meta, target, type } from '../lib/server-helpers';

export async function getServerSideProps() {
  return { props: { value: meta() + target() + type(data) } };
}

export default function Page() {
  return import.meta.url + String(function f() { return new.target; });
}
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("server-helpers");
    expect(result).not.toContain("data.json");
    expect(result).toContain("import.meta.url");
    expect(result).toContain("new.target");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("partially prunes object destructuring dependencies", () => {
    // Ported from Next.js: test/unit/babel-plugin-next-ssg-transform.test.ts
    const code = `
import fs from 'fs';
import other from 'other';

const { readFile, readdir, access: secretAccess } = fs.promises;
const { a, b, cat: bar, ...secretRest } = other;

export async function getStaticProps() {
  readFile;
  readdir;
  secretAccess;
  b;
  secretRest;
  return { props: {} };
}

export default function Page() { return a + bar; }
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("from 'fs'");
    expect(result).toContain("{ a, cat: bar }");
    expect(result).not.toContain("secretRest");
    expect(result).not.toMatch(/\bb\b/);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("preserves computed object destructuring keys", () => {
    const code = `
import source from 'source';
const key = 'visible';
const { [key]: visible, secret } = source;
export function getStaticProps() { return { props: { secret } }; }
export default function Page() { return visible; }
`;
    const result = _stripServerExports(code);
    expect(result).toContain("{ [key]: visible } = source");
    expect(result).not.toMatch(/\bsecret\b/);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("partially prunes array destructuring dependencies", () => {
    // Ported from Next.js: test/unit/babel-plugin-next-ssg-transform.test.ts
    const code = `
import fs from 'fs';
import other from 'other';

const [secretA, secretB, ...secretRest] = fs.promises;
const [visible, secretTail] = other;

export async function getStaticProps() {
  secretA;
  secretB;
  secretRest;
  secretTail;
  return { props: {} };
}

export default function Page() { return visible; }
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("from 'fs'");
    expect(result).toContain("const [visible] = other");
    expect(result).not.toContain("secretTail");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("preserves array positions when pruning a leading binding", () => {
    const code = `
import source from 'source';
const [secret, visible] = source;
export function getStaticProps() { return { props: { secret } }; }
export default function Page() { return visible; }
`;
    const result = _stripServerExports(code);
    expect(result).toContain("const [, visible] = source");
    expect(result).not.toMatch(/\bsecret\b/);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes assignments rooted in eliminated server bindings", () => {
    const code = `
import secret from './secret';

let getServerSideProps = () => ({ props: {} });
getServerSideProps.config = secret;
getServerSideProps = () => ({ props: { secret } });

export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("./secret");
    expect(result).not.toContain(".config");
    expect(result).not.toContain("props: { secret }");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside an if block", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
let getServerSideProps;
if (process.env.FEATURE) {
  getServerSideProps = async () => ({ props: { key: SIGNING_KEY } });
}
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "

      if (process.env.FEATURE) {
        ;
      }

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside a braceless if", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
let getServerSideProps;
if (process.env.FEATURE) getServerSideProps = async () => ({ props: { key: SIGNING_KEY } });
else getServerSideProps = undefined;
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "

      if (process.env.FEATURE) ;
      else ;

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside a try block", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
export let getStaticProps;
try { getStaticProps = async () => ({ props: { key: SIGNING_KEY } }); } catch {}
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "

      try { ; } catch {}
      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside a switch case", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
let getServerSideProps;
switch (process.env.MODE) {
  case "private":
    getServerSideProps = async () => ({ props: { key: SIGNING_KEY } });
}
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "

      switch (process.env.MODE) {
        case "private":
          ;
      }

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside a logical expression", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
let getServerSideProps;
process.env.FEATURE && (getServerSideProps = async () => ({ props: { key: SIGNING_KEY } }));
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "

      process.env.FEATURE && (void 0);

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside a block-scoped var declaration", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
if (process.env.FEATURE) {
  var getServerSideProps = async () => ({ props: { key: SIGNING_KEY } });
}
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      if (process.env.FEATURE) {
        ;
      }

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside both branches of an if/else", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
if (process.env.FEATURE) {
  var getServerSideProps = async () => ({ props: { key: SIGNING_KEY } });
} else {
  var getServerSideProps = async () => ({ props: { key: SIGNING_KEY.slice(1) } });
}
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      if (process.env.FEATURE) {
        ;
      } else {
        ;
      }

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside a block after a top-level var declaration", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
export var getServerSideProps;
if (process.env.FEATURE) {
  var getServerSideProps = async () => ({ props: { key: SIGNING_KEY } });
}
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "

      if (process.env.FEATURE) {
        ;
      }
      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside a braceless loop body", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
for (const mode of ["private"]) var getServerSideProps = async () => ({ props: { key: SIGNING_KEY, mode } });
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      for (const mode of ["private"]) ;

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside an argument of a kept declaration", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
let getServerSideProps;
const client = connect(SIGNING_KEY), registered = register((getServerSideProps = async () => ({ props: { key: client.key } })));
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "

      const registered = register((void 0));

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside a for-loop head", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
for (var attempt = 0, getServerSideProps = async () => ({ props: { key: SIGNING_KEY } }); attempt < 1; attempt++) {}
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      for (var attempt = 0; attempt < 1; attempt++) {}

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside a member target of a destructuring assignment", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
let getServerSideProps = async () => ({ props: {} });
[getServerSideProps.config] = [SIGNING_KEY];
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "



      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside a destructuring default", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
let getServerSideProps, visible;
[getServerSideProps, visible = (getServerSideProps = async () => ({ props: { key: SIGNING_KEY } }))] = [];
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      let visible;
      [, visible = void 0] = [];

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside a for…of head declaration", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
for (var getServerSideProps of [async () => ({ props: { key: SIGNING_KEY } })]) {}
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "


      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside a bare for…of head", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
let getServerSideProps;
if (process.env.FEATURE) for (getServerSideProps of [async () => ({ props: { key: SIGNING_KEY } })]);
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "

      if (process.env.FEATURE) ;

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned inside a for…in head pattern", () => {
    const code = `import { SIGNING_KEY } from '../lib/server-config';
let getStaticProps;
for ([getStaticProps] in { [SIGNING_KEY]: true }) {}
export { getStaticProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "



      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes nested assignments to helpers that become unused", () => {
    const code = `
import secret from './secret';
let cache;
function Page() { cache = 1; return null; }
export function getStaticProps() {
  if (!cache) { cache = secret; }
  return { props: { cache } };
}
export default Page;
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "


      function Page() { ; return null; }

      export default Page;
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps the value of a dead helper assigned in expression position", () => {
    // Matches Turbopack, which keeps the right-hand side of the assignment.
    const code = `
import { createStore } from './store';
let store;
function useStore() { return store ??= createStore(); }
export function getServerSideProps() { return { props: { store: store ?? null } }; }
export default function Page() { return useStore().value; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      import { createStore } from './store';

      function useStore() { return (createStore()); }

      export default function Page() { return useStore().value; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps nested assignments to a var scoped by a class static block", () => {
    const code = `
import { secret } from './secret';
class Store {
  static {
    var getServerSideProps;
    getServerSideProps = createValue();
    Store.value = getServerSideProps;
  }
}
export async function getServerSideProps() { return { props: { secret } }; }
export default function Page() { return Store.value; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "

      class Store {
        static {
          var getServerSideProps;
          getServerSideProps = createValue();
          Store.value = getServerSideProps;
        }
      }

      export default function Page() { return Store.value; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes a data export assigned in a parameter default next to a body var", () => {
    // A function body's `var` is not visible from its parameter defaults.
    const code = `
import { secret } from './secret';
let getServerSideProps;
function init(value = (getServerSideProps = async () => ({ props: { secret } }))) {
  var getServerSideProps;
  return value;
}
init();
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "


      function init(value = (void 0)) {
        var getServerSideProps;
        return value;
      }
      init();

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps loops whose heads write live bindings", () => {
    const code = `
import { items } from './items';
export function getStaticProps() { return { props: {} }; }
for (const item of items) console.log(item);
for (var other of items) console.log(other);
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      import { items } from './items';

      for (const item of items) console.log(item);
      for (var other of items) console.log(other);
      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("prunes data exports from a loop head and redirects its dead helpers", () => {
    const code = `
let loader, visible;
for ([loader, visible] of [[0, 1]]) console.log(visible);
for (var [getStaticProps = loader, other] of [[0, 1]]) console.log(other);
export { getStaticProps };
export default function Page() { return visible + other; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      let visible;
      for ([({ x: 0 }).x, visible] of [[0, 1]]) console.log(visible);
      for (var [, other] of [[0, 1]]) console.log(other);

      export default function Page() { return visible + other; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("drops the dependencies of pruned destructuring defaults in an assignment", () => {
    const code = `import secret from './secret';
let getServerSideProps, visible;
({ getServerSideProps = secret, visible } = source);
export { getServerSideProps };
export default function Page() { return visible; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      let visible;
      ({ visible } = source);

      export default function Page() { return visible; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("drops the dependencies of pruned destructuring defaults in a declaration", () => {
    const code = `import secret from './secret';
export const { getStaticProps = secret, visible } = source;
export default function Page() { return visible; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      export const { visible } = source;
      export default function Page() { return visible; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps writes to a catch binding in a var redeclaration", () => {
    const code = `var getStaticProps;
try { throw []; } catch (getStaticProps) {
  for (var getStaticProps of getStaticProps) {}
}
export { getStaticProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      try { throw []; } catch (getStaticProps) {
        for (var getStaticProps of getStaticProps) {}
      }

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps writes to a catch binding in a parameter default", () => {
    const code = `export let getServerSideProps;
try { throw {}; } catch ({ getServerSideProps, fallback = (getServerSideProps = 1) }) {
  console.log(getServerSideProps, fallback);
}
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      try { throw {}; } catch ({ getServerSideProps, fallback = (getServerSideProps = 1) }) {
        console.log(getServerSideProps, fallback);
      }
      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("prunes pattern targets in an assignment that die in a later pass", () => {
    const code = `import secret from './secret';
let getServerSideProps, helper, live;
[getServerSideProps = helper, helper = secret, live] = [];
export { getServerSideProps };
export default function Page() { return live; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      let live;
      [, , live] = [];

      export default function Page() { return live; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("prunes pattern targets in a loop head that die in a later pass", () => {
    const code = `import secret from './secret';
let getServerSideProps, helper, live;
for ([getServerSideProps = helper, helper = secret, live] of [[]]);
export { getServerSideProps };
export default function Page() { return live; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      let live;
      for ([, , live] of [[]]);

      export default function Page() { return live; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps a binding read by a switch discriminant next to a case-scoped shadow", () => {
    const code = `
import secret from './secret';
if (flag) var loader = secret;
switch (consume(loader)) { case 0: let loader; }
export { loader as getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      import secret from './secret';
      if (flag) var loader = secret;
      switch (consume(loader)) { case 0: let loader; }

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps a destructuring initializer that a surviving target at the top level reads", () => {
    const code = `import source from './source';
var { getServerSideProps, visible } = source;
export { getServerSideProps };
export default function Page() { return visible; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "import source from './source';
      var { visible } = source;

      export default function Page() { return visible; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps a destructuring initializer that a surviving target in a block reads", () => {
    const code = `import source from './source';
if (flag) { var { getServerSideProps, visible } = source; }
export { getServerSideProps };
export default function Page() { return visible; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "import source from './source';
      if (flag) { var { visible } = source; }

      export default function Page() { return visible; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps the catch-bound target of a var declarator", () => {
    const code = `
import secret from './secret';
var getServerSideProps, helper = secret;
getServerSideProps = () => helper;
try { throw 0; } catch (helper) {
  var [getServerSideProps, helper] = [null, 42];
  console.log(helper);
}
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "



      try { throw 0; } catch (helper) {
        var [, helper] = [null, 42];
        console.log(helper);
      }

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps loops whose heads write only dead helpers running", () => {
    const code = `
let helper, count = 0;
for (helper of [1, 2]) count++;
for (var other in { a: 1 }) count++;
export function getStaticProps() { return { props: { helper, other } }; }
export default function Page() { return count; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      let count = 0;
      for (({ x: 0 }).x of [1, 2]) count++;
      for (var other in { a: 1 }) count++;

      export default function Page() { return count; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps the destructuring reads of a helper-only loop head", () => {
    const code = `
let helper, reads = 0;
const value = { get secret() { reads++; return 1; }, get other() { reads++; return 2; } };
for ({ secret: helper, other: helper = reads } of [value]) {}
for (var { secret: kept, other = reads } of [value]) {}
for ({ helper } of [value]) {}
export function getStaticProps() { return { props: { helper, kept, other } }; }
export default function Page() { return reads; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      let reads = 0;
      const value = { get secret() { reads++; return 1; }, get other() { reads++; return 2; } };
      for ({ secret: ({ x: 0 }).x, other: ({ x: 0 }).x = reads } of [value]) {}
      for (var { secret: kept, other: other = reads } of [value]) {}
      for ({ helper: ({ x: 0 }).x } of [value]) {}

      export default function Page() { return reads; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps the dependencies of helper defaults in a pruned var loop head", () => {
    const code = `
import secret from "./secret";
for (var [getStaticProps = () => ({ props: { helper } }), helper = secret, live] of [[, , 1]]) {}
export { getStaticProps };
export default function Page() { return live; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      import secret from "./secret";
      for (var [, helper = secret, live] of [[, , 1]]) {}

      export default function Page() { return live; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("rewrites a helper-only loop head without introducing a binding", () => {
    // Direct eval can name any binding, so the throwaway target is a member of a
    // fresh object rather than a generated identifier.
    const code = `
let helper, values = [];
for (helper of [1, 2]) values.push(eval("__vinext_\\u0075nused"));
export function getStaticProps() { return { props: { helper } }; }
export default function Page() { return values; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      let values = [];
      for (({ x: 0 }).x of [1, 2]) values.push(eval("__vinext_\\u0075nused"));

      export default function Page() { return values; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps helpers written through member targets in patterns and loop heads", () => {
    // A member target can run a setter, so it reads its root.
    const code = `
let total = 0;
const helper = { set value(v) { total += v; } };
for (helper.value of [1, 2]) {}
[helper.value] = [3];
export function getStaticProps() { return { props: { helper } }; }
export default function Page() { return total; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      let total = 0;
      const helper = { set value(v) { total += v; } };
      for (helper.value of [1, 2]) {}
      [helper.value] = [3];

      export default function Page() { return total; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("prunes the module targets of a var declarator that also writes a catch binding", () => {
    const code = `
import secret from './secret';
var getServerSideProps;
try { throw 0; } catch (error) {
  var [getServerSideProps = secret, error] = [, 42];
  console.log(error);
}
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "


      try { throw 0; } catch (error) {
        var [, error] = [, 42];
        console.log(error);
      }

      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes destructuring co-targets that only the data export reads", () => {
    const code = `
import secret from './secret';
const [getServerSideProps, helper] = [() => ({ props: { helper } }), secret];
export { getServerSideProps };
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "



      export default function Page() { return null; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps a helper shared with the client when the client use is in a catch clause", () => {
    const code = `import { format } from "./format";
const label = (value) => format(value);
let getServerSideProps;
if (process.env.ENABLED) {
  getServerSideProps = async () => ({ props: { value: label(1) } });
}
export { getServerSideProps };
export default function Page() {
  try { throw new Error("x"); } catch (label) { void label; }
  return label(2);
}
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "import { format } from "./format";
      const label = (value) => format(value);

      if (process.env.ENABLED) {
        ;
      }

      export default function Page() {
        try { throw new Error("x"); } catch (label) { void label; }
        return label(2);
      }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps a helper shared with the client when the client use is in a switch", () => {
    const code = `import { format } from "./format";
const label = (value) => format(value);
let getServerSideProps;
if (process.env.ENABLED) {
  getServerSideProps = async () => ({ props: { value: label(1) } });
}
export { getServerSideProps };
export default function Page() {
  switch (label(3)) {
    case "a": const label = 0; return String(label);
    default: return "b";
  }
}
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "import { format } from "./format";
      const label = (value) => format(value);

      if (process.env.ENABLED) {
        ;
      }

      export default function Page() {
        switch (label(3)) {
          case "a": const label = 0; return String(label);
          default: return "b";
        }
      }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps a helper shared with the client when the client use is in a class static block", () => {
    const code = `import { format } from "./format";
const label = (value) => format(value);
let getServerSideProps;
if (process.env.ENABLED) {
  getServerSideProps = async () => ({ props: { value: label(1) } });
}
export { getServerSideProps };
export default function Page() {
  class Widget { static { var label = 0; void label; } static value = label(5); }
  return Widget.value;
}
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "import { format } from "./format";
      const label = (value) => format(value);

      if (process.env.ENABLED) {
        ;
      }

      export default function Page() {
        class Widget { static { var label = 0; void label; } static value = label(5); }
        return Widget.value;
      }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps a helper shared with the client when the client use is in a nested var", () => {
    const code = `import { format } from "./format";
const label = (value) => format(value);
let getServerSideProps;
if (process.env.ENABLED) {
  getServerSideProps = async () => ({ props: { value: label(1) } });
}
export { getServerSideProps };
export default function Page() {
  if (Math.random() > 2) { var label2 = label(6); }
  function inner() { if (true) { var label = 1; } return label; }
  return String(inner()) + label2;
}
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "import { format } from "./format";
      const label = (value) => format(value);

      if (process.env.ENABLED) {
        ;
      }

      export default function Page() {
        if (Math.random() > 2) { var label2 = label(6); }
        function inner() { if (true) { var label = 1; } return label; }
        return String(inner()) + label2;
      }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps a helper shared with the client when the client use is in a loop", () => {
    const code = `import { format } from "./format";
const label = (value) => format(value);
let getServerSideProps;
if (process.env.ENABLED) {
  getServerSideProps = async () => ({ props: { value: label(1) } });
}
export { getServerSideProps };
export default function Page() {
  let out = "";
  for (const label of [1]) out += label;
  for (let i = 0; i < 1; i++) out += label(i);
  return out;
}
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "import { format } from "./format";
      const label = (value) => format(value);

      if (process.env.ENABLED) {
        ;
      }

      export default function Page() {
        let out = "";
        for (const label of [1]) out += label;
        for (let i = 0; i < 1; i++) out += label(i);
        return out;
      }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps a helper shared with the client when the client use is in a parameter default", () => {
    const code = `import { format } from "./format";
const label = (value) => format(value);
let getServerSideProps;
if (process.env.ENABLED) {
  getServerSideProps = async () => ({ props: { value: label(1) } });
}
export { getServerSideProps };
export default function Page() {
  const read = (label = 1) => label;
  return label(read());
}
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "import { format } from "./format";
      const label = (value) => format(value);

      if (process.env.ENABLED) {
        ;
      }

      export default function Page() {
        const read = (label = 1) => label;
        return label(read());
      }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps the client half of a try block that also assigns the data export", () => {
    const code = `import { format } from "./format";
const label = (value) => format(value);
let cache;
let getServerSideProps;
try {
  getServerSideProps = async () => ({ props: { value: label(1) } });
  cache = label(2);
} catch {}
export { getServerSideProps };
export default function Page() { return cache; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "import { format } from "./format";
      const label = (value) => format(value);
      let cache;

      try {
        ;
        cache = label(2);
      } catch {}

      export default function Page() { return cache; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps the client half of a switch case that also assigns the data export", () => {
    const code = `import { format } from "./format";
const label = (value) => format(value);
let cache;
let getServerSideProps;
switch (process.env.MODE) {
  case "ssr":
    getServerSideProps = async () => ({ props: { value: label(1) } });
    cache = label(2);
    break;
}
export { getServerSideProps };
export default function Page() { return cache; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "import { format } from "./format";
      const label = (value) => format(value);
      let cache;

      switch (process.env.MODE) {
        case "ssr":
          ;
          cache = label(2);
          break;
      }

      export default function Page() { return cache; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps the client half of a class static block that also assigns the data export", () => {
    const code = `import { format } from "./format";
const label = (value) => format(value);
let cache;
let getServerSideProps;
class Init {
  static {
    getServerSideProps = async () => ({ props: { value: label(1) } });
    cache = label(2);
  }
}
export { getServerSideProps };
export default function Page() { return cache; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "import { format } from "./format";
      const label = (value) => format(value);
      let cache;

      class Init {
        static {
          ;
          cache = label(2);
        }
      }

      export default function Page() { return cache; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps the client half of a block with nested vars that also assigns the data export", () => {
    const code = `import { format } from "./format";
const label = (value) => format(value);
let cache;
if (process.env.ENABLED) {
  var getServerSideProps = async () => ({ props: { value: label(1) } });
  var nested = label(2);
  cache = nested;
}
export { getServerSideProps };
export default function Page() { return cache; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "import { format } from "./format";
      const label = (value) => format(value);
      let cache;
      if (process.env.ENABLED) {
        ;
        var nested = label(2);
        cache = nested;
      }

      export default function Page() { return cache; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps the client half of a loop body that also assigns the data export", () => {
    const code = `import { format } from "./format";
const label = (value) => format(value);
let cache;
let getServerSideProps;
for (const mode of ["ssr"]) {
  if (mode) getServerSideProps = async () => ({ props: { value: label(1) } });
  cache = label(2);
}
export { getServerSideProps };
export default function Page() { return cache; }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "import { format } from "./format";
      const label = (value) => format(value);
      let cache;

      for (const mode of ["ssr"]) {
        if (mode) ;
        cache = label(2);
      }

      export default function Page() { return cache; }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps nested assignments to shadowing locals", () => {
    const code = `
import { visible } from './visible';
let getServerSideProps;
function helper(getServerSideProps) {
  getServerSideProps = visible;
  return getServerSideProps;
}
export { getServerSideProps };
export default function Page() { return helper(); }
`;
    const result = _stripServerExports(code);
    expect(result).toMatchInlineSnapshot(`
      "
      import { visible } from './visible';

      function helper(getServerSideProps) {
        getServerSideProps = visible;
        return getServerSideProps;
      }

      export default function Page() { return helper(); }
      "
    `);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("removes Babel-style memoized helpers used only by data exports", () => {
    // Ported from Next.js:
    // crates/next-custom-transforms/tests/fixture/strip-page-exports/getStaticProps/support-babel-style-memoized-function
    const code = `
function loadSecret() {
  loadSecret = function () {};
  return loadSecret.apply(this, arguments);
}
export function getStaticProps() {
  loadSecret;
  return { props: {} };
}
export default function Page() { return null; }
`;
    const result = _stripServerExports(code);
    expect(result).not.toContain("loadSecret");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("retains dependencies shared with preserved exports", () => {
    // Ported from Next.js:
    // crates/next-custom-transforms/tests/fixture/strip-page-exports/getStaticProps/not-remove-import-used-in-other-export
    const code = `
import { shared, serverOnly } from 'thing';
export function otherExport() { return shared + serverOnly; }
export function getStaticProps() { return { props: { serverOnly } }; }
export default function Page() { return shared; }
`;
    const result = _stripServerExports(code);
    expect(result).toContain("shared");
    expect(result).toContain("serverOnly");
    expect(result).toContain("otherExport");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("partially prunes array destructuring assignments", () => {
    // Ported from Next.js:
    // crates/next-custom-transforms/tests/fixture/strip-page-exports/getStaticProps/destructuring-assignment-array
    const code = `
import fs from 'fs';
import other from 'other';
let secretA, secretB, secretRest;
[secretA, secretB, ...secretRest] = fs.promises;
let visible, secretTail;
[visible, secretTail] = other;

export async function getStaticProps() {
  secretA; secretB; secretRest; secretTail;
  return { props: {} };
}
export default function Page() { return visible; }
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("from 'fs'");
    expect(result).toContain("[visible] = other");
    expect(result).not.toContain("secretTail");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("preserves array positions in destructuring assignments", () => {
    const code = `
import source from 'source';
let secret, visible;
[secret, visible] = source;
export function getStaticProps() { return { props: { secret } }; }
export default function Page() { return visible; }
`;
    const result = _stripServerExports(code);
    expect(result).toContain("[, visible] = source");
    expect(result).not.toMatch(/\bsecret\b/);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("keeps pruned object destructuring assignments parenthesized", () => {
    const code = `
import source from 'source';
const key = 'visible';
let visible, secret;
({ [key]: visible, secret } = source);
export function getStaticProps() { return { props: { secret } }; }
export default function Page() { return visible; }
`;
    const result = _stripServerExports(code);
    expect(result).toContain("({ [key]: visible } = source);");
    expect(result).not.toMatch(/\bsecret\b/);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("preserves import attributes when pruning import specifiers", () => {
    const code = `
import { visible, secret } from './data.json' with { type: 'json' };
export function getStaticProps() { return { props: { secret } }; }
export default function Page() { return visible; }
`;
    const result = _stripServerExports(code);
    expect(result).toContain("import { visible } from './data.json' with { type: 'json' };");
    expect(result).not.toMatch(/\bsecret\b/);
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("preserves export attributes when pruning re-export specifiers", () => {
    const code = `
export { visible, getStaticProps } from './data.json' with { type: 'json' };
`;
    const result = _stripServerExports(code);
    expect(result).toContain("export { visible } from './data.json' with { type: 'json' };");
    expect(result).not.toContain("getStaticProps");
    expect(() => parseAst(result!)).not.toThrow();
  });

  it("handles strings containing braces", () => {
    const code = `
export default function Page({ msg }) {
  return msg;
}

export async function getServerSideProps() {
  const msg = "Hello {world}";
  return { props: { msg } };
}
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("getServerSideProps");
    expect(result).not.toContain("Hello {world}");
  });

  it("handles regex literals in function body", () => {
    // The old skipBalanced function didn't handle regex literals,
    // causing premature function body termination.
    const code = `
export default function Page() {
  return null;
}

export function getServerSideProps() {
  const pattern = /\\{[^}]+\\}/;
  return { props: {} };
}
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("getServerSideProps");
    expect(result).not.toContain("pattern");
  });

  it("handles expression-body arrows with semicolons in strings", () => {
    const code = `
export default function Page() {
  return null;
}

export const getStaticPaths = () => [
  { params: { id: 'a;b' } },
];
`;
    const result = _stripServerExports(code);
    expect(result).not.toBeNull();
    expect(result).not.toContain("getStaticPaths");
    expect(result).not.toContain("a;b");
  });
});

// ─── getClientTreeshakeConfig ─────────────────────────────────────────────────

describe("getClientTreeshakeConfig", () => {
  it("returns Rolldown treeshake config without a Rollup preset", () => {
    const config = getClientTreeshakeConfig();
    expect(config).toEqual({
      moduleSideEffects: "no-external",
    });
  });
});

// ─── createRscFrameworkChunkOutputConfig ──────────────────────────────────────

describe("createRscFrameworkChunkOutputConfig", () => {
  it("returns Rolldown codeSplitting, not the deprecated advancedChunks", () => {
    const config = createRscFrameworkChunkOutputConfig();
    expect(config).not.toHaveProperty("advancedChunks");
    expect(config).not.toHaveProperty("manualChunks");
    expect(config).toEqual({
      sanitizeFileName: sanitizeRscChunkFileName,
      codeSplitting: {
        groups: [
          {
            name: "framework",
            test: RSC_FRAMEWORK_CHUNK_TEST,
            entriesAware: true,
          },
        ],
      },
    });
  });

  it("removes virtual-id markers without changing ordinary chunk names", () => {
    expect(
      sanitizeRscChunkFileName(
        "framework~\\0virtual_vinext-response-stage~\0virtual_vinext-request-stage.js",
      ),
    ).toBe("framework~virtual_vinext-response-stage~_virtual_vinext-request-stage.js");
    expect(sanitizeRscChunkFileName("bad:name\\chunk/part?.js")).toBe("bad_name_chunk_part_.js");
    expect(sanitizeRscChunkFileName("framework-a1b2c3.js")).toBe("framework-a1b2c3.js");
  });
});

describe("createMultiStageChunkFileNames", () => {
  it("keeps router stage chunks beside the server entry", () => {
    const fileName = createMultiStageChunkFileNames("_next/static", undefined);
    expect(fileName({ name: "app-router-entry" } as never)).toBe("app-router-entry-[hash].js");
    expect(fileName({ name: "pages-router-entry" } as never)).toBe("pages-router-entry-[hash].js");
    expect(fileName({ name: "app-response-stage-entry" } as never)).toBe(
      "app-response-stage-entry-[hash].js",
    );
    expect(fileName({ name: "pages-request-stage-entry" } as never)).toBe(
      "pages-request-stage-entry-[hash].js",
    );
    expect(fileName({ name: "pages-response-stage-entry" } as never)).toBe(
      "pages-response-stage-entry-[hash].js",
    );
    expect(fileName({ name: "_virtual_vinext-rsc-entry" } as never)).toBe(
      "_virtual_vinext-rsc-entry-[hash].js",
    );
    expect(fileName({ name: "_virtual_vinext-response-stage" } as never)).toBe(
      "_virtual_vinext-response-stage-[hash].js",
    );
    expect(fileName({ name: "vinext-stage-runtime~virtual_vinext-response-stage" } as never)).toBe(
      "vinext-stage-runtime~virtual_vinext-response-stage-[hash].js",
    );
    expect(fileName({ name: "_virtual_vinext-request-stage" } as never)).toBe(
      "_virtual_vinext-request-stage-[hash].js",
    );
    expect(fileName({ name: "vinext-stage-runtime~virtual_vinext-request-stage" } as never)).toBe(
      "vinext-stage-runtime~virtual_vinext-request-stage-[hash].js",
    );
    expect(fileName({ name: "request-runtime" } as never)).toBe(
      "_next/static/request-runtime-[hash].js",
    );
    expect(fileName({ name: "runtime~\\0virtual_stage" } as never)).toBe(
      "_next/static/runtime~virtual_stage-[hash].js",
    );
    expect(
      fileName({
        moduleIds: ["/repo/packages/vinext/src/server/app-ssr-entry.ts"],
        name: "vinext-stage-runtime~index",
      } as never),
    ).toBe("vinext-stage-runtime~index-[hash].js");
  });

  it("preserves a host-provided chunk filename function", () => {
    let calls = 0;
    const existing = (chunk: { name: string }) => {
      calls += 1;
      return `host/${chunk.name}.js`;
    };
    const fileName = createMultiStageChunkFileNames("_next/static", existing as never);
    expect(fileName({ name: "ordinary" } as never)).toBe("host/ordinary.js");
    expect(fileName({ name: "runtime~\\0virtual_stage" } as never)).toBe(
      "host/runtime~virtual_stage.js",
    );
    expect(calls).toBe(2);
  });

  it("emits independent stages without renaming resolved host inputs", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;

    for (const hostInput of ["virtual:host-main", ["virtual:host-main", "virtual:host-admin"]]) {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-http-stage-inputs-"));
      try {
        await fsp.symlink(
          path.resolve(import.meta.dirname, "../node_modules"),
          path.join(root, "node_modules"),
          "junction",
        );
        await fsp.mkdir(path.join(root, "src"), { recursive: true });
        const files = {
          "virtual:host-admin": path.join(root, "src/admin.ts"),
          "virtual:host-main": path.join(root, "src/worker.ts"),
        };
        await Promise.all([
          fsp.writeFile(files["virtual:host-main"], 'export const host = "main";\n'),
          fsp.writeFile(files["virtual:host-admin"], 'export const host = "admin";\n'),
          fsp.writeFile(path.join(root, "src/request-stage.ts"), "export default {};\n"),
          fsp.writeFile(path.join(root, "src/response-stage.ts"), "export default {};\n"),
        ]);
        const entries = {
          request: path.join(root, "src/request-stage.ts"),
          response: path.join(root, "src/response-stage.ts"),
        };
        const builder = await createBuilder({
          root,
          configFile: false,
          plugins: [
            {
              name: "resolve-host-inputs",
              enforce: "pre",
              resolveId(id) {
                return files[id as keyof typeof files];
              },
            },
            vinext({
              disableAppRouter: true,
              cache: {
                cdn: {
                  adapter: "/adapter/cache.js",
                  output: { entries, entry: entries.request, type: "multi-stage" },
                },
              },
            }),
          ],
          build: {
            outDir: "dist",
            rolldownOptions: {
              input: hostInput,
              output: { entryFileNames: "[name].js" },
            },
            ssr: true,
          },
          logLevel: "silent",
        });

        await builder.buildApp();

        const outputFiles = await fsp.readdir(path.join(root, "dist"), { recursive: true });
        const outputBasenames = outputFiles.map((file) => path.basename(file));
        expect(outputBasenames).toContain("worker.js");
        expect(outputBasenames.includes("admin.js")).toBe(Array.isArray(hostInput));
        expect(
          outputBasenames.some((file) => /^vinext-request-stage-.+\.[cm]?js$/.test(file)),
          outputBasenames.join("\n"),
        ).toBe(true);
        expect(
          outputBasenames.some((file) => /^vinext-response-stage-.+\.[cm]?js$/.test(file)),
        ).toBe(true);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    }
  }, 30_000);

  it.each(["cjs", "commonjs", "iife", "umd"] as const)(
    "rejects %s output before emitting independent stages",
    async (format) => {
      const vinext = (await import("../packages/vinext/src/index.js")).default;
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-http-stage-format-"));
      try {
        await fsp.mkdir(path.join(root, "src"), { recursive: true });
        const hostEntry = path.join(root, "src/worker.ts");
        const entries = {
          request: path.join(root, "src/request-stage.ts"),
          response: path.join(root, "src/response-stage.ts"),
        };
        await Promise.all([
          fsp.writeFile(hostEntry, 'export const host = "main";\n'),
          fsp.writeFile(entries.request, "export default {};\n"),
          fsp.writeFile(entries.response, "export default {};\n"),
        ]);
        const builder = await createBuilder({
          root,
          configFile: false,
          plugins: [
            vinext({
              disableAppRouter: true,
              cache: {
                cdn: {
                  adapter: "/adapter/cache.js",
                  output: { entries, entry: entries.request, type: "multi-stage" },
                },
              },
            }),
          ],
          build: {
            outDir: "dist",
            rolldownOptions: { input: hostEntry, output: { format } },
            ssr: true,
          },
          logLevel: "silent",
        });

        await expect(builder.buildApp()).rejects.toThrow(
          `[vinext] Multi-stage output requires an ES module format; ${JSON.stringify(format)} cannot represent independently deployable request and response entries.`,
        );
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps every App response-stage output self-contained across output arrays", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-stage-output-array-"));
    try {
      await fsp.symlink(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(root, "node_modules"),
        "junction",
      );
      await Promise.all([
        fsp.mkdir(path.join(root, "app"), { recursive: true }),
        fsp.mkdir(path.join(root, "stage"), { recursive: true }),
      ]);
      await Promise.all([
        fsp.writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module" })),
        fsp.writeFile(
          path.join(root, "app/layout.tsx"),
          "export default function Layout({ children }) { return <html><body>{children}</body></html>; }\n",
        ),
        fsp.writeFile(
          path.join(root, "app/page.tsx"),
          "export default function Page() { return <main>page</main>; }\n",
        ),
        fsp.writeFile(
          path.join(root, "stage/adapter.ts"),
          "export default function createAdapter() { return { ownsBackgroundRevalidation: false, async get() { return null; }, async set() {}, buildResponseHeaders() { return {}; }, async revalidateTag() {} }; }\n",
        ),
        fsp.writeFile(
          path.join(root, "stage/request.ts"),
          'export const load = () => import("virtual:vinext-request-stage"); export default {};\n',
        ),
        fsp.writeFile(
          path.join(root, "stage/response.ts"),
          'export const load = () => import("virtual:vinext-response-stage"); export default {};\n',
        ),
      ]);

      const requestEntry = path.join(root, "stage/request.ts");
      const responseEntry = path.join(root, "stage/response.ts");
      const outputDirs = ["common", "esm", "second"].map((name) => path.join(root, "dist", name));
      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [
          vinext({
            appDir: root,
            rscOutDir: outputDirs[0],
            cache: {
              cdn: {
                adapter: path.join(root, "stage/adapter.ts"),
                output: {
                  entries: { request: requestEntry, response: responseEntry },
                  entry: requestEntry,
                  type: "multi-stage",
                },
              },
            },
          }),
        ],
        environments: {
          rsc: {
            build: {
              manifest: true,
              rolldownOptions: {
                output: [
                  { dir: outputDirs[1], format: "es" },
                  { dir: outputDirs[2], format: "es" },
                ],
              },
            },
          },
        },
        logLevel: "silent",
      });

      await builder.buildApp();

      for (const [index, outputDir] of outputDirs.entries()) {
        await expect(
          fsp.readFile(path.join(outputDir, "vinext-client-assets.js"), "utf8"),
        ).resolves.toContain("export default");
        const outputFiles = await fsp.readdir(outputDir, { recursive: true });
        const responseStageFile = outputFiles.find((file) =>
          /^vinext-response-stage-.+\.js$/.test(path.basename(file)),
        );
        expect(responseStageFile).toBeDefined();
        const responseStage = (await import(
          `${pathToFileURL(path.join(outputDir, responseStageFile!)).href}?output=${index}`
        )) as { load(): Promise<unknown> };
        await expect(responseStage.load()).resolves.toBeDefined();
      }

      const canonicalServerDir = path.join(root, "dist/server");
      await fsp.writeFile(
        path.join(canonicalServerDir, "vinext-prerender.json"),
        JSON.stringify({
          buildId: "test",
          pregeneratedConcretePaths: [["/blog/:slug", ["/blog/post-a"]]],
        }),
      );
      injectPregeneratedConcretePaths(
        root,
        path.join(outputDirs[0], "index.js"),
        canonicalServerDir,
        [outputDirs[0]],
      );
      for (const outputDir of outputDirs) {
        await expect(
          fsp.readFile(path.join(outputDir, "__vinext_pregenerated_concrete_paths.js"), "utf8"),
        ).resolves.toContain("/blog/post-a");
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
    // A full App Router buildApp(), like the other buildApp() tests' budget:
    // a minimal App build measured ~33 s alone on the dev machine.
  }, 120_000);

  it("keeps every Pages response-stage output self-contained across output arrays", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-pages-stage-output-array-"));
    try {
      await fsp.symlink(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(root, "node_modules"),
        "junction",
      );
      await Promise.all([
        fsp.mkdir(path.join(root, "pages"), { recursive: true }),
        fsp.mkdir(path.join(root, "stage"), { recursive: true }),
      ]);
      await Promise.all([
        fsp.writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module" })),
        fsp.writeFile(
          path.join(root, "pages/index.tsx"),
          "export default function Page() { return <main>page</main>; }\n",
        ),
        fsp.writeFile(
          path.join(root, "stage/adapter.ts"),
          "export default function createAdapter() { return { ownsBackgroundRevalidation: false, async get() { return null; }, async set() {}, buildResponseHeaders() { return {}; }, async revalidateTag() {} }; }\n",
        ),
        fsp.writeFile(
          path.join(root, "stage/request.ts"),
          'export const load = () => import("virtual:vinext-request-stage"); export default {};\n',
        ),
        fsp.writeFile(
          path.join(root, "stage/response.ts"),
          'export const load = () => import("virtual:vinext-response-stage"); export default {};\n',
        ),
      ]);

      const requestEntry = path.join(root, "stage/request.ts");
      const responseEntry = path.join(root, "stage/response.ts");
      const outputDirs = ["esm", "second"].map((name) => path.join(root, "dist", name));
      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [
          vinext({
            disableAppRouter: true,
            cache: {
              cdn: {
                adapter: path.join(root, "stage/adapter.ts"),
                output: {
                  entries: { request: requestEntry, response: responseEntry },
                  entry: requestEntry,
                  type: "multi-stage",
                },
              },
            },
          }),
        ],
        build: {
          outDir: path.join(root, "dist/common"),
          rolldownOptions: {
            input: requestEntry,
            output: outputDirs.map((dir) => ({ dir, format: "es" as const })),
          },
          ssr: true,
        },
        logLevel: "silent",
      });

      await builder.buildApp();

      for (const [index, outputDir] of outputDirs.entries()) {
        await expect(
          fsp.readFile(path.join(outputDir, "vinext-client-assets.js"), "utf8"),
        ).resolves.toContain("export default");
        const outputFiles = await fsp.readdir(outputDir, { recursive: true });
        // The browser `client` environment inherits top-level `build.ssr` in
        // buildApp(); only the `ssr` environment may emit the stage entry.
        const responseStageFiles = outputFiles.filter((file) =>
          /^vinext-response-stage-.+\.js$/.test(path.basename(file)),
        );
        expect(responseStageFiles).toHaveLength(1);
        const responseStage = (await import(
          `${pathToFileURL(path.join(outputDir, responseStageFiles[0]!)).href}?output=${index}`
        )) as { load(): Promise<unknown> };
        await expect(responseStage.load()).resolves.toBeDefined();
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps transform-only response-stage outputs self-contained across output arrays", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-stage-host-output-array-"));
    try {
      await fsp.symlink(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(root, "node_modules"),
        "junction",
      );
      await Promise.all([
        fsp.mkdir(path.join(root, "app"), { recursive: true }),
        fsp.mkdir(path.join(root, "stage"), { recursive: true }),
      ]);
      const hostEntry = path.join(root, "stage/host.ts");
      await Promise.all([
        fsp.writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module" })),
        fsp.writeFile(
          path.join(root, "app/layout.tsx"),
          "export default function Layout({ children }) { return <html><body>{children}</body></html>; }\n",
        ),
        fsp.writeFile(
          path.join(root, "app/page.tsx"),
          "export default function Page() { return <main>page</main>; }\n",
        ),
        fsp.writeFile(
          path.join(root, "stage/adapter.ts"),
          "export default function createAdapter() { return { ownsBackgroundRevalidation: false, async get() { return null; }, async set() {}, buildResponseHeaders() { return {}; }, async revalidateTag() {} }; }\n",
        ),
        fsp.writeFile(
          hostEntry,
          'export const loadResponse = () => import("virtual:vinext-response-stage"); export default {};\n',
        ),
      ]);

      const outputDirs = ["common", "esm", "second"].map((name) => path.join(root, "dist", name));
      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [
          vinext({
            appDir: root,
            rscOutDir: outputDirs[0],
            cache: {
              cdn: {
                adapter: path.join(root, "stage/adapter.ts"),
                output: {
                  entry: hostEntry,
                  transformHostEntry({ code, id }) {
                    return id === hostEntry ? code : null;
                  },
                  type: "multi-stage",
                },
              },
            },
          }),
        ],
        environments: {
          rsc: {
            build: {
              manifest: true,
              rolldownOptions: {
                output: [
                  { dir: outputDirs[1], format: "es" },
                  { dir: outputDirs[2], format: "es" },
                ],
              },
            },
          },
        },
        logLevel: "silent",
      });

      await builder.buildApp();

      for (const [index, outputDir] of outputDirs.entries()) {
        await expect(
          fsp.readFile(path.join(outputDir, "vinext-client-assets.js"), "utf8"),
        ).resolves.toContain("export default");
        const outputFiles = (await fsp.readdir(outputDir, { recursive: true })).filter((file) =>
          file.endsWith(".js"),
        );
        const responseStageFile = (
          await Promise.all(
            outputFiles.map(async (file) => [
              file,
              await fsp.readFile(path.join(outputDir, file), "utf8"),
            ]),
          )
        ).find(([, source]) => source.includes("vinext-client-assets.js"))?.[0];
        expect(responseStageFile).toBeDefined();
        await expect(
          import(`${pathToFileURL(path.join(outputDir, responseStageFile!)).href}?output=${index}`),
        ).resolves.toBeDefined();
      }

      const canonicalServerDir = path.join(root, "dist/server");
      await fsp.writeFile(
        path.join(canonicalServerDir, "vinext-prerender.json"),
        JSON.stringify({
          buildId: "test",
          pregeneratedConcretePaths: [["/blog/:slug", ["/blog/post-a"]]],
        }),
      );
      injectPregeneratedConcretePaths(
        root,
        path.join(outputDirs[0], "index.js"),
        canonicalServerDir,
        [outputDirs[0]],
      );
      for (const outputDir of outputDirs) {
        await expect(
          fsp.readFile(path.join(outputDir, "__vinext_pregenerated_concrete_paths.js"), "utf8"),
        ).resolves.toContain("/blog/post-a");
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
    // A full App Router buildApp(), budgeted like the test above.
  }, 120_000);

  it("applies App stage isolation only to the RSC environment", async () => {
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-stage-output-hooks-"));
    try {
      await fsp.symlink(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(root, "node_modules"),
        "junction",
      );
      await fsp.mkdir(path.join(root, "app"), { recursive: true });
      await fsp.writeFile(
        path.join(root, "app/page.tsx"),
        "export default function Page() { return <main>page</main>; }\n",
      );
      const entries = {
        request: path.join(root, "request-stage.ts"),
        response: path.join(root, "response-stage.ts"),
      };
      const plugins = vinext({
        appDir: root,
        cache: {
          cdn: {
            adapter: "/adapter/cache.js",
            output: { entries, entry: entries.request, type: "multi-stage" },
          },
        },
      });
      const configPlugin = plugins.find(
        (plugin: any) => plugin.name === "vinext:config" && typeof plugin.config === "function",
      );
      const outputPlugin = plugins.find(
        (plugin: any) => plugin.name === "vinext:multi-stage-server-output",
      );
      expect(configPlugin).toBeDefined();
      expect(outputPlugin).toBeDefined();
      await (configPlugin as any).config(
        { build: {}, plugins: [], root },
        { command: "build", mode: "production" },
      );

      const ssrEmit = vi.fn();
      const ssrContext = {
        emitFile: ssrEmit,
        environment: { config: { build: { ssr: true } }, name: "ssr" },
      };
      await (outputPlugin as any).buildStart.call(ssrContext);
      expect(
        await (outputPlugin as any).outputOptions.call(ssrContext, {
          chunkFileNames: "ssr/[name].js",
        }),
      ).toBeUndefined();
      expect(ssrEmit).not.toHaveBeenCalled();

      const auxiliaryEmit = vi.fn();
      const auxiliaryContext = {
        emitFile: auxiliaryEmit,
        environment: {
          config: { build: { ssr: true }, consumer: "server" },
          name: "response_store_service_binding",
        },
      };
      await (outputPlugin as any).buildStart.call(auxiliaryContext);
      expect(
        await (outputPlugin as any).outputOptions.call(auxiliaryContext, {
          chunkFileNames: "auxiliary/[name].js",
        }),
      ).toBeUndefined();
      expect(auxiliaryEmit).not.toHaveBeenCalled();

      const customClientEmit = vi.fn();
      const customClientContext = {
        emitFile: customClientEmit,
        environment: {
          config: { build: { ssr: true }, consumer: "client" },
          name: "browser-extension",
        },
      };
      await (outputPlugin as any).buildStart.call(customClientContext);
      expect(
        await (outputPlugin as any).outputOptions.call(customClientContext, {
          chunkFileNames: "browser/[name].js",
        }),
      ).toBeUndefined();
      expect(customClientEmit).not.toHaveBeenCalled();

      const rscEmit = vi.fn();
      const rscContext = {
        emitFile: rscEmit,
        environment: { config: { build: { ssr: true } }, name: "rsc" },
      };
      await (outputPlugin as any).buildStart.call(rscContext);
      expect(rscEmit).toHaveBeenCalledTimes(2);

      for (const directory of ["esm", "cjs"]) {
        const hostGroup = { name: `${directory}-host`, test: /host/ };
        const output = await (outputPlugin as any).outputOptions.call(rscContext, {
          chunkFileNames: `${directory}/[name].js`,
          codeSplitting: { groups: [hostGroup] },
          entryFileNames: `${directory}/entry-[name].js`,
        });
        expect(output.entryFileNames).toBe(`${directory}/entry-[name].js`);
        expect(output.codeSplitting.groups).toContain(hostGroup);
        expect(output.chunkFileNames({ name: "ordinary" })).toBe(`${directory}/ordinary.js`);
        expect(output.chunkFileNames({ name: "app-router-entry" })).toBe(
          "app-router-entry-[hash].js",
        );
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("createMultiStageCodeSplittingConfig", () => {
  it("keeps vinext stage chunks entry-aware without dropping host groups", () => {
    const existing = { groups: [{ name: "host", test: /host/ }] };
    const config = createMultiStageCodeSplittingConfig(existing);

    const stageGroup = config.groups[0];
    expect(stageGroup).toMatchObject({
      entriesAware: true,
      name: "vinext-stage-runtime",
    });
    expect(stageGroup?.test).toBeInstanceOf(RegExp);
    const test = stageGroup!.test as RegExp;
    for (const id of [
      "/repo/packages/vinext/src/server/app-elements.ts",
      "/repo/packages/vinext/dist/server/app-elements.js",
      "/app/node_modules/vinext/dist/server/app-elements.js",
      "/app/node_modules/.pnpm/vinext@1.0.0/node_modules/vinext/dist/server/app-elements.js",
    ]) {
      expect(test.test(id), id).toBe(true);
    }
    expect(test.test("/app/node_modules/not-vinext/dist/server/app-elements.js")).toBe(false);
    expect(config.groups[1]).toBe(existing.groups[0]);
  });
});

// ─── RSC framework package matching (single source of truth) ──────────────────

describe("RSC framework package matching", () => {
  const matching = [
    "/app/node_modules/react/index.js",
    "/app/node_modules/react-dom/server.js",
    "/app/node_modules/scheduler/index.js",
    "/app/node_modules/react-server-dom-webpack/client.js",
    // pnpm-style nested path.
    "/app/node_modules/.pnpm/react@19.0.0/node_modules/react/index.js",
  ];
  const notMatching = [
    "/app/node_modules/react-icons/lib/index.js",
    "/app/node_modules/@react-aria/utils/dist/index.js",
    "/app/node_modules/@react-aria/focus/dist/index.js",
    "/app/src/components/react-thing.tsx",
  ];

  it("RSC_FRAMEWORK_CHUNK_TEST matches framework packages only", () => {
    for (const id of matching) {
      expect(RSC_FRAMEWORK_CHUNK_TEST.test(id)).toBe(true);
    }
    for (const id of notMatching) {
      expect(RSC_FRAMEWORK_CHUNK_TEST.test(id)).toBe(false);
    }
  });

  it("isRscFrameworkModule matches framework packages only", () => {
    for (const id of matching) {
      expect(isRscFrameworkModule(id)).toBe(true);
    }
    for (const id of notMatching) {
      expect(isRscFrameworkModule(id)).toBe(false);
    }
  });

  // Bundler ids carry backslashes only on Windows, where `toSlash` is active.
  it.runIf(process.platform === "win32")("recognizes Windows-style ids", () => {
    expect(RSC_FRAMEWORK_CHUNK_TEST.test("C:\\app\\node_modules\\react-dom\\server.js")).toBe(true);
    expect(isRscFrameworkModule("C:\\app\\node_modules\\react-dom\\server.js")).toBe(true);
  });
});
