import { describe, it, expect } from "vite-plus/test";
import path from "node:path";
import vinext from "../packages/vinext/src/index.js";
import { toSlash } from "pathslash";
import localFont, { getSSRFontStyles } from "../packages/vinext/src/shims/font-local.js";
import type { Plugin } from "vite-plus";
import {
  createFontOwnerPlugin,
  createLocalFontsPlugin,
} from "../packages/vinext/src/plugins/fonts.js";
import { createFontCssStore, fontCssRuntimeKey } from "../packages/vinext/src/plugins/font-css.js";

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

/**
 * Assert the runtime font payload of a statically read call: its binding name
 * and the class identity the transform derives from its source.
 */
function expectFamilyPayload(code: string, family: string) {
  expect(code).toMatch(
    new RegExp(`_vinext: \\{ font: \\{ family: "${family}", id: "[0-9a-f]+" \\} \\}`),
  );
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
    expectFamilyPayload(result.code, "GeistMono");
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
    expectFamilyPayload(result.code, "myFont");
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
    expectFamilyPayload(result.code, "myFont");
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
    expectFamilyPayload(result.code, "myFont");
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
    expectFamilyPayload(result.code, "myFont");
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
    expectFamilyPayload(result.code, "myFont");
    // The real trailing comma must be detected → no double comma injected.
    expect(result.code).not.toMatch(/,\s*,/);
  });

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
      expect(result.code).toMatch(
        /display: "swap"\s*, _vinext: \{ font: \{ family: "myFont", id: "[0-9a-f]+" \} \}/,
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
    expectFamilyPayload(result.code, "myFont");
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

  // ── AST-based matching ───────────────────────────────────────

  it("rewrites only the font paths of the loader call's options", () => {
    // Next.js's font transform passes only the loader call's arguments to
    // the loader, so other objects, comments and strings keep their text.
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `// const old = localFont({ src: "./old.woff2" });`,
      `const manifest = { src: "./manifest.woff2", path: "./other.ttf" };`,
      `const example = 'localFont({ src: "./example.woff2" })';`,
      `const myFont = localFont({ src: "./my-font.woff2" });`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expectImported(result.code, "./my-font.woff2");
    expect(result.code).toContain(`// const old = localFont({ src: "./old.woff2" });`);
    expect(result.code).toContain(
      `const manifest = { src: "./manifest.woff2", path: "./other.ttf" };`,
    );
    expect(result.code).toContain(`const example = 'localFont({ src: "./example.woff2" })';`);
    expect(result.code.match(/__vinext_local_font_\d+ from/g)?.length).toBe(1);
  });

  it("leaves calls of a local that shadows the imported loader alone", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `function load(localFont) {`,
      `  const shadowed = localFont({ src: "./shadowed.woff2" });`,
      `  return shadowed;`,
      `}`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).toBeNull();
  });

  it("does not take a named `{ default as name }` import as the loader", () => {
    // Next.js's font transform takes only a default specifier as the
    // next/font/local loader; a named one fails its validation with
    // "next/font/local has no named exports".
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import { default as load } from 'next/font/local';`,
      `export const brand: unknown = load({ src: "./brand.woff2" });`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/fonts.ts");
    expect(result).toBeNull();
  });

  it("does not promote font paths under quoted `src`/`path` keys", () => {
    // Next.js's font transform accepts only identifier keys in loader
    // options and rejects a quoted one with "Unexpected object key type".
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const a = localFont({ "src": "./a.woff2" });`,
      `const b = localFont({ src: [{ 'path': "./b.woff2" }] });`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/fonts.ts");
    expect(result).not.toBeNull();
    expect(result.code).not.toContain("__vinext_local_font_");
    expect(result.code).toContain(`localFont({ "src": "./a.woff2" ,`);
    expect(result.code).toContain(`localFont({ src: [{ 'path': "./b.woff2" }] ,`);
  });

  it("reads options wrapped in a TypeScript `satisfies` or `as`", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const a = localFont({ src: "./a.woff2" } satisfies Parameters<typeof localFont>[0]);`,
      `const b = localFont({ src: [{ path: "./b.woff2" }] } as Parameters<typeof localFont>[0]);`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expectImported(result.code, "./a.woff2");
    expectImported(result.code, "./b.woff2");
    expect(result.code).toMatch(
      /localFont\(\{ src: __vinext_local_font_0 , _vinext: \{ font: \{ family: "a", id: "[0-9a-f]+" \} \}\} satisfies Parameters<typeof localFont>\[0\]\)/,
    );
    expect(result.code).toMatch(
      /localFont\(\{ src: \[\{ path: __vinext_local_font_1 \}\] , _vinext: \{ font: \{ family: "b", id: "[0-9a-f]+" \} \}\} as Parameters<typeof localFont>\[0\]\)/,
    );
  });

  it("reads a loader callee wrapped in a TypeScript assertion or parentheses", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const brand = localFont!({ src: "./brand.woff2" });`,
      `const body = (localFont as typeof localFont)({ src: [{ path: "./body.woff2" }] });`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expectImported(result.code, "./brand.woff2");
    expectImported(result.code, "./body.woff2");
    expect(result.code).toMatch(
      /localFont!\(\{ src: __vinext_local_font_0 , _vinext: \{ font: \{ family: "brand", id: "[0-9a-f]+" \} \}\}\)/,
    );
    expect(result.code).toMatch(
      /\(localFont as typeof localFont\)\(\{ src: \[\{ path: __vinext_local_font_1 \}\] , _vinext: \{ font: \{ family: "body", id: "[0-9a-f]+" \} \}\}\)/,
    );
  });

  it("replaces a font path wrapped in a TypeScript assertion, assertion included", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const a = localFont({ src: "./a.woff2" as const });`,
      `const b = localFont({ src: [{ path: "./b.woff2" satisfies string }] as const });`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expectImported(result.code, "./a.woff2");
    expectImported(result.code, "./b.woff2");
    expect(result.code).toContain(`localFont({ src: __vinext_local_font_0 ,`);
    expect(result.code).toContain(`localFont({ src: [{ path: __vinext_local_font_1 }] as const ,`);
    expect(result.code).not.toContain(`"./a.woff2" as const`);
    expect(result.code).not.toContain(`"./b.woff2" satisfies`);
  });

  it("does not add a second payload to options that already carry one", () => {
    const plugin = getLocalFontsPlugin();
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import localFont from 'next/font/local';`,
      `const myFont = localFont({ src: "./my-font.woff2", _vinext: { font: { family: "x" } } });`,
    ].join("\n");
    const result = transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expect(result.code.match(/_vinext:/g)?.length).toBe(1);
  });
});

// ── Local font CSS modules ───────────────────────────────────

describe("local font CSS modules", () => {
  const root = "/project";
  const ownerFile = `${root}/app/layout.tsx`;
  const owner = JSON.stringify("app/layout.tsx");

  function transformServerModule(code: string) {
    const store = createFontCssStore();
    const plugin = createLocalFontsPlugin("/shims/", { store });
    const transform = unwrapHook(plugin.transform);
    const result = transform.call(
      { environment: { name: "rsc", config: { root } } },
      code,
      ownerFile,
    );
    return { code: result?.code as string, css: store.get(ownerFile)?.get("local") ?? "" };
  }

  function expectCssModuleCall(code: string, binding: string) {
    expect(code).toMatch(
      new RegExp(`_vinext: \\{ font: \\{ family: "${binding}", id: "[^"]+", cssModule: true`),
    );
  }

  it("records the module's calls in source order", () => {
    // The runtime registered each call's rules in source order, so the last
    // call to set a shared variable won the cascade; the CSS module keeps it.
    const { code, css } = transformServerModule(
      [
        `import localFont from 'next/font/local';`,
        `const b = localFont({ src: './b.woff2', variable: '--font-shared', _vinextOwner: ${owner} });`,
        `const a = localFont({ src: './a.woff2', variable: '--font-shared', _vinextOwner: ${owner} });`,
      ].join("\n"),
    );

    expectCssModuleCall(code, "a");
    expectCssModuleCall(code, "b");
    const b = css.indexOf("./b.woff2");
    expect(b).toBeGreaterThan(-1);
    expect(css.indexOf("./a.woff2")).toBeGreaterThan(b);
  });

  it("gives a module's calls the same classes in the RSC, SSR and browser graphs", () => {
    // A fonts module that both a Server Component and a Client Component
    // import runs in every graph. Only the RSC one links its CSS module, but
    // each must export the classes it names, as the runtime's identity did.
    const source = [
      `import localFont from 'next/font/local';`,
      `export const font = localFont({ src: './a.woff2', variable: '--font-a' });`,
    ].join("\n");
    const owned = source.replace(
      "variable: '--font-a'",
      `variable: '--font-a', _vinextOwner: ${owner}`,
    );
    const transformIn = (environment: string, code: string) => {
      const plugin = createLocalFontsPlugin("/shims/", { store: createFontCssStore() });
      const result = unwrapHook(plugin.transform).call(
        { environment: { name: environment, config: { root } } },
        code,
        ownerFile,
      );
      return result?.code as string;
    };
    // vinext:font-owner gives server graphs' calls an owner key, not the browser's.
    const rsc = transformIn("rsc", owned);
    const ssr = transformIn("ssr", owned);
    const client = transformIn("client", source);

    const idOf = (code: string) => /family: "font", id: "([0-9a-f]+)"/.exec(code)?.[1];
    expectCssModuleCall(rsc, "font");
    expect(idOf(rsc)).toBeDefined();
    expect(idOf(ssr)).toBe(idOf(rsc));
    expect(idOf(client)).toBe(idOf(rsc));
    expect(ssr).not.toContain("cssModule");
    expect(client).not.toContain("cssModule");

    // The runtime names the same classes from each graph's payload.
    const optionsOf = (code: string) =>
      ({
        src: "/assets/a.woff2",
        variable: "--font-a",
        _vinext: { font: { family: "font", id: idOf(code) } },
      }) as Parameters<typeof localFont>[0];
    const fromRsc = localFont(optionsOf(rsc));
    const fromClient = localFont(optionsOf(client));
    expect(fromClient.className).toBe(fromRsc.className);
    expect(fromClient.variable).toBe(fromRsc.variable);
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

  // `vinext:local-fonts` reads these calls through their TypeScript wrappers,
  // so the owner must reach them too, or their fonts carry to every route.
  it("passes the key through syntax-only wrappers on the callee and the options", () => {
    const transform = getFontOwnerTransform("/project");
    const code = [
      `import localFont from "next/font/local";`,
      `import { Inter } from "next/font/google";`,
      `const a = localFont!({ src: "./a.woff2" });`,
      `const b = (localFont as typeof localFont)({ src: "./b.woff2" });`,
      `const c = localFont({ src: "./c.woff2" } satisfies Parameters<typeof localFont>[0]);`,
      `const d = Inter!();`,
    ].join("\n");
    const result = transform(code, "/project/app/layout.tsx");
    const owner = `_vinextOwner: "app/layout.tsx", `;
    expect(result.code).toContain(`const a = localFont!({${owner} src: "./a.woff2" });`);
    expect(result.code).toContain(
      `const b = (localFont as typeof localFont)({${owner} src: "./b.woff2" });`,
    );
    expect(result.code).toContain(
      `const c = localFont({${owner} src: "./c.woff2" } satisfies Parameters<typeof localFont>[0]);`,
    );
    expect(result.code).toContain(`const d = Inter!(({ _vinextOwner: "app/layout.tsx" }));`);
  });

  // The plugins run in this order on the server: every call `vinext:local-fonts`
  // rewrites must already carry its owner.
  it("owns every call that vinext:local-fonts then rewrites", () => {
    const ownerTransform = getFontOwnerTransform("/project");
    const localPlugin = getLocalFontsPlugin();
    const localTransform = unwrapHook(localPlugin.transform);
    const code = [
      `import localFont from "next/font/local";`,
      `const a = localFont({ src: "./a.woff2" });`,
      `const b = localFont!({ src: "./b.woff2" });`,
      `const c = (localFont as typeof localFont)({ src: "./c.woff2" });`,
      `const d = localFont({ src: "./d.woff2" } satisfies Parameters<typeof localFont>[0]);`,
    ].join("\n");
    const id = "/project/app/layout.tsx";
    const owned = ownerTransform(code, id).code;
    const result = localTransform.call(localPlugin, owned, id);
    expect(result.code.match(/_vinext: \{ font:/g)?.length).toBe(4);
    expect(result.code.match(/_vinextOwner: "app\/layout\.tsx"/g)?.length).toBe(4);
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

  // A linked stylesheet and the runtime's inline rules don't keep the order
  // of the calls between them, so a module with a call the font transforms
  // leave to the runtime keeps its other calls there too. The calls the
  // transforms don't rewrite count as such: a wrapped Google callee, or a
  // loader imported through the `.js` alias.
  it("keeps a module's calls with the runtime when a font transform leaves one of them", () => {
    const runtimeOwner = (lines: string[]) => {
      const fontCss = { store: createFontCssStore(), runtimeOwners: new Set<string>() };
      const plugin = createFontOwnerPlugin({ shimsDir: "/shims/", onOwner() {}, fontCss });
      (plugin.configResolved as Function).call(plugin, { root: "/project" });
      const id = "/project/app/layout.tsx";
      unwrapHook(plugin.transform).call({ environment: { name: "rsc" } }, lines.join("\n"), id);
      return fontCss.runtimeOwners.has(fontCssRuntimeKey("rsc", id));
    };
    const statics = [
      `import { Inter } from "next/font/google";`,
      `import localFont from "next/font/local";`,
      `const inter = Inter({ subsets: ["latin"] });`,
      `const brand = localFont({ src: "./brand.woff2" });`,
    ];
    expect(runtimeOwner(statics)).toBe(false);
    expect(runtimeOwner([...statics, `const mono = Inter!({ subsets: ["latin"] });`])).toBe(true);
    expect(runtimeOwner([...statics, `const mono = Inter({ subsets: [subset] });`])).toBe(true);
    expect(runtimeOwner([...statics, `export default localFont({ src: "./b.woff2" });`])).toBe(
      true,
    );
    expect(
      runtimeOwner([
        ...statics,
        `import { Roboto } from "next/font/google.js";`,
        `const roboto = Roboto({ subsets: ["latin"] });`,
      ]),
    ).toBe(true);
    expect(
      runtimeOwner([
        ...statics,
        `import other from "next/font/local.js";`,
        `const other2 = other({ src: "./c.woff2" });`,
      ]),
    ).toBe(true);
    // `vinext:google-fonts` rewrites `fonts.Inter(...)` but not a computed
    // member of the proxy, which the runtime loads.
    const proxy = [`import * as fonts from "next/font/google";`];
    expect(runtimeOwner([...statics, ...proxy, `const a = fonts.Inter({});`])).toBe(false);
    expect(runtimeOwner([...statics, ...proxy, `const a = fonts["Roboto"]({});`])).toBe(true);
    expect(runtimeOwner([...statics, ...proxy, "const a = fonts[`Roboto`]();"])).toBe(true);
    expect(runtimeOwner([...statics, ...proxy, `const a = fonts[name]({});`])).toBe(true);
    expect(runtimeOwner([...statics, ...proxy, `const s = fonts["getSSRFontStyles"]();`])).toBe(
      false,
    );
    // `vinext:google-fonts` keeps parentheses, and leaves a parenthesized
    // callee or options to the runtime; `vinext:local-fonts` reads through them.
    expect(runtimeOwner([...statics, `const a = (Inter)({ variable: "--a" });`])).toBe(true);
    expect(runtimeOwner([...statics, `const a = Inter(({ variable: "--a" }));`])).toBe(true);
    expect(runtimeOwner([...statics, `const a = (fonts.Inter)({});`, ...proxy])).toBe(true);
    expect(runtimeOwner([...statics, `const a = (fonts).Inter({});`, ...proxy])).toBe(true);
    expect(runtimeOwner([...statics, `const a = (fonts)["Inter"]();`, ...proxy])).toBe(true);
    expect(runtimeOwner([...statics, `const a = (localFont)(({ src: "./a.woff2" }));`])).toBe(
      false,
    );
  });

  it("passes the key to parenthesized loader calls", () => {
    const transform = getFontOwnerTransform("/project");
    const code = [
      `import { Inter } from "next/font/google";`,
      `import localFont from "next/font/local";`,
      `const a = (Inter)({ variable: "--a" });`,
      `const b = Inter(({ variable: "--b" }));`,
      `const c = (localFont)(({ src: "./c.woff2" }));`,
      `import * as fonts from "next/font/google";`,
      `import * as local from "next/font/local";`,
      `const d = (fonts).Roboto({ variable: "--d" });`,
      `const e = (fonts)["Roboto_Mono"]();`,
      `const f = (local).default({ src: "./f.woff2" });`,
    ].join("\n");
    const result = transform(code, "/project/app/layout.tsx");
    const owner = `_vinextOwner: "app/layout.tsx", `;
    expect(result.code).toContain(`const a = (Inter)({${owner} variable: "--a" });`);
    expect(result.code).toContain(`const b = Inter(({${owner} variable: "--b" }));`);
    expect(result.code).toContain(`const c = (localFont)(({${owner} src: "./c.woff2" }));`);
    expect(result.code).toContain(`const d = (fonts).Roboto({${owner} variable: "--d" });`);
    expect(result.code).toContain(
      `const e = (fonts)["Roboto_Mono"](({ _vinextOwner: "app/layout.tsx" }));`,
    );
    expect(result.code).toContain(`const f = (local).default({${owner} src: "./f.woff2" });`);
  });

  // The runtime loads a computed member of the proxy like `fonts.Roboto`, so
  // its call carries the owner too, or its CSS reaches every route.
  it("passes the key to computed calls on a Google proxy", () => {
    const transform = getFontOwnerTransform("/project");
    const code = [
      `import * as fonts from "next/font/google";`,
      `import googleFonts from "next/font/google";`,
      `import * as local from "next/font/local";`,
      `const a = fonts["Roboto"]({ subsets: ["latin"] });`,
      "const b = googleFonts[`Roboto_Mono`]();",
      `const c = fonts[name]({ weight: "400" });`,
      `const d = fonts[name]();`,
      `const e = local["default"]({ src: "./e.woff2" });`,
      `const f = fonts["getSSRFontStyles"]();`,
    ].join("\n");
    const result = transform(code, "/project/app/layout.tsx");
    const owner = `_vinextOwner: "app/layout.tsx", `;
    expect(result.code).toContain(`const a = fonts["Roboto"]({${owner} subsets: ["latin"] });`);
    expect(result.code).toContain(
      'const b = googleFonts[`Roboto_Mono`](({ _vinextOwner: "app/layout.tsx" }));',
    );
    expect(result.code).toContain(`const c = fonts[name]({${owner} weight: "400" });`);
    // A dynamic key may name a utility, whose parameter is not options.
    expect(result.code).toContain(`const d = fonts[name]();`);
    expect(result.code).toContain(`const e = local["default"]({${owner} src: "./e.woff2" });`);
    expect(result.code).toContain(`const f = fonts["getSSRFontStyles"]();`);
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
