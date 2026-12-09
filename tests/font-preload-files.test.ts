import { describe, expect, it } from "vite-plus/test";
import type { Rolldown } from "vite";
import {
  preloadedFontFileName,
  restorePreloadedFontFiles,
} from "../packages/vinext/src/build/font-preload-files.js";

// Next.js emits a preloaded font's file as `[hash].p.[ext]` and a
// `preload: false` font's as `[hash].[ext]`, and preloads only the `.p` files,
// so a `preload: false` declaration sharing its file's bytes with a preloaded
// one keeps a file nothing preloads:
// packages/next/src/build/webpack/loaders/next-font-loader/index.ts
// packages/next/src/build/webpack/plugins/next-font-manifest-plugin.ts

const FONT_BYTES = new Uint8Array([0x77, 0x4f, 0x46, 0x32]);

function bundleWith(entries: Record<string, Rolldown.OutputChunk | Rolldown.OutputAsset>) {
  return entries as unknown as Rolldown.OutputBundle;
}

function asset(fileName: string, source: string | Uint8Array): Rolldown.OutputAsset {
  return { type: "asset", fileName, source } as Rolldown.OutputAsset;
}

function chunk(fileName: string, code: string): Rolldown.OutputChunk {
  return { type: "chunk", fileName, code } as Rolldown.OutputChunk;
}

describe("restorePreloadedFontFiles", () => {
  it("gives the preloaded references of a shared font file their own .p file", () => {
    const font = asset("_next/static/media/local.D6yNGAg7.woff2", FONT_BYTES);
    // The preloaded font's import and its CSS module url() carry the marker
    // (behind it, the CSS url() marker vinext:css-url-assets-restore leaves
    // when it runs later); the preload: false font's don't.
    const server = chunk(
      "server/fonts.js",
      [
        `const preloaded = "/_next/static/media/local.D6yNGAg7.woff2?vinext_font_preload";`,
        `const notPreloaded = "/_next/static/media/local.D6yNGAg7.woff2";`,
      ].join("\n"),
    );
    const css = asset(
      "_next/static/css/fonts.css",
      [
        `@font-face{font-family:'preloaded';src:url(/_next/static/media/local.D6yNGAg7.woff2?vinext_font_preload&vinext_css_url_asset=local.woff2) format('woff2')}`,
        `@font-face{font-family:'notPreloaded';src:url(/_next/static/media/local.D6yNGAg7.woff2) format('woff2')}`,
      ].join("\n"),
    );
    const bundle = bundleWith({
      [font.fileName]: font,
      [server.fileName]: server,
      [css.fileName]: css,
    });
    const emitted: { fileName: string; source: string | Uint8Array }[] = [];

    restorePreloadedFontFiles(bundle, (file) => emitted.push(file));

    expect(emitted).toEqual([
      { fileName: "_next/static/media/local.D6yNGAg7.p.woff2", source: FONT_BYTES },
    ]);
    expect(server.code).toContain(`"/_next/static/media/local.D6yNGAg7.p.woff2"`);
    expect(server.code).toContain(
      `const notPreloaded = "/_next/static/media/local.D6yNGAg7.woff2"`,
    );
    expect(css.source).toContain(
      "url(/_next/static/media/local.D6yNGAg7.p.woff2?vinext_css_url_asset=local.woff2)",
    );
    expect(css.source).toContain("url(/_next/static/media/local.D6yNGAg7.woff2) format");
    expect(String(css.source)).not.toContain("vinext_font_preload");
  });

  it("renames a reference to a file another environment emits without emitting it", () => {
    const server = chunk(
      "server/fonts.js",
      `const href = "/_next/static/media/local.D6yNGAg7.woff2?vinext_font_preload";`,
    );
    const emitted: unknown[] = [];

    restorePreloadedFontFiles(bundleWith({ [server.fileName]: server }), (file) =>
      emitted.push(file),
    );

    expect(server.code).toBe(`const href = "/_next/static/media/local.D6yNGAg7.p.woff2";`);
    expect(emitted).toEqual([]);
  });

  it("names the .p sibling like next-font-loader", () => {
    expect(preloadedFontFileName("_next/static/media/geist.B1a2C3d4.ttf")).toBe(
      "_next/static/media/geist.B1a2C3d4.p.ttf",
    );
  });
});
