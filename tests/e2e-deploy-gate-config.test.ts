/**
 * Test: the Next.js deploy harness (scripts/e2e-deploy.sh) leaves a test app's
 * next.config loadable by the Next.js test runner.
 *
 * The harness runs `vinext init --platform=node --skip-check
 * --skip-css-modules --force` in the Next.js test directory, builds it and
 * serves it with `vinext start`. Init adds "type": "module" and keeps a
 * CommonJS next.config.js, which vinext loads through a temporary .cjs copy.
 * While the app is deployed, a test that calls `gate(...)` on a
 * config-dependent condition resolves the same next.config with Next's own
 * `loadConfig` in a child process (test/lib/gate/load-resolved-config.ts and
 * load-config-child.js in vercel/next.js). That loader can't load
 * `module.exports` in a "type": "module" package, so the harness puts the
 * original "type" back after the build, and vinext's ESM server output must
 * still load.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { init } from "../packages/vinext/src/init.js";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const FIXTURE_SOURCE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/deploy-harness-cjs-next-config",
);
const PACKAGE_TYPE_SCRIPT = path.resolve(
  import.meta.dirname,
  "../scripts/e2e-deploy-package-type.mjs",
);
// Mirrors test/lib/gate/load-config-child.js from vercel/next.js. It must run
// as a script file, not `node -e`: eval mode defines a global `module`, which
// would hide the error.
const LOAD_CONFIG_CHILD = path.resolve(
  import.meta.dirname,
  "./fixtures/next-gate-load-config-child.cjs",
);
const MARKER = "__NEXT_GATE_RESOLVED_CONFIG__";

function runPackageTypeScript(cwd: string, args: string[]) {
  return spawnSync(process.execPath, [PACKAGE_TYPE_SCRIPT, ...args], { cwd, encoding: "utf8" });
}

describe("Next.js deploy harness: @gate config resolution after vinext init", () => {
  let fixtureDir: string;
  let restore: ReturnType<typeof runPackageTypeScript>;
  // dist/package.json as the vinext build left it, before the restore step.
  let builtOutPackageJson: Record<string, unknown> | undefined;

  beforeAll(async () => {
    fixtureDir = await createIsolatedFixture(FIXTURE_SOURCE_DIR, "vinext-deploy-gate-config-");

    // The same steps, in the same order, as scripts/e2e-deploy.sh, which
    // records the type with `e2e-deploy-package-type.mjs read`.
    const pkg = JSON.parse(fs.readFileSync(path.join(fixtureDir, "package.json"), "utf8"));
    const originalType = typeof pkg.type === "string" ? pkg.type : "";

    // `vinext init --platform=node --skip-check --skip-css-modules --force`
    // (the harness has already installed the dependencies).
    await init({
      root: fixtureDir,
      platform: "node",
      skipCheck: true,
      skipCssModules: true,
      force: true,
      install: false,
      _exec: () => "",
    });

    const builder = await createBuilder({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      logLevel: "silent",
    });
    await builder.buildApp();

    const outPackageJson = path.join(fixtureDir, "dist/package.json");
    builtOutPackageJson = fs.existsSync(outPackageJson)
      ? JSON.parse(fs.readFileSync(outPackageJson, "utf8"))
      : undefined;

    restore = runPackageTypeScript(fixtureDir, ["restore", originalType, "dist"]);
  }, 120_000);

  afterAll(() => {
    if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
  });

  it("keeps a CommonJS next.config.js loadable by Next's loadConfig", () => {
    const result = spawnSync(
      process.execPath,
      [LOAD_CONFIG_CHILD, fixtureDir, "phase-production-build"],
      { cwd: fixtureDir, encoding: "utf8", timeout: 60_000 },
    );

    expect(
      result.status,
      `Failed to resolve the next.config of ${fixtureDir} for a @gate condition:\n${result.stderr}`,
    ).toBe(0);
    const marker = result.stdout.indexOf(MARKER);
    expect(JSON.parse(result.stdout.slice(marker + MARKER.length))).toEqual({
      cacheComponents: true,
    });
  });

  it("puts back the package.json type the app had before vinext init", () => {
    expect(restore.status, restore.stderr).toBe(0);
    const pkg = JSON.parse(fs.readFileSync(path.join(fixtureDir, "package.json"), "utf8"));
    expect(pkg).not.toHaveProperty("type");
    const read = runPackageTypeScript(fixtureDir, ["read"]);
    expect(read.status, read.stderr).toBe(0);
    expect(read.stdout).toBe("");
  });

  it('pins the ESM server output to "type": "module" once the app\'s scope isn\'t module', () => {
    expect(restore.status, restore.stderr).toBe(0);
    // Without this manifest Node 22+ still loads the output under a typeless
    // package.json (syntax detection), so the import below alone can't tell.
    const outPkg = JSON.parse(fs.readFileSync(path.join(fixtureDir, "dist/package.json"), "utf8"));
    expect(outPkg).toEqual({ ...builtOutPackageJson, type: "module" });
  });

  it("keeps the built server loadable by Node, as vinext start loads it", () => {
    expect(restore.status, restore.stderr).toBe(0);
    const entry = path.join(fixtureDir, "dist/server/index.js");
    expect(fs.existsSync(entry)).toBe(true);
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(entry).href)});`],
      { cwd: fixtureDir, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("MODULE_TYPELESS_PACKAGE_JSON");
  });
});
