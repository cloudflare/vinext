import { describe, it, expect, vi } from "vite-plus/test";
import path from "node:path";
import vinext from "../packages/vinext/src/index.js";
import { toSlash } from "pathslash";
import localFont, {
  getLocalFontCss,
  getSSRFontStyles,
} from "../packages/vinext/src/shims/font-local.js";
import { getSSRFontLinks } from "../packages/vinext/src/shims/font-google.js";
import type { Plugin } from "vite-plus";

// ── Helpers ───────────────────────────────────────────────────

// Absolute path to vinext's own font-local shim — the plugin guards against
// rewriting any file under its shims directory via a prefix check, so tests
// that exercise the guard must use the real resolved path.
// Vite hands the transform hook POSIX-normalized ids, and the plugin's guard
// prefix-checks against the (forward-slash) shims dir — so normalize here too.
const FONT_LOCAL_SHIM_PATH = toSlash(
  path.resolve(import.meta.dirname, "../packages/vinext/src/shims/font-local.ts"),
);

/** Unwrap a Vite plugin hook that may use the object-with-filter format */
function unwrapHook(hook: any): Function {
  return typeof hook === "function" ? hook : hook?.handler;
}

/** Extract the vinext:local-fonts plugin from the plugin array */
function getLocalFontsPlugin(): Plugin {
  const plugins = vinext() as Plugin[];
  const plugin = plugins.find((p) => p.name === "vinext:local-fonts");
  if (!plugin) throw new Error("vinext:local-fonts plugin not found");
  return plugin;
}

// ── Plugin existence ─────────────────────────────────────────

describe("vinext:local-fonts plugin", () => {
  it("exists in the plugin array", () => {
    const plugin = getLocalFontsPlugin();
    expect(plugin.name).toBe("vinext:local-fonts");
    expect(plugin.enforce).toBe("pre");
  });

  it("rewrites imports in runtime-qualified modules with loader queries", () => {
    const plugin = getLocalFontsPlugin();
    const transformHook = plugin.transform as {
      filter: { id: { include: RegExp } };
      handler: Function;
    };
    const id = "/app/layout.tsx?loader=active&__vinext_app_runtime=edge";
    expect(transformHook.filter.id.include.test(id)).toBe(true);

    const result = transformHook.handler.call(
      plugin,
      `import localFont from 'next/font/local'; const font = localFont({ src: './font.woff2' });`,
      id,
    );
    expect(result?.code).toContain("__vinext_local_font_0");
  });

  // ── Guard clauses ────────────────────────────────────────────

  it("returns null for files without next/font/local", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = `import React from 'react';\nconst x = 1;`;
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).toBeNull();
  });

  it("transforms node_modules packages that wrap next/font/local", () => {
    // Regression: npm packages like `geist` ship their own font files and call
    // localFont() with paths relative to the package's dist/ directory. The
    // transform previously excluded node_modules, so the raw relative path
    // (e.g. "./fonts/geist-mono/GeistMono-Variable.woff2") leaked into the
    // runtime @font-face src and 404'd. Next.js's font loader runs on these
    // package files, so vinext must too.
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `export const GeistMono = localFont({`,
      `  src: './fonts/geist-mono/GeistMono-Variable.woff2',`,
      `  variable: '--font-geist-mono',`,
      `});`,
    ].join("\n");
    const result = transform.call(plugin, code, "/proj/node_modules/geist/dist/mono.js");
    expect(result).not.toBeNull();
    expectImported(result.code, "./fonts/geist-mono/GeistMono-Variable.woff2");
    expect(result.code).toContain(
      `_vinext: { font: { family: "GeistMono", stylesheet: __vinext_local_font_css_0, id: "`,
    );
  });

  it("skips vinext's own font-local shim (it has example paths in comments)", () => {
    // The shim must never be rewritten. The guard is a prefix check against the
    // resolved shims directory, so use the real shim path.
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = `import localFont from 'next/font/local';\nconst f = localFont({ src: './font.woff2' });`;
    const result = transform.call(plugin, code, FONT_LOCAL_SHIM_PATH);
    expect(result).toBeNull();
  });

  it("transforms third-party packages whose path contains 'font-local'", () => {
    // Guard against a loose substring match regressing the fix: a real package
    // named `font-local-loader` (or one shipping fonts under a `font-local/`
    // dir) must still be transformed. Only vinext's own shims directory is
    // skipped, via a precise prefix check.
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `export const Custom = localFont({ src: './font-local/Custom.woff2' });`,
    ].join("\n");
    const result = transform.call(
      plugin,
      code,
      "/proj/node_modules/font-local-loader/dist/index.js",
    );
    expect(result).not.toBeNull();
    expectImported(result.code, "./font-local/Custom.woff2");
  });

  it("returns null for virtual modules", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = `import localFont from 'next/font/local';\nconst f = localFont({ src: './font.woff2' });`;
    const result = transform.call(plugin, code, "\0virtual:something");
    expect(result).toBeNull();
  });

  it("returns null for non-script files", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = `import localFont from 'next/font/local';\nconst f = localFont({ src: './font.woff2' });`;
    const result = transform.call(plugin, code, "/app/styles.css");
    expect(result).toBeNull();
  });

  it("returns null when code mentions next/font/local but has no import", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = `// This file mentions next/font/local in a comment\nconst x = 1;`;
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).toBeNull();
  });

  it("returns null when import exists but no font file paths", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = `import localFont from 'next/font/local';\n// no call with font paths`;
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).toBeNull();
  });

  // ── Helper: assert a font file string was promoted to an ESM import ──
  // The transform's contract is that font path strings get rewritten to ESM
  // imports so Vite can fingerprint and serve them. We don't care about the
  // generated identifier names, only that the file is imported and the
  // original quoted path no longer appears as a property value.
  function expectImported(code: string, fontPath: string) {
    expect(code).toMatch(
      new RegExp(`import\\s+\\w+\\s+from\\s+"${fontPath.replace(/[.+]/g, "\\$&")}"`),
    );
    expect(code).not.toMatch(
      new RegExp(`(?:src|path):\\s*["']${fontPath.replace(/[.+]/g, "\\$&")}["']`),
    );
  }

  // ── Simple string src ────────────────────────────────────────

  it("transforms a simple string src path", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const myFont = localFont({ src: "./my-font.woff2" });`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expectImported(result.code, "./my-font.woff2");
    expect(result.map).toBeDefined();
  });

  it("passes the local binding name through to the runtime font payload", () => {
    // Ported from Next.js: test/e2e/app-dir/mdx-font-preload/mdx-font-preload.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/mdx-font-preload/mdx-font-preload.test.ts
    //
    // Next's font transform passes the variable name into the local font loader,
    // and the loader uses it as the font-family for generated className styles.
    // The MDX test observes that through getComputedStyle(document.body).fontFamily.
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      ``,
      `const myFont = localFont({`,
      `  src: "../fonts/font1_roboto.woff2",`,
      `  variable: "--font-my-font",`,
      `});`,
    ].join("\n");

    const result = transform.call(plugin, code, "/app/layout.tsx");

    expect(result).not.toBeNull();
    expectImported(result.code, "../fonts/font1_roboto.woff2");
    expect(result.code).toContain(
      `_vinext: { font: { family: "myFont", stylesheet: __vinext_local_font_css_0, id: "`,
    );
  });

  it("passes the local binding name through for same-line block declarations", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `export default function Layout(){const myFont = localFont({ src: "./font.woff2" }); return null;}`,
    ].join("\n");

    const result = transform.call(plugin, code, "/app/layout.tsx");

    expect(result).not.toBeNull();
    expectImported(result.code, "./font.woff2");
    expect(result.code).toContain(
      `_vinext: { font: { family: "myFont", stylesheet: __vinext_local_font_css_0, id: "`,
    );
  });

  it("passes the local binding name through when it is not the first declarator", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const weight = 400, myFont = localFont({ src: "./font.woff2" });`,
    ].join("\n");

    const result = transform.call(plugin, code, "/app/layout.tsx");

    expect(result).not.toBeNull();
    expect(result.code).toContain(
      `_vinext: { font: { family: "myFont", stylesheet: __vinext_local_font_css_0, id: "`,
    );
  });

  it("does not import font paths that only appear in comments", () => {
    // A commented-out call is not a font source: importing its path would
    // make Vite fail to resolve a file that may no longer exist.
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `// const oldFont = localFont({ src: "./old-font.woff2" });`,
      `const myFont = localFont({ src: "./font.woff2" });`,
    ].join("\n");

    const result = transform.call(plugin, code, "/app/layout.tsx");

    expect(result).not.toBeNull();
    expectImported(result.code, "./font.woff2");
    expect(result.code).not.toContain(`from "./old-font.woff2"`);
    expect(result.code).toContain(`// const oldFont = localFont({ src: "./old-font.woff2" });`);
  });

  it("does not produce double-comma when a trailing comma is hidden behind a block comment", () => {
    // Regression for #1973: `.trim()` strips whitespace but not comments, so a
    // trailing comma followed by a block comment escaped the trailing-comma
    // check and a second comma was inserted before the `_vinext` payload.
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const myFont = localFont({`,
      `  src: "./my-font.woff2", /* c */`,
      `});`,
    ].join("\n");

    const result = transform.call(plugin, code, "/app/layout.tsx");

    expect(result).not.toBeNull();
    expect(result.code).toContain(
      `_vinext: { font: { family: "myFont", stylesheet: __vinext_local_font_css_0, id: "`,
    );
    expect(result.code).not.toMatch(/\*\/\s*,/);
  });

  it("does not produce double-comma when a trailing comma is hidden behind a line comment", () => {
    // Regression for #1973: a trailing comma followed by a `// line comment`.
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const myFont = localFont({`,
      `  src: "./my-font.woff2", // c`,
      `});`,
    ].join("\n");

    const result = transform.call(plugin, code, "/app/layout.tsx");

    expect(result).not.toBeNull();
    expect(result.code).toContain(
      `_vinext: { font: { family: "myFont", stylesheet: __vinext_local_font_css_0, id: "`,
    );
    expect(result.code).not.toMatch(/\/\/ c\n\s*,/);
  });

  it("does not produce double-comma when a string value contains `//` before a trailing comma", () => {
    // Hardening for #1973: a whole-slice comment strip also deletes the `//`
    // inside a string literal (e.g. a path with a double slash) and everything
    // after it on that line — swallowing the REAL trailing comma and causing a
    // second comma to be injected. The string-aware, end-only scan is not fooled.
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const myFont = localFont({`,
      `  src: "./fonts//my-font.woff2",`,
      `});`,
    ].join("\n");

    const result = transform.call(plugin, code, "/app/layout.tsx");

    expect(result).not.toBeNull();
    expect(result.code).toContain(
      `_vinext: { font: { family: "myFont", stylesheet: __vinext_local_font_css_0, id: "`,
    );
    // The real trailing comma must be detected → no double comma injected.
    expect(result.code).not.toMatch(/,\s*,/);
  });

  // Ported from cloudflare/vinext#4958 (issue #4952).
  it.each([
    ["\\r", "\r"],
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
  ])(
    "separates the payload from an option that follows a line comment ended by %s",
    (_name, terminator) => {
      const plugin = getLocalFontsPlugin();
      const transform = unwrapHook(plugin.transform);
      const code = `import localFont from 'next/font/local';\nconst myFont = localFont({ src: "./my-font.woff2", // c${terminator} display: "swap" });\n`;

      const result = transform.call(plugin, code, "/app/layout.tsx");

      expect(result).not.toBeNull();
      // A static `src` also gets its route-scoped stylesheet and id.
      expect(result.code).toMatch(
        /display: "swap"\s*, _vinext: \{ font: \{ family: "myFont", stylesheet: __vinext_local_font_css_0, id: "[0-9a-f]+" \} \}/,
      );
    },
  );

  it("passes the binding name through when an options comment contains a quote", () => {
    // An apostrophe inside a comment must not start a string literal that runs
    // past the options object's closing brace.
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const myFont = localFont({`,
      `  /* Not next/font's generated fallback */`,
      `  src: "./my-font.woff2",`,
      `});`,
    ].join("\n");

    const result = transform.call(plugin, code, "/app/layout.tsx");

    expect(result).not.toBeNull();
    expect(result.code).toMatch(
      /_vinext: \{ font: \{ family: "myFont", stylesheet: __vinext_local_font_css_0, id: "[0-9a-f]+" \} \}/,
    );
  });

  // ── Object src with path property ────────────────────────────

  it("transforms a single source object with path property", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const myFont = localFont({ src: { path: "./font.woff2", weight: "400" } });`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expectImported(result.code, "./font.woff2");
  });

  // ── Array of source objects ──────────────────────────────────

  it("transforms multiple font sources in an array", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const inter = localFont({`,
      `  src: [`,
      `    { path: "./fonts/InterVariable.woff2", weight: "100 900", style: "normal" },`,
      `    { path: "./fonts/InterVariable-Italic.woff2", weight: "100 900", style: "italic" },`,
      `  ],`,
      `  variable: "--font-inter",`,
      `});`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expectImported(result.code, "./fonts/InterVariable.woff2");
    expectImported(result.code, "./fonts/InterVariable-Italic.woff2");
  });

  // ── Font file extensions ─────────────────────────────────────

  it.each([".woff", ".ttf", ".otf", ".eot"])("transforms %s files", (ext) => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const f = localFont({ src: "./font${ext}" });`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expectImported(result.code, `./font${ext}`);
  });

  // ── Quote styles ─────────────────────────────────────────────

  it("handles both single- and double-quoted paths", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    for (const code of [
      `import localFont from 'next/font/local';\nconst f = localFont({ src: './font.woff2' });`,
      `import localFont from 'next/font/local';\nconst f = localFont({ src: "./font.woff2" });`,
    ]) {
      const result = transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expectImported(result.code, "./font.woff2");
    }
  });

  // ── Preserves other code ─────────────────────────────────────

  it("preserves non-font code alongside transforms", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import React from 'react';`,
      `import localFont from 'next/font/local';`,
      `import { useState } from 'react';`,
      ``,
      `const myFont = localFont({ src: "./font.woff2" });`,
      ``,
      `export default function Layout() { return null; }`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expectImported(result.code, "./font.woff2");
    // Non-font imports and export should be preserved
    expect(result.code).toContain(`import React from 'react'`);
    expect(result.code).toContain(`import { useState } from 'react'`);
    expect(result.code).toContain(`import localFont from 'next/font/local'`);
    expect(result.code).toContain("export default function Layout");
  });

  it("preserves variable and display options", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const f = localFont({`,
      `  src: "./font.woff2",`,
      `  variable: "--font-custom",`,
      `  display: "swap",`,
      `});`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expect(result.code).toContain('variable: "--font-custom"');
    expect(result.code).toContain('display: "swap"');
  });

  // ── Path styles ──────────────────────────────────────────────

  it.each(["./assets/fonts/my-font.woff2", "../fonts/my-font.woff2"])(
    "handles path %s",
    (fontPath) => {
      const plugin = getLocalFontsPlugin();
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import localFont from 'next/font/local';`,
        `const f = localFont({ src: "${fontPath}" });`,
      ].join("\n");
      const result = transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expectImported(result.code, fontPath);
    },
  );

  // ── Security: CSS injection via font file paths ────────────

  it("escapes single quotes in font file paths to prevent CSS injection", () => {
    const beforeCount = getSSRFontStyles().length;

    // A crafted font path with a single quote could break out of url('...')
    const result = localFont({
      src: "./font'); } body { color: red; } .x { src: url('.woff2",
    });
    // The font should still load (it's escaped, not rejected)
    expect(result.className).toBeDefined();
    expect(result.style.fontFamily).toBeDefined();

    // Check that the generated CSS has the quote escaped
    const styles = getSSRFontStyles();
    const newStyles = styles.slice(beforeCount);
    const fontFaceCSS = newStyles.find((s: string) => s.includes("@font-face"));
    if (fontFaceCSS) {
      // Should contain escaped quote, not raw breakout
      expect(fontFaceCSS).not.toContain("url('./font');");
      expect(fontFaceCSS).toContain("\\'");
    }
  });

  it("escapes backslashes in font file paths", () => {
    const result = localFont({
      src: "./fonts\\evil.woff2",
    });
    expect(result.className).toBeDefined();
    expect(result.style.fontFamily).toBeDefined();
  });

  it("sanitizes fallback font names with CSS injection attempts", () => {
    const result = localFont({
      src: "./font.woff2",
      fallback: ["sans-serif", "'); } body { color: red; } .x { font-family: ('"],
    });
    expect(result.className).toBeDefined();
    // The malicious single quotes in the fallback should be escaped with \'
    // so they can't break out of the CSS string context
    expect(result.style.fontFamily).toContain("\\'");
    // Should still have sans-serif as a safe generic
    expect(result.style.fontFamily).toContain("sans-serif");
    // The malicious fallback should be wrapped in quotes (not used as a bare identifier)
    // so it's treated as a CSS string value. The sanitizeFallback function
    // wraps non-generic names in quotes and escapes internal quotes.
    expect(result.style.fontFamily).toMatch(/'\\'.*\\'/);
  });

  it("rejects invalid CSS variable names", () => {
    const beforeCount = getSSRFontStyles().length;
    const result = localFont({
      src: "./font.woff2",
      variable: "--x; } body { color: red; } .y { --z",
    });
    expect(result.className).toBeDefined();
    // The malicious variable should be rejected — no variable class should be injected
    const styles = getSSRFontStyles();
    const newStyles = styles.slice(beforeCount);
    // Should NOT contain the injection payload in any generated CSS
    for (const css of newStyles) {
      expect(css).not.toContain("color: red");
      expect(css).not.toContain("color:red");
    }
  });

  it("accepts valid CSS variable names", () => {
    const result = localFont({
      src: "./font.woff2",
      variable: "--font-custom",
    });
    expect(result.className).toBeDefined();
    // variable returns a class name, not the variable name
    expect(result.variable).toMatch(/^__variable_local_[0-9a-f]+$/);
  });

  it("uses the transform-provided binding name as the class font-family", () => {
    // Ported from Next.js: test/e2e/app-dir/mdx-font-preload/mdx-font-preload.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/mdx-font-preload/mdx-font-preload.test.ts
    const beforeCount = getSSRFontStyles().length;
    const options = {
      src: "/assets/font1_roboto.woff2",
      variable: "--font-my-font",
      _vinext: { font: { family: "myFont" } },
    } satisfies Parameters<typeof localFont>[0] & {
      _vinext: { font: { family: string } };
    };

    const result = localFont(options);

    expect(result.style.fontFamily).toContain("myFont");
    expect(result.style.fontFamily).not.toContain("__local_font");

    const addedStyles = getSSRFontStyles().slice(beforeCount).join("\n");
    expect(addedStyles).toContain(`.${result.className}`);
    expect(addedStyles).toContain("font-family: 'myFont'");
    expect(addedStyles).not.toContain("__local_font");
  });

  it("does not dedupe distinct font-face rules by repeated transformed binding names", () => {
    const beforeCount = getSSRFontStyles().length;
    const first = localFont({
      src: "/assets/module-a.woff2",
      _vinext: { font: { family: "myFont" } },
    } satisfies Parameters<typeof localFont>[0] & {
      _vinext: { font: { family: string } };
    });
    const second = localFont({
      src: "/assets/module-b.woff2",
      _vinext: { font: { family: "myFont" } },
    } satisfies Parameters<typeof localFont>[0] & {
      _vinext: { font: { family: string } };
    });

    expect(first.style.fontFamily).toContain("myFont");
    expect(second.style.fontFamily).toContain("myFont");

    const addedStyles = getSSRFontStyles().slice(beforeCount).join("\n");
    expect(addedStyles).toContain("/assets/module-a.woff2");
    expect(addedStyles).toContain("/assets/module-b.woff2");
  });

  it("rejects invalid transform-provided binding names and uses the generated family", () => {
    const beforeCount = getSSRFontStyles().length;
    const result = localFont({
      src: "/assets/invalid-family.woff2",
      _vinext: { font: { family: "myFont'} body { color: red; }" } },
    } satisfies Parameters<typeof localFont>[0] & {
      _vinext: { font: { family: string } };
    });

    expect(result.style.fontFamily).toMatch(/__local_font_\d+/);
    expect(result.style.fontFamily).not.toContain("myFont");

    const addedStyles = getSSRFontStyles().slice(beforeCount).join("\n");
    expect(addedStyles).toContain("font-family: '__local_font_");
    expect(addedStyles).not.toContain("myFont");
    expect(addedStyles).not.toContain("color: red");
  });

  it("rejects non-string transform-provided binding names before regex validation", () => {
    let toStringCalls = 0;
    const statefulFamily = {
      toString() {
        toStringCalls++;
        return toStringCalls === 1 ? "myFont" : "myFont'} body { color: red; }";
      },
    };
    const beforeCount = getSSRFontStyles().length;
    const result = localFont({
      src: "/assets/non-string-family.woff2",
      _vinext: { font: { family: statefulFamily } },
    });

    expect(result.style.fontFamily).toMatch(/__local_font_\d+/);
    expect(result.style.fontFamily).not.toContain("myFont");
    expect(toStringCalls).toBe(0);

    const addedStyles = getSSRFontStyles().slice(beforeCount).join("\n");
    expect(addedStyles).toContain("font-family: '__local_font_");
    expect(addedStyles).not.toContain("myFont");
    expect(addedStyles).not.toContain("color: red");
  });

  it("matches Next.js style exports for a single local source", () => {
    // Ported from Next.js: test/e2e/next-font/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/next-font/index.test.ts
    const beforeCount = getSSRFontStyles().length;
    const result = localFont({
      src: "./font.woff2",
      weight: "100",
      style: "italic",
    });

    expect(result.style).toMatchObject({
      fontWeight: 100,
      fontStyle: "italic",
    });

    const addedStyles = getSSRFontStyles().slice(beforeCount).join("\n");
    expect(addedStyles).toContain(`.${result.className}`);
    expect(addedStyles).toContain("font-weight: 100");
    expect(addedStyles).toContain("font-style: italic");
  });

  it("omits the font-weight descriptor when local font weight is unspecified", () => {
    // Regression for #2793. Next.js only emits the @font-face descriptor
    // when the source or top-level options provide a weight.
    // https://github.com/vercel/next.js/blob/canary/packages/font/src/local/loader.ts
    const beforeCount = getSSRFontStyles().length;
    const result = localFont({
      src: "./variable-no-weight.ttf",
      style: "normal",
    });

    expect(result.style).not.toHaveProperty("fontWeight");

    const fontFaceCSS = getSSRFontStyles()
      .slice(beforeCount)
      .find((css) => css.includes("@font-face") && css.includes("variable-no-weight.ttf"));
    expect(fontFaceCSS).toBeDefined();
    expect(fontFaceCSS).not.toContain("font-weight:");
    expect(fontFaceCSS).toContain("font-style: normal");
  });

  it("preserves explicit top-level, source-level, and ranged local font weights", () => {
    const cases: Array<{
      options: Parameters<typeof localFont>[0];
      path: string;
      expectedWeight: string;
    }> = [
      {
        options: { src: "./top-level-400.woff2", weight: "400" },
        path: "top-level-400.woff2",
        expectedWeight: "400",
      },
      {
        options: { src: "./top-level-700.woff2", weight: "700" },
        path: "top-level-700.woff2",
        expectedWeight: "700",
      },
      {
        options: {
          src: { path: "./source-range.woff2", weight: "100 900" },
          weight: "400",
        },
        path: "source-range.woff2",
        expectedWeight: "100 900",
      },
    ];

    for (const { options, path, expectedWeight } of cases) {
      const beforeCount = getSSRFontStyles().length;
      localFont(options);

      const fontFaceCSS = getSSRFontStyles()
        .slice(beforeCount)
        .find((css) => css.includes("@font-face") && css.includes(path));
      expect(fontFaceCSS).toBeDefined();
      expect(fontFaceCSS).toContain(`font-weight: ${expectedWeight};`);
    }
  });

  it("sanitizes declaration props to prevent injection", () => {
    const beforeCount = getSSRFontStyles().length;
    const result = localFont({
      src: "./font.woff2",
      declarations: [
        { prop: "font-weight", value: "400" }, // valid
        { prop: "} body { color: red; } .x { font-weight", value: "400" }, // malicious prop
      ],
    });
    expect(result.className).toBeDefined();
    const styles = getSSRFontStyles();
    const newStyles = styles.slice(beforeCount);
    // Valid declaration should be present
    const hasFontWeight = newStyles.some((s: string) => s.includes("font-weight: 400"));
    expect(hasFontWeight).toBe(true);
    // Malicious declaration should be rejected entirely
    for (const css of newStyles) {
      expect(css).not.toContain("color: red");
      expect(css).not.toContain("color:red");
    }
  });

  it("sanitizes declaration values to prevent injection", () => {
    const beforeCount = getSSRFontStyles().length;
    const result = localFont({
      src: "./font.woff2",
      declarations: [
        { prop: "font-weight", value: "400; } body { color: red; } .x { font-weight: 400" },
      ],
    });
    expect(result.className).toBeDefined();
    const styles = getSSRFontStyles();
    const newStyles = styles.slice(beforeCount);
    // The value with } should be rejected — no rule should contain the injection
    for (const css of newStyles) {
      expect(css).not.toContain("color: red");
      expect(css).not.toContain("color:red");
    }
  });

  it("rejects unsafe local font-style values in generated CSS", () => {
    const beforeCount = getSSRFontStyles().length;
    const result = localFont({
      src: "./font.woff2",
      style: "italic;}body{color:red",
    } as any);

    expect(result.style.fontStyle).toBeUndefined();

    const newStyles = getSSRFontStyles().slice(beforeCount).join("\n");
    expect(newStyles).not.toContain("color:red");
    expect(newStyles).not.toContain("color: red");
    expect(newStyles).not.toContain("italic;}body");
    expect(newStyles).toContain("font-style: normal");
  });

  // ── Sourcemap ────────────────────────────────────────────────

  it("generates a sourcemap", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const f = localFont({ src: "./font.woff2" });`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expect(result.map).toBeDefined();
    expect(result.map.mappings).toBeDefined();
  });

  // ── Realistic layout example ─────────────────────────────────

  it("transforms a realistic Next.js layout file", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from "next/font/local";`,
      ``,
      `const inter = localFont({`,
      `  src: [`,
      `    { path: "./fonts/InterVariable.woff2", weight: "100 900", style: "normal" },`,
      `    { path: "./fonts/InterVariable-Italic.woff2", weight: "100 900", style: "italic" },`,
      `  ],`,
      `  variable: "--font-inter",`,
      `  display: "swap",`,
      `});`,
      ``,
      `export default function RootLayout({ children }: { children: React.ReactNode }) {`,
      `  return (`,
      `    <html lang="en" className={inter.variable}>`,
      `      <body>{children}</body>`,
      `    </html>`,
      `  );`,
      `}`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expectImported(result.code, "./fonts/InterVariable.woff2");
    expectImported(result.code, "./fonts/InterVariable-Italic.woff2");
    // Other options and JSX should be preserved
    expect(result.code).toContain('variable: "--font-inter"');
    expect(result.code).toContain('display: "swap"');
    expect(result.code).toContain("className={inter.variable}");
    expect(result.code).toContain("export default function RootLayout");
  });
});

// ── adjustFontFallback ───────────────────────────────────────

describe("next/font/local adjustFontFallback", () => {
  // Fixture fonts: Next.js's roboto-400.woff2 and a Noto Sans TTF subset.
  const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-basic");
  const ROBOTO_DIR = path.join(FIXTURE_DIR, "app/script-nonce/with-next-font");
  // Vite hands the transform hook forward-slash ids.
  const ROBOTO_IMPORTER = toSlash(path.join(ROBOTO_DIR, "layout.tsx"));
  const FIXTURE_IMPORTER = toSlash(path.join(FIXTURE_DIR, "fonts.ts"));

  function fallbackFace(family: string, fallbackFont: string, overrides: string[]) {
    const [ascent, descent, lineGap, sizeAdjust] = overrides;
    return `@font-face {
  font-family: '${family} Fallback';
  src: local("${fallbackFont}");
  ascent-override: ${ascent};
  descent-override: ${descent};
  line-gap-override: ${lineGap};
  size-adjust: ${sizeAdjust};
}\n`;
  }
  // Values from Next.js's fontkit implementation for the same files.
  const ROBOTO_ARIAL = ["92.49%", "24.34%", "0.00%", "100.30%"];
  const ROBOTO_TIMES = ["84.57%", "22.25%", "0.00%", "109.71%"];
  const NOTO_ARIAL = ["100.41%", "27.52%", "0.00%", "106.47%"];

  function transformLocalFonts(code: string, id: string) {
    const plugin = getLocalFontsPlugin();
    const context = { addWatchFile: vi.fn(), warn: vi.fn() };
    const transform = unwrapHook(plugin.transform);
    const run = (source = code) => transform.call(context, source, id);
    return { plugin, context, run };
  }

  function adjustedFallbackCSS(code: string): string | undefined {
    const match = /adjustedFallbackCSS: ("(?:[^"\\]|\\.)*")/.exec(code);
    return match ? JSON.parse(match[1]) : undefined;
  }

  it("generates the Arial fallback face from a relative font file", () => {
    const { context, run } = transformLocalFonts(
      [
        `import localFont from "next/font/local";`,
        `export const roboto = localFont({ src: "./font.woff2", variable: "--font-roboto" });`,
      ].join("\n"),
      ROBOTO_IMPORTER,
    );

    const result = run();

    expect(result.code).toContain(`_vinext: { font: { family: "roboto", adjustedFallbackCSS: `);
    expect(adjustedFallbackCSS(result.code)).toBe(fallbackFace("roboto", "Arial", ROBOTO_ARIAL));
    expect(context.addWatchFile).toHaveBeenCalledWith(toSlash(path.join(ROBOTO_DIR, "font.woff2")));
    expect(context.warn).not.toHaveBeenCalled();
  });

  it("uses Times New Roman when adjustFontFallback is 'Times New Roman'", () => {
    const { run } = transformLocalFonts(
      [
        `import localFont from "next/font/local";`,
        `const roboto = localFont({ src: "./font.woff2", adjustFontFallback: "Times New Roman" });`,
      ].join("\n"),
      ROBOTO_IMPORTER,
    );

    expect(adjustedFallbackCSS(run().code)).toBe(
      fallbackFace("roboto", "Times New Roman", ROBOTO_TIMES),
    );
  });

  it("skips the fallback face when adjustFontFallback is false", () => {
    const { context, run } = transformLocalFonts(
      [
        `import localFont from "next/font/local";`,
        `const roboto = localFont({ src: "./font.woff2", adjustFontFallback: false });`,
      ].join("\n"),
      ROBOTO_IMPORTER,
    );

    const result = run();

    expect(result.code).toContain(
      `_vinext: { font: { family: "roboto", stylesheet: __vinext_local_font_css_0, id: "`,
    );
    expect(context.addWatchFile).not.toHaveBeenCalled();
  });

  it("generates the fallback from the source closest to normal weight and style", () => {
    const code = (robotoWeight: string, notoWeight: string) =>
      [
        `import localFont from "next/font/local";`,
        `const mixed = localFont({`,
        `  src: [`,
        `    { path: "./app/script-nonce/with-next-font/font.woff2", weight: "${robotoWeight}" },`,
        `    { path: "./assets/noto-sans.ttf", weight: "${notoWeight}" },`,
        `  ],`,
        `});`,
      ].join("\n");
    const { run } = transformLocalFonts(code("400", "700"), FIXTURE_IMPORTER);

    expect(adjustedFallbackCSS(run().code)).toBe(fallbackFace("mixed", "Arial", ROBOTO_ARIAL));
    expect(adjustedFallbackCSS(run(code("700", "400")).code)).toBe(
      fallbackFace("mixed", "Arial", NOTO_ARIAL),
    );
  });

  it("keeps the plain fallback stack when src isn't a static relative path", () => {
    const { context, run } = transformLocalFonts(
      [
        `import localFont from "next/font/local";`,
        `const fontPath = "./font.woff2";`,
        `const dynamic = localFont({ src: fontPath });`,
        `const aliased = localFont({ src: "@/fonts/font.woff2" });`,
      ].join("\n"),
      ROBOTO_IMPORTER,
    );

    const result = run();

    expect(result.code).toContain(`_vinext: { font: { family: "dynamic" } }`);
    expect(result.code).toContain(`_vinext: { font: { family: "aliased" } }`);
    expect(result.code).not.toContain("adjustedFallbackCSS");
    expect(context.addWatchFile).not.toHaveBeenCalled();
  });

  it("warns once and skips the fallback face for an unreadable font file", () => {
    // Next.js logs `Failed to load font file` when fontkit can't read a file.
    const fontDir = path.resolve(import.meta.dirname, "fixtures/font-google-multiple/app");
    const fontFile = toSlash(path.join(fontDir, "local.woff2"));
    const { plugin, context, run } = transformLocalFonts(
      [
        `import localFont from "next/font/local";`,
        `const broken = localFont({ src: "./local.woff2" });`,
      ].join("\n"),
      toSlash(path.join(fontDir, "layout.tsx")),
    );

    expect(run().code).toContain(
      `_vinext: { font: { family: "broken", stylesheet: __vinext_local_font_css_0, id: "`,
    );
    expect(context.warn).toHaveBeenCalledTimes(1);
    expect(context.warn.mock.calls[0][0]).toContain(`Failed to load font file: ${fontFile}`);
    // The file stays watched so fixing it regenerates the fallback (see
    // tests/font-local-dev.test.ts for the dev server round trip).
    expect(context.addWatchFile).toHaveBeenCalledWith(fontFile);

    // The failed parse is cached until the file changes.
    run();
    expect(context.warn).toHaveBeenCalledTimes(1);
    (plugin.watchChange as (id: string) => void)(path.join(fontDir, "local.woff2"));
    run();
    expect(context.warn).toHaveBeenCalledTimes(2);
  });

  it("adds the fallback family before the user fallbacks and injects the face", () => {
    // Ported from Next.js: test/e2e/next-font/index.test.ts (with-local-fonts.js)
    // https://github.com/vercel/next.js/blob/canary/test/e2e/next-font/index.test.ts
    const beforeCount = getSSRFontStyles().length;
    const css = fallbackFace("myFont1", "Times New Roman", ROBOTO_TIMES);
    const result = localFont({
      src: "/assets/adjust-fallback.woff2",
      fallback: ["system-ui"],
      variable: "--font-adjust-fallback",
      _vinext: { font: { family: "myFont1", adjustedFallbackCSS: css } },
    });

    expect(result.style.fontFamily).toBe("'myFont1', 'myFont1 Fallback', system-ui");
    const addedStyles = getSSRFontStyles().slice(beforeCount).join("\n");
    expect(addedStyles).toContain(css);
    expect(addedStyles).toContain(
      `.${result.className} { font-family: 'myFont1', 'myFont1 Fallback', system-ui; }`,
    );
    expect(addedStyles).toContain(
      `--font-adjust-fallback: 'myFont1', 'myFont1 Fallback', system-ui;`,
    );
  });

  it("ignores the fallback face when adjustFontFallback is false or the family is generated", () => {
    const beforeCount = getSSRFontStyles().length;
    const css = fallbackFace("myFont2", "Arial", ROBOTO_ARIAL);
    const disabled = localFont({
      src: "/assets/adjust-fallback-disabled.woff2",
      adjustFontFallback: false,
      _vinext: { font: { family: "myFont2", adjustedFallbackCSS: css } },
    });
    const withoutFamily = localFont({
      src: "/assets/adjust-fallback-without-family.woff2",
      _vinext: { font: { adjustedFallbackCSS: css } },
    });

    expect(disabled.style.fontFamily).toBe("'myFont2', sans-serif");
    expect(withoutFamily.style.fontFamily).not.toContain("Fallback");
    expect(getSSRFontStyles().slice(beforeCount).join("\n")).not.toContain("Fallback");
  });
});

describe("next/font/local build-time @font-face extraction", () => {
  // Next.js's local font loader generates the `@font-face` rules (and the
  // adjusted fallback face) at build time and returns them as CSS, which
  // ships in the build's stylesheets instead of being injected at runtime:
  // https://github.com/vercel/next.js/blob/canary/packages/font/src/local/loader.ts
  const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-basic");
  const ROBOTO_DIR = toSlash(path.join(FIXTURE_DIR, "app/script-nonce/with-next-font"));
  const IMPORTER = `${ROBOTO_DIR}/layout.tsx`;

  function setup() {
    const plugin = getLocalFontsPlugin();
    const context = { addWatchFile: vi.fn(), warn: vi.fn() };
    const transform = (code: string, id = IMPORTER) =>
      unwrapHook(plugin.transform).call(context, code, id);
    const resolveId = (source: string) => unwrapHook(plugin.resolveId).call(context, source);
    const load = (id: string) => unwrapHook(plugin.load).call(context, id);
    return { transform, resolveId, load };
  }

  function extractedImport(code: string): string | undefined {
    return /import __vinext_local_font_css_0 from "([^"]+\/__vinext_local_font_[0-9a-f]+\.css)\?url";/.exec(
      code,
    )?.[1];
  }

  it("imports a stylesheet module with the @font-face and fallback rules", () => {
    const { transform, resolveId, load } = setup();
    const result = transform(
      [
        `import localFont from "next/font/local";`,
        `export const roboto = localFont({`,
        `  src: [{ path: "./font.woff2", weight: "400", style: "normal" }],`,
        `  display: "optional",`,
        `  declarations: [{ prop: "ascent-override", value: "90%" }],`,
        `});`,
      ].join("\n"),
    );

    const cssId = extractedImport(result.code);
    expect(cssId).toBeDefined();
    // Next to the caller, so Vite resolves `./font.woff2` like the call does.
    expect(path.posix.dirname(cssId!)).toBe(ROBOTO_DIR);
    // The shim links it by URL, like the Google font stylesheet.
    expect(result.code).toContain("stylesheet: __vinext_local_font_css_0");

    expect(resolveId(cssId!)).toBe(cssId);
    // Dev requests it by its root-relative URL, with Vite's query attached.
    expect(
      resolveId(`/app/script-nonce/with-next-font/${path.posix.basename(cssId!)}?direct`),
    ).toBe(`${cssId}?direct`);
    // Vite's CSS plugin answers `?url` and loads the stylesheet back.
    expect(load(`${cssId}?url`)).toBeNull();
    const css = load(`${cssId}?direct`);
    expect(css).toBe(`@font-face {
  font-family: 'roboto';
  src: url('./font.woff2') format('woff2');
  font-weight: 400;
  font-style: normal;
  font-display: optional;
}
@font-face { font-family: 'roboto'; ascent-override: 90%; }
@font-face {
  font-family: 'roboto Fallback';
  src: local("Arial");
  ascent-override: 92.49%;
  descent-override: 24.34%;
  line-gap-override: 0.00%;
  size-adjust: 100.30%;
}
`);
  });

  it("names the stylesheet by its CSS, so a changed call gets a new module", () => {
    const { transform } = setup();
    const call = (display: string) =>
      extractedImport(
        transform(
          `import localFont from "next/font/local";\nconst f = localFont({ src: "./font.woff2", display: "${display}" });`,
        ).code,
      );
    expect(call("swap")).toBe(call("swap"));
    expect(call("swap")).not.toBe(call("block"));
  });

  it("keeps runtime injection for calls it cannot analyze", () => {
    const { transform, resolveId } = setup();
    for (const options of [
      `{ src: "./font.woff2", display }`,
      `{ src: "@/fonts/font.woff2" }`,
      `{ src: "/fonts/font.woff2" }`,
      `{ src: [{ path: "./font.woff2", weight: 400 }] }`,
    ]) {
      const result = transform(
        `import localFont from "next/font/local";\nconst f = localFont(${options});`,
      );
      expect(extractedImport(result?.code ?? ""), options).toBeUndefined();
      expect(result?.code ?? "", options).not.toContain("stylesheet:");
    }
    expect(resolveId("/app/__vinext_local_font_0123456789abcdef.css")).toBeNull();
  });

  it("links the extracted stylesheet instead of injecting the @font-face rules", () => {
    const beforeCount = getSSRFontStyles().length;
    const result = localFont({
      src: "/assets/extracted.woff2",
      variable: "--font-extracted",
      _vinext: { font: { family: "extracted", stylesheet: "/assets/extracted-font.css" } },
    });

    expect(getSSRFontLinks()).toContain("/assets/extracted-font.css");
    const addedStyles = getSSRFontStyles().slice(beforeCount).join("\n");
    expect(addedStyles).not.toContain("@font-face");
    expect(addedStyles).toContain(`.${result.className} { font-family: 'extracted', sans-serif; }`);
    expect(addedStyles).toContain(`--font-extracted: 'extracted', sans-serif;`);
  });

  // Next.js names a call's classes after its CSS module
  // (`__className_<hash>`, packages/next/src/build/webpack/config/blocks/css/
  // loaders/next-font.ts), which next-font-loader builds from the calling
  // file and the call's arguments, so a server component and a client
  // component using the same font export get the same class. The RSC
  // environment's CSS module and the browser's runtime call must agree too.
  it("gives a font export the same class in the RSC CSS module and the client", () => {
    const plugin = getLocalFontsPlugin();
    const handler = unwrapHook(plugin.transform);
    const transformIn = (environmentName: string, code: string) =>
      handler.call(
        {
          environment: { name: environmentName, config: { root: "/proj" } },
          warn() {},
          addWatchFile() {},
        },
        code,
        "/proj/app/fonts.ts",
      );
    const options = `src: "./shared.woff2", variable: "--font-shared", adjustFontFallback: false`;
    // The RSC copy carries the owner key `vinext:font-owner` adds.
    const rsc = transformIn(
      "rsc",
      `import localFont from "next/font/local";\nexport const shared = localFont({ _vinextOwner: "app/fonts.ts", ${options} });\n`,
    );
    const client = transformIn(
      "client",
      `import localFont from "next/font/local";\nexport const shared = localFont({ ${options} });\n`,
    );
    expect(rsc.code).toContain("cssModule: true");
    expect(client.code).not.toContain("cssModule");
    const idOf = (code: string) => /\bid: "([a-z0-9]+)"/.exec(code)?.[1];
    const id = idOf(rsc.code);
    expect(id).toBeDefined();
    expect(idOf(client.code)).toBe(id);

    // The browser's call, with the asset URL Vite gave `src`, returns the
    // classes the CSS module defines.
    const fromClient = localFont({
      src: "/assets/shared.abc123.woff2",
      variable: "--font-shared",
      adjustFontFallback: false,
      _vinext: { font: { family: "shared", id } },
    });
    const moduleCss = getLocalFontCss({
      src: "./shared.woff2",
      variable: "--font-shared",
      adjustFontFallback: false,
      _vinext: { font: { family: "shared", id } },
    });
    expect(moduleCss).toContain(`.${fromClient.className} {`);
    expect(moduleCss).toContain(`.${fromClient.variable} { --font-shared:`);
  });
});

// ── vinext:font-owner ────────────────────────────────────────

// Issue #4810: each server module that imports a font loader marks itself as
// the owner of the fonts its top level loads, so renders carry only the fonts
// of the modules their route reaches.
describe("vinext:font-owner plugin", () => {
  function getFontOwnerTransform(root: string) {
    const plugin = (vinext() as Plugin[]).find((p) => p.name === "vinext:font-owner");
    if (!plugin) throw new Error("vinext:font-owner plugin not found");
    (plugin.configResolved as Function).call(plugin, { root });
    const transform = unwrapHook(plugin.transform);
    return (code: string, id: string) => transform.call(plugin, code, id);
  }

  // The key travels with each call, so a module that awaits before loading a
  // font cannot hand it to another module that evaluates meanwhile.
  it("passes the module's root-relative key to each loader call", () => {
    const transform = getFontOwnerTransform("/project");
    const code = [
      `"use client";`,
      `import localFont from "next/font/local";`,
      `import { Inter as Sans } from "next/font/google";`,
      `import * as google from "next/font/google";`,
      `await Promise.resolve();`,
      `const a = localFont({ src: "./a.woff2" });`,
      `const b = Sans({ subsets: ["latin"] });`,
      `const c = google.Roboto_Mono({});`,
      `const d = localFont(options);`,
    ].join("\n");
    const result = transform(code, "/project/app/(a)/client-font.tsx");
    const owner = `_vinextOwner: "app/(a)/client-font.tsx", `;
    expect(result.code).toContain(`const a = localFont({${owner} src: "./a.woff2" });`);
    expect(result.code).toContain(`const b = Sans({${owner} subsets: ["latin"] });`);
    expect(result.code).toContain(`const c = google.Roboto_Mono({${owner}});`);
    // Options Next.js would reject as non-literal stay as they are.
    expect(result.code).toContain(`const d = localFont(options);`);
    expect(result.code).not.toContain("vinext.font.owner");
  });

  // A Google loader takes no options; `vinext:google-fonts` matches only
  // calls whose first argument starts with `{`, so the owner-bearing object
  // is parenthesized to keep that call out of self-hosting, as before.
  it("passes the key to a Google loader called without options", () => {
    const transform = getFontOwnerTransform("/project");
    const code = [
      `import { Geist } from "next/font/google";`,
      `import * as google from "next/font/google";`,
      `const a = Geist();`,
      `const b = google.Roboto_Mono( );`,
    ].join("\n");
    const result = transform(code, "/project/app/layout.tsx");
    const owner = `({ _vinextOwner: "app/layout.tsx" })`;
    expect(result.code).toContain(`const a = Geist(${owner});`);
    expect(result.code).toContain(`const b = google.Roboto_Mono( ${owner});`);
  });

  it("leaves a local loader called without options alone", () => {
    const transform = getFontOwnerTransform("/project");
    const code = `import localFont from "next/font/local";\nconst a = localFont();`;
    expect(transform(code, "/project/app/layout.tsx")).toBeNull();
  });

  it("passes the key through the `.js` forms of the loader specifiers", () => {
    const transform = getFontOwnerTransform("/project");
    const code = [
      `import { Inter } from "next/font/google.js";`,
      `import localFont from "next/font/local.js";`,
      `import * as local from "next/font/local";`,
      `const a = Inter({ subsets: ["latin"] });`,
      `const b = localFont({ src: "./b.woff2" });`,
      `const c = local.default({ src: "./c.woff2" });`,
      `import { default as namedLocal } from "next/font/local";`,
      `const d = namedLocal({ src: "./d.woff2" });`,
      `import { default as googleFonts } from "next/font/google.js";`,
      `const e = googleFonts.Roboto({ subsets: ["latin"] });`,
    ].join("\n");
    const result = transform(code, "/project/app/layout.tsx");
    const owner = `_vinextOwner: "app/layout.tsx", `;
    expect(result.code).toContain(`const a = Inter({${owner} subsets: ["latin"] });`);
    expect(result.code).toContain(`const b = localFont({${owner} src: "./b.woff2" });`);
    expect(result.code).toContain(`const c = local.default({${owner} src: "./c.woff2" });`);
    expect(result.code).toContain(`const d = namedLocal({${owner} src: "./d.woff2" });`);
    expect(result.code).toContain(`const e = googleFonts.Roboto({${owner} subsets: ["latin"] });`);
  });

  it("leaves the shims' utility exports alone", () => {
    const transform = getFontOwnerTransform("/project");
    const code = [
      `import { getSSRFontStyles, Inter } from "next/font/google";`,
      `import * as google from "next/font/google";`,
      `import { getSSRFontPreloads } from "next/font/local";`,
      `const inter = Inter();`,
      `export const styles = [getSSRFontStyles(), google.getSSRFontLinks()];`,
      `export const preloads = getSSRFontPreloads();`,
    ].join("\n");
    const result = transform(code, "/project/app/layout.tsx");
    expect(result.code).toContain(`Inter(({ _vinextOwner: "app/layout.tsx" }))`);
    expect(result.code).toContain(`[getSSRFontStyles(), google.getSSRFontLinks()]`);
    expect(result.code).toContain(`preloads = getSSRFontPreloads();`);
  });

  it("rewrites only calls that resolve to the imported loader", () => {
    const transform = getFontOwnerTransform("/project");
    const code = [
      `import { Inter } from "next/font/google";`,
      `import * as google from "next/font/google";`,
      `import localFont from "next/font/local";`,
      `function render(Inter) { return Inter(); }`,
      `function f(Inter) { return Inter({ value: 1 }); }`,
      `function g() { const google = { Roboto: (o) => o }; return google.Roboto({ value: 2 }); }`,
      `const h = (localFont) => localFont({ value: 3 });`,
      `const inter = Inter({ subsets: ["latin"] });`,
    ].join("\n");
    const result = transform(code, "/project/app/layout.tsx");
    expect(result.code).toContain(`return Inter(); }`);
    expect(result.code).toContain(`return Inter({ value: 1 });`);
    expect(result.code).toContain(`return google.Roboto({ value: 2 });`);
    expect(result.code).toContain(`localFont({ value: 3 })`);
    expect(result.code).toContain(`Inter({_vinextOwner: "app/layout.tsx",  subsets: ["latin"] })`);
  });

  it("passes the key to loader calls in every script module extension", () => {
    const plugin = (vinext() as Plugin[]).find((p) => p.name === "vinext:font-owner")!;
    const filter = (plugin.transform as { filter: { id: { include: RegExp } } }).filter.id.include;
    for (const ext of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts", ".cjs", ".cts"]) {
      expect(filter.test(`/project/app/fonts${ext}`), ext).toBe(true);
    }
    const transform = getFontOwnerTransform("/project");
    const code = `import { Inter } from "next/font/google";\nexport const inter = Inter({ subsets: ["latin"] });`;
    expect(transform(code, "/project/app/fonts.mts").code).toContain(
      `_vinextOwner: "app/fonts.mts"`,
    );
  });

  it("leaves a module that only re-exports a font loader alone", () => {
    const transform = getFontOwnerTransform("/project");
    expect(transform(`export { Inter } from "next/font/google";`, "/project/fonts.ts")).toBeNull();
  });

  it("leaves modules that only mention a font loader alone", () => {
    const transform = getFontOwnerTransform("/project");
    const code = `// see next/font/google\nexport const x = "next/font/local";`;
    expect(transform(code, "/project/app/page.tsx")).toBeNull();
  });

  it("does not run for the browser", () => {
    const plugin = (vinext() as Plugin[]).find((p) => p.name === "vinext:font-owner")!;
    const applies = plugin.applyToEnvironment as Function;
    expect(applies({ config: { consumer: "client" } })).toBe(false);
    expect(applies({ config: { consumer: "server" } })).toBe(true);
  });
});

describe("vinext:local-fonts preloaded font files", () => {
  // Next.js emits a preloaded font's file as `[hash].p.[ext]` and a
  // `preload: false` font's as `[hash].[ext]`, and preloads only `.p` files,
  // so two declarations sharing one file's bytes get two files:
  // packages/next/src/build/webpack/loaders/next-font-loader/index.ts
  // packages/next/src/build/webpack/plugins/next-font-manifest-plugin.ts
  it("marks a preloaded font's files and not a preload: false font's in a build", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const load = unwrapHook(plugin.load);
    const context = {
      ...plugin,
      environment: { name: "client", config: { command: "build", root: "/app" } },
      warn() {},
    };
    const code = [
      `import localFont from "next/font/local";`,
      `const preloaded = localFont({ src: "./local.woff2" });`,
      `const notPreloaded = localFont({ src: [{ path: "./local.woff2" }], preload: false });`,
    ].join("\n");

    const result = transform.call(context, code, "/app/fonts.ts");

    expect(result.code).toContain(
      `import __vinext_local_font_0 from "./local.woff2?no-inline&vinext_font_preload";`,
    );
    expect(result.code).toContain(`import __vinext_local_font_1 from "./local.woff2?no-inline";`);
    // Each call's extracted stylesheet names its files as its imports do, so
    // the preload and the @font-face url() name the same built file.
    const stylesheets = [...result.code.matchAll(/from "([^"]+__vinext_local_font_[^"]+)\?url"/g)].map(
      (match) => load.call(context, match[1]) as string,
    );
    expect(stylesheets).toHaveLength(2);
    const preloadedCss = stylesheets.find((css) => css.includes("'preloaded'"));
    const notPreloadedCss = stylesheets.find((css) => css.includes("'notPreloaded'"));
    expect(preloadedCss).toContain("url('./local.woff2?no-inline&vinext_font_preload')");
    expect(notPreloadedCss).toContain("url('./local.woff2?no-inline')");
    expect(notPreloadedCss).not.toContain("vinext_font_preload");
  });

  it("leaves the font file imports unmarked in development", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const context = {
      ...plugin,
      environment: { name: "client", config: { command: "serve", root: "/app" } },
      warn() {},
    };
    const result = transform.call(
      context,
      `import localFont from "next/font/local";\nconst font = localFont({ src: "./local.woff2" });`,
      "/app/fonts.ts",
    );
    expect(result.code).toContain(`import __vinext_local_font_0 from "./local.woff2";`);
  });
});
