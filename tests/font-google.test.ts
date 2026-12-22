import { describe, it, expect, afterEach } from "vite-plus/test";
import path from "node:path";
import fs from "node:fs";
import { toSlash } from "pathslash";
import { http, HttpResponse } from "msw";
import { server } from "./_msw/server.js";
import vinext from "../packages/vinext/src/index.js";
import {
  createGoogleFontsPlugin,
  generateGoogleFontsVirtualModule,
  parseStaticObjectLiteral,
  _rewriteCachedFontCssToServedUrls as rewriteCachedFontCssToServedUrls,
} from "../packages/vinext/src/plugins/fonts.js";
import type { Plugin } from "vite-plus";
import { createFontCssStore } from "../packages/vinext/src/plugins/font-css.js";

// ── Helpers ───────────────────────────────────────────────────

/** Name of the cached stylesheet in each `.vinext/fonts/<family-hash>/` dir. */
const CACHED_STYLESHEET = "style-h8r2vn.css";

/** Unwrap a Vite plugin hook that may use the object-with-filter format */
function unwrapHook(hook: any): Function {
  return typeof hook === "function" ? hook : hook?.handler;
}

/**
 * Install an MSW handler that returns the given body for any
 * `fonts.googleapis.com` request, and records every URL it sees.
 *
 * Replaces the prior pattern of swapping `globalThis.fetch` inside a
 * try/finally — handlers are reset between tests by the global
 * `afterEach` in `tests/_msw/setup.ts`.
 */
function mockGoogleFontsCSS(
  body: string,
  opts: { status?: number; headers?: HeadersInit } = {},
): { urls: string[]; count: () => number } {
  const urls: string[] = [];
  const headers = opts.headers ?? { "content-type": "text/css" };
  server.use(
    http.get("https://fonts.googleapis.com/*", ({ request }) => {
      urls.push(request.url);
      return new HttpResponse(body, { status: opts.status ?? 200, headers });
    }),
  );
  return { urls, count: () => urls.length };
}

function mockGoogleFontFiles(body = new Uint8Array([0, 1, 2, 3])): { urls: string[] } {
  const urls: string[] = [];
  server.use(
    http.get("https://fonts.gstatic.com/*", ({ request }) => {
      urls.push(request.url);
      return new HttpResponse(body, {
        headers: {
          "content-type": "font/woff2",
          "cache-control": "public, max-age=31536000",
        },
      });
    }),
  );
  return { urls };
}

/** Extract the vinext:google-fonts plugin from the plugin array */
function getGoogleFontsPlugin(): Plugin {
  const plugins = vinext() as Plugin[];
  const plugin = plugins.find((p) => p.name === "vinext:google-fonts");
  if (!plugin) throw new Error("vinext:google-fonts plugin not found");
  return plugin;
}

/** Simulate Vite's configResolved hook to initialize plugin state */
function initPlugin(plugin: Plugin, opts: { command?: "build" | "serve"; root?: string }) {
  const fakeConfig = {
    command: opts.command ?? "serve",
    root: opts.root ?? import.meta.dirname,
  };
  (plugin.configResolved as Function)(fakeConfig);
}

// ── Font shim tests ───────────────────────────────────────────

describe("next/font/google shim", () => {
  it("exports a Proxy that creates font loaders for any family", async () => {
    const mod = await import("../packages/vinext/src/shims/font-google.js");
    const Inter = (mod.default as any).Inter;
    expect(typeof Inter).toBe("function");
  });

  it("createFontLoader returns className and style without variable unless requested", async () => {
    const { createFontLoader } = await import("../packages/vinext/src/shims/font-google.js");
    const Inter = createFontLoader("Inter");
    const result = Inter({ weight: ["400", "700"], subsets: ["latin"] });
    expect(result.className).toMatch(/^__font_inter_[a-z0-9]+$/);
    expect(result.style.fontFamily).toContain("Inter");
    expect(result.variable).toBeUndefined();
  });

  it("supports custom variable name", async () => {
    const { createFontLoader } = await import("../packages/vinext/src/shims/font-google.js");
    const Inter = createFontLoader("Inter");
    const result = Inter({ weight: ["400"], variable: "--my-font" });
    // variable returns a class name that sets the CSS variable, not the variable name itself
    expect(result.variable).toMatch(/^__variable_inter_[a-z0-9]+$/);
  });

  it("matches Next.js style exports for single weight and style", async () => {
    // Ported from Next.js: test/e2e/next-font/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/next-font/index.test.ts
    const { createFontLoader, getSSRFontStyles } =
      await import("../packages/vinext/src/shims/font-google.js");
    const Roboto = createFontLoader("Roboto");
    const beforeStyles = getSSRFontStyles();
    const result = Roboto({ weight: "100", style: "italic", subsets: ["latin"] });

    expect(result.style).toMatchObject({
      fontWeight: 100,
      fontStyle: "italic",
    });

    const addedStyles = getSSRFontStyles().slice(beforeStyles.length).join("\n");
    expect(addedStyles).toContain(`.${result.className}`);
    expect(addedStyles).toContain("font-weight: 100");
    expect(addedStyles).toContain("font-style: italic");
  });

  it("uses transform-resolved Google style metadata for italic-only fonts", async () => {
    // Ported from Next.js: packages/font/src/google/loader.ts
    // https://github.com/vercel/next.js/blob/canary/packages/font/src/google/loader.ts
    const { createFontLoader, getSSRFontStyles } =
      await import("../packages/vinext/src/shims/font-google.js");
    const Molle = createFontLoader("Molle");
    const beforeStyles = getSSRFontStyles();
    const result = Molle({
      weight: "400",
      subsets: ["latin"],
      _vinext: { font: { fontWeight: 400, fontStyle: "italic" } },
    } as any);

    expect(result.style).toMatchObject({
      fontWeight: 400,
      fontStyle: "italic",
    });

    const addedStyles = getSSRFontStyles().slice(beforeStyles.length).join("\n");
    expect(addedStyles).toContain(`.${result.className}`);
    expect(addedStyles).toContain("font-weight: 400");
    expect(addedStyles).toContain("font-style: italic");
  });

  it("does not export Google fontStyle for ambiguous multi-style requests", async () => {
    // Ported from Next.js: packages/font/src/google/loader.ts
    // https://github.com/vercel/next.js/blob/canary/packages/font/src/google/loader.ts
    const { createFontLoader, getSSRFontStyles } =
      await import("../packages/vinext/src/shims/font-google.js");
    const Inter = createFontLoader("Inter");
    const beforeStyles = getSSRFontStyles();
    const result = Inter({
      weight: "400",
      style: ["normal", "italic"],
      subsets: ["latin"],
    });

    expect(result.style.fontStyle).toBeUndefined();

    const addedStyles = getSSRFontStyles().slice(beforeStyles.length).join("\n");
    expect(addedStyles).toContain(`.${result.className}`);
    expect(addedStyles).not.toContain("font-style: normal");
    expect(addedStyles).not.toContain("font-style: italic");
  });

  it("rejects unsafe Google font-style values in class rules", async () => {
    const { createFontLoader, getSSRFontStyles } =
      await import("../packages/vinext/src/shims/font-google.js");
    const Roboto = createFontLoader("Roboto");
    const beforeStyles = getSSRFontStyles();
    const result = Roboto({
      weight: "400",
      style: "italic;}body{color:red",
      subsets: ["latin"],
    } as any);

    expect(result.style.fontStyle).toBeUndefined();

    const addedStyles = getSSRFontStyles().slice(beforeStyles.length).join("\n");
    expect(addedStyles).not.toContain("color:red");
    expect(addedStyles).not.toContain("color: red");
    expect(addedStyles).not.toContain("italic;}body");
  });

  it("uses adjusted Google font fallback metrics by default", async () => {
    // Ported from Next.js: packages/font/src/google/loader.ts and
    // packages/next/src/build/webpack/loaders/next-font-loader/postcss-next-font.ts
    // https://github.com/vercel/next.js/blob/canary/packages/font/src/google/loader.ts
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/webpack/loaders/next-font-loader/postcss-next-font.ts
    const { createFontLoader, getSSRFontStyles } =
      await import("../packages/vinext/src/shims/font-google.js");
    const Inter = createFontLoader("Open Sans");
    const beforeStyles = getSSRFontStyles();
    const fallbackCSS = `@font-face {
  font-family: 'Open Sans Fallback';
  src: local("Arial");
  ascent-override: 100.00%;
  descent-override: 20.00%;
  line-gap-override: 0.00%;
  size-adjust: 90.00%;
}\n`;
    const result = Inter({
      weight: "400",
      subsets: ["latin"],
      _vinext: { font: { adjustedFallbackCSS: fallbackCSS } },
    } as any);

    expect(result.style.fontFamily).toContain("'Open Sans Fallback'");

    const addedStyles = getSSRFontStyles().slice(beforeStyles.length).join("\n");
    expect(addedStyles).toContain("font-family: 'Open Sans Fallback'");
    expect(addedStyles).toContain('src: local("Arial")');
    expect(addedStyles).toContain("ascent-override:");
    expect(addedStyles).toContain("descent-override:");
    expect(addedStyles).toContain("line-gap-override:");
    expect(addedStyles).toContain("size-adjust:");
  });

  it("does not include adjusted Google fallback when disabled", async () => {
    const { createFontLoader, getSSRFontStyles } =
      await import("../packages/vinext/src/shims/font-google.js");
    const NoAdjust = createFontLoader("No Adjust");
    const beforeStyles = getSSRFontStyles();
    const result = NoAdjust({ weight: "400", adjustFontFallback: false });

    expect(result.style.fontFamily).not.toContain("No Adjust Fallback");

    const addedStyles = getSSRFontStyles().slice(beforeStyles.length).join("\n");
    expect(addedStyles).not.toContain("No Adjust Fallback");
  });

  it("supports custom fallback fonts", async () => {
    const { createFontLoader } = await import("../packages/vinext/src/shims/font-google.js");
    const Inter = createFontLoader("Inter");
    const result = Inter({ weight: ["400"], fallback: ["Arial", "Helvetica"] });
    expect(result.style.fontFamily).toContain("Arial");
    expect(result.style.fontFamily).toContain("Helvetica");
  });

  it("generates unique classNames for each call", async () => {
    const { createFontLoader } = await import("../packages/vinext/src/shims/font-google.js");
    const Inter = createFontLoader("Inter");
    const a = Inter({ weight: ["400"] });
    const b = Inter({ weight: ["700"] });
    expect(a.className).not.toBe(b.className);
  });

  it("proxy creates loaders for arbitrary fonts", async () => {
    const mod = await import("../packages/vinext/src/shims/font-google.js");
    const fonts = mod.default as any;
    const roboto = fonts.Roboto({ weight: ["400"] });
    expect(roboto.className).toMatch(/^__font_roboto_[a-z0-9]+$/);
    expect(roboto.style.fontFamily).toContain("Roboto");
  });

  it("proxy converts PascalCase to spaced family names", async () => {
    const mod = await import("../packages/vinext/src/shims/font-google.js");
    const fonts = mod.default as any;
    const rm = fonts.RobotoMono({ weight: ["400"] });
    expect(rm.style.fontFamily).toContain("Roboto Mono");
  });

  it("accepts internal self-hosted CSS for self-hosted mode", async () => {
    const { createFontLoader } = await import("../packages/vinext/src/shims/font-google.js");
    const Inter = createFontLoader("Inter");
    const fakeCSS = "@font-face { font-family: 'Inter'; src: url(/fonts/inter.woff2); }";
    const result = Inter({ weight: ["400"], _vinext: { font: { selfHostedCSS: fakeCSS } } } as any);
    expect(result.className).toBeDefined();
    expect(result.style.fontFamily).toContain("Inter");
  });

  it("exports buildGoogleFontsUrl", async () => {
    const { buildGoogleFontsUrl } = await import("../packages/vinext/src/shims/font-google.js");
    expect(typeof buildGoogleFontsUrl).toBe("function");
  });

  it("buildGoogleFontsUrl generates correct URL for simple weight", async () => {
    const { buildGoogleFontsUrl } = await import("../packages/vinext/src/shims/font-google.js");
    const url = buildGoogleFontsUrl("Inter", { weight: ["400", "700"] });
    expect(url).toContain("fonts.googleapis.com/css2");
    expect(url).toContain("Inter");
    expect(url).toContain("wght");
    expect(url).toContain("400");
    expect(url).toContain("700");
    expect(url).toContain("display=swap");
  });

  it("buildGoogleFontsUrl handles italic styles", async () => {
    const { buildGoogleFontsUrl } = await import("../packages/vinext/src/shims/font-google.js");
    const url = buildGoogleFontsUrl("Inter", { weight: ["400"], style: ["italic"] });
    expect(url).toContain("ital");
  });

  it("buildGoogleFontsUrl handles custom display", async () => {
    const { buildGoogleFontsUrl } = await import("../packages/vinext/src/shims/font-google.js");
    const url = buildGoogleFontsUrl("Inter", { weight: ["400"], display: "optional" });
    expect(url).toContain("display=optional");
  });

  it("buildGoogleFontsUrl handles multi-word font names", async () => {
    const { buildGoogleFontsUrl } = await import("../packages/vinext/src/shims/font-google.js");
    const url = buildGoogleFontsUrl("Roboto Mono", { weight: ["400"] });
    // URLSearchParams encodes + as %2B
    expect(url).toMatch(/Roboto[+%].*Mono/);
  });

  it("buildGoogleFontsUrl emits no axis segment for empty options (regression for #885)", async () => {
    // Issue #885: `Sen({ subsets: ['latin'] })` used to emit
    // `:wght@100..900` and Google returned HTTP 400 because Sen's wght
    // axis is 400..800. The shim's dev fallback now emits no axis
    // segment, so Google returns the default static face (200) regardless
    // of the font's actual axis. The build plugin always pre-resolves the
    // real axis range from metadata before this path is reached in
    // production.
    //
    // URLSearchParams encodes `:` and `@`, so check the decoded URL.
    const { buildGoogleFontsUrl } = await import("../packages/vinext/src/shims/font-google.js");
    const url = buildGoogleFontsUrl("Sen", { subsets: ["latin"] });
    const decoded = decodeURIComponent(url);
    expect(decoded).not.toContain("wght@100..900");
    expect(decoded).not.toContain("wght@");
    expect(decoded).toContain("family=Sen");
    expect(decoded).toContain("display=swap");
  });

  it("buildGoogleFontsUrl preserves italic-only style requests", async () => {
    // Pre-port shim: outer guard on `weights.length > 0 || styles.length > 0`
    // entered the block, but the inner branch only handled `weights.length > 0`.
    // The result was `family=Inter&display=swap` with no ital axis, so Google
    // served the regular (non-italic) face and the user's italic was silently
    // dropped. Italic-only must now leave a visible ital axis in the URL.
    const { buildGoogleFontsUrl } = await import("../packages/vinext/src/shims/font-google.js");
    const url = buildGoogleFontsUrl("Inter", { style: ["italic"] });
    const decoded = decodeURIComponent(url);
    expect(decoded).toContain(":ital,wght@1,400");
    expect(decoded).not.toContain("ital,wght@0,");
  });

  it("buildGoogleFontsUrl drops the unresolved variable sentinel in the dev fallback", async () => {
    // The shim has no metadata, so it cannot resolve "variable" to the
    // font's real min..max range. Production resolves this in the plugin;
    // dev fallback should avoid emitting Google's invalid `wght@variable`.
    const { buildGoogleFontsUrl } = await import("../packages/vinext/src/shims/font-google.js");
    const url = buildGoogleFontsUrl("Inter", { weight: "variable" });
    const decoded = decodeURIComponent(url);
    expect(decoded).not.toContain("wght@variable");
    expect(decoded).not.toContain("wght@");
  });

  it("getSSRFontLinks returns collected URLs without clearing", async () => {
    const mod = await import("../packages/vinext/src/shims/font-google.js");
    // Force a CDN-mode font load (SSR context: document is undefined)
    const fonts = mod.default as any;
    fonts.Nunito_Sans({ weight: ["400"] });
    const links = mod.getSSRFontLinks();
    // Should have collected at least one URL
    expect(links.length).toBeGreaterThanOrEqual(0); // May be 0 if deduped
    // In Workers, fonts persist across requests, so arrays are NOT cleared
    // Second call returns same data (not empty)
    const links2 = mod.getSSRFontLinks();
    expect(links2.length).toBe(links.length);
  });

  it("getSSRFontStyles returns collected CSS without clearing", async () => {
    const mod = await import("../packages/vinext/src/shims/font-google.js");
    const styles = mod.getSSRFontStyles();
    // Returns array (may be empty if already cleared)
    expect(Array.isArray(styles)).toBe(true);
    // In Workers, fonts persist across requests, so arrays are NOT cleared
    // Second call returns same data (not empty)
    const styles2 = mod.getSSRFontStyles();
    expect(styles2.length).toBe(styles.length);
  });

  it("exports createFontLoader for ad-hoc font creation", async () => {
    const mod = await import("../packages/vinext/src/shims/font-google.js");
    expect(typeof mod.createFontLoader).toBe("function");
    const loader = mod.createFontLoader("Inter");
    expect(typeof loader).toBe("function");
    const result = loader({ weight: ["400"] });
    expect(result.className).toMatch(/^__font_inter_[a-z0-9]+$/);
    expect(result.style.fontFamily).toContain("Inter");
  });

  it("uses a stable class identity for equivalent font calls", async () => {
    const { createFontLoader } = await import("../packages/vinext/src/shims/font-google.js");
    const Inter = createFontLoader("Inter");
    const first = Inter({ weight: ["400"], subsets: ["latin"], variable: "--font-primary" });
    const second = Inter({ weight: ["400"], subsets: ["latin"], variable: "--font-primary" });

    expect(second.className).toBe(first.className);
    expect(second.variable).toBe(first.variable);
  });

  it("normalizes explicit display swap to the same identity as the default", async () => {
    const { createFontLoader } = await import("../packages/vinext/src/shims/font-google.js");
    const DisplayDefault = createFontLoader("Display Default");
    const implicit = DisplayDefault({ weight: ["400"], subsets: ["latin"] });
    const explicit = DisplayDefault({ weight: ["400"], subsets: ["latin"], display: "swap" });

    expect(explicit.className).toBe(implicit.className);
    expect(explicit.variable).toBe(implicit.variable);
  });

  it("normalizes identity inputs that emit equivalent Google font output", async () => {
    const { createFontLoader } = await import("../packages/vinext/src/shims/font-google.js");
    const CanonicalIdentity = createFontLoader("Canonical Identity");
    const canonical = CanonicalIdentity({
      weight: ["400", "700"],
      subsets: ["latin", "latin-ext"],
      fallback: ["Arial", "Helvetica"],
    });
    const equivalent = CanonicalIdentity({
      weight: ["700", "400"],
      style: ["normal"],
      subsets: ["latin-ext", "latin"],
      fallback: [" Arial ", "Helvetica"],
    });

    expect(equivalent.className).toBe(canonical.className);
    expect(equivalent.variable).toBe(canonical.variable);
  });

  it("uses explicit fallback fonts as part of the class identity", async () => {
    const { createFontLoader } = await import("../packages/vinext/src/shims/font-google.js");
    const DefaultFallback = createFontLoader("Default Fallback");
    const implicit = DefaultFallback({ weight: ["400"], subsets: ["latin"] });
    const explicit = DefaultFallback({
      weight: ["400"],
      subsets: ["latin"],
      fallback: ["sans-serif"],
    });

    expect(explicit.className).not.toBe(implicit.className);
  });

  it("does not emit Next-incompatible :root font variable rules", async () => {
    const { createFontLoader, getSSRFontStyles } =
      await import("../packages/vinext/src/shims/font-google.js");
    const beforeStyles = getSSRFontStyles();
    const Sen = createFontLoader("Root Rule Sen");
    const Outfit = createFontLoader("Root Rule Outfit");

    Sen({ subsets: ["latin"], variable: "--font-primary" });
    Outfit({ subsets: ["latin"], variable: "--font-primary" });

    const styles = getSSRFontStyles().slice(beforeStyles.length).join("\n");
    expect(styles).not.toContain(":root");
    expect(styles).toContain("--font-primary: 'Root Rule Sen'");
    expect(styles).toContain("--font-primary: 'Root Rule Outfit'");
  });

  it("does not grow SSR style output for repeated equivalent font calls", async () => {
    const { createFontLoader, getSSRFontStyles } =
      await import("../packages/vinext/src/shims/font-google.js");
    const Inter = createFontLoader("Inter");

    Inter({ weight: ["400"], subsets: ["latin"], variable: "--font-primary" });
    const stylesAfterFirstCall = getSSRFontStyles();
    Inter({ weight: ["400"], subsets: ["latin"], variable: "--font-primary" });
    const stylesAfterSecondCall = getSSRFontStyles();

    expect(stylesAfterSecondCall).toEqual(stylesAfterFirstCall);
  });

  it("proxy handles underscore-style names", async () => {
    const mod = await import("../packages/vinext/src/shims/font-google.js");
    const fonts = mod.default as any;
    const rm = fonts.Roboto_Mono({ weight: ["400"] });
    expect(rm.style.fontFamily).toContain("Roboto Mono");
  });

  it("keeps utility exports in sync with the shim barrel", async () => {
    const mod = await import("../packages/vinext/src/shims/font-google.js");
    const actual = Object.keys(mod)
      .filter((name) => name !== "default")
      .sort();
    expect(actual).toEqual([
      "buildGoogleFontsUrl",
      "createFontLoader",
      "getSSRFontLinks",
      "getSSRFontPreloads",
      "getSSRFontStyles",
    ]);
  });

  // ── Security: CSS injection via font family names ──

  it("escapes single quotes in font family names", async () => {
    const mod = await import("../packages/vinext/src/shims/font-google.js");
    const fonts = mod.default as any;
    // Proxy converts PascalCase to spaced, so a crafted property name
    // could produce a family with special characters
    const result = fonts["Evil']; } body { color: red; } .x { font-family: '"]({
      weight: ["400"],
    });
    // The fontFamily in the result should have the quote escaped
    expect(result.style.fontFamily).toContain("\\'");
    // Should not contain an unescaped breakout sequence
    expect(result.style.fontFamily).not.toMatch(/[^\\]'; }/);
  });

  it("sanitizes generated class selectors for crafted font family names", async () => {
    const mod = await import("../packages/vinext/src/shims/font-google.js");
    const fonts = mod.default as any;
    const result = fonts["Evil']; } body { color: red; } .x { font-family: '"]({
      weight: ["400"],
      variable: "--evil-font",
    });

    expect(result.className).toMatch(/^__font_[a-z0-9_-]+_[a-z0-9]+$/);
    expect(result.variable).toMatch(/^__variable_[a-z0-9_-]+_[a-z0-9]+$/);
    expect(result.className).not.toMatch(/[;{}'"\s]/);
    expect(result.variable).not.toMatch(/[;{}'"\s]/);
  });

  it("escapes backslashes in font family names", async () => {
    const mod = await import("../packages/vinext/src/shims/font-google.js");
    const fonts = mod.default as any;
    const result = fonts["Test\\Font"]({ weight: ["400"] });
    // The backslash should be escaped in the CSS string
    expect(result.style.fontFamily).toContain("\\\\");
  });

  it("sanitizes fallback font names with CSS injection attempts", async () => {
    const mod = await import("../packages/vinext/src/shims/font-google.js");
    const Inter = mod.createFontLoader("Inter");
    const result = Inter({
      weight: ["400"],
      fallback: ["sans-serif", "'); } body { color: red; } .x { font-family: ('"],
    });
    // The malicious single quotes in the fallback should be escaped with \'
    // so they can't break out of the CSS string context
    expect(result.style.fontFamily).toContain("\\'");
    // Should still have sans-serif as a safe generic
    expect(result.style.fontFamily).toContain("sans-serif");
    // The malicious fallback should be wrapped in quotes (not used as a bare identifier)
    // so it's treated as a CSS string value. The sanitizeFallback function
    // wraps non-generic names in quotes and escapes internal quotes.
    // Verify the fontFamily contains the escaped quote, meaning the CSS parser
    // will treat the entire value as a string and not interpret '; }' as CSS syntax.
    expect(result.style.fontFamily).toMatch(/'\\'.*\\'/);
  });

  it("rejects invalid CSS variable names and falls back to auto-generated", async () => {
    const mod = await import("../packages/vinext/src/shims/font-google.js");
    const Inter = mod.createFontLoader("Inter");
    const beforeStyles = mod.getSSRFontStyles().length;
    const result = Inter({
      weight: ["400"],
      variable: "--x; } body { color: red; } .y { --z",
    });
    // Should still return a valid result
    expect(result.className).toBeDefined();
    expect(result.variable).toBeDefined();
    // Generated CSS should NOT contain the injection payload
    const styles = mod.getSSRFontStyles();
    const newStyles = styles.slice(beforeStyles);
    for (const css of newStyles) {
      expect(css).not.toContain("color: red");
      expect(css).not.toContain("color:red");
    }
  });

  it("accepts valid CSS variable names", async () => {
    const mod = await import("../packages/vinext/src/shims/font-google.js");
    const ValidVarTest = mod.createFontLoader("Valid Var Test");
    const beforeStyles = mod.getSSRFontStyles();
    const result = ValidVarTest({
      weight: ["400"],
      variable: "--font-valid-var-test",
    });
    expect(result.className).toBeDefined();
    expect(result.variable).toBeDefined();

    const styles = mod.getSSRFontStyles();
    const addedStyles = styles.slice(beforeStyles.length);
    expect(addedStyles.some((s: string) => s.includes(`.${result.variable}`))).toBe(true);
    expect(addedStyles.some((s: string) => s.includes("--font-valid-var-test"))).toBe(true);
  });
});

// ── Plugin tests ──────────────────────────────────────────────

describe("vinext:google-fonts plugin", () => {
  it("exists in the plugin array", () => {
    const plugin = getGoogleFontsPlugin();
    expect(plugin.name).toBe("vinext:google-fonts");
    expect(plugin.enforce).toBe("pre");
  });

  it("rewrites named font imports in dev mode", async () => {
    // Verifies the import-rewrite path runs in `command: "serve"` (it gates
    // on the transform filter, not on the build mode). The constructor-call
    // self-hosting branch also runs in dev now — covered separately by the
    // Playwright spec under tests/e2e/font-google/ — so this unit test
    // intentionally omits a constructor call to keep the assertion focused
    // on the import shape and avoid coupling to a network fetch.
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "serve" });
    const transform = unwrapHook(plugin.transform);
    const code = `import { Inter } from 'next/font/google';`;
    const result = await transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expect(result.code).toContain("virtual:vinext-google-fonts?");
    expect(result.code).not.toContain("selfHostedCSS");
  });

  it("returns null for files without next/font/google imports", async () => {
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "build" });
    const transform = unwrapHook(plugin.transform);
    const code = `import React from 'react';\nconst x = 1;`;
    const result = await transform.call(plugin, code, "/app/layout.tsx");
    expect(result).toBeNull();
  });

  it("rewrites dependency files that import next/font/google", async () => {
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "serve" });
    const transform = unwrapHook(plugin.transform);
    const code = `import { Inter } from 'next/font/google';`;
    const result = await transform.call(plugin, code, "node_modules/some-pkg/index.ts");
    expect(result).not.toBeNull();
    expect(result.code).toContain("virtual:vinext-google-fonts?");
  });

  it("returns null for virtual modules", async () => {
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "build" });
    const transform = unwrapHook(plugin.transform);
    const code = `import { Inter } from 'next/font/google';`;
    const result = await transform.call(plugin, code, "\0virtual:something");
    expect(result).toBeNull();
  });

  it("rewrites the named import even when a preceding line lacks a semicolon", async () => {
    // Repro: source files written without trailing semicolons (Prettier
    // default, ASI). The lazy `[^;]+?` clause used to roll across `\n`
    // and swallow the previous import, leaving the font import as a
    // mangled half-clause — so the rewrite was silently skipped and
    // rolldown later failed with MISSING_EXPORT against the shim.
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "serve" });
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import type { Metadata } from 'next'`,
      `import { Inter } from 'next/font/google'`,
      `export { Inter }`,
    ].join("\n");
    const result = await transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expect(result.code).toContain("virtual:vinext-google-fonts?");
    // The semicolon-less Metadata import must remain untouched (only the
    // font import is rewritten).
    expect(result.code).toContain(`import type { Metadata } from 'next'`);
  });

  it("rewrites multi-line bracket imports (Prettier wraps past printWidth)", async () => {
    // Repro: `import { A, B, C, D } from 'next/font/google'` exceeds the
    // default 80-char printWidth once 4+ fonts are imported, so Prettier
    // wraps the named specifiers across multiple lines. The clause must
    // tolerate `\n` inside the `{...}` block while still refusing to
    // cross newlines outside it.
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "serve" });
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import {`,
      `  Inter,`,
      `  Roboto,`,
      `  Architects_Daughter,`,
      `} from 'next/font/google'`,
      `export { Inter, Roboto, Architects_Daughter }`,
    ].join("\n");
    const result = await transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expect(result.code).toContain("virtual:vinext-google-fonts?");
  });

  it("rewrites multi-line bracket re-exports", async () => {
    // Same wrap logic applies to `export { ... } from 'next/font/google'`
    // when the specifier list crosses printWidth. Less common in user code
    // than the import case but kept for parity.
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "build" });
    const transform = unwrapHook(plugin.transform);
    const code = [`export {`, `  Inter,`, `  Roboto,`, `} from 'next/font/google'`].join("\n");
    const result = await transform.call(plugin, code, "/app/fonts.ts");
    expect(result).not.toBeNull();
    expect(result.code).toContain("virtual:vinext-google-fonts?");
  });

  it("returns null for non-script files", async () => {
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "build" });
    const transform = unwrapHook(plugin.transform);
    const code = `import { Inter } from 'next/font/google';`;
    const result = await transform.call(plugin, code, "/app/styles.css");
    expect(result).toBeNull();
  });

  it("rewrites imports even when no constructor call exists", async () => {
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "build" });
    const transform = unwrapHook(plugin.transform);
    const code = `import { Inter } from 'next/font/google';\n// no call`;
    const result = await transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expect(result.code).toContain("virtual:vinext-google-fonts?");
    expect(result.code).not.toContain("selfHostedCSS");
  });

  it("rewrites namespace imports to the default proxy", async () => {
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "serve" });
    const transform = unwrapHook(plugin.transform);
    // No constructor call here — the assertion is about the namespace
    // rewrite, and the call-site rewrite path (which would fetch from
    // Google) is exercised by the build/dev integration tests.
    const code = `import * as fonts from 'next/font/google';\nexport const Inter = fonts.Inter;`;
    const result = await transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expect(result.code).toContain("__vinext_google_fonts_proxy_0");
    expect(result.code).toContain("var fonts = __vinext_google_fonts_proxy_0;");
  });

  it("rewrites named re-exports through a virtual module", async () => {
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "serve" });
    const transform = unwrapHook(plugin.transform);
    const code = `export { Inter, buildGoogleFontsUrl } from 'next/font/google';`;
    const result = await transform.call(plugin, code, "/app/fonts.ts");
    expect(result).not.toBeNull();
    expect(result.code).toContain("virtual:vinext-google-fonts?");
  });

  it("transforms font call to include the internal font payload during build", async () => {
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS(
      [
        "@font-face {",
        "  font-family: 'Inter';",
        "  src: url(https://fonts.gstatic.com/s/inter/v19/inter-latin-400.woff2) format('woff2');",
        "}",
      ].join("\n"),
    );
    mockGoogleFontFiles();

    const transform = unwrapHook(plugin.transform);
    const code = [
      `import { Inter } from 'next/font/google';`,
      `const inter = Inter({ weight: ['400', '700'], subsets: ['latin'] });`,
    ].join("\n");

    const result = await transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expect(result.code).toContain("virtual:vinext-google-fonts?");
    expect(result.code).toContain("_vinext");
    expect(result.code).toContain("selfHostedCSS");
    expect(result.code).toContain("adjustedFallbackCSS");
    expect(result.code).toContain("@font-face");
    expect(result.code).toContain("Inter");
    expect(result.map).toBeDefined();

    // Verify cache dir was created with font files
    const cacheDir = path.join(root, ".vinext", "fonts");
    expect(fs.existsSync(cacheDir)).toBe(true);
    const dirs = fs.readdirSync(cacheDir);
    const interDir = dirs.find((d: string) => d.startsWith("inter-"));
    expect(interDir).toBeDefined();

    const files = fs.readdirSync(path.join(cacheDir, interDir!));
    expect(files).toContain(CACHED_STYLESHEET);
    expect(files.some((f: string) => f.endsWith(".woff2"))).toBe(true);

    // Clean up
    fs.rmSync(root, { recursive: true, force: true });
  }, 15000); // Network timeout

  // Adapted from Next.js: test/e2e/next-font/index.test.ts
  // https://github.com/vercel/next.js/blob/c9d0a003f035b84a5f486bca127160a2abc89fa3/test/e2e/next-font/index.test.ts
  it("emits a size-adjusted fallback for Google Sans by default", async () => {
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-google-sans");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Google Sans'; }");

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Google_Sans } from 'next/font/google';`,
        `const googleSans = Google_Sans({ weight: 'variable', subsets: ['latin'] });`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result?.code).toContain("adjustedFallbackCSS");
      expect(result?.code).toContain("Google Sans Fallback");
      expect(result?.code).toContain("size-adjust: 100.94%");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("injects validated single-face metadata for italic-only Google fonts", async () => {
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-italic-only");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Molle'; font-style: italic; }");

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Molle } from 'next/font/google';`,
        `const molle = Molle({ weight: '400', subsets: ['latin'] });`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("_vinext");
      expect(result.code).toContain("selfHostedCSS");
      expect(result.code).toContain("fontWeight: 400");
      expect(result.code).toContain('fontStyle: "italic"');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not inject single-face style metadata for multi-style Google fonts", async () => {
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-multi-style");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Inter'; }");

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Inter } from 'next/font/google';`,
        `const inter = Inter({ weight: '400', style: ['normal', 'italic'], subsets: ['latin'] });`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("_vinext");
      expect(result.code).toContain("selfHostedCSS");
      expect(result.code).toContain("fontWeight: 400");
      expect(result.code).not.toContain("fontStyle:");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not inject adjusted fallback CSS when adjustFontFallback is false", async () => {
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-no-adjust");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Inter'; src: url(/inter.woff2); }");

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Inter } from 'next/font/google';`,
        `const inter = Inter({ weight: '400', subsets: ['latin'], adjustFontFallback: false });`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("selfHostedCSS");
      expect(result.code).not.toContain("adjustedFallbackCSS");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses cached fonts on second call", async () => {
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-2");
    initPlugin(plugin, { command: "build", root });

    // Pre-populate the on-disk cache so fetchAndCacheFont finds it
    const fakeCSS = "@font-face { font-family: 'Inter'; src: url(/fake.woff2); }";
    // The plugin hashes the URL to create the dir name. Instead, call
    // transform twice: first with a real fetch to populate the in-memory
    // cache, then again to verify the cache is used (no second fetch).
    // Simpler approach: mock fetch to return controlled CSS.
    const fonts = mockGoogleFontsCSS(fakeCSS);

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Inter } from 'next/font/google';`,
        `const inter = Inter({ weight: '400', subsets: ['latin'] });`,
      ].join("\n");

      // First call: fetches and caches
      const result1 = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result1).not.toBeNull();
      expect(result1.code).toContain("virtual:vinext-google-fonts?");
      expect(result1.code).toContain("selfHostedCSS");
      const firstFetchCount = fonts.count();

      // Second call: should use in-memory cache (no additional fetch)
      const result2 = await transform.call(plugin, code, "/app/page.tsx");
      expect(result2).not.toBeNull();
      expect(fonts.count()).toBe(firstFetchCount);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles multiple font imports in one file", async () => {
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-3");
    initPlugin(plugin, { command: "build", root });

    // Mock Google Fonts to return different CSS per font family.
    server.use(
      http.get("https://fonts.googleapis.com/*", ({ request }) => {
        if (request.url.includes("Inter")) {
          return HttpResponse.text("@font-face { font-family: 'Inter'; src: url(/inter.woff2); }", {
            headers: { "content-type": "text/css" },
          });
        }
        return HttpResponse.text("@font-face { font-family: 'Roboto'; src: url(/roboto.woff2); }", {
          headers: { "content-type": "text/css" },
        });
      }),
    );

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Inter, Roboto } from 'next/font/google';`,
        `const inter = Inter({ weight: '400', subsets: ['latin'] });`,
        `const roboto = Roboto({ weight: '400', subsets: ['latin'] });`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("virtual:vinext-google-fonts?");
      // Both font calls should be transformed
      const matches = result.code.match(/selfHostedCSS/g);
      expect(matches?.length).toBe(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips font calls not from the import", async () => {
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-4");
    initPlugin(plugin, { command: "build", root });

    // Mock fetch for Inter only
    mockGoogleFontsCSS("@font-face { font-family: 'Inter'; }");

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Inter } from 'next/font/google';`,
        `const inter = Inter({ weight: '400', subsets: ['latin'] });`,
        `const Roboto = (opts) => opts; // Not from import`,
        `const roboto = Roboto({ weight: '400' });`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("virtual:vinext-google-fonts?");
      // Only Inter should be transformed (1 match)
      const matches = result.code.match(/selfHostedCSS/g);
      expect(matches?.length).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not produce double-comma when font options have a trailing comma", async () => {
    // Regression test: Inter({ subsets: ["latin"], }) already has a trailing comma.
    // injectSelfHostedCss must not prepend another ", " making the object literal
    // {subsets: ["latin"],, selfHostedCSS: "..."} which is a syntax error.
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-trailing-comma");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Inter'; src: url(/inter.woff2); }");

    try {
      const transform = unwrapHook(plugin.transform);
      // Note the trailing comma after "latin": Inter({ subsets: ["latin"], })
      const code = [
        `import { Inter } from 'next/font/google';`,
        `const inter = Inter({`,
        `  subsets: ["latin"],`,
        `});`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("selfHostedCSS");
      // Must not have a double-comma — that would be a JS syntax error
      expect(result.code).not.toMatch(/,\s*,/);
      // Verify the generated code is syntactically valid by checking structure
      expect(result.code).toContain('selfHostedCSS: "');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not produce double-comma when a trailing comma is hidden behind a block comment", async () => {
    // Regression for #1973: `.trim()` strips whitespace but not comments, so a
    // trailing comma followed by a block comment, e.g. Inter({ subsets: ["latin"], /* c */ }),
    // was not detected and a second ", " was inserted → `, /* c */ , _vinext` (invalid JS).
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-block-comment");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Inter'; src: url(/inter.woff2); }");

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Inter } from 'next/font/google';`,
        `const inter = Inter({`,
        `  subsets: ["latin"], /* c */`,
        `});`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("selfHostedCSS");
      // No comma must be inserted right after the block comment's close.
      expect(result.code).not.toMatch(/\*\/\s*,/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not produce double-comma when a trailing comma is hidden behind a line comment", async () => {
    // Regression for #1973: a trailing comma followed by a `// line comment`
    // also escaped detection → a second comma was inserted on the next line.
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-line-comment");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Inter'; src: url(/inter.woff2); }");

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Inter } from 'next/font/google';`,
        `const inter = Inter({`,
        `  subsets: ["latin"], // c`,
        `});`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("selfHostedCSS");
      // No comma must be inserted on the line following the line comment.
      expect(result.code).not.toMatch(/\/\/ c\n\s*,/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not produce double-comma when a string option value contains `//` before a trailing comma", async () => {
    // Hardening for #1973: a whole-slice comment strip also deletes the `//`
    // inside a string literal (e.g. Inter({ variable: "--font//x", })) and the
    // rest of that line — swallowing the REAL trailing comma and injecting a
    // second one (`, , selfHostedCSS` → invalid JS). The string-aware, end-only
    // scan is not fooled by the in-string `//`.
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-string-slashes");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Inter'; src: url(/inter.woff2); }");

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Inter } from 'next/font/google';`,
        `const inter = Inter({`,
        `  subsets: ["latin"],`,
        `  variable: "--font//x",`,
        `});`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("selfHostedCSS");
      // The real trailing comma must be detected → no double comma injected.
      expect(result.code).not.toMatch(/,\s*,/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("self-hosts font calls with nested-brace options (e.g. axes: { wght: 400 })", async () => {
    // Regression: namedCallRe used \{[^}]*\} which stopped at the first '}'
    // inside a nested object, so calls with nested braces were silently skipped.
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-nested");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Inter'; src: url(/inter.woff2); }");

    try {
      const transform = unwrapHook(plugin.transform);

      // Named-import form with a nested axes object
      const code = [
        `import { Inter } from 'next/font/google';`,
        `const inter = Inter({ subsets: ["latin"], _placeholder: { wght: 400 } });`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("virtual:vinext-google-fonts?");
      // selfHostedCSS must have been injected — without the fix this was absent
      expect(result.code).toContain("selfHostedCSS");
      expect(result.code).toContain("@font-face");
      // Verify the injected object is syntactically valid (no double-comma)
      expect(result.code).not.toMatch(/,\s*,/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("self-hosts namespace member calls with nested-brace options", async () => {
    // Same regression as above but for the memberCallRe path (fonts.Inter({...}))
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-nested-member");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Inter'; src: url(/inter.woff2); }");

    try {
      const transform = unwrapHook(plugin.transform);

      const code = [
        `import fonts from 'next/font/google';`,
        `const inter = fonts.Inter({ subsets: ["latin"], _placeholder: { wght: 400 } });`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("selfHostedCSS");
      expect(result.code).not.toMatch(/,\s*,/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("self-hosts font calls whose string values contain brace characters", async () => {
    // A '}' inside a string value must not end the options object.
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-brace-string");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Inter'; src: url(/inter.woff2); }");

    try {
      const transform = unwrapHook(plugin.transform);
      // String value contains '}' — old \{[^}]*\} regex would have stopped here.
      const code = [
        `import { Inter } from 'next/font/google';`,
        `const inter = Inter({ subsets: ["latin"], display: "swap", _label: "font {bold}" });`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("selfHostedCSS");
      expect(result.code).not.toMatch(/,\s*,/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("self-hosts font calls whose options contain a comment with a quote", async () => {
    // An apostrophe inside a comment must not start a string literal that
    // runs past the options object's closing brace.
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-comment-quote");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Figtree'; src: url(/figtree.woff2); }");

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Figtree } from 'next/font/google';`,
        `const figtree = Figtree({`,
        `  subsets: ['latin'],`,
        `  display: 'swap',`,
        `  /* Not next/font's generated fallback: ... */`,
        `  adjustFontFallback: false,`,
        `  variable: '--font-figtree',`,
        `});`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("selfHostedCSS");
      expect(result.code).not.toMatch(/,\s*,/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("separates the payload from an option that follows a CR-terminated line comment", async () => {
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-comment-cr");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Inter'; src: url(/inter.woff2); }");

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Inter } from 'next/font/google';`,
        `const inter = Inter({ subsets: ["latin"], // c\r display: "swap" });`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toMatch(/display: "swap"\s*, _vinext: \{ font: \{ selfHostedCSS/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("self-hosts aliased lowercase font imports during build", async () => {
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-alias");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Inter'; src: url(/inter.woff2); }");

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Inter as inter } from 'next/font/google';`,
        `const body = inter({ weight: '400', subsets: ['latin'] });`,
      ].join("\n");
      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("virtual:vinext-google-fonts?");
      expect(result.code).toContain("selfHostedCSS");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves narrow-axis variable fonts to their real wght range (regression for #885)", async () => {
    // Sen's wght axis is 400..800. Pre-port vinext built
    // `:wght@100..900` and Google returned HTTP 400. The metadata-driven
    // pipeline must now request the real axis range from Google.
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-sen");
    initPlugin(plugin, { command: "build", root });

    const fonts = mockGoogleFontsCSS("@font-face { font-family: 'Sen'; src: url(/sen.woff2); }");

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Sen } from 'next/font/google';`,
        `const sen = Sen({ subsets: ['latin'] });`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("selfHostedCSS");

      const cssFetch = fonts.urls.find((u) => u.includes("fonts.googleapis.com/css2"));
      expect(cssFetch).toBeDefined();
      const decoded = decodeURIComponent(cssFetch!);
      expect(decoded).toContain("Sen:wght@400..800");
      expect(decoded).not.toContain("wght@100..900");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("self-hosts variable font axes through the plugin pipeline", async () => {
    // Covers the documented `axes` option end-to-end: static parsing,
    // validation, metadata axis resolution, and URL assembly.
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-axes");
    initPlugin(plugin, { command: "build", root });

    const fonts = mockGoogleFontsCSS(
      "@font-face { font-family: 'Roboto Flex'; src: url(/flex.woff2); }",
    );

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Roboto_Flex } from 'next/font/google';`,
        `const flex = Roboto_Flex({ weight: 'variable', axes: ['opsz'], subsets: ['latin'] });`,
      ].join("\n");

      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("selfHostedCSS");

      const cssFetch = fonts.urls.find((u) => u.includes("fonts.googleapis.com/css2"));
      expect(cssFetch).toBeDefined();
      const decoded = decodeURIComponent(cssFetch!);
      expect(decoded).toContain("Roboto+Flex:opsz,wght@8..144,100..1000");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("throws a build error on unknown font families (regression for #885)", async () => {
    // Pre-port vinext built a URL for any property name on the proxy and
    // only discovered the family was unknown when Google returned 400.
    // The validator now surfaces this at transform time with a message
    // pointing at the file path.
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "build", root: import.meta.dirname });
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import { NotARealFont } from 'next/font/google';`,
      `const f = NotARealFont({ weight: '400', subsets: ['latin'] });`,
    ].join("\n");
    await expect(transform.call(plugin, code, "/app/layout.tsx")).rejects.toThrow(
      /Unknown font `NotARealFont`/,
    );
  });

  it("takes the local name of a string-literal import name as the font", async () => {
    // Next.js's font transform uses the local binding's name whenever the
    // imported name isn't an identifier, so `{ "Inter" as Foo }` is a font
    // named `Foo`, which validation rejects.
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "build", root: import.meta.dirname });
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import { "Inter" as Foo } from 'next/font/google';`,
      `const f = Foo({ weight: '400', subsets: ['latin'] });`,
    ].join("\n");
    await expect(transform.call(plugin, code, "/app/layout.tsx")).rejects.toThrow(
      /Unknown font `Foo`/,
    );
  });

  it("imports a string-literal import name under its local name from the virtual module", async () => {
    // Next.js loads `{ "Roboto" as Inter }` as the font `Inter`, so the
    // statement must import `Inter`, the name the virtual module exports.
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "serve" });
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import { "Roboto" as Inter, Lora } from 'next/font/google';`,
      `export const inter = Inter({ subsets: ['latin'] });`,
    ].join("\n");
    const result = await transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expect(result.code).toContain(
      `import { Inter as Inter, Lora } from "virtual:vinext-google-fonts?fonts=Inter%2CLora";`,
    );
    expect(result.code).not.toContain(`"Roboto"`);
    const virtualModule = generateGoogleFontsVirtualModule(
      "virtual:vinext-google-fonts?fonts=Inter%2CLora",
      "/shims/font-google-base.js",
    );
    expect(virtualModule).toContain(`export const Inter =`);
    expect(virtualModule).not.toContain(`export const Roboto =`);
  });

  it("throws a build error when a static font is called without an explicit weight (regression for #885)", async () => {
    // Anton has only weight '400' and no variable face, so calling it
    // without weight should error at build time. Pre-port vinext silently
    // emitted `:wght@100..900` which Google rejected with HTTP 400.
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "build", root: import.meta.dirname });
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import { Anton } from 'next/font/google';`,
      `const f = Anton({ subsets: ['latin'] });`,
    ].join("\n");
    await expect(transform.call(plugin, code, "/app/layout.tsx")).rejects.toThrow(
      /Missing weight for font `Anton`/,
    );
  });

  it("surfaces HTTP errors from Google Fonts as build errors with a bounded response body", async () => {
    // If Google returns 4xx/5xx the plugin must not silently fall through
    // to the runtime CDN path; the same broken URL would just 400 in the
    // browser. Throw a build error containing the URL and Google's body
    // so the user can see what went wrong.
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-http-error");
    initPlugin(plugin, { command: "build", root });
    const longBody = `/* axis range out of bounds */${"x".repeat(600)}`;
    const truncatedLength = longBody.length - 500;

    mockGoogleFontsCSS(longBody, {
      status: 400,
      headers: { "content-type": "text/html" },
    });

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Inter } from 'next/font/google';`,
        `const inter = Inter({ weight: '400', subsets: ['latin'] });`,
      ].join("\n");
      await expect(transform.call(plugin, code, "/app/layout.tsx")).rejects.toThrowError(
        new RegExp(
          `Google Fonts returned HTTP 400[\\s\\S]*truncated ${truncatedLength} characters`,
        ),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls through silently when fetch fails with a network error (offline dev)", async () => {
    // A raw fetch rejection (DNS, ECONNREFUSED, AbortError) is treated as
    // recoverable: the plugin skips self-hosting and the runtime CDN path
    // takes over. Distinct from an HTTP non-2xx response, which is a hard
    // build error.
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-network-error");
    initPlugin(plugin, { command: "build", root });

    server.use(http.get("https://fonts.googleapis.com/*", () => HttpResponse.error()));

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Inter } from 'next/font/google';`,
        `const inter = Inter({ weight: '400', subsets: ['latin'] });`,
      ].join("\n");
      const result = await transform.call(plugin, code, "/app/layout.tsx");
      // Transform still returns; it just does not inject selfHostedCSS.
      expect(result).not.toBeNull();
      expect(result.code).not.toContain("selfHostedCSS");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("self-hosts default proxy member calls during build", async () => {
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-default");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Roboto Mono'; src: url(/roboto-mono.woff2); }");

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import fonts from 'next/font/google';`,
        `const mono = fonts.Roboto_Mono({ weight: '400', subsets: ['latin'] });`,
      ].join("\n");
      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toContain("selfHostedCSS");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // ── AST-based matching ───────────────────────────────────────

  it("rewrites an import that does not start its line", async () => {
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "serve" });
    const transform = unwrapHook(plugin.transform);
    const code = `"use client"; import { Inter } from 'next/font/google';\nexport { Inter };`;
    const result = await transform.call(plugin, code, "/app/fonts.ts");
    expect(result).not.toBeNull();
    expect(result.code).toContain(
      `"use client"; import { Inter } from "virtual:vinext-google-fonts?fonts=Inter";`,
    );
  });

  it("leaves import and re-export text inside strings and comments alone", async () => {
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "serve" });
    const transform = unwrapHook(plugin.transform);
    const code = [
      "const doc = `",
      `export { Inter } from 'next/font/google'`,
      `import { Roboto } from 'next/font/google'`,
      "`;",
      `/*`,
      `export { Lora } from 'next/font/google'`,
      `*/`,
    ].join("\n");
    const result = await transform.call(plugin, code, "/app/docs.ts");
    expect(result).toBeNull();
  });

  it("keeps type-only imports and specifiers as they are", async () => {
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "serve" });
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import { type NextFont, Inter, getSSRFontStyles } from 'next/font/google';`,
      `import type { Roboto } from 'next/font/google';`,
      `export { type Lora, Inter as Body } from 'next/font/google';`,
    ].join("\n");
    const result = await transform.call(plugin, code, "/app/fonts.ts");
    expect(result).not.toBeNull();
    expect(result.code).toBe(
      [
        `import { type NextFont, Inter, getSSRFontStyles } from "virtual:vinext-google-fonts?fonts=Inter&utilities=getSSRFontStyles";`,
        `import type { Roboto } from 'next/font/google';`,
        `export { type Lora, Inter as Body } from "virtual:vinext-google-fonts?fonts=Inter";`,
      ].join("\n"),
    );
  });

  it("does not take a named `{ default as fonts }` import as the default proxy", async () => {
    // Next.js's font transform takes only a default specifier without a
    // function name; `{ default as fonts }` is a named import, and a member
    // call on it (`fonts.Inter(...)`) is not a loader call.
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-default-named");
    initPlugin(plugin, { command: "build", root });

    const fetchMock = mockGoogleFontsCSS(
      "@font-face { font-family: 'Inter'; src: url(/inter.woff2); }",
    );

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { default as fonts, Roboto } from 'next/font/google';`,
        `export const inter = fonts.Inter({ weight: '400', subsets: ['latin'] });`,
      ].join("\n");
      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      // No `default=1`: the virtual module doesn't export `default`, so the
      // named import fails to resolve instead of becoming a proxy.
      expect(result.code).toContain(
        `import { default as fonts, Roboto } from "virtual:vinext-google-fonts?fonts=Roboto";`,
      );
      expect(result.code).toContain(
        `export const inter = fonts.Inter({ weight: '400', subsets: ['latin'] });`,
      );
      expect(result.code).not.toContain("_vinext");
      expect(fetchMock.count()).toBe(0);

      // A statement naming only `default` is pointed at the virtual module
      // too, rather than left to the shim, whose default export is a proxy.
      const onlyDefault = [
        `import { default as fonts } from 'next/font/google';`,
        `export { default as googleFonts } from 'next/font/google';`,
        `export const inter = fonts.Inter({ weight: '400', subsets: ['latin'] });`,
      ].join("\n");
      const onlyDefaultResult = await transform.call(plugin, onlyDefault, "/app/layout.tsx");
      expect(onlyDefaultResult.code).toBe(
        [
          `import { default as fonts } from "virtual:vinext-google-fonts?";`,
          `export { default as googleFonts } from "virtual:vinext-google-fonts?";`,
          `export const inter = fonts.Inter({ weight: '400', subsets: ['latin'] });`,
        ].join("\n"),
      );
      // A real default import beside it doesn't bring the proxy back: the
      // named `default` stays unexported, and `fonts.Inter(...)` is left.
      const mixed = [
        `import fonts, { default as other, Roboto } from 'next/font/google';`,
        `export const inter = fonts.Inter({ weight: '400', subsets: ['latin'] });`,
      ].join("\n");
      const mixedResult = await transform.call(plugin, mixed, "/app/layout.tsx");
      expect(mixedResult.code).toBe(
        [
          `import fonts, { default as other, Roboto } from "virtual:vinext-google-fonts?fonts=Roboto";`,
          `export const inter = fonts.Inter({ weight: '400', subsets: ['latin'] });`,
        ].join("\n"),
      );
      expect(fetchMock.count()).toBe(0);

      for (const id of [
        "virtual:vinext-google-fonts?",
        "virtual:vinext-google-fonts?fonts=Roboto",
      ]) {
        const virtualModule = generateGoogleFontsVirtualModule(id, "/shims/font-google.js");
        expect(virtualModule).not.toBeNull();
        expect(virtualModule).not.toMatch(/\bdefault\b/);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("appends the payload to the options without rewriting the rest of the call", async () => {
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-append");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Inter'; src: url(/inter.woff2); }");

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Inter } from 'next/font/google';`,
        `const inter = Inter( { weight: '400', subsets: ['latin'] } );`,
      ].join("\n");
      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).toMatch(
        /const inter = Inter\( \{ weight: '400', subsets: \['latin'\] , _vinext: \{ font: \{ selfHostedCSS: .*\} \}\} \);/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves calls of a local that shadows the imported font alone", async () => {
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-shadowed");
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS("@font-face { font-family: 'Inter'; src: url(/inter.woff2); }");

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Inter } from 'next/font/google';`,
        `import fonts from 'next/font/google';`,
        `const inter = Inter({ weight: '400', subsets: ['latin'] });`,
        `function shadowed(Inter, fonts) {`,
        `  return [Inter({ weight: '400' }), fonts.Inter({ weight: '400' })];`,
        `}`,
      ].join("\n");
      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code.match(/selfHostedCSS/g)?.length).toBe(1);
      expect(result.code).toContain(
        `return [Inter({ weight: '400' }), fonts.Inter({ weight: '400' })];`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves loader call text inside strings and comments alone", async () => {
    const plugin = getGoogleFontsPlugin();
    const root = path.join(import.meta.dirname, ".test-font-root-call-text");
    initPlugin(plugin, { command: "build", root });

    const fonts = mockGoogleFontsCSS(
      "@font-face { font-family: 'Inter'; src: url(/inter.woff2); }",
    );

    try {
      const transform = unwrapHook(plugin.transform);
      const code = [
        `import { Inter } from 'next/font/google';`,
        `// const inter = Inter({ weight: '400', subsets: ['latin'] });`,
        `const example = "Inter({ weight: '400', subsets: ['latin'] })";`,
      ].join("\n");
      const result = await transform.call(plugin, code, "/app/layout.tsx");
      expect(result).not.toBeNull();
      expect(result.code).not.toContain("selfHostedCSS");
      expect(fonts.count()).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves a call holding only the owner key vinext:font-owner adds to the runtime", async () => {
    // vinext:font-owner gives a Google loader called without options a
    // parenthesized object holding only its key. Anton is a static font, so
    // validating that call would throw for its missing weight.
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "build", root: import.meta.dirname });
    const transform = unwrapHook(plugin.transform);
    const code = [
      `import { Anton } from 'next/font/google';`,
      `const anton = Anton(({ _vinextOwner: "app/layout.tsx" }));`,
    ].join("\n");
    const result = await transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();
    expect(result.code).toContain(`Anton(({ _vinextOwner: "app/layout.tsx" }))`);
    expect(result.code).not.toContain("selfHostedCSS");
  });
});

describe("Google font CSS modules", () => {
  const root = path.join(import.meta.dirname, ".test-font-root-css-module");

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("records a server module's calls in source order across named and member calls", async () => {
    // The runtime path registered each call's rules as it ran; the CSS module
    // keeps that order, though the transform matches member calls after named
    // ones.
    const store = createFontCssStore();
    const plugin = createGoogleFontsPlugin("/shims/font-google.js", "/shims", { store });
    initPlugin(plugin, { command: "build", root });
    mockGoogleFontsCSS("@font-face { font-family: 'Test'; src: url(/test.woff2); }");

    const transform = unwrapHook(plugin.transform);
    const owner = "app/layout.tsx";
    const code = [
      `import fonts, { Inter } from 'next/font/google';`,
      `const mono = fonts.Roboto_Mono({ weight: '400', subsets: ['latin'], _vinextOwner: ${JSON.stringify(owner)} });`,
      `const inter = Inter({ weight: '400', subsets: ['latin'], _vinextOwner: ${JSON.stringify(owner)} });`,
    ].join("\n");
    const ownerFile = path.join(root, owner);
    const result = await transform.call(
      { environment: { name: "rsc", config: { root, build: {} } } },
      code,
      ownerFile,
    );
    expect(result?.code).toContain("cssModule");

    const css = store.get(toSlash(ownerFile))?.get("google") ?? "";
    const mono = css.indexOf("__font_roboto_mono_");
    const inter = css.indexOf("__font_inter_");
    expect(mono).toBeGreaterThan(-1);
    expect(inter).toBeGreaterThan(mono);
  });

  it("names its generated bindings apart from the owner's own", async () => {
    // A module may declare any binding; the preload imports it is given must
    // not redeclare one.
    const store = createFontCssStore();
    const plugin = createGoogleFontsPlugin("/shims/font-google.js", "/shims", { store });
    initPlugin(plugin, { command: "build", root });
    mockGoogleFontsCSS(
      "/* latin */\n@font-face { font-family: 'Inter'; src: url(https://fonts.gstatic.com/s/inter/v1/a.woff2) format('woff2'); }",
    );
    mockGoogleFontFiles();

    const transform = unwrapHook(plugin.transform);
    const owner = "app/layout.tsx";
    const code = [
      `import { Inter } from 'next/font/google';`,
      `const __vinext_google_font_preload_0 = 2;`,
      `const inter = Inter({ weight: '400', subsets: ['latin'], _vinextOwner: ${JSON.stringify(owner)} });`,
    ].join("\n");
    const result = await transform.call(
      { environment: { name: "rsc", config: { root, build: {} } } },
      code,
      path.join(root, owner),
    );

    expect(result?.code).toContain("cssModule");
    expect(result?.code).toMatch(/import __vinext_google_font_preload_0_ from /);
  });

  it("names the cached files by valid CSS URLs from an owner outside a root with spaces", async () => {
    // An owner outside the root (a workspace package) reaches the cache
    // through the root's own path, here with a space and parentheses in it,
    // which an unquoted `url()` can't hold.
    const spacedRoot = path.join(import.meta.dirname, ".test-font-root css (module)");
    const ownerFile = path.join(import.meta.dirname, ".test-font-outside-owner", "fonts.ts");
    try {
      const store = createFontCssStore();
      const plugin = createGoogleFontsPlugin("/shims/font-google.js", "/shims", { store });
      initPlugin(plugin, { command: "build", root: spacedRoot });
      mockGoogleFontsCSS(
        "/* latin */\n@font-face { font-family: 'Inter'; src: url(https://fonts.gstatic.com/s/inter/v1/a.woff2) format('woff2'); }",
      );
      mockGoogleFontFiles();

      const code = [
        `import { Inter } from 'next/font/google';`,
        `const inter = Inter({ weight: '400', subsets: ['latin'], _vinextOwner: "../fonts.ts" });`,
      ].join("\n");
      await unwrapHook(plugin.transform).call(
        { environment: { name: "rsc", config: { root: spacedRoot, build: {} } } },
        code,
        ownerFile,
      );

      const css = store.get(toSlash(ownerFile))?.get("google") ?? "";
      // Each `url(` must open a quoted string or a URL token: no whitespace,
      // quotes or parentheses unescaped (CSS Syntax §4.3.6).
      const urls = [...css.matchAll(/url\(/g)].map(({ index }) => {
        const match = /^url\((?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|([^\s"'()\\]*))\)/.exec(
          css.slice(index),
        );
        expect(match, css.slice(index, index + 120)).not.toBeNull();
        return (match![1] ?? match![2] ?? match![3]).replace(/\\(.)/g, "$1");
      });
      expect(urls).toHaveLength(1);
      expect(fs.existsSync(path.resolve(path.dirname(ownerFile), urls[0]))).toBe(true);
    } finally {
      fs.rmSync(spacedRoot, { recursive: true, force: true });
    }
  });
});

describe("Google font files copied to _vinext_fonts", () => {
  const root = path.join(import.meta.dirname, ".test-font-root-served-files");

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const transformIn = async (
    plugin: ReturnType<typeof createGoogleFontsPlugin>,
    environment: string,
    owner: string | null,
  ) => {
    mockGoogleFontsCSS(
      "/* latin */\n@font-face { font-family: 'Inter'; src: url(https://fonts.gstatic.com/s/inter/v1/a.woff2) format('woff2'); }",
    );
    mockGoogleFontFiles();
    const ownerOption = owner ? `, _vinextOwner: ${JSON.stringify(owner)}` : "";
    const code = [
      `import { Inter } from 'next/font/google';`,
      `const inter = Inter({ weight: '400', subsets: ['latin']${ownerOption} });`,
    ].join("\n");
    return unwrapHook(plugin.transform).call(
      { environment: { name: environment, config: { root, build: {} } } },
      code,
      path.join(root, owner ?? "pages/index.tsx"),
    );
  };
  const writeBundleIn = (
    plugin: ReturnType<typeof createGoogleFontsPlugin>,
    environment: string,
    dir?: string,
  ) =>
    unwrapHook(plugin.writeBundle).call(
      { environment: { name: environment, config: { build: {} } } },
      { dir },
    );
  const servedFiles = (dir: string) =>
    fs.existsSync(dir)
      ? fs.readdirSync(dir, { recursive: true }).filter((file) => String(file).endsWith(".woff2"))
      : [];

  it("copies the files of runtime calls only, not those of CSS module calls", async () => {
    // A CSS module call's files ship as Vite assets: copying them too would
    // ship each twice.
    const plugin = createGoogleFontsPlugin("/shims/font-google.js", "/shims", {
      store: createFontCssStore(),
    });
    initPlugin(plugin, { command: "build", root });
    expect((await transformIn(plugin, "rsc", "app/layout.tsx"))?.code).toContain("cssModule");
    const clientOut = path.join(root, "dist", "client");
    await writeBundleIn(plugin, "client", clientOut);
    expect(servedFiles(path.join(clientOut, "_next", "static", "_vinext_fonts"))).toEqual([]);

    // A call left with the runtime, transformed after the client build (the
    // SSR build), is copied into the client output.
    expect((await transformIn(plugin, "ssr", null))?.code).not.toContain("cssModule");
    await writeBundleIn(plugin, "ssr", path.join(root, "dist", "server"));
    expect(servedFiles(path.join(clientOut, "_next", "static", "_vinext_fonts"))).toHaveLength(1);
  });

  it("copies an auxiliary build's files to the directory it is given", async () => {
    // The hybrid Pages server build has no client build of its own.
    const servedDir = path.join(root, "dist", "client", "_next", "static", "_vinext_fonts");
    const plugin = createGoogleFontsPlugin("/shims/font-google.js", "/shims", undefined, {
      dir: servedDir,
    });
    initPlugin(plugin, { command: "build", root });
    await transformIn(plugin, "ssr", null);
    await writeBundleIn(plugin, "ssr", path.join(root, "dist", "server"));
    expect(servedFiles(servedDir)).toHaveLength(1);
  });
});

// ── fetchAndCacheFont integration ─────────────────────────────

describe("fetchAndCacheFont", () => {
  const root = path.join(import.meta.dirname, ".test-fetch-root");

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("fetches Inter font CSS and downloads woff2 files", async () => {
    // Use the plugin's transform which internally calls fetchAndCacheFont
    const plugin = getGoogleFontsPlugin();
    initPlugin(plugin, { command: "build", root });

    mockGoogleFontsCSS(
      [
        "@font-face {",
        "  font-family: 'Inter';",
        "  src: url(https://fonts.gstatic.com/s/inter/v19/inter-latin-400.woff2) format('woff2');",
        "}",
      ].join("\n"),
    );
    mockGoogleFontFiles();

    const transform = unwrapHook(plugin.transform);
    const code = [
      `import { Inter } from 'next/font/google';`,
      `const inter = Inter({ weight: ['400'], subsets: ['latin'] });`,
    ].join("\n");

    const result = await transform.call(plugin, code, "/app/layout.tsx");
    expect(result).not.toBeNull();

    // Verify the transformed code contains self-hosted CSS with @font-face
    expect(result.code).toContain("selfHostedCSS");
    expect(result.code).toContain("@font-face");
    expect(result.code).toContain("Inter");
    // Should reference local file paths, not googleapis.com CDN
    expect(result.code).not.toContain("fonts.gstatic.com");
    expect(result.code).toContain(".woff2");
  }, 15000);

  describe("cache stylesheet", () => {
    const fontCSS = [
      "/* cyrillic */",
      "@font-face {",
      "  font-family: 'Inter';",
      "  src: url(https://fonts.gstatic.com/s/inter/v19/inter-cyrillic-400.woff2) format('woff2');",
      "  unicode-range: U+0301, U+0400-045F;",
      "}",
      "/* latin */",
      "@font-face {",
      "  font-family: 'Inter';",
      "  src: url(https://fonts.gstatic.com/s/inter/v19/inter-latin-400.woff2) format('woff2');",
      "  unicode-range: U+0000-00FF;",
      "}",
    ].join("\n");
    const code = [
      `import { Inter } from 'next/font/google';`,
      `const inter = Inter({ weight: ['400'], subsets: ['latin'] });`,
    ].join("\n");
    const cacheDir = path.join(root, ".vinext", "fonts");

    // Each plugin instance has its own in-memory cache, so a fresh one is the
    // equivalent of a new dev server or build reading `.vinext/fonts/`.
    async function transformWithFreshPlugin(pluginRoot = root) {
      const plugin = getGoogleFontsPlugin();
      initPlugin(plugin, { command: "build", root: pluginRoot });
      return unwrapHook(plugin.transform).call(plugin, code, "/app/layout.tsx");
    }

    async function populateCache(): Promise<string> {
      mockGoogleFontsCSS(fontCSS);
      mockGoogleFontFiles();
      await transformWithFreshPlugin();
      const fontDirName = fs.readdirSync(cacheDir).find((d) => d.startsWith("inter-"));
      if (!fontDirName) throw new Error("font cache was not written");
      return fontDirName;
    }

    function goOffline() {
      server.use(http.get("https://fonts.googleapis.com/*", () => HttpResponse.error()));
    }

    it("holds no filesystem path", async () => {
      const fontDirName = await populateCache();

      const fontDir = path.join(cacheDir, fontDirName);
      const cached = fs.readFileSync(path.join(fontDir, CACHED_STYLESHEET), "utf-8");
      expect(cached).not.toContain(toSlash(root));
      const references = [...cached.matchAll(/url\(([^)]+)\)/g)].map((match) => match[1]);
      expect(references).toHaveLength(2);
      const prefix = `__VINEXT_FONT_CACHE_DIR__/${fontDirName}/`;
      for (const reference of references) {
        expect(reference.startsWith(prefix)).toBe(true);
        expect(fs.existsSync(path.join(fontDir, reference.slice(prefix.length)))).toBe(true);
      }
    });

    it("is read back from disk with served URLs, without refetching", async () => {
      const fontDirName = await populateCache();
      const fonts = mockGoogleFontsCSS("", { status: 500 });

      const result = await transformWithFreshPlugin();

      expect(fonts.count()).toBe(0);
      expect(result.code).toContain(`url(/_next/static/_vinext_fonts/${fontDirName}/inter-`);
      expect(result.code).not.toContain("__VINEXT_FONT_CACHE_DIR__");
      expect(result.code).not.toContain(toSlash(root));
    });

    it("serves fonts cached by the checkout's previous location", async () => {
      // The whole `.vinext/` moves with the checkout (or is restored from a
      // CI or Docker cache), so the cache was written from a different root.
      const fontDirName = await populateCache();
      const moved = `${root}-moved`;
      fs.rmSync(moved, { recursive: true, force: true });
      fs.renameSync(root, moved);
      try {
        goOffline();

        const result = await transformWithFreshPlugin(moved);

        expect(result.code).toContain(`url(/_next/static/_vinext_fonts/${fontDirName}/inter-`);
        expect(result.code).not.toContain(toSlash(root));
      } finally {
        fs.rmSync(moved, { recursive: true, force: true });
      }
    });

    it("refetches instead of reading a stylesheet from an earlier vinext", async () => {
      // Before the token form, `style.css` held the writing checkout's
      // absolute paths. A `.vinext/` kept across an upgrade still has it.
      const fontDirName = await populateCache();
      const fontDir = path.join(cacheDir, fontDirName);
      const current = path.join(fontDir, CACHED_STYLESHEET);
      const tokenForm = fs.readFileSync(current, "utf-8");
      fs.rmSync(current);
      fs.writeFileSync(
        path.join(fontDir, "style.css"),
        tokenForm.replaceAll(
          "__VINEXT_FONT_CACHE_DIR__",
          toSlash(path.join(root, "old", ".vinext", "fonts")),
        ),
      );
      const fonts = mockGoogleFontsCSS(fontCSS);

      const result = await transformWithFreshPlugin();

      expect(fonts.count()).toBe(1);
      expect(result.code).toContain(`url(/_next/static/_vinext_fonts/${fontDirName}/inter-`);
      expect(result.code).not.toContain(toSlash(root));
      expect(fs.readFileSync(current, "utf-8")).toContain("__VINEXT_FONT_CACHE_DIR__");
    });

    it("refetches a stylesheet that named an extensionless WOFF2 URL .ttf", async () => {
      // `style-q7f3kd.css` predates format-hint extensions, so a `.vinext/`
      // kept across an upgrade still points this URL at a `.ttf` file.
      const fontUrl = "https://fonts.gstatic.com/l/font?kit=a%2Bb%25c=d&skey=test&v=v20";
      const extensionlessCSS = `/* latin */\n@font-face {\n  font-family: 'Inter';\n  src: url(${fontUrl}) format('woff2');\n}`;
      mockGoogleFontsCSS(extensionlessCSS);
      mockGoogleFontFiles();
      await transformWithFreshPlugin();
      const fontDirName = fs.readdirSync(cacheDir).find((d) => d.startsWith("inter-"))!;
      const fontDir = path.join(cacheDir, fontDirName);
      fs.rmSync(path.join(fontDir, CACHED_STYLESHEET));
      fs.writeFileSync(path.join(fontDir, "inter-old.ttf"), "font");
      fs.writeFileSync(
        path.join(fontDir, "style-q7f3kd.css"),
        extensionlessCSS.replace(fontUrl, `__VINEXT_FONT_CACHE_DIR__/${fontDirName}/inter-old.ttf`),
      );
      const fonts = mockGoogleFontsCSS(extensionlessCSS);

      const result = await transformWithFreshPlugin();

      expect(fonts.count()).toBe(1);
      expect(result.code).not.toContain("inter-old.ttf");
      expect(result.code).toMatch(
        new RegExp(
          `url\\(/_next/static/_vinext_fonts/${fontDirName}/inter-[0-9a-f]{8}\\.woff2\\) format\\('woff2'\\)`,
        ),
      );
    });

    const failedDownloads = [
      ["an HTTP error", 503],
      // `Response.ok` is true for a bodyless 204 too.
      ["an empty body", 204],
    ] as const;

    function failFontDownloads(status: number) {
      server.use(http.get("https://fonts.gstatic.com/*", () => new HttpResponse(null, { status })));
    }

    it.each(failedDownloads)(
      "is not written when a font file download returns %s",
      async (_label, status) => {
        // A cached stylesheet is trusted from then on, so one naming a file
        // that never arrived would break that font on every later build.
        mockGoogleFontsCSS(fontCSS);
        failFontDownloads(status);

        const result = await transformWithFreshPlugin();

        expect(result.code).not.toContain("selfHostedCSS");
        const fontDirName = fs.readdirSync(cacheDir).find((d) => d.startsWith("inter-"));
        const files = fs.readdirSync(path.join(cacheDir, fontDirName!));
        expect(files).not.toContain(CACHED_STYLESHEET);
        expect(files.filter((file) => file.endsWith(".woff2"))).toEqual([]);
      },
    );

    const emptyStylesheets = [
      ["an empty 200", 200],
      ["a bodyless 204", 204],
    ] as const;

    function serveEmptyStylesheet(status: number) {
      server.use(
        http.get(
          "https://fonts.googleapis.com/*",
          () => new HttpResponse(status === 204 ? null : "", { status }),
        ),
      );
    }

    it.each(emptyStylesheets)("is not written when Google returns %s", async (_label, status) => {
      serveEmptyStylesheet(status);

      const result = await transformWithFreshPlugin();

      expect(result.code).not.toContain("selfHostedCSS");
      const cachedStylesheets = fs.existsSync(cacheDir)
        ? fs
            .readdirSync(cacheDir, { recursive: true })
            .filter((file) => String(file).endsWith(CACHED_STYLESHEET))
        : [];
      expect(cachedStylesheets).toEqual([]);
    });

    it.skipIf(process.platform === "win32")(
      "still self-hosts when the stylesheet cannot be cached",
      async () => {
        // A read-only cache (for example one mounted into a container) that
        // already holds the font files: the refetch downloads nothing and
        // only the stylesheet write fails.
        const fontDirName = await populateCache();
        const fontDir = path.join(cacheDir, fontDirName);
        fs.rmSync(path.join(fontDir, CACHED_STYLESHEET));
        mockGoogleFontsCSS(fontCSS);
        fs.chmodSync(fontDir, 0o555);
        try {
          const result = await transformWithFreshPlugin();

          expect(result.code).toContain(`url(/_next/static/_vinext_fonts/${fontDirName}/inter-`);
          expect(fs.readdirSync(fontDir).filter((file) => file.includes(".tmp"))).toEqual([]);
        } finally {
          fs.chmodSync(fontDir, 0o755);
        }
      },
    );
  });
});

// ── Served URL rewrite for cached Google Fonts CSS ────────────

describe("_rewriteCachedFontCssToServedUrls", () => {
  // Regression for a bug where self-hosted next/font/google built by vinext
  // emitted absolute dev-machine filesystem paths into every preload path
  // — the <style data-vinext-fonts> @font-face src: url(), the HTML body's
  // <link rel="preload"> tags, and the HTTP Link: response header. In
  // production this caused high-priority 404s
  // (`<origin>/home/user/project/.vinext/fonts/...`) on every request.
  //
  // The cached CSS names each file behind a fixed token instead of a
  // filesystem path, and the token is replaced with the served URL
  // namespace `/_next/static/_vinext_fonts` before the CSS string is handed
  // off to the bundle. The plugin's writeBundle hook then copies the cached
  // font files into the matching `dist/client/_next/static/_vinext_fonts/`
  // location so the rewritten URLs actually resolve against the origin.

  it("replaces every cache token with the served URL and leaves the rest intact", () => {
    const css = [
      "/* cyrillic */",
      "@font-face {",
      "  font-family: 'Geist';",
      "  src: url(__VINEXT_FONT_CACHE_DIR__/geist-4db05770f54f/geist-8e42e564.woff2) format('woff2');",
      "  unicode-range: U+0301, U+0400-045F;",
      "}",
      "/* latin */",
      "@font-face {",
      "  font-family: 'Geist';",
      "  src: url(__VINEXT_FONT_CACHE_DIR__/geist-4db05770f54f/geist-bd9fc9d8.woff2) format('woff2');",
      "  unicode-range: U+0000-00FF;",
      "}",
    ].join("\n");

    expect(rewriteCachedFontCssToServedUrls(css)).toBe(
      css.replaceAll("__VINEXT_FONT_CACHE_DIR__", "/_next/static/_vinext_fonts"),
    );
  });

  it("is a no-op when the CSS has no cache token", () => {
    const css = "@font-face { font-family: 'Inter'; src: url(/cached.woff2); }";
    expect(rewriteCachedFontCssToServedUrls(css)).toBe(css);
  });

  it("uses a custom assetsDir when passed through from plugin state", () => {
    // Regression for a bug where the helper hardcoded the default
    // assets directory into the URL prefix while the `writeBundle`
    // hook read the real `envConfig.build.assetsDir` from Vite — a user
    // who customized `build.assetsDir` (e.g. to `"static"`) would see
    // the embedded CSS point at `/_next/static/_vinext_fonts/...` while
    // the physical files landed in `<outDir>/static/_vinext_fonts/...`,
    // so every preload would 404 in production.
    const css = "src: url(__VINEXT_FONT_CACHE_DIR__/geist-abc/geist-def.woff2) format('woff2');";

    const out = rewriteCachedFontCssToServedUrls(css, "static");

    expect(out).toBe("src: url(/static/_vinext_fonts/geist-abc/geist-def.woff2) format('woff2');");
  });

  it("falls back to the default assetsDir when an empty string is passed", () => {
    // Guard against a misconfigured environment passing `""` — never
    // construct a URL of the form `//`.
    const css = "src: url(__VINEXT_FONT_CACHE_DIR__/geist/a.woff2);";

    expect(rewriteCachedFontCssToServedUrls(css, "")).toBe(
      "src: url(/_next/static/_vinext_fonts/geist/a.woff2);",
    );
  });
});

// ── parseStaticObjectLiteral security tests ───────────────────

describe("parseStaticObjectLiteral", () => {
  it("parses simple object with string values", () => {
    const result = parseStaticObjectLiteral(`{ weight: '400', display: 'swap' }`);
    expect(result).toEqual({ weight: "400", display: "swap" });
  });

  it("parses object with array of strings", () => {
    const result = parseStaticObjectLiteral(`{ weight: ['400', '700'], subsets: ['latin'] }`);
    expect(result).toEqual({ weight: ["400", "700"], subsets: ["latin"] });
  });

  it("parses object with double-quoted strings", () => {
    const result = parseStaticObjectLiteral(`{ weight: "400" }`);
    expect(result).toEqual({ weight: "400" });
  });

  it("parses object with trailing comma", () => {
    const result = parseStaticObjectLiteral(`{ weight: '400', }`);
    expect(result).toEqual({ weight: "400" });
  });

  it("parses object with numeric values", () => {
    const result = parseStaticObjectLiteral(`{ size: 16 }`);
    expect(result).toEqual({ size: 16 });
  });

  it("parses object with boolean values", () => {
    const result = parseStaticObjectLiteral(`{ preload: true }`);
    expect(result).toEqual({ preload: true });
  });

  it("parses object with quoted keys", () => {
    const result = parseStaticObjectLiteral(`{ 'weight': '400' }`);
    expect(result).toEqual({ weight: "400" });
  });

  it("parses empty object", () => {
    const result = parseStaticObjectLiteral(`{}`);
    expect(result).toEqual({});
  });

  it("parses nested objects", () => {
    const result = parseStaticObjectLiteral(`{ axes: { wght: 400 } }`);
    expect(result).toEqual({ axes: { wght: 400 } });
  });

  // ── Security: these must all return null ──

  it("rejects function calls (code execution)", () => {
    const result = parseStaticObjectLiteral(
      `{ weight: require('child_process').execSync('whoami') }`,
    );
    expect(result).toBeNull();
  });

  it("rejects template literals", () => {
    const result = parseStaticObjectLiteral("{ weight: `${process.env.HOME}` }");
    expect(result).toBeNull();
  });

  it("rejects identifier references", () => {
    const result = parseStaticObjectLiteral(`{ weight: myVar }`);
    expect(result).toBeNull();
  });

  it("rejects computed property keys", () => {
    const result = parseStaticObjectLiteral(`{ [Symbol.toPrimitive]: '400' }`);
    expect(result).toBeNull();
  });

  it("rejects spread elements", () => {
    const result = parseStaticObjectLiteral(`{ ...evil }`);
    expect(result).toBeNull();
  });

  it("rejects new expressions", () => {
    const result = parseStaticObjectLiteral(`{ weight: new Function('return 1')() }`);
    expect(result).toBeNull();
  });

  it("rejects IIFE in values", () => {
    const result = parseStaticObjectLiteral(`{ weight: (() => { process.exit(1) })() }`);
    expect(result).toBeNull();
  });

  it("rejects import() expressions", () => {
    const result = parseStaticObjectLiteral(`{ weight: import('fs') }`);
    expect(result).toBeNull();
  });

  it("returns null for invalid syntax", () => {
    const result = parseStaticObjectLiteral(`{ not valid javascript `);
    expect(result).toBeNull();
  });

  it("returns null for non-object expressions", () => {
    const result = parseStaticObjectLiteral(`"just a string"`);
    expect(result).toBeNull();
  });
});
