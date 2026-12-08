import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emitStandaloneOutput } from "../packages/vinext/src/build/standalone.js";

// Ported from cloudflare/vinext#5134 (standalone half), on top of the
// selection the Nitro output already uses (build/nitro-trace-includes.ts).
//
// Next.js applies outputFileTracingIncludes / outputFileTracingExcludes to
// each route's trace (packages/next/src/build/collect-build-traces.ts), and
// `output: "standalone"` copies those traces into `.next/standalone` at their
// paths from the project root. vinext's standalone copy ignored both options.

let tmpDir: string;

function writeFile(root: string, relativePath: string, content: string): void {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf-8");
}

function writePackage(root: string, name: string, files: Record<string, string> = {}): void {
  writeFile(
    root,
    `node_modules/${name}/package.json`,
    JSON.stringify({ name, version: "1.0.0", main: "index.js" }),
  );
  writeFile(root, `node_modules/${name}/index.js`, "module.exports = {};\n");
  for (const [file, content] of Object.entries(files)) {
    writeFile(root, `node_modules/${name}/${file}`, content);
  }
}

/** A built app with one external (`ext`) and a fake vinext runtime. */
function setupApp(): { appRoot: string; vinextRoot: string } {
  const appRoot = path.join(tmpDir, "app");
  writeFile(appRoot, "package.json", JSON.stringify({ name: "app", dependencies: { ext: "1" } }));
  writeFile(appRoot, "dist/client/_next/static/main.js", "console.log('client');\n");
  writeFile(appRoot, "dist/server/index.js", "console.log('server');\n");
  writeFile(appRoot, "dist/server/vinext-externals.json", JSON.stringify(["ext"]));
  writeFile(appRoot, "data/content.txt", "project data\n");
  writeFile(appRoot, "assets/nested/runtime.txt", "nested asset\n");
  writePackage(appRoot, "ext", {
    "README.md": "# ext\n",
    "dist/lib.js": "module.exports = 1;\n",
    "dist/lib.js.map": "{}\n",
  });
  // Not imported by anything: only an include ships it.
  writePackage(appRoot, "@types/node", { "globals.d.ts": "declare var x: number;\n" });

  const vinextRoot = path.join(tmpDir, "fake-vinext");
  writeFile(
    vinextRoot,
    "package.json",
    JSON.stringify({ name: "vinext", version: "0.0.0-test", type: "module" }),
  );
  writeFile(
    vinextRoot,
    "dist/server/prod-server.js",
    "export async function startProdServer() {}\n",
  );
  writeFile(vinextRoot, "dist/cli.js", "export {};\n");
  return { appRoot, vinextRoot };
}

const ROUTES = ["/app/page", "/app/admin", "/app/_not-found", "/app/_global-error"];

function emit(
  appRoot: string,
  vinextRoot: string,
  includes: Record<string, string[]>,
  excludes: Record<string, string[]>,
  warn: (message: string) => void = () => {},
) {
  emitStandaloneOutput({
    root: appRoot,
    outDir: path.join(appRoot, "dist"),
    vinextPackageRoot: vinextRoot,
    outputFileTracing: { routes: ROUTES, includes, excludes, warn },
  });
  return (relative: string) => fs.existsSync(path.join(appRoot, "dist/standalone", relative));
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-standalone-tracing-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("emitStandaloneOutput outputFileTracingIncludes/Excludes", () => {
  it("ships included package files, unimported packages and project files at their paths from the root", () => {
    const { appRoot, vinextRoot } = setupApp();
    const has = emit(
      appRoot,
      vinextRoot,
      {
        "/*": ["./node_modules/@types/node/**", "./data/*.txt", "./assets/**"],
      },
      {},
    );
    expect(has("node_modules/@types/node/globals.d.ts")).toBe(true);
    expect(has("node_modules/@types/node/package.json")).toBe(true);
    expect(has("data/content.txt")).toBe(true);
    expect(has("assets/nested/runtime.txt")).toBe(true);
    expect(fs.readFileSync(path.join(appRoot, "dist/standalone/data/content.txt"), "utf-8")).toBe(
      "project data\n",
    );
  });

  it("drops excluded files and directories from the copied packages", () => {
    const { appRoot, vinextRoot } = setupApp();
    const has = emit(appRoot, vinextRoot, {}, { "*": ["./node_modules/ext/dist"] });
    expect(has("node_modules/ext/index.js")).toBe(true);
    expect(has("node_modules/ext/package.json")).toBe(true);
    expect(has("node_modules/ext/README.md")).toBe(true);
    expect(has("node_modules/ext/dist/lib.js")).toBe(false);
    expect(has("node_modules/ext/dist/lib.js.map")).toBe(false);
  });

  it("matches excludes as picomatch `contains` patterns, so a file glob also drops its source map", () => {
    const { appRoot, vinextRoot } = setupApp();
    const has = emit(appRoot, vinextRoot, {}, { "*": ["./node_modules/ext/dist/lib.js"] });
    expect(has("node_modules/ext/dist/lib.js")).toBe(false);
    expect(has("node_modules/ext/dist/lib.js.map")).toBe(false);
    expect(has("node_modules/ext/README.md")).toBe(true);
  });

  it("does not ship a file that is both included and excluded", () => {
    const { appRoot, vinextRoot } = setupApp();
    const has = emit(
      appRoot,
      vinextRoot,
      { "*": ["./data/*.txt", "./assets/**"] },
      { "*": ["./data/content.txt"] },
    );
    expect(has("data/content.txt")).toBe(false);
    expect(has("assets/nested/runtime.txt")).toBe(true);
  });

  it("keeps a copied file that only some routes exclude, since one server serves every route", () => {
    const { appRoot, vinextRoot } = setupApp();
    const has = emit(appRoot, vinextRoot, {}, { "/app/admin": ["./node_modules/ext/README.md"] });
    expect(has("node_modules/ext/README.md")).toBe(true);
  });

  it("applies `next-server` excludes to the embedded vinext runtime", () => {
    const { appRoot, vinextRoot } = setupApp();
    const has = emit(appRoot, vinextRoot, {}, { "*": ["./node_modules/vinext/dist/cli.js"] });
    expect(has("node_modules/vinext/dist/cli.js")).toBe(false);
    expect(has("node_modules/vinext/dist/server/prod-server.js")).toBe(true);
    expect(has("node_modules/vinext/package.json")).toBe(true);
  });

  it("never copies the standalone output into itself or replaces its entry files", () => {
    const { appRoot, vinextRoot } = setupApp();
    writeFile(appRoot, "server.js", "// the app's own server.js\n");
    // A previous standalone build, which the rebuild removes before globbing.
    writeFile(appRoot, "dist/standalone/stale.js", "stale\n");
    const has = emit(
      appRoot,
      vinextRoot,
      { "*": ["./dist/**/*.js", "./server.js", "./package.json"] },
      {},
    );
    expect(has("dist/standalone")).toBe(false);
    expect(has("stale.js")).toBe(false);
    expect(has("dist/server/index.js")).toBe(true);
    const standaloneRoot = path.join(appRoot, "dist/standalone");
    expect(fs.readFileSync(path.join(standaloneRoot, "server.js"), "utf-8")).toContain(
      "startProdServer",
    );
    expect(JSON.parse(fs.readFileSync(path.join(standaloneRoot, "package.json"), "utf-8"))).toEqual(
      { private: true, type: "module" },
    );
  });

  it("warns about included files outside the project root", () => {
    const { appRoot, vinextRoot } = setupApp();
    writeFile(tmpDir, "outside/shared.txt", "shared\n");
    const warn = vi.fn();
    emit(appRoot, vinextRoot, { "*": ["../outside/*.txt"] }, {}, warn);
    expect(fs.existsSync(path.join(appRoot, "dist/standalone/outside/shared.txt"))).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("outside the project root"));
  });

  it("changes nothing when neither option is set", () => {
    const { appRoot, vinextRoot } = setupApp();
    const has = emit(appRoot, vinextRoot, {}, {});
    expect(has("node_modules/ext/dist/lib.js")).toBe(true);
    expect(has("node_modules/@types/node")).toBe(false);
    expect(has("data/content.txt")).toBe(false);
  });
});
