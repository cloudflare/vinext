/**
 * A Pages Router page that calls `localFont()` builds. vinext extracts the
 * call's `@font-face` rules into a stylesheet next to the page; Next.js's
 * font loader emits the same CSS as a CSS module (next-font-loader), so the
 * Pages rule against first-party global CSS outside `pages/_app`
 * (pages-global-css-imports.ts) must not report it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";

const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");
const FONT_FILE = path.resolve(
  import.meta.dirname,
  "fixtures/font-google-multiple/app/local.woff2",
);

describe("next/font in a Pages Router build", () => {
  const tmpDirs: string[] = [];
  afterAll(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not report the font loader's stylesheet as global CSS imported by a page", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-font-global-css-"));
    tmpDirs.push(root);
    fs.symlinkSync(ROOT_NODE_MODULES, path.join(root, "node_modules"), "junction");
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
    fs.mkdirSync(path.join(root, "pages"));
    fs.copyFileSync(FONT_FILE, path.join(root, "pages", "local.woff2"));
    fs.writeFileSync(
      path.join(root, "pages", "index.jsx"),
      [
        `import localFont from "next/font/local";`,
        `const font = localFont({ src: "./local.woff2" });`,
        `export default function Home() {`,
        `  return <p className={font.className}>local font</p>;`,
        `}`,
        ``,
      ].join("\n"),
    );

    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [vinext()],
    });
    // Without the exemption the client build fails with "Global CSS cannot be
    // imported from files other than your Custom <App>" at the stylesheet.
    await builder.buildApp();
    expect(fs.existsSync(path.join(root, "dist", "client"))).toBe(true);
  }, 120_000);
});
