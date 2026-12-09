import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLogger, mergeConfig } from "vite";
import { describe, expect, it } from "vite-plus/test";

// cloudflare/vinext#2813. @vitejs/plugin-rsc excludes every package with a
// `react` peer dependency from the rsc optimizer. In Cloudflare dev its root
// probes then register each dependency of such a package (better-auth's
// @better-auth/core, jose, @noble/hashes/hkdf.js, ...) as a late discovery,
// and the re-optimizations hang the Workers runner. Directive-free packages
// must go back to the scanner so the first optimize bundles their graph.
const FRAMEWORK_EXCLUDES = [
  // What plugin-rsc's crawlFrameworkPkgs adds to environments.rsc.optimizeDeps.exclude.
  "@vitejs/plugin-rsc",
  "server-only",
  "client-only",
  "auth-lib",
  "client-lib",
  "banner-client-lib",
  "user-excluded-lib",
];

describe("rsc optimizer: framework packages without directives (#2813)", () => {
  it.each([
    { name: "Cloudflare dev", expectedRemoved: ["auth-lib"] },
    { name: "production", command: "build", expectedRemoved: [] as string[] },
    { name: "without the Cloudflare plugin", cloudflare: false, expectedRemoved: [] as string[] },
    { name: "rsc noDiscovery", noDiscovery: true, expectedRemoved: [] as string[] },
  ])("keeps only boundary packages excluded: $name", async (options) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-rsc-framework-optdeps-"));
    const writePackage = async (name: string, pkg: object, files: Record<string, string>) => {
      const dir = path.join(root, "node_modules", name);
      for (const [file, code] of Object.entries(files)) {
        await fsp.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
        await fsp.writeFile(path.join(dir, file), code);
      }
      await fsp.writeFile(path.join(dir, "package.json"), JSON.stringify({ name, ...pkg }));
    };
    await fsp.mkdir(path.join(root, "app/api/auth/[...all]"), { recursive: true });
    await fsp.writeFile(path.join(root, "app/page.tsx"), "export default () => null;");
    await fsp.writeFile(
      path.join(root, "app/api/auth/[...all]/route.ts"),
      'import { plugin } from "auth-lib/plugins";\nexport const GET = () => new Response(plugin);',
    );
    // better-auth's shape: react is an optional peer, and no module has a directive.
    const optionalReactPeer = {
      peerDependencies: { react: "*" },
      peerDependenciesMeta: { react: { optional: true } },
    };
    await writePackage("auth-lib", optionalReactPeer, {
      "dist/index.mjs": '"use strict";\nexport const auth = 1;',
      "dist/plugins/index.mjs": 'import "@auth-lib/core";\nexport const plugin = "x";',
      // A directive inside a nested install belongs to that package.
      "node_modules/nested/index.js": '"use client";\nexport const nested = 1;',
    });
    await writePackage(
      "client-lib",
      { peerDependencies: { react: "*" } },
      {
        "dist/index.js": "export const value = 1;",
        "dist/provider.js": "'use client';\nexport const Provider = () => null;",
      },
    );
    await writePackage(
      "banner-client-lib",
      { peerDependencies: { react: "*" } },
      { "index.cjs": '/**\n * @license MIT\n */\n// banner\n"use server";\nexports.a = 1;' },
    );
    await writePackage("user-excluded-lib", optionalReactPeer, {
      "index.mjs": "export const value = 1;",
    });
    await writePackage("@vitejs/plugin-rsc", optionalReactPeer, {
      "dist/index.js": "export default {};",
    });
    for (const name of ["server-only", "client-only"]) {
      await writePackage(name, {}, { "index.js": "export {};" });
    }
    try {
      const vinext = (await import("../packages/vinext/src/index.js")).default;
      const plugin = vinext().find((p: any) => p.name === "vinext:config") as any;
      const command = options.command ?? "serve";
      const config = await plugin.config(
        {
          root,
          build: {},
          plugins: options.cloudflare === false ? [] : [{ name: "vite-plugin-cloudflare" }],
          // The app's own exclude wins over the directive check.
          environments: { rsc: { optimizeDeps: { exclude: ["user-excluded-lib"] } } },
        },
        { command },
      );
      // plugin-rsc's config hook runs after vinext:config and appends its
      // framework packages; Vite merges arrays by concatenation.
      const rscConfig = mergeConfig(config.environments.rsc, {
        optimizeDeps: {
          exclude: FRAMEWORK_EXCLUDES,
          ...(options.noDiscovery ? { noDiscovery: true } : {}),
        },
        resolve: { preserveSymlinks: false },
      });
      const ssrConfig = mergeConfig(config.environments.ssr, {
        optimizeDeps: { exclude: FRAMEWORK_EXCLUDES },
      });
      const excludedBefore = new Set<string>(rscConfig.optimizeDeps.exclude);
      await plugin.configResolved({
        cacheDir: path.join(root, ".vite"),
        command,
        configFile: false,
        environments: { rsc: rscConfig, ssr: ssrConfig },
        logger: createLogger("silent"),
        plugins: [],
        resolve: { alias: [] },
        root,
      });

      const excludedAfter = new Set<string>(rscConfig.optimizeDeps.exclude);
      const removed = [...excludedBefore].filter((id) => !excludedAfter.has(id));
      expect(removed).toEqual(options.expectedRemoved);
      for (const id of [
        "@vitejs/plugin-rsc",
        "server-only",
        "client-only",
        "client-lib",
        "banner-client-lib",
        "user-excluded-lib",
      ]) {
        expect(excludedAfter.has(id)).toBe(true);
      }
      // The probes are rsc-only, so the ssr optimizer keeps plugin-rsc's list.
      expect(ssrConfig.optimizeDeps.exclude).toEqual(
        expect.arrayContaining(["auth-lib", "client-lib"]),
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
