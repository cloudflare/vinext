import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createBuilder, type PluginOption } from "vite";
import { afterEach, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

// next.config's turbopack.resolveExtensions (or webpack resolve.extensions)
// configures how the app's code resolves. vinext must not let it break the
// resolution of Nitro's own preset entries, which are extensionless paths to
// .mjs files (e.g. nitro/dist/presets/bun/runtime/bun).
const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/nitro-resolve-extensions/app-root");
// The workspace fixture that has Nitro installed.
const NITRO_FIXTURE = path.resolve(import.meta.dirname, "fixtures/app-router-nitro-server");

function readFilesUnder(dir: string): string {
  let text = "";
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && /\.m?js$/.test(entry.name)) {
      text += fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8");
    }
  }
  return text;
}

describe("Nitro build with next.config resolveExtensions", () => {
  let root: string | undefined;

  afterEach(() => {
    if (root) removeIsolatedFixtureSync(root);
    root = undefined;
  });

  for (const preset of ["bun", "node-server"]) {
    it(`builds with preset ${preset}`, async () => {
      root = await createIsolatedFixture(FIXTURE_DIR, `vinext-nitro-resolve-ext-${preset}-`);
      const nitroVite = createRequire(path.join(NITRO_FIXTURE, "package.json")).resolve(
        "nitro/vite",
      );
      const { nitro } = (await import(pathToFileURL(nitroVite).href)) as {
        nitro: (options?: Record<string, unknown>) => PluginOption;
      };
      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [
          vinext({ appDir: root }),
          nitro({ preset, serveStatic: false, buildDir: path.join(root, ".nitro") }),
        ],
        logLevel: "error",
      });
      await builder.buildApp();
      expect(fs.existsSync(path.join(root, ".output/server/index.mjs"))).toBe(true);
      // The app's own imports still resolve with next.config's list, which
      // tries `.web.tsx` before `.tsx`.
      const serverOutput = readFilesUnder(path.join(root, ".output/server"));
      expect(serverOutput).toContain("greeting-from-web-tsx");
      expect(serverOutput).not.toContain("greeting-from-plain-tsx");
    }, 300_000);
  }
});
