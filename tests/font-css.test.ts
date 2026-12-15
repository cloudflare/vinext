import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  canUseFontCssModule,
  createFontCssPlugin,
  createFontCssStore,
  fontCssRegistration,
  relativeFontCssUrl,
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
  it("serves an owner's Google rules before its local ones, whichever was recorded last", async () => {
    // As the runtime path orders them: getSSRFontStyles of next/font/google,
    // then of next/font/local.
    const store = createFontCssStore();
    const owner = "/srv/app/page.tsx";
    setFontCss(store, owner, "google", [".google-a{}"]);
    setFontCss(store, owner, "local", [".local{}"]);
    // A dev edit drops the Google call, then brings it back.
    setFontCss(store, owner, "google", []);
    setFontCss(store, owner, "google", [".google-b{}"]);
    const plugin = createFontCssPlugin(store);
    (plugin.configResolved as (config: { root: string }) => void)({ root: "/srv/app" });
    const { handler } = plugin.load as {
      handler: (this: unknown, id: string) => Promise<string | null>;
    };
    const css = await handler.call(
      { addWatchFile() {}, environment: { name: "rsc" } },
      `${owner}.__vinext_font.css`,
    );
    expect(css).toBe(".google-b{}\n.local{}");
  });
});

describe("vinext:font-css watchChange", () => {
  it("drops an edited owner's CSS, which its font plugins may not record again", async () => {
    // An edit that removes a module's last next/font import keeps the font
    // plugins' code-filtered transforms from running on it again.
    const store = createFontCssStore();
    setFontCss(store, "/srv/app/page.tsx", "google", [".google{}"]);
    setFontCss(store, "/srv/app/other.tsx", "local", [".local{}"]);
    const plugin = createFontCssPlugin(store);
    (plugin.watchChange as (id: string, change: { event: string }) => void)("/srv/app/page.tsx", {
      event: "update",
    });
    expect(store.has("/srv/app/page.tsx")).toBe(false);
    expect(store.has("/srv/app/other.tsx")).toBe(true);
  });
});

describe("fontCssRegistration", () => {
  it("escapes the characters of a path that could end its code's context", () => {
    const code = fontCssRegistration({
      code: "",
      ownerFile: "/srv/app/</script>\u2028page.tsx",
      ownerKey: "app/</script>\u2028page.tsx",
      fontUtilsPath: "/shims/font-utils.js",
      kind: "local",
    });
    expect(code).not.toMatch(/<\/script>|\u2028/);
    expect(code).toContain(
      'import("/srv/app/\\u003C/script\\u003E\\u2028page.tsx.__vinext_font.js")',
    );
    expect(code).toContain(
      'import { registerFontCss as __vinext_registerFontCss_local } from "/shims/font-utils.js";',
    );
  });
});

describe("relativeFontCssUrl", () => {
  it("names a directory relative to the owner", () => {
    expect(relativeFontCssUrl("/srv/app/app/page.tsx", "/srv/app/.vinext/fonts")).toBe(
      "../.vinext/fonts",
    );
    expect(relativeFontCssUrl("/srv/app/page.tsx", "/srv/app/fonts")).toBe("./fonts");
    expect(relativeFontCssUrl("/srv/app/page.tsx", "/srv/app")).toBe(".");
  });

  describe("on Windows", () => {
    afterEach(() => {
      vi.doUnmock("pathslash");
      vi.resetModules();
    });

    async function windowsRelativeFontCssUrl() {
      vi.resetModules();
      vi.doMock("pathslash", async (importOriginal) => {
        const actual = await importOriginal<typeof import("pathslash")>();
        return { ...actual, default: actual.win32 };
      });
      const mod = await import("../packages/vinext/src/plugins/font-css.js");
      return mod.relativeFontCssUrl;
    }

    it("names a directory on the owner's drive relative to the owner", async () => {
      const relative = await windowsRelativeFontCssUrl();
      expect(relative("C:/repo/app/page.tsx", "C:/repo/.vinext/fonts")).toBe("../.vinext/fonts");
    });

    it("names a directory on another drive by its absolute path", async () => {
      // path.relative gives the drive path itself; prefixing it with `./`
      // would make Vite look for the files beneath the owner.
      const relative = await windowsRelativeFontCssUrl();
      expect(relative("D:/app/page.tsx", "C:/repo/.vinext/fonts")).toBe("C:/repo/.vinext/fonts");
    });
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
