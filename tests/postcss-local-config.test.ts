/**
 * `experimental.turbopackLocalPostcssConfig`: a CSS file is processed with the
 * PostCSS config nearest to it, falling back to the project root's. Ported
 * from Next.js 16.4.6
 * test/e2e/app-dir/turbopack-postcss-multiple-configs: each directory's
 * CommonJS `postcss.config.js` (in a `"type": "module"` project, as `vinext
 * init` leaves it) passes its own color to a shared plugin.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { preprocessCSS, resolveConfig } from "vite";
import { createLocalPostcssConfig } from "../packages/vinext/src/plugins/postcss.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-local-postcss-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function write(file: string, source: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), source);
}

describe("experimental.turbopackLocalPostcssConfig", () => {
  it("processes each CSS file with its nearest PostCSS config", async () => {
    write("package.json", JSON.stringify({ type: "module" }));
    write(
      "postcss-plugin.cjs",
      `const plugin = () => ({ postcssPlugin: "root-noop", Declaration: {} });
plugin.postcss = true;
module.exports = plugin;
`,
    );
    write(
      "postcss.config.cjs",
      `module.exports = { plugins: [require("./postcss-plugin.cjs")] };\n`,
    );
    write(
      "styles/postcss-plugin.js",
      `const plugin = (opts = {}) => ({
  postcssPlugin: "test-color-transform",
  Declaration: {
    color(decl) {
      if (decl.value === "red") decl.value = opts.color || "green";
    },
  },
});
plugin.postcss = true;
module.exports = plugin;
`,
    );
    for (const [dir, color] of [
      ["dir1", "blue"],
      ["dir2", "purple"],
    ]) {
      write(
        `styles/${dir}/postcss.config.js`,
        `module.exports = { plugins: [require("../postcss-plugin.js")({ color: ${JSON.stringify(color)} })] };\n`,
      );
      write(`styles/${dir}/style.module.css`, `.text {\n  color: red;\n}\n`);
    }
    // No config of its own: the root's, which leaves the color alone.
    write("styles/plain.css", `.text {\n  color: red;\n}\n`);

    const config = await resolveConfig(
      {
        root,
        configFile: false,
        logLevel: "silent",
        css: { postcss: createLocalPostcssConfig(root) },
      },
      "build",
    );
    const cssOf = async (file: string) =>
      (
        await preprocessCSS(
          fs.readFileSync(path.join(root, file), "utf8"),
          path.join(root, file),
          config,
        )
      ).code;

    expect(await cssOf("styles/dir1/style.module.css")).toMatch(/color:\s*blue/);
    expect(await cssOf("styles/dir2/style.module.css")).toMatch(/color:\s*purple/);
    expect(await cssOf("styles/plain.css")).toMatch(/color:\s*red/);
  }, 60_000);
});
