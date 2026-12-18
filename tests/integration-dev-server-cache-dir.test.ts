import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

/** The integration project's `include` globs, read from the root vite.config.ts. */
function integrationTestFiles(): string[] {
  const config = fs.readFileSync(path.join(REPO_ROOT, "vite.config.ts"), "utf8");
  const project = config.indexOf('name: "integration"');
  const start = config.indexOf("include: [", project);
  const end = config.indexOf("]", start);
  if (project < 0 || start < 0 || end < 0) throw new Error("integration include list not found");
  const globs = [...config.slice(start, end).matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
  return globs.flatMap((glob) => fs.globSync(glob, { cwd: REPO_ROOT })).sort();
}

/** The object literal starting at `source[open]` (a `{`), by brace depth. */
function objectLiteralAt(source: string, open: number): string {
  let depth = 0;
  for (let index = open; index < source.length; index++) {
    if (source[index] === "{") depth++;
    else if (source[index] === "}" && --depth === 0) return source.slice(open, index + 1);
  }
  return source.slice(open);
}

// Integration files run in parallel (`fileParallelism`), and many of them start
// dev servers on temporary apps whose node_modules links to a shared directory
// (the workspace root's, or a fixture's). Vite's default cacheDir,
// `<root>/node_modules/.vite`, then resolves to that shared directory, so two
// files in one shard re-optimize into the same deps_ssr / deps_rsc and break
// each other's requests ("The file does not exist at .../.vite/deps_ssr/...").
// Each dev server has to name its own cacheDir, e.g. `testCacheDir(root)`.
//
// The check reads the source: it covers `createServer({ ... })` calls whose
// options literal sets `root`, and not servers created through other helpers
// (startFixtureServer already sets its own cacheDir).
describe("integration dev servers", () => {
  it("each set their own Vite cacheDir", () => {
    const files = integrationTestFiles();
    expect(files.length).toBeGreaterThan(50);

    const missing: string[] = [];
    for (const file of files) {
      const source = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
      for (const match of source.matchAll(/(?<![\w.])createServer\(\{/g)) {
        const options = objectLiteralAt(source, match.index + "createServer(".length);
        if (!/^\s*root\s*[,:]/m.test(options) || /\bcacheDir\b/.test(options)) continue;
        const line = source.slice(0, match.index).split("\n").length;
        missing.push(`${file}:${line}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
