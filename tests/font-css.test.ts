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

describe("vinext:font-css load", () => {
  // In dev, a stylesheet request from the browser can arrive before the RSC
  // environment has transformed the owner, so load transforms it first.
  function load(transformRequest: (id: string) => Promise<unknown>) {
    const store = createFontCssStore();
    const plugin = createFontCssPlugin(store);
    (plugin.configureServer as (server: unknown) => void)({
      environments: { rsc: { transformRequest } },
    });
    const { handler } = plugin.load as {
      handler: (this: unknown, id: string) => Promise<string | null>;
    };
    const context = { addWatchFile() {}, environment: { name: "client" } };
    return { handler: (id: string) => handler.call(context, id), store };
  }

  it("serves the rules the owner's RSC transform registered", async () => {
    const { handler, store } = load(async () => {
      setFontCss(store, "/app/page.tsx", "local", [".a{}"]);
      return null;
    });
    await expect(handler("/app/page.tsx.__vinext_font.css?direct")).resolves.toBe(".a{}");
  });

  it("fails with the owner's transform error rather than serve an empty stylesheet", async () => {
    const error = new Error("page.tsx: Unexpected token");
    const { handler } = load(() => Promise.reject(error));
    await expect(handler("/app/page.tsx.__vinext_font.css?direct")).rejects.toBe(error);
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
