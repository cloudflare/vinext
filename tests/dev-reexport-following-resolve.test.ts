/**
 * vinext:dev-reexport-following resolves an import only when its target could
 * be followed. A dependency whose package declares no side-effect-free modules
 * is left to Vite's import analysis, which resolves it once (#4175 keeps
 * vinext's dev resolutions single).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { Alias } from "vite";
import { createDevReexportFollowingPlugin } from "../packages/vinext/src/plugins/dev-reexport-following.js";

let root = "";

function writeFile(file: string, source: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
}

beforeAll(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-reexport-resolve-")));
  writeFile(
    path.join(root, "node_modules", "plain-pkg", "package.json"),
    JSON.stringify({ name: "plain-pkg", type: "module", main: "./index.js" }),
  );
  writeFile(path.join(root, "node_modules", "plain-pkg", "index.js"), "export const a = 1;");
  writeFile(
    path.join(root, "node_modules", "free-pkg", "package.json"),
    JSON.stringify({ name: "free-pkg", type: "module", main: "./index.js", sideEffects: false }),
  );
  writeFile(path.join(root, "node_modules", "free-pkg", "index.js"), "export const b = 2;");
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

async function resolvedSources(aliases: Alias[]): Promise<string[]> {
  const plugin = createDevReexportFollowingPlugin();
  (plugin.configResolved as (config: unknown) => void)({
    cacheDir: path.join(root, "node_modules", ".vite"),
    resolve: { alias: aliases },
  });
  const sources: string[] = [];
  const context = {
    environment: { name: "rsc" },
    async resolve(source: string) {
      sources.push(source);
      return null;
    },
  };
  const transform = plugin.transform as {
    handler: (this: typeof context, code: string, id: string) => Promise<unknown>;
  };
  await transform.handler.call(
    context,
    `import { a } from "plain-pkg";\nimport { b } from "free-pkg";\nimport { c } from "missing-pkg";\nexport default [a, b, c];\n`,
    path.join(root, "app", "page.tsx"),
  );
  return sources;
}

describe("dev re-export following resolutions", () => {
  it("does not resolve a dependency whose package has no side-effect-free modules", async () => {
    // An import it can't place in node_modules (an alias, a tsconfig path)
    // still resolves.
    expect(await resolvedSources([])).toEqual(["free-pkg", "missing-pkg"]);
  });

  it("still resolves an aliased specifier", async () => {
    const aliases: Alias[] = [{ find: "plain-pkg", replacement: "free-pkg" }];
    expect(await resolvedSources(aliases)).toEqual(["plain-pkg", "free-pkg", "missing-pkg"]);
  });
});
