import { describe, expect, it } from "vite-plus/test";
import { build } from "vite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServerExternalsManifestPlugin } from "../packages/vinext/src/plugins/server-externals-manifest.js";

describe("createServerExternalsManifestPlugin", () => {
  it("ignores bundle files, virtual modules, and node builtins when writing the manifest", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-externals-manifest-"));
    const outDir = path.join(tmpDir, "dist", "server");
    fs.mkdirSync(outDir, { recursive: true });

    try {
      const plugin = createServerExternalsManifestPlugin();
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

  it("records the externals whose every import the bundler couldn't resolve", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-externals-manifest-"));
    const outDir = path.join(tmpDir, "dist", "server");

    try {
      await build({
        root: path.resolve(import.meta.dirname, "fixtures/server-externals-unresolved"),
        configFile: false,
        logLevel: "silent",
        plugins: [
          {
            name: "test:plugin-external",
            resolveId(id) {
              return id === "plugin-external-missing" ? { id, external: true } : null;
            },
          },
          createServerExternalsManifestPlugin(),
        ],
        build: {
          ssr: "entry.js",
          outDir,
          emptyOutDir: true,
          rolldownOptions: {
            external: (id, importer, isResolved) =>
              id === "config-external-missing" ||
              id === "mixed-missing" ||
              (id === "importer-external-missing" && importer?.endsWith("lib.js") === true) ||
              (id === "resolved-only-external-missing" && isResolved),
          },
        },
      });

      const manifest = JSON.parse(
        fs.readFileSync(path.join(outDir, "vinext-externals.json"), "utf-8"),
      ) as { packages: string[]; unresolved: string[] };

      expect(manifest.packages.sort()).toEqual(
        [
          "config-external-missing",
          "guarded-missing",
          "importer-external-missing",
          "mixed-missing",
          "plugin-external-missing",
          "resolved-only-external-missing",
        ].sort(),
      );
      // A package with any import a plugin or the `external` option decided
      // stays required, even when another of its imports went unresolved.
      expect(manifest.unresolved).toEqual(["guarded-missing"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
