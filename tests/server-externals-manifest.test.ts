import { describe, expect, it } from "vite-plus/test";
import { build, type Plugin } from "vite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServerExternalsManifestPlugins } from "../packages/vinext/src/plugins/server-externals-manifest.js";

describe("createServerExternalsManifestPlugins", () => {
  it("ignores bundle files, virtual modules, and node builtins when writing the manifest", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-externals-manifest-"));
    const outDir = path.join(tmpDir, "dist", "server");
    fs.mkdirSync(outDir, { recursive: true });

    try {
      const [, plugin] = createServerExternalsManifestPlugins();
      const writeBundle = (plugin.writeBundle as { handler: Function }).handler;

      writeBundle.call(
        { environment: { name: "ssr" } },
        { dir: outDir },
        {
          "index.js": {
            type: "chunk",
            imports: [
              "react",
              "@scope/pkg/subpath",
              "ipaddr.js",
              "index.js",
              "assets/chunk-abc.js",
              "virtual:vite-rsc",
              "crypto",
              "fs/promises",
              "node:path",
            ],
            dynamicImports: ["react-dom/server.edge"],
          },
          "assets/chunk-abc.js": {
            type: "chunk",
            imports: [],
            dynamicImports: [],
          },
        },
      );

      const manifest = JSON.parse(
        fs.readFileSync(path.join(outDir, "vinext-externals.json"), "utf-8"),
      ) as { packages: string[]; unresolved: string[] };

      expect(manifest.packages.sort()).toEqual(
        ["@scope/pkg", "ipaddr.js", "react", "react-dom"].sort(),
      );
      // Without the module graph, every external counts as resolved.
      expect(manifest.unresolved).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  type ExternalCall = [id: string, importer: string | undefined, isResolved: boolean];

  async function buildUnresolvedFixture(
    placement: {
      before?: Plugin;
      after?: Plugin;
      scanFirst?: "resolveId" | "external";
    } = {},
  ): Promise<{ manifest: { packages: string[]; unresolved: string[] }; calls: ExternalCall[] }> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-externals-manifest-"));
    const outDir = path.join(tmpDir, "dist", "server");
    const calls: ExternalCall[] = [];
    try {
      const [resolveStart, manifestPlugin] = createServerExternalsManifestPlugins();
      const runBuild = (write: boolean, extra: Plugin[], scanExternal = false) =>
        build({
          root: path.resolve(import.meta.dirname, "fixtures/server-externals-unresolved"),
          configFile: false,
          logLevel: "silent",
          plugins: [
            ...(placement.before ? [placement.before] : []),
            resolveStart,
            {
              name: "test:plugin-external",
              async resolveId(id, importer) {
                if (id === "plugin-external-missing") return { id, external: true };
                // Probes another package, then resolves the import to it.
                if (id === "rewritten-source-missing") {
                  await this.resolve("rewritten-target-missing", importer, { skipSelf: true });
                  return { id: "rewritten-target-missing", external: true };
                }
                // Resolves the import itself first, then externalizes it anyway.
                if (id === "probed-external-missing" || id === "probed-dynamic-external-missing") {
                  await this.resolve(id, importer, { skipSelf: true });
                  return { id, external: true };
                }
                return null;
              },
              // Installs an `external` function before the manifest wraps it.
              options(inputOptions) {
                const external = inputOptions.external;
                if (typeof external !== "function") return null;
                return {
                  ...inputOptions,
                  external: (id, importer, isResolved) =>
                    (id === "options-external-missing" && isResolved) ||
                    external(id, importer, isResolved),
                };
              },
            },
            ...extra,
            manifestPlugin,
            ...(placement.after ? [placement.after] : []),
          ],
          build: {
            ssr: "entry.js",
            outDir,
            emptyOutDir: true,
            write,
            rolldownOptions: {
              external: (id, importer, isResolved) => {
                calls.push([id, importer, isResolved]);
                return (
                  (scanExternal && id === "guarded-missing/include") ||
                  id === "config-external-missing" ||
                  id === "mixed-missing" ||
                  (id === "importer-external-missing" && importer?.endsWith("lib.js") === true) ||
                  (id === "resolved-only-external-missing" && isResolved)
                );
              },
            },
          },
        });
      // Like the RSC pipeline's scan build, which reuses the same plugins:
      // there a plugin or the `external` option externalizes the guarded import.
      if (placement.scanFirst === "resolveId") {
        await runBuild(false, [
          {
            name: "test:scan-external",
            resolveId: (id: string) =>
              id === "guarded-missing/include" ? { id, external: true } : null,
          },
        ]);
      } else if (placement.scanFirst === "external") {
        await runBuild(false, [], true);
      }
      await runBuild(true, []);
      const manifest = JSON.parse(
        fs.readFileSync(path.join(outDir, "vinext-externals.json"), "utf-8"),
      ) as { packages: string[]; unresolved: string[] };
      return { manifest, calls };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const FIXTURE_PACKAGES = [
    "config-external-missing",
    "guarded-missing",
    "importer-external-missing",
    "mixed-missing",
    "options-external-missing",
    "plugin-external-missing",
    "probed-dynamic-external-missing",
    "probed-external-missing",
    "resolved-only-external-missing",
    "rewritten-target-missing",
  ];

  it("lists only externals the bundler left unresolved as unresolved", async () => {
    const { manifest, calls } = await buildUnresolvedFixture();

    expect(manifest.packages.sort()).toEqual(FIXTURE_PACKAGES);
    // A package with any import a plugin or the `external` option decided
    // stays required, even when another of its imports went unresolved.
    expect(manifest.unresolved).toEqual(["guarded-missing"]);
    // Only Rolldown calls the `external` option: once before resolving the
    // import, once after it fails to.
    expect(
      calls
        .filter(([id]) => id === "resolved-only-external-missing")
        .map(([, , isResolved]) => isResolved),
    ).toEqual([false, true]);
  });

  it.each(["resolveId", "external"] as const)(
    "counts each build's resolutions on its own when the plugins are reused (scan decides by %s)",
    async (scanFirst) => {
      const { manifest } = await buildUnresolvedFixture({ scanFirst });
      expect(manifest.unresolved).toEqual(["guarded-missing"]);
    },
  );

  it.each([
    {
      name: "a post resolveId hook after the manifest",
      placement: {
        after: {
          name: "test:late-external",
          enforce: "post",
          resolveId: {
            order: "post",
            handler: (id: string) => (id === "guarded-missing" ? { id, external: true } : null),
          },
        } satisfies Plugin,
      },
    },
    {
      name: "a post options hook after the manifest",
      placement: {
        after: {
          name: "test:late-options",
          enforce: "post",
          options: { order: "post", handler: () => null },
        } satisfies Plugin,
      },
    },
    {
      name: "a pre resolveId hook before the first observer",
      placement: {
        before: {
          name: "test:early-external",
          enforce: "pre",
          resolveId: {
            order: "pre",
            async handler(id: string, importer: string | undefined) {
              if (id !== "guarded-missing") return null;
              await this.resolve(id, importer, { skipSelf: true });
              return { id, external: true };
            },
          },
        } satisfies Plugin,
      },
    },
    {
      name: "a post resolveId hook an applyToEnvironment wrapper returns",
      placement: {
        after: {
          name: "test:late-wrapper",
          enforce: "post",
          applyToEnvironment: () => ({
            name: "test:late-replacement",
            resolveId: {
              order: "post",
              handler: (id: string) =>
                id === "guarded-missing/include" ? { id, external: true } : null,
            },
          }),
        } satisfies Plugin,
      },
    },
    {
      name: "a resolveDynamicImport hook",
      placement: {
        before: {
          name: "test:dynamic-external",
          async resolveDynamicImport(specifier, importer) {
            if (specifier !== "guarded-missing/include") return null;
            await this.resolve(specifier, importer, { skipSelf: true });
            return { id: specifier, external: true };
          },
        } satisfies Plugin,
      },
    },
  ])("keeps every external required with $name", async ({ placement }) => {
    const { manifest } = await buildUnresolvedFixture(placement);
    expect(manifest.packages.sort()).toEqual(FIXTURE_PACKAGES);
    expect(manifest.unresolved).toEqual([]);
  });
});
