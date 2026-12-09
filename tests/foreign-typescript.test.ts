/**
 * Ported from Next.js: test/e2e/transpile-packages-typescript-foreign/index.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/transpile-packages-typescript-foreign/index.test.ts
 *
 * `next build` fails on TypeScript in a dependency that isn't in
 * `transpilePackages`. Turbopack reports "Unknown module type" and webpack
 * "Module parse failed: Unexpected token".
 */
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  FOREIGN_TYPESCRIPT_ID_RE,
  createForeignTypeScriptPlugin,
} from "../packages/vinext/src/plugins/foreign-typescript.js";
import { buildAppFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-foreign-typescript");

const TYPESCRIPT_SOURCE = "import type { Cents } from './cents'\nexport const Foo: Cents = 123\n";

function runTransform(
  code: string,
  id: string,
  environment: string,
  options: {
    transpiled?: string[];
    optimized?: string[];
    serverExternal?: string[];
    ruleGlobs?: string[];
    customWebpack?: boolean;
  } = {},
): void {
  const plugin = createForeignTypeScriptPlugin({
    getTranspiledPackages: () => options.transpiled ?? [],
    getOptimizedPackages: () => options.optimized ?? [],
    getServerExternalPackages: () => options.serverExternal ?? [],
    getTurbopackRuleGlobs: () => options.ruleGlobs ?? [],
    hasCustomWebpackConfig: () => options.customWebpack ?? false,
  });
  (plugin.configResolved as (config: { root: string }) => void)({ root: "/root" });
  const transform = plugin.transform as {
    handler: (this: { environment: { name: string } }, code: string, id: string) => unknown;
  };
  transform.handler.call({ environment: { name: environment } }, code, id);
}

describe("foreign TypeScript", () => {
  it("fails the build with Turbopack's issue for TypeScript in a dependency", async () => {
    await expect(buildAppFixture(FIXTURE_DIR)).rejects.toThrow(
      /foreign-ts-pkg\/index\.ts\nError: Unknown module type\nThis module doesn't have an associated type\. Use a known file extension, or register a loader for it\./,
    );
  }, 120_000);

  it("builds when the dependency is in transpilePackages", async () => {
    await expect(
      buildAppFixture(FIXTURE_DIR, { transpilePackages: ["foreign-ts-pkg"] }),
    ).resolves.toMatch(/index\.js$/);
  }, 120_000);

  it("builds when the dependency is in optimizePackageImports", async () => {
    // webpack adds optimizePackageImports to the packages its SWC loader compiles.
    await expect(
      buildAppFixture(FIXTURE_DIR, {
        experimental: { optimizePackageImports: ["foreign-ts-pkg"] },
      }),
    ).resolves.toMatch(/index\.js$/);
  }, 120_000);

  it("names the file from the project root", () => {
    expect(() =>
      runTransform(TYPESCRIPT_SOURCE, "/root/node_modules/pkg/index.ts", "client"),
    ).toThrow("./node_modules/pkg/index.ts\nError: Unknown module type\n");
  });

  it("matches TypeScript sources in node_modules only", () => {
    expect(FOREIGN_TYPESCRIPT_ID_RE.test("/root/node_modules/pkg/index.ts")).toBe(true);
    expect(FOREIGN_TYPESCRIPT_ID_RE.test("/root/node_modules/@scope/pkg/a.tsx?v=1")).toBe(true);
    expect(FOREIGN_TYPESCRIPT_ID_RE.test("/root/node_modules/pkg/index.mts")).toBe(true);
    expect(FOREIGN_TYPESCRIPT_ID_RE.test("/root/node_modules/pkg/index.js")).toBe(false);
    expect(FOREIGN_TYPESCRIPT_ID_RE.test("/root/node_modules/pkg/index.js?lang.ts")).toBe(false);
    expect(FOREIGN_TYPESCRIPT_ID_RE.test("/root/node_modules/pkg/index.js#lang.ts")).toBe(false);
    expect(FOREIGN_TYPESCRIPT_ID_RE.test("/root/node_modules/pkg/index.ts#hash")).toBe(true);
    expect(FOREIGN_TYPESCRIPT_ID_RE.test("/root/app/page.ts")).toBe(false);
  });

  it.each([
    // webpack parses the file as JavaScript, so it only fails on TypeScript syntax.
    ["a TypeScript file without TypeScript syntax", "export const Foo = 123\n", "client", {}],
    // On a failed module parse, webpack retries as a script that allows a top-level return.
    ["a script with a top-level return", "return;\nmodule.exports = 1;\n", "client", {}],
    // A `webpack()` function in next.config may add a loader for dependency TypeScript.
    ["a custom webpack config", TYPESCRIPT_SOURCE, "client", { customWebpack: true }],
    // Next.js externalizes Pages Router server dependencies.
    ["the ssr environment", TYPESCRIPT_SOURCE, "ssr", {}],
    ["a package in transpilePackages", TYPESCRIPT_SOURCE, "client", { transpiled: ["pkg"] }],
    [
      "a server external package on the server",
      TYPESCRIPT_SOURCE,
      "rsc",
      { serverExternal: ["pkg"] },
    ],
  ])("accepts %s", (_name, code, environment, options) => {
    expect(() =>
      runTransform(
        code,
        "/root/node_modules/.pnpm/pkg@1/node_modules/pkg/index.ts",
        environment,
        options,
      ),
    ).not.toThrow();
  });

  it.each<[string, string, string, string, { optimized?: string[] }]>([
    // webpack compiles optimizePackageImports packages (Next's defaults included).
    [
      "a .ts file in an optimizePackageImports package",
      "index.ts",
      "client",
      "",
      { optimized: ["pkg"] },
    ],
    [
      "a .tsx file in an optimizePackageImports package",
      "index.tsx",
      "client",
      "",
      { optimized: ["pkg"] },
    ],
    // Next's SWC loader force-transpiles these files in App Router layers.
    ["a file containing 'use client'", "index.tsx", "client", "// 'use client'\n", {}],
    ["a file containing 'use server'", "index.tsx", "client", "// 'use server'\n", {}],
    ["a file containing 'use cache'", "index.tsx", "client", "// 'use cache'\n", {}],
    ["a file containing next/dynamic", "index.tsx", "client", "// next/dynamic\n", {}],
    ["a file containing next/font", "index.tsx", "client", "// next/font\n", {}],
    ["a server file with import()", "index.ts", "rsc", "void import('./other')\n", {}],
  ])("accepts %s", (_name, file, environment, prefix, options) => {
    expect(() =>
      runTransform(
        prefix + TYPESCRIPT_SOURCE,
        `/root/node_modules/pkg/${file}`,
        environment,
        options,
      ),
    ).not.toThrow();
  });

  it("accepts a .ts file on webpack's babelIncludeRegexes paths", () => {
    expect(() =>
      runTransform(TYPESCRIPT_SOURCE, "/root/node_modules/styled-jsx/index.ts", "client"),
    ).not.toThrow();
  });

  it("accepts a symlinked package whose real path is outside node_modules", () => {
    // Next resolves symlinks, so `resolve.preserveSymlinks` ids of a linked
    // workspace package are app code.
    expect(() =>
      runTransform(TYPESCRIPT_SOURCE, `${FIXTURE_DIR}/node_modules/linked-pkg/index.ts`, "client"),
    ).not.toThrow();
  });

  it.each([["*.ts"], ["*.tsx"], ["*.worker.ts"], ["**/*"], ["*.{js,ts}"]])(
    "accepts foreign TypeScript when turbopack.rules has %s",
    (glob) => {
      expect(() =>
        runTransform(TYPESCRIPT_SOURCE, "/root/node_modules/pkg/index.ts", "client", {
          ruleGlobs: [glob],
        }),
      ).not.toThrow();
    },
  );

  it("still rejects when turbopack.rules only matches other extensions", () => {
    expect(() =>
      runTransform(TYPESCRIPT_SOURCE, "/root/node_modules/pkg/index.ts", "client", {
        ruleGlobs: ["*.svg"],
      }),
    ).toThrow("Error: Unknown module type");
  });

  it.each([
    // webpack's loader rule doesn't match .mts/.cts, so neither exception applies.
    ["an .mts file in an optimizePackageImports package", "index.mts", "", { optimized: ["pkg"] }],
    ["a .cts file containing 'use client'", "index.cts", "'use client'\n", {}],
    // import() only counts on the server.
    ["a client file with import()", "index.ts", "void import('./other')\n", {}],
  ])("rejects %s", (_name, file, prefix, options) => {
    expect(() =>
      runTransform(prefix + TYPESCRIPT_SOURCE, `/root/node_modules/pkg/${file}`, "client", options),
    ).toThrow("Error: Unknown module type");
  });

  it("rejects a server external package in the client bundle", () => {
    expect(() =>
      runTransform(TYPESCRIPT_SOURCE, "/root/node_modules/pkg/index.ts", "client", {
        serverExternal: ["pkg"],
      }),
    ).toThrow("Error: Unknown module type");
  });
});
