import { describe, expect, it } from "vite-plus/test";
import {
  canUseFontCssModule,
  createFontCssPlugin,
  createFontCssStore,
  setFontCss,
} from "../packages/vinext/src/plugins/font-css.js";

describe("vinext:font-css resolveId", () => {
  // A dev stylesheet request names the CSS module by its `/@fs/` URL.
  function resolve(root: string, owner: string, source: string) {
    const store = createFontCssStore();
    setFontCss(store, owner, "local", ["@font-face{}"]);
    const plugin = createFontCssPlugin(store);
    (plugin.configResolved as (config: { root: string }) => void)({ root });
    const { handler } = plugin.resolveId as {
      handler: (source: string) => string | null;
    };
    return handler(source);
  }

  it("resolves a POSIX /@fs/ URL to its absolute path", () => {
    expect(
      resolve("/srv/app", "/srv/app/page.tsx", "/@fs/srv/app/page.tsx.__vinext_font.css?direct"),
    ).toBe("/srv/app/page.tsx.__vinext_font.css?direct");
  });

  it("resolves a Windows /@fs/ URL to its drive path", () => {
    expect(
      resolve("C:/app", "C:/app/page.tsx", "/@fs/C:/app/page.tsx.__vinext_font.css?direct"),
    ).toBe("C:/app/page.tsx.__vinext_font.css?direct");
  });
});

describe("canUseFontCssModule", () => {
  it("accepts server modules of the RSC environment", () => {
    expect(canUseFontCssModule("rsc", 'import x from "next/font/local";')).toBe(true);
    expect(canUseFontCssModule("rsc", '/* "use client" */ const a = "use client";')).toBe(true);
  });

  it("rejects other environments", () => {
    expect(canUseFontCssModule("ssr", "const a = 1;")).toBe(false);
    expect(canUseFontCssModule(undefined, "const a = 1;")).toBe(false);
  });

  it('rejects modules that open with "use client" after whitespace and comments', () => {
    expect(canUseFontCssModule("rsc", '"use client";')).toBe(false);
    expect(canUseFontCssModule("rsc", "\n// note\n/* a\n * b */ 'use client'\n")).toBe(false);
  });

  it("scans an unterminated comment run in linear time", () => {
    const code = `/*${"*//*".repeat(50_000)}`;
    const start = performance.now();
    expect(canUseFontCssModule("rsc", code)).toBe(true);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
