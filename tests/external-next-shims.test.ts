import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  createNitroExternalNextShimsPluginSource,
  registerNitroExternalNextShims,
} from "../packages/vinext/src/build/nitro-external-next-shims.js";
import {
  EXTERNAL_NEXT_SHIMS_MANIFEST,
  createExternalNextShimBridgeSource,
  isNativeExternalImporter,
  provideExternalNextShims,
  resetExternalNextShims,
} from "../packages/vinext/src/server/external-next-shims.js";
import {
  collectExportNames,
  createExternalNextShimsRegistrySource,
  findExternalNextSpecifiers,
  type ExportNamesContext,
} from "../packages/vinext/src/plugins/external-next-shims.js";

// Next.js keeps one `next` for packages Node loads natively: its bundles leave
// `next/dist/*` external (build/handle-externals.ts) and its require hook
// points what such a package reaches at the renderer's modules
// (server/require-hook.ts, "a dependency that uses next/image"). vinext renders
// with its shims, so a server external's `next/*` must reach those.

function tempApp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-external-next-")));
}

function writePackage(dir: string, manifest: object, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest));
  for (const [name, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), source);
  }
}

function ShimImage() {
  return null;
}
const shimImage = { default: ShimImage, getImageProps: () => ({ props: {} }) };

describe("server externals importing next/image", () => {
  afterEach(() => {
    resetExternalNextShims();
  });

  it("gives a CommonJS external vinext's shim", () => {
    const app = tempApp();
    const packageDir = path.join(app, "node_modules", "cjs-image");
    // What Babel or tsc emits for `import Image from "next/image"`.
    writePackage(
      packageDir,
      { name: "cjs-image", main: "index.js" },
      {
        "index.js": [
          `"use strict";`,
          `function _interopRequireDefault(obj) { return obj && obj.__esModule ? obj : { default: obj }; }`,
          `const _image = _interopRequireDefault(require("next/image"));`,
          `exports.Image = () => _image.default;`,
          `exports.getImageProps = () => require("next/image").getImageProps;`,
        ].join("\n"),
      },
    );
    provideExternalNextShims("ssr", { "next/image": shimImage });

    const external = createRequire(path.join(app, "package.json"))("cjs-image");
    expect(external.Image()).toBe(ShimImage);
    expect(external.getImageProps()).toBe(shimImage.getImageProps);
  });

  it("gives an ES module external vinext's shim", async () => {
    const app = tempApp();
    const packageDir = path.join(app, "node_modules", "esm-image");
    writePackage(
      packageDir,
      { name: "esm-image", type: "module", exports: "./index.js" },
      {
        "index.js": [
          `import Image, { getImageProps } from "next/image";`,
          `export { Image, getImageProps };`,
        ].join("\n"),
      },
    );
    provideExternalNextShims("ssr", { "next/image": shimImage });

    const external = await import(pathToFileURL(path.join(packageDir, "index.js")).href);
    expect(external.Image).toBe(ShimImage);
    expect(external.getImageProps).toBe(shimImage.getImageProps);
  });

  it("keeps the first environment's shim, replaced only by that environment", () => {
    const rscImage = { default: () => "rsc" };
    const ssrImage = { default: () => "ssr" };
    const reloadedRscImage = { default: () => "rsc, reloaded" };
    const app = tempApp();
    writePackage(
      path.join(app, "node_modules", "reads-image"),
      { name: "reads-image", main: "index.js" },
      { "index.js": `module.exports = () => require("next/image").default;` },
    );
    const read = createRequire(path.join(app, "package.json"))("reads-image");

    provideExternalNextShims("rsc", { "next/image": rscImage });
    provideExternalNextShims("ssr", { "next/image": ssrImage });
    expect(read()).toBe(rscImage.default);
    provideExternalNextShims("rsc", { "next/image": reloadedRscImage });
    expect(read()).toBe(reloadedRscImage.default);
  });

  it("maps only importers Node loads from node_modules, never next's own files", () => {
    expect(isNativeExternalImporter("/app/node_modules/my-cool-image/index.js")).toBe(true);
    expect(isNativeExternalImporter("/app/node_modules/next-auth/index.js")).toBe(true);
    expect(
      isNativeExternalImporter("/app/node_modules/.pnpm/a@1/node_modules/a/dist/index.cjs"),
    ).toBe(true);
    expect(isNativeExternalImporter("C:\\app\\node_modules\\a\\index.js")).toBe(true);
    expect(isNativeExternalImporter("/app/node_modules/next/dist/client/image.js")).toBe(false);
    expect(isNativeExternalImporter("/app/node_modules/vinext/dist/server/x.js")).toBe(false);
    expect(isNativeExternalImporter("/app/dist/server/index.js")).toBe(false);
  });

  it("builds a bridge whose exports are the provided module's", () => {
    const source = createExternalNextShimBridgeSource("next/image", ["default", "getImageProps"]);
    expect(source).toContain(`export { __vinext_0 as "default", __vinext_1 as "getImageProps" };`);
    expect(source).toContain(`__state.whenProvided("next/image"`);
  });
});

describe("findExternalNextSpecifiers", () => {
  it("finds the shimmed next/* specifiers of the externals and their dependencies", () => {
    const app = tempApp();
    writePackage(
      path.join(app, "node_modules", "ui-kit"),
      { name: "ui-kit", dependencies: { "ui-link": "1.0.0", next: "16.4.6" } },
      {
        "dist/index.cjs": `require("next/image"); require("next/dist/server/unshimmed");`,
        "node_modules/nested/index.js": `require("next/head");`,
      },
    );
    writePackage(
      path.join(app, "node_modules", "ui-link"),
      { name: "ui-link" },
      { "index.mjs": `export { default } from 'next/link';` },
    );
    writePackage(
      path.join(app, "node_modules", "next"),
      { name: "next" },
      { "dist/index.js": `require("next/router");` },
    );

    expect(
      findExternalNextSpecifiers(
        app,
        ["ui-kit", "missing-package"],
        new Set(["next/image", "next/link", "next/head", "next/router"]),
      ),
    ).toEqual(["next/image", "next/link"]);
  });
});

describe("registerNitroExternalNextShims", () => {
  // Nitro imports a service's entry on its first request
  // (nitro/dist/vite.mjs, prodSetup's lazyService) and runs its runtime
  // plugins at startup, so the plugin installs the hooks before the entry
  // links its static externals.
  it("registers a runtime plugin that installs the hooks for every service's manifest", () => {
    const buildDir = tempApp();
    const writeManifest = (service: string, manifest: object) => {
      const dir = path.join(buildDir, "vite/services", service);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, EXTERNAL_NEXT_SHIMS_MANIFEST), JSON.stringify(manifest));
    };
    const options: {
      plugins?: string[];
      virtual?: Record<string, string | (() => string)>;
    } = {};

    expect(
      registerNitroExternalNextShims(options, "/vinext/external-next-shims.js", buildDir),
    ).toBe(true);
    // Nitro builds the plugin source after the services wrote their manifests.
    writeManifest("rsc", { "next/image": ["default", "getImageProps"] });
    writeManifest("ssr", { "next/image": ["default", "imageOptimizationUrl"] });

    expect(options.plugins).toEqual(["#vinext/nitro-external-next-shims"]);
    const source = options.virtual!["#vinext/nitro-external-next-shims"];
    expect(typeof source === "function" ? source() : source).toBe(
      createNitroExternalNextShimsPluginSource("/vinext/external-next-shims.js", {
        "next/image": ["default", "getImageProps", "imageOptimizationUrl"],
      }),
    );
  });

  it("registers nothing in Nitro's dev server", () => {
    const options: { dev?: boolean; plugins?: string[] } = { dev: true };
    expect(registerNitroExternalNextShims(options, "/runtime.js", tempApp())).toBe(false);
    expect(options.plugins).toBeUndefined();
  });
});

describe("collectExportNames", () => {
  // Rolldown's ModuleInfo.exports lists `"*"` for an `export * from`, not the
  // names behind it (rolldown_common/src/module/normal_module.rs, v1.2.9), as
  // shims/cache.ts does. A bridge built from that alone would lack them.
  it("expands star re-exports, which never carry default", async () => {
    const modules: Record<string, { exports: string[]; code: string }> = {
      "/shims/cache.js": {
        exports: ["cacheLife", "*"],
        code: `export * from "./cache-runtime.js";\nexport * as ns from "./other.js";\nexport function cacheLife() {}\n`,
      },
      "/shims/cache-runtime.js": {
        exports: ["default", "revalidateTag", "*"],
        code: `export * from "./cache-tags.js";\nexport default 1;\nexport function revalidateTag() {}\n`,
      },
      "/shims/cache-tags.js": {
        exports: ["unstable_cacheTag", "*"],
        code: `export * from "./cache-runtime.js";\nexport function unstable_cacheTag() {}\n`,
      },
    };
    const context = {
      getModuleInfo: (id: string) => (modules[id] ? { id, ...modules[id] } : null),
      resolve: async (source: string) => ({
        id: `/shims/${source.slice(2)}`,
        external: false,
      }),
    } as unknown as ExportNamesContext;

    const names = await collectExportNames(context, "/shims/cache.js", new Set());
    expect([...names!].sort()).toEqual(["cacheLife", "revalidateTag", "unstable_cacheTag"]);
  });
});

describe("createExternalNextShimsRegistrySource", () => {
  it("imports each specifier as the environment resolves it and provides them", () => {
    expect(
      createExternalNextShimsRegistrySource("/vinext/server/external-next-shims.js", "rsc", [
        "next/image",
        "next/link",
      ]),
    ).toBe(
      [
        `import { provideExternalNextShims } from "/vinext/server/external-next-shims.js";`,
        `import * as __vinext_shim_0 from "next/image";`,
        `import * as __vinext_shim_1 from "next/link";`,
        `provideExternalNextShims("rsc", {`,
        `  "next/image": __vinext_shim_0,`,
        `  "next/link": __vinext_shim_1,`,
        `});`,
        "",
      ].join("\n"),
    );
  });
});
