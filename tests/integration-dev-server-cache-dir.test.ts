import fs from "node:fs";
import path from "node:path";
import { parseSync, type ESTree } from "vite";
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

/** The names of an object literal's own top-level, non-computed properties. */
function topLevelPropertyNames(object: ESTree.ObjectExpression): Set<string> {
  const names = new Set<string>();
  for (const property of object.properties) {
    if (property.type !== "Property" || property.computed) continue;
    if (property.key.type === "Identifier") names.add(property.key.name);
    else if (property.key.type === "Literal") names.add(String(property.key.value));
  }
  return names;
}

/** Every `createServer({ ... })` call in `node`, by plain identifier callee. */
function* createServerOptions(node: unknown): Generator<ESTree.ObjectExpression> {
  if (Array.isArray(node)) {
    for (const child of node) yield* createServerOptions(child);
    return;
  }
  if (!node || typeof node !== "object") return;
  const candidate = node as ESTree.Node;
  if (
    candidate.type === "CallExpression" &&
    candidate.callee.type === "Identifier" &&
    candidate.callee.name === "createServer" &&
    candidate.arguments[0]?.type === "ObjectExpression"
  ) {
    yield candidate.arguments[0];
  }
  for (const value of Object.values(node)) yield* createServerOptions(value);
}

// Integration files run in parallel (`fileParallelism`), and many of them start
// dev servers on temporary apps whose node_modules links to a shared directory
// (the workspace root's, or a fixture's). Vite's default cacheDir,
// `<root>/node_modules/.vite`, then resolves to that shared directory, so two
// files in one shard re-optimize into the same deps_ssr / deps_rsc and break
// each other's requests ("The file does not exist at .../.vite/deps_ssr/...").
// Each dev server has to name its own cacheDir, e.g. `testCacheDir(root)`.
//
// The check parses each file and covers direct `createServer({ ... })` calls
// whose options literal sets `root` as a top-level property, requiring a
// top-level `cacheDir` beside it. It does not see servers created through
// other helpers (startFixtureServer already sets its own cacheDir), options
// passed as a variable or spread in, or code in strings run by child processes.
describe("integration dev servers", () => {
  it("each set their own Vite cacheDir", () => {
    const files = integrationTestFiles();
    expect(files.length).toBeGreaterThan(50);

    const missing: string[] = [];
    for (const file of files) {
      const code = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
      const result = parseSync(file, code, { lang: "ts", sourceType: "module" });
      expect(result.errors.filter((error) => error.severity === "Error")).toEqual([]);
      for (const options of createServerOptions(result.program)) {
        const names = topLevelPropertyNames(options);
        if (!names.has("root") || names.has("cacheDir")) continue;
        const line = code.slice(0, options.start).split("\n").length;
        missing.push(`${file}:${line}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
