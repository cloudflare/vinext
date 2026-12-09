/**
 * `next/font/local` files are always emitted as files in a build, never
 * inlined as data URLs. Next.js's next-font-loader emits every font file
 * (`emitFile`, packages/next/src/build/webpack/loaders/next-font-loader),
 * whatever its size, so a preload or `@font-face` always names a cacheable
 * URL. A server environment's default `assetsInlineLimit` (4 KiB) would
 * otherwise turn a small font file into a `data:` URL.
 */
import { describe, it, expect, afterAll } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "vite";
import vinext from "../packages/vinext/src/index.js";

const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");

function readAllJs(dir: string): string {
  return fs
    .readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
    .map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8"))
    .join("\n");
}

describe("next/font/local files in a build", () => {
  const tmpDirs: string[] = [];
  afterAll(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("emits a font file below assetsInlineLimit as a file, not a data URL", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-font-local-no-inline-"));
    tmpDirs.push(tmpDir);
    fs.symlinkSync(ROOT_NODE_MODULES, path.join(tmpDir, "node_modules"), "junction");
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }));
    fs.writeFileSync(path.join(tmpDir, "next.config.mjs"), "export default {};\n");
    fs.mkdirSync(path.join(tmpDir, "pages"));
    // A few bytes, far below Vite's default 4096-byte inline limit.
    fs.writeFileSync(
      path.join(tmpDir, "pages", "tiny-font.woff2"),
      new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01]),
    );
    fs.writeFileSync(
      path.join(tmpDir, "pages", "index.tsx"),
      [
        `import localFont from "next/font/local";`,
        `const tinyFont = localFont({ src: "./tiny-font.woff2" });`,
        `export default function Home() {`,
        `  return <p className={tinyFont.className}>tiny font</p>;`,
        `}`,
        ``,
      ].join("\n"),
    );

    const outDir = path.join(tmpDir, "dist", "server");
    await build({
      root: tmpDir,
      configFile: false,
      plugins: [vinext({ disableAppRouter: true })],
      logLevel: "silent",
      build: {
        outDir,
        ssr: "virtual:vinext-server-entry",
        rolldownOptions: { output: { entryFileNames: "entry.js" } },
      },
    });

    const serverJs = readAllJs(outDir);
    expect(serverJs).not.toContain("data:font/woff2");
    // The query only marks the import; the built URL leaves it out. The
    // minifier may print the URL as a template literal, so backticks count.
    expect(serverJs).toMatch(/["'`][^"'`\s]*\/tiny-font[^"'`\s/?]*\.woff2["'`]/);
    // The stylesheet holding the call's `@font-face` rules, imported with
    // `?url`, is a file too, though it is far below the inline limit.
    expect(serverJs).not.toContain("data:text/css");
    expect(serverJs).toMatch(/["'`][^"'`\s]*\/__vinext_local_font_[0-9a-z]+[^"'`\s/?]*\.css["'`]/);
  }, 120_000);
});
