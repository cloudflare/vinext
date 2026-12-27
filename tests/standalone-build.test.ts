import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emitStandaloneOutput } from "../packages/vinext/src/build/standalone.js";

let tmpDir: string;

function createTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vinext-standalone-test-"));
}

function writeFile(root: string, relativePath: string, content: string): void {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf-8");
}

/**
 * The `vinext-externals.json` the build writes: `packages` the bundle left
 * external, and the ones whose every import the bundler couldn't resolve.
 */
function externalsManifest(packages: string[], unresolved: string[] = []): string {
  return JSON.stringify({ packages, unresolved });
}

function writePackage(
  root: string,
  packageName: string,
  dependencies: Record<string, string> = {},
  options: { exports?: Record<string, string> } = {},
): void {
  const packageRoot = path.join(root, "node_modules", packageName);
  fs.mkdirSync(packageRoot, { recursive: true });
  const pkgJson: Record<string, unknown> = {
    name: packageName,
    version: "1.0.0",
    main: "index.js",
    dependencies,
  };
  if (options.exports) {
    pkgJson.exports = options.exports;
  }
  fs.writeFileSync(
    path.join(packageRoot, "package.json"),
    JSON.stringify(pkgJson, null, 2),
    "utf-8",
  );
  fs.writeFileSync(path.join(packageRoot, "index.js"), "module.exports = {};\n", "utf-8");
}

beforeEach(() => {
  tmpDir = createTmpDir();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("emitStandaloneOutput", () => {
  it("copies packages listed in vinext-externals.json and their transitive deps", () => {
    const appRoot = path.join(tmpDir, "app");
    fs.mkdirSync(appRoot, { recursive: true });

    writeFile(
      appRoot,
      "package.json",
      JSON.stringify(
        {
          name: "app",
          dependencies: {
            // dep-a is in package.json#dependencies but NOT in the externals manifest.
            // The standalone builder should NOT copy it — only manifest entries matter.
            "dep-a": "1.0.0",
            react: "1.0.0",
            vinext: "1.0.0",
          },
          devDependencies: {
            typescript: "5.0.0",
          },
        },
        null,
        2,
      ),
    );

    writeFile(appRoot, "dist/client/_next/static/main.js", "console.log('client');\n");
    writeFile(appRoot, "dist/server/entry.js", 'console.log("server");\n');
    writeFile(appRoot, "dist/vinext-client-assets.js", "export default {};\n");
    // The externals manifest is written by vinext:server-externals-manifest at build time.
    // It contains only the packages the server bundle actually imports at runtime.
    writeFile(
      appRoot,
      "dist/server/vinext-externals.json",
      externalsManifest(["react", "react-server-dom-webpack"]),
    );
    writeFile(appRoot, "public/robots.txt", "User-agent: *\n");

    writePackage(appRoot, "dep-a", { "dep-b": "1.0.0" });
    writePackage(appRoot, "dep-b");
    writePackage(appRoot, "react");
    writePackage(appRoot, "react-server-dom-webpack");

    const fakeVinextRoot = path.join(tmpDir, "fake-vinext");
    writeFile(
      fakeVinextRoot,
      "package.json",
      JSON.stringify(
        {
          name: "vinext",
          version: "0.0.0-test",
          type: "module",
        },
        null,
        2,
      ),
    );
    writeFile(
      fakeVinextRoot,
      "dist/server/prod-server.js",
      "export async function startProdServer() {}\n",
    );

    const result = emitStandaloneOutput({
      root: appRoot,
      outDir: path.join(appRoot, "dist"),
      vinextPackageRoot: fakeVinextRoot,
    });

    // Packages from the externals manifest are copied.
    expect(result.copiedPackages).toContain("react");
    expect(result.copiedPackages).toContain("react-server-dom-webpack");
    expect(result.copiedPackages).toContain("vinext");

    // dep-a is in package.json#dependencies but NOT in the manifest — must NOT be copied.
    expect(result.copiedPackages).not.toContain("dep-a");
    expect(result.copiedPackages).not.toContain("dep-b");
    // devDependencies must never be copied.
    expect(result.copiedPackages).not.toContain("typescript");

    expect(fs.existsSync(path.join(appRoot, "dist/standalone/server.js"))).toBe(true);
    expect(fs.readFileSync(path.join(appRoot, "dist/standalone/server.js"), "utf-8")).toContain(
      "startProdServer",
    );
    const standalonePkg = JSON.parse(
      fs.readFileSync(path.join(appRoot, "dist/standalone/package.json"), "utf-8"),
    ) as { type: string };
    expect(standalonePkg.type).toBe("module");

    expect(
      fs.existsSync(path.join(appRoot, "dist/standalone/dist/client/_next/static/main.js")),
    ).toBe(true);
    expect(fs.existsSync(path.join(appRoot, "dist/standalone/dist/server/entry.js"))).toBe(true);
    expect(fs.existsSync(path.join(appRoot, "dist/standalone/dist/vinext-client-assets.js"))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(appRoot, "dist/standalone/public/robots.txt"))).toBe(true);

    expect(
      fs.existsSync(path.join(appRoot, "dist/standalone/node_modules/react/package.json")),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(appRoot, "dist/standalone/node_modules/react-server-dom-webpack/package.json"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(appRoot, "dist/standalone/node_modules/dep-a/package.json")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(appRoot, "dist/standalone/node_modules/typescript/package.json")),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(appRoot, "dist/standalone/node_modules/vinext/dist/server/prod-server.js"),
      ),
    ).toBe(true);
  });

  it("copies transitive dependencies of manifest packages", () => {
    const appRoot = path.join(tmpDir, "app");
    fs.mkdirSync(appRoot, { recursive: true });

    writeFile(appRoot, "package.json", JSON.stringify({ name: "app" }, null, 2));
    writeFile(appRoot, "dist/client/_next/static/main.js", "console.log('client');\n");
    writeFile(appRoot, "dist/server/entry.js", 'console.log("server");\n');
    // dep-a is in the manifest; dep-b is dep-a's dependency (transitive).
    writeFile(appRoot, "dist/server/vinext-externals.json", externalsManifest(["dep-a"]));

    writePackage(appRoot, "dep-a", { "dep-b": "1.0.0" });
    writePackage(appRoot, "dep-b");

    const fakeVinextRoot = path.join(tmpDir, "fake-vinext");
    writeFile(
      fakeVinextRoot,
      "package.json",
      JSON.stringify({ name: "vinext", type: "module" }, null, 2),
    );
    writeFile(
      fakeVinextRoot,
      "dist/server/prod-server.js",
      "export async function startProdServer() {}\n",
    );

    const result = emitStandaloneOutput({
      root: appRoot,
      outDir: path.join(appRoot, "dist"),
      vinextPackageRoot: fakeVinextRoot,
    });

    expect(result.copiedPackages).toContain("dep-a");
    // Transitive dep of dep-a must also be present.
    expect(result.copiedPackages).toContain("dep-b");
    expect(
      fs.existsSync(path.join(appRoot, "dist/standalone/node_modules/dep-a/package.json")),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(appRoot, "dist/standalone/node_modules/dep-b/package.json")),
    ).toBe(true);
  });

  it("falls back gracefully when vinext-externals.json is missing (no manifest)", () => {
    const appRoot = path.join(tmpDir, "app");
    fs.mkdirSync(appRoot, { recursive: true });

    writeFile(appRoot, "package.json", JSON.stringify({ name: "app" }, null, 2));
    writeFile(appRoot, "dist/client/_next/static/main.js", "console.log('client');\n");
    writeFile(appRoot, "dist/server/entry.js", 'console.log("server");\n');
    // No vinext-externals.json written.

    const fakeVinextRoot = path.join(tmpDir, "fake-vinext");
    writeFile(
      fakeVinextRoot,
      "package.json",
      JSON.stringify({ name: "vinext", type: "module" }, null, 2),
    );
    writeFile(
      fakeVinextRoot,
      "dist/server/prod-server.js",
      "export async function startProdServer() {}\n",
    );

    const result = emitStandaloneOutput({
      root: appRoot,
      outDir: path.join(appRoot, "dist"),
      vinextPackageRoot: fakeVinextRoot,
    });

    // Only vinext itself should be present (always embedded).
    expect(result.copiedPackages).toEqual(["vinext"]);
    expect(fs.existsSync(path.join(appRoot, "dist/standalone/server.js"))).toBe(true);
  });

  it("throws when dist/client or dist/server are missing", () => {
    const appRoot = path.join(tmpDir, "app");
    fs.mkdirSync(appRoot, { recursive: true });
    writeFile(appRoot, "package.json", JSON.stringify({ name: "app" }, null, 2));

    expect(() =>
      emitStandaloneOutput({
        root: appRoot,
        outDir: path.join(appRoot, "dist"),
      }),
    ).toThrow("Run vite build first.");
  });

  it("refuses a standalone directory that is or contains the project root", () => {
    // build.outDir ".." in a project named "standalone" (or nested below one)
    // puts <outDir>/standalone at or above the project root.
    for (const appRoot of [
      path.join(tmpDir, "standalone"),
      path.join(tmpDir, "standalone", "apps", "web"),
    ]) {
      writeFile(appRoot, "package.json", JSON.stringify({ name: "app" }, null, 2));
      fs.mkdirSync(path.join(tmpDir, "client"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "server"), { recursive: true });

      expect(() => emitStandaloneOutput({ root: appRoot, outDir: tmpDir })).toThrow(
        "contains the project root",
      );
      expect(fs.existsSync(path.join(appRoot, "package.json"))).toBe(true);
    }
  });

  it("falls back when package.json is hidden by exports map", () => {
    const appRoot = path.join(tmpDir, "app");
    fs.mkdirSync(appRoot, { recursive: true });

    writeFile(
      appRoot,
      "package.json",
      JSON.stringify(
        {
          name: "app",
          dependencies: {
            "dep-hidden": "1.0.0",
            vinext: "1.0.0",
          },
        },
        null,
        2,
      ),
    );
    writeFile(appRoot, "dist/client/_next/static/main.js", "console.log('client');\n");
    writeFile(appRoot, "dist/server/entry.js", "import 'dep-hidden';\n");
    writeFile(appRoot, "dist/server/vinext-externals.json", externalsManifest(["dep-hidden"]));

    writePackage(appRoot, "dep-hidden", {}, { exports: { ".": "./index.js" } });

    const fakeVinextRoot = path.join(tmpDir, "fake-vinext");
    writeFile(
      fakeVinextRoot,
      "package.json",
      JSON.stringify({ name: "vinext", type: "module" }, null, 2),
    );
    writeFile(
      fakeVinextRoot,
      "dist/server/prod-server.js",
      "export async function startProdServer() {}\n",
    );

    const result = emitStandaloneOutput({
      root: appRoot,
      outDir: path.join(appRoot, "dist"),
      vinextPackageRoot: fakeVinextRoot,
    });

    expect(result.copiedPackages).toContain("dep-hidden");
    expect(
      fs.existsSync(path.join(appRoot, "dist/standalone/node_modules/dep-hidden/package.json")),
    ).toBe(true);
  });

  it("throws when a required runtime dependency cannot be resolved", () => {
    const appRoot = path.join(tmpDir, "app");
    fs.mkdirSync(appRoot, { recursive: true });

    writeFile(
      appRoot,
      "package.json",
      JSON.stringify(
        {
          name: "app",
          dependencies: {
            "missing-required": "1.0.0",
            vinext: "1.0.0",
          },
        },
        null,
        2,
      ),
    );
    writeFile(appRoot, "dist/client/_next/static/main.js", "console.log('client');\n");
    writeFile(appRoot, "dist/server/entry.js", "console.log('server');\n");
    // missing-required is in the manifest but not installed in node_modules.
    // The app declares it, so it stays required even though the bundler
    // couldn't resolve it.
    writeFile(
      appRoot,
      "dist/server/vinext-externals.json",
      externalsManifest(["missing-required"], ["missing-required"]),
    );

    const fakeVinextRoot = path.join(tmpDir, "fake-vinext");
    writeFile(
      fakeVinextRoot,
      "package.json",
      JSON.stringify({ name: "vinext", type: "module" }, null, 2),
    );
    writeFile(
      fakeVinextRoot,
      "dist/server/prod-server.js",
      "export async function startProdServer() {}\n",
    );

    expect(() =>
      emitStandaloneOutput({
        root: appRoot,
        outDir: path.join(appRoot, "dist"),
        vinextPackageRoot: fakeVinextRoot,
      }),
    ).toThrow('Failed to resolve required runtime dependency "missing-required"');
  });

  it("skips an unresolved external the app doesn't declare when it isn't installed", () => {
    // The bundler leaves external a `require()` it can't resolve in a
    // try/catch: a bundled sharp names `@img/sharp-libvips-dev` from
    // `try { require("@img/sharp-libvips-dev/include") } catch {}`.
    const appRoot = path.join(tmpDir, "app");
    fs.mkdirSync(appRoot, { recursive: true });

    writeFile(
      appRoot,
      "package.json",
      JSON.stringify({ name: "app", dependencies: { "dep-a": "1.0.0" } }, null, 2),
    );
    writeFile(appRoot, "dist/client/_next/static/main.js", "console.log('client');\n");
    writeFile(appRoot, "dist/server/entry.js", "console.log('server');\n");
    writeFile(
      appRoot,
      "dist/server/vinext-externals.json",
      externalsManifest(["dep-a", "@img/sharp-libvips-dev"], ["@img/sharp-libvips-dev"]),
    );
    writePackage(appRoot, "dep-a");

    const fakeVinextRoot = path.join(tmpDir, "fake-vinext");
    writeFile(
      fakeVinextRoot,
      "package.json",
      JSON.stringify({ name: "vinext", type: "module" }, null, 2),
    );
    writeFile(
      fakeVinextRoot,
      "dist/server/prod-server.js",
      "export async function startProdServer() {}\n",
    );

    const result = emitStandaloneOutput({
      root: appRoot,
      outDir: path.join(appRoot, "dist"),
      vinextPackageRoot: fakeVinextRoot,
    });

    expect(result.copiedPackages).toContain("dep-a");
    expect(result.copiedPackages).not.toContain("@img/sharp-libvips-dev");
  });

  it("fails for an external a plugin or the config decided that isn't installed", () => {
    // `serverExternalPackages`, `ssr.external`, the `external` option or a
    // plugin leave a live import of the package in the bundle, whether or not
    // the app declares it.
    const appRoot = path.join(tmpDir, "app");
    fs.mkdirSync(appRoot, { recursive: true });

    writeFile(appRoot, "package.json", JSON.stringify({ name: "app" }, null, 2));
    writeFile(appRoot, "dist/client/_next/static/main.js", "console.log('client');\n");
    writeFile(appRoot, "dist/server/entry.js", "console.log('server');\n");
    writeFile(
      appRoot,
      "dist/server/vinext-externals.json",
      externalsManifest(["missing-explicit"]),
    );

    const fakeVinextRoot = path.join(tmpDir, "fake-vinext");
    writeFile(
      fakeVinextRoot,
      "package.json",
      JSON.stringify({ name: "vinext", type: "module" }, null, 2),
    );
    writeFile(
      fakeVinextRoot,
      "dist/server/prod-server.js",
      "export async function startProdServer() {}\n",
    );

    expect(() =>
      emitStandaloneOutput({
        root: appRoot,
        outDir: path.join(appRoot, "dist"),
        vinextPackageRoot: fakeVinextRoot,
      }),
    ).toThrow('Failed to resolve required runtime dependency "missing-explicit"');
  });

  it("copies vinext's own runtime dependencies into standalone node_modules", () => {
    const appRoot = path.join(tmpDir, "app");
    fs.mkdirSync(appRoot, { recursive: true });

    writeFile(appRoot, "package.json", JSON.stringify({ name: "app" }, null, 2));
    writeFile(appRoot, "dist/client/_next/static/main.js", "console.log('client');\n");
    writeFile(appRoot, "dist/server/entry.js", 'console.log("server");\n');
    // No app-level externals; the manifest is empty.
    writeFile(appRoot, "dist/server/vinext-externals.json", externalsManifest([]));

    // Set up a fake vinext package that has its own runtime dependency (rsc-html-stream),
    // which the app does NOT depend on but vinext's prod-server needs at runtime.
    const fakeVinextRoot = path.join(tmpDir, "fake-vinext");
    writeFile(
      fakeVinextRoot,
      "package.json",
      JSON.stringify(
        {
          name: "vinext",
          version: "0.0.0-test",
          type: "module",
          dependencies: {
            "rsc-html-stream": "1.0.0",
          },
        },
        null,
        2,
      ),
    );
    writeFile(
      fakeVinextRoot,
      "dist/server/prod-server.js",
      "export async function startProdServer() {}\n",
    );
    // Install rsc-html-stream in the fake vinext's node_modules so it can be resolved.
    writePackage(fakeVinextRoot, "rsc-html-stream");

    const result = emitStandaloneOutput({
      root: appRoot,
      outDir: path.join(appRoot, "dist"),
      vinextPackageRoot: fakeVinextRoot,
    });

    // vinext's own runtime dep must be present even though the app doesn't list it.
    expect(result.copiedPackages).toContain("rsc-html-stream");
    expect(
      fs.existsSync(
        path.join(appRoot, "dist/standalone/node_modules/rsc-html-stream/package.json"),
      ),
    ).toBe(true);
  });

  it("copies vinext runtime dependencies that only expose subpath exports", () => {
    const appRoot = path.join(tmpDir, "app");
    fs.mkdirSync(appRoot, { recursive: true });

    writeFile(appRoot, "package.json", JSON.stringify({ name: "app" }, null, 2));
    writeFile(appRoot, "dist/client/_next/static/main.js", "console.log('client');\n");
    writeFile(appRoot, "dist/server/entry.js", 'console.log("server");\n');
    writeFile(appRoot, "dist/server/vinext-externals.json", externalsManifest([]));

    const fakeVinextRoot = path.join(tmpDir, "fake-vinext");
    writeFile(
      fakeVinextRoot,
      "package.json",
      JSON.stringify(
        {
          name: "vinext",
          version: "0.0.0-test",
          type: "module",
          dependencies: {
            "rsc-html-stream": "1.0.0",
          },
        },
        null,
        2,
      ),
    );
    writeFile(
      fakeVinextRoot,
      "dist/server/prod-server.js",
      "export async function startProdServer() {}\n",
    );
    writePackage(fakeVinextRoot, "rsc-html-stream", {}, { exports: { "./server": "./server.js" } });
    writeFile(fakeVinextRoot, "node_modules/rsc-html-stream/server.js", "export {};\n");

    const result = emitStandaloneOutput({
      root: appRoot,
      outDir: path.join(appRoot, "dist"),
      vinextPackageRoot: fakeVinextRoot,
    });

    expect(result.copiedPackages).toContain("rsc-html-stream");
    expect(
      fs.existsSync(
        path.join(appRoot, "dist/standalone/node_modules/rsc-html-stream/package.json"),
      ),
    ).toBe(true);
  });

  it("copies packages referenced through symlinked node_modules entries", () => {
    const appRoot = path.join(tmpDir, "app");
    fs.mkdirSync(appRoot, { recursive: true });

    writeFile(
      appRoot,
      "package.json",
      JSON.stringify(
        {
          name: "app",
          dependencies: {
            "dep-link": "1.0.0",
            vinext: "1.0.0",
          },
        },
        null,
        2,
      ),
    );
    writeFile(appRoot, "dist/client/_next/static/main.js", "console.log('client');\n");
    writeFile(appRoot, "dist/server/entry.js", "import 'dep-link';\n");
    writeFile(appRoot, "dist/server/vinext-externals.json", externalsManifest(["dep-link"]));

    const storeDir = path.join(tmpDir, "store", "dep-link");
    fs.mkdirSync(storeDir, { recursive: true });
    writeFile(
      storeDir,
      "package.json",
      JSON.stringify({ name: "dep-link", version: "1.0.0", main: "index.js" }, null, 2),
    );
    writeFile(storeDir, "index.js", "module.exports = {};\n");

    const nodeModulesDir = path.join(appRoot, "node_modules");
    fs.mkdirSync(nodeModulesDir, { recursive: true });
    fs.symlinkSync(storeDir, path.join(nodeModulesDir, "dep-link"), "dir");

    const fakeVinextRoot = path.join(tmpDir, "fake-vinext");
    writeFile(
      fakeVinextRoot,
      "package.json",
      JSON.stringify({ name: "vinext", type: "module" }, null, 2),
    );
    writeFile(
      fakeVinextRoot,
      "dist/server/prod-server.js",
      "export async function startProdServer() {}\n",
    );

    emitStandaloneOutput({
      root: appRoot,
      outDir: path.join(appRoot, "dist"),
      vinextPackageRoot: fakeVinextRoot,
    });

    expect(
      fs.existsSync(path.join(appRoot, "dist/standalone/node_modules/dep-link/package.json")),
    ).toBe(true);
    expect(
      fs.lstatSync(path.join(appRoot, "dist/standalone/node_modules/dep-link")).isSymbolicLink(),
    ).toBe(false);
  });
});
