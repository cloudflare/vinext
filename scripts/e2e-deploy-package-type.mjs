#!/usr/bin/env node

/**
 * Keeps a Next.js test app's package.json "type" as the Next.js test runner
 * expects it, around the deploy harness's `vinext init` and build.
 *
 * Usage (cwd is the test app):
 *   node scripts/e2e-deploy-package-type.mjs read
 *     Prints the package.json "type", or nothing when it has none.
 *   node scripts/e2e-deploy-package-type.mjs restore <type> <outDir>
 *     Puts back the "type" that `read` printed (removes it when empty), and
 *     pins <outDir> to ESM when the restored scope isn't "module".
 *
 * `vinext init` adds "type": "module" and keeps a CommonJS next.config.js,
 * which vinext loads through a temporary .cjs copy. The Next.js test runner
 * still reads the app after the deploy: a config-dependent `gate(...)` loads
 * next.config with Next's own `loadConfig`, which can't load `module.exports`
 * in a "type": "module" package. So the harness restores the original "type"
 * once vinext has built.
 *
 * vinext builds its server output as ESM `.js` modules. Under a "module"
 * project scope it doesn't pin the output directory's scope, so the harness
 * writes `{"type":"module"}` to <outDir>/package.json, as vinext's own build
 * does for a CommonJS project, so `vinext start` loads the same output.
 */

import fs from "node:fs";
import path from "node:path";

const PACKAGE_JSON = "package.json";

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

const [command, ...args] = process.argv.slice(2);

if (command === "read") {
  const { type } = readJson(PACKAGE_JSON);
  process.stdout.write(typeof type === "string" ? type : "");
} else if (command === "restore" && args.length === 2) {
  const [originalType, outDir] = args;
  const pkg = readJson(PACKAGE_JSON);
  const currentType = typeof pkg.type === "string" ? pkg.type : "";

  if (currentType !== originalType) {
    if (originalType === "") {
      delete pkg.type;
    } else {
      pkg.type = originalType;
    }
    writeJson(PACKAGE_JSON, pkg);
    console.log(
      `Restored package.json "type" from ${currentType || "(none)"} to ${originalType || "(none)"} for the Next.js test runner`,
    );
  }

  if (originalType !== "module" && fs.existsSync(outDir)) {
    const outPackageJson = path.join(outDir, PACKAGE_JSON);
    const outPkg = fs.existsSync(outPackageJson) ? readJson(outPackageJson) : {};
    if (outPkg.type !== "module") {
      writeJson(outPackageJson, { ...outPkg, type: "module" });
      console.log(`Pinned ${outPackageJson} to "type": "module" for vinext's ESM server output`);
    }
  }
} else {
  console.error(
    "Usage: node scripts/e2e-deploy-package-type.mjs read\n" +
      "       node scripts/e2e-deploy-package-type.mjs restore <type> <outDir>",
  );
  process.exit(1);
}
