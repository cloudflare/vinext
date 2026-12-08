import { buildGoogleFontsUrl as buildUrlFromAxes } from "../build/google-fonts/build-url.js";
import {
  addOwnedFontEntry,
  addOwnedFontPreload,
  escapeCSSString,
  formatFontClassRule,
  isPreloadableFontUrl,
  listOwnedFontEntries,
  resolveSingleFaceStyle,
  runWithFontOwner,
  sanitizeCSSVarName,
  sanitizeFallback,
  type FontOwners,
  type FontPreload,
  type FontStyle,
  type OwnedFontCollection,
} from "./font-utils.js";

/**
 * next/font/google shim
 *
 * Provides a compatible shim for Next.js Google Fonts.
 *
 * Two modes:
 * 1. **CDN mode** (fallback for dynamic options): Loads fonts from the Google
 *    Fonts CDN via <link> tags.
 * 2. **Self-hosted mode** (static calls, dev + production build): The
 *    vinext:google-fonts Vite plugin fetches font CSS + .woff2 files at build
 *    time, caches them locally, writes the @font-face CSS as an external
 *    stylesheet, and injects its URL plus a subset-filtered preload list.
 *    No requests to Google at runtime.
 *
 * Usage:
 *   import { Inter } from 'next/font/google';
 *   const inter = Inter({ subsets: ['latin'], weight: ['400', '700'] });
 *   // inter.className -> stable CSS class for this font/options pair
 *   // inter.style -> { fontFamily: "'Inter', 'Inter Fallback'", fontStyle: "normal" }
 *   // inter.variable -> CSS class that sets the font CSS variable when requested
 */

// Module-level state shared across all module instances via globalThis.
// Vite's multi-environment dev mode can load this shim more than once
// (e.g., once per environment, or via different resolved IDs), giving each
// module copy its own freshly-initialized closure variables. The fontLoader
// call site and the SSR getSSRFontStyles() reader can land on different
// copies, so the reader sees an empty array even though the loader pushed.
// Backing every piece of mutable state with a `Symbol.for` slot on
// globalThis collapses the copies onto a single shared store.
const _INJECTED_FONTS_KEY = Symbol.for("vinext.font.injectedFonts");
const _INJECTED_CLASS_RULES_KEY = Symbol.for("vinext.font.injectedClassRules");
const _INJECTED_VARIABLE_RULES_KEY = Symbol.for("vinext.font.injectedVariableRules");
const _INJECTED_SELF_HOSTED_KEY = Symbol.for("vinext.font.injectedSelfHosted");
const _SSR_FONT_STYLES_KEY = Symbol.for("vinext.font.ssrFontStyles");
const _SSR_FONT_URLS_KEY = Symbol.for("vinext.font.ssrFontUrls");
const _SSR_FONT_PRELOADS_KEY = Symbol.for("vinext.font.ssrFontPreloads");

type _FontGlobal = typeof globalThis & {
  [_INJECTED_FONTS_KEY]?: Set<string>;
  [_INJECTED_CLASS_RULES_KEY]?: Set<string>;
  [_INJECTED_VARIABLE_RULES_KEY]?: Set<string>;
  [_INJECTED_SELF_HOSTED_KEY]?: Set<string>;
  [_SSR_FONT_STYLES_KEY]?: OwnedFontCollection<string>;
  [_SSR_FONT_URLS_KEY]?: OwnedFontCollection<string>;
  [_SSR_FONT_PRELOADS_KEY]?: OwnedFontCollection<FontPreload>;
};
const _g = globalThis as _FontGlobal;

const injectedFonts = (_g[_INJECTED_FONTS_KEY] ??= new Set<string>());

type CssVariable = `--${string}`;

export type FontOptions<T extends CssVariable | undefined = CssVariable | undefined> = {
  weight?: string | string[];
  style?: string | string[];
  subsets?: string[];
  display?: string;
  preload?: boolean;
  fallback?: string[];
  adjustFontFallback?: boolean | string;
  variable?: T;
  axes?: string[];
};

export type FontResult = {
  className: string;
  style: FontStyle;
  variable?: string;
};

type InternalGoogleFontRuntimeOptions = {
  /**
   * Served URL of the external `@font-face` stylesheet written by the build
   * plugin (`/<assetsDir>/_vinext_fonts/<family>-<hash>/font.<hash>.css`).
   * Preferred over `selfHostedCSS`: the CSS stays out of the HTML and the
   * bundle, and the browser/CDN can cache it (issue #1897).
   */
  selfHostedCSSUrl?: string;
  /**
   * Subset-filtered font file URLs to emit as `<link rel="preload">`.
   * Computed at build time from the `/* subset *\/` comments in the Google
   * Fonts CSS against the caller's `subsets` option; empty when
   * `preload: false`.
   */
  preloadUrls?: string[];
  /**
   * Inline @font-face CSS, used instead of `selfHostedCSSUrl` only when the
   * build could not write the stylesheet into the font cache.
   */
  selfHostedCSS?: string;
  adjustedFallbackCSS?: string;
  fontWeight?: number;
  fontStyle?: "normal" | "italic";
  /**
   * Set by the App Router RSC transform when the calling server module
   * imports this call's CSS as a CSS module (see `plugins/font-css.ts`), so
   * the server leaves its rules out of the documents' `<style>` and the RSC
   * payloads. Next.js' font loader likewise turns each call into a CSS
   * module (packages/next/src/build/webpack/loaders/next-font-loader).
   */
  cssModule?: boolean;
};

export type FontLoaderOptions<T extends CssVariable | undefined = CssVariable | undefined> =
  FontOptions<T> & {
    /**
     * Internal payload injected by the vinext:google-fonts transform after
     * metadata validation. Runtime must prefer these values over user options
     * because they represent the resolved Next-compatible face, including
     * metadata defaults such as italic-only families.
     */
    _vinext?: {
      font?: InternalGoogleFontRuntimeOptions;
    };
    /** The calling server module's owner key, injected by `vinext:font-owner`. */
    _vinextOwner?: string;
  };

/**
 * Convert a font family name to a CSS variable name.
 * e.g., "Inter" -> "--font-inter", "Roboto Mono" -> "--font-roboto-mono"
 */
function toVarName(family: string): string {
  return "--font-" + family.toLowerCase().replace(/\s+/g, "-");
}

function fontClassSegment(family: string): string {
  const segment = family
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return segment || "font";
}

function normalizeStringSetOption(value: string | string[] | undefined): string {
  if (!value) return "";
  const values = Array.isArray(value) ? value : [value];
  return [...new Set(values.map((item) => item.trim()).filter(Boolean))].sort().join(",");
}

function normalizeWeightOption(value: string | string[] | undefined): string {
  const normalized = normalizeStringSetOption(value);
  return normalized === "variable" ? "" : normalized;
}

function normalizeStyleOption(value: string | string[] | undefined): string {
  const values = new Set(
    (Array.isArray(value) ? value : value ? [value] : [])
      .map((item) => item.trim())
      .filter(Boolean),
  );
  const hasItalic = values.has("italic");
  const hasNormal = values.has("normal");
  if (!hasItalic) return "";
  return hasNormal ? "italic,normal" : "italic";
}

function normalizeFallbackOption(value: string[] | undefined): string {
  if (!value) return "";
  return value.map((item) => item.trim()).join(",");
}

function normalizeBooleanOption(value: boolean | undefined): string {
  if (value === undefined) return "";
  return value ? "1" : "0";
}

function normalizeStringOrBooleanOption(value: boolean | string | undefined): string {
  if (value === undefined) return "";
  return typeof value === "boolean" ? normalizeBooleanOption(value) : value;
}

function hashString(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36).padStart(7, "0");
}

function createFontIdentity(
  family: string,
  options: FontLoaderOptions,
  cssVarName: string,
  fallback: string[],
): string {
  return hashString(
    [
      family,
      cssVarName,
      normalizeWeightOption(options.weight),
      normalizeStyleOption(options.style),
      normalizeStringSetOption(options.subsets),
      options.display ?? "swap",
      normalizeBooleanOption(options.preload),
      normalizeFallbackOption(fallback),
      normalizeStringOrBooleanOption(options.adjustFontFallback),
      normalizeStringSetOption(options.axes),
      options._vinext?.font?.selfHostedCSS ?? "",
      options._vinext?.font?.selfHostedCSSUrl ?? "",
      options._vinext?.font?.fontWeight?.toString() ?? "",
      options._vinext?.font?.fontStyle ?? "",
    ].join("\0"),
  );
}

/**
 * Build a Google Fonts CSS URL.
 *
 * In production this code path is dead. The build plugin
 * (`vinext:google-fonts` in `src/plugins/fonts.ts`) statically resolves
 * each font call's axis values against the bundled metadata, fetches the
 * Google Fonts CSS, writes it as an external stylesheet, and injects its
 * URL as `_vinext.font.selfHostedCSSUrl` so the runtime never queries
 * Google. The shim only reaches this builder when the plugin's static
 * parser bails (dynamic options, eval-only shapes), which is dev-only.
 *
 * The dev fallback intentionally has no metadata: shipping the 388 KB
 * `font-data.json` to the Worker bundle would dwarf the rest of the shim,
 * and the production path already has the metadata-aware variant. The
 * tradeoff is that the dev fallback cannot resolve a variable font's
 * actual `wght` axis range. It emits no axis segment when no `weight` is
 * given, which makes Google return the default static face (200) instead
 * of the broken `:wght@100..900` URL that issue #885 reports.
 */
export function buildGoogleFontsUrl(family: string, options: FontOptions): string {
  const weights = options.weight
    ? Array.isArray(options.weight)
      ? options.weight
      : [options.weight]
    : [];
  const styles = options.style
    ? Array.isArray(options.style)
      ? options.style
      : [options.style]
    : [];

  const hasItalic = styles.includes("italic");
  const hasNormal = styles.includes("normal");
  // Google treats omitted ital as ital=0, so italic-only requests emit
  // ['1']; mixed requests emit ['0','1']; normal-only stays undefined so
  // the URL has no ital axis at all.
  const ital = hasItalic ? [...(hasNormal ? ["0"] : []), "1"] : undefined;

  // The dev fallback has no metadata, so the variable sentinel cannot be
  // resolved to the font's real axis range here. Drop it like empty options
  // instead of emitting the invalid Google Fonts URL `:wght@variable`.
  const normalizedWeights = weights.length === 1 && weights[0] === "variable" ? [] : weights;

  // Italic-only with no explicit weight still needs a wght value or the
  // ital axis has nowhere to attach in Google's URL grammar. Fall back to
  // '400' because every Google Font has it and it is the visible default.
  // The plugin's metadata-aware path covers the variable-font case in
  // production.
  const wght = normalizedWeights.length > 0 ? normalizedWeights : ital ? ["400"] : undefined;

  return buildUrlFromAxes(family, { wght, ital }, options.display ?? "swap");
}

/**
 * Inject a <link> tag for the font (client-side only).
 * On the server, we track font URLs for SSR head injection.
 */
function injectFontStylesheet(url: string): void {
  if (injectedFonts.has(url)) return;
  injectedFonts.add(url);

  if (typeof document !== "undefined") {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = url;
    document.head.appendChild(link);
  }
}

/** Track which className CSS rules have been injected. */
const injectedClassRules = (_g[_INJECTED_CLASS_RULES_KEY] ??= new Set<string>());

/**
 * Inject a CSS rule that maps a className to the exported font style.
 *
 * This is what makes `<div className={inter.className}>` apply the font.
 * Next.js generates equivalent rules at build time.
 *
 * In Next.js, the .className class sets font-family and any single
 * font-weight/font-style. CSS variables are handled separately by .variable.
 */
function injectClassNameRule(className: string, fontStyle: FontStyle): void {
  // On server, store the CSS for SSR injection under the calling module
  if (typeof document === "undefined") {
    addOwnedFontEntry(
      ssrFontStyles,
      `class:${className}`,
      formatFontClassRule(className, fontStyle),
    );
    return;
  }

  if (injectedClassRules.has(className)) return;
  injectedClassRules.add(className);
  const css = formatFontClassRule(className, fontStyle);

  // On client, inject a <style> tag
  const styleElement = document.createElement("style");
  styleElement.textContent = css;
  styleElement.setAttribute("data-vinext-font-class", className);
  document.head.appendChild(styleElement);
}

/**
 * The rule of a `variable` class. It only sets the CSS variable, not
 * font-family, as Next.js' `.variable` classes do.
 */
function formatVariableClassRule(
  variableClassName: string,
  cssVarName: string,
  fontFamily: string,
): string {
  return `.${variableClassName} { ${cssVarName}: ${fontFamily}; }\n`;
}

/** Track which variable class CSS rules have been injected. */
const injectedVariableRules = (_g[_INJECTED_VARIABLE_RULES_KEY] ??= new Set<string>());

/**
 * Inject a CSS rule that sets a CSS variable on an element.
 * This is what makes `<html className={inter.variable}>` set the CSS variable
 * that can be referenced by other styles (e.g., Tailwind's font-sans).
 *
 * In Next.js, the .variable class ONLY sets the CSS variable — it does NOT
 * set font-family. This is critical because apps commonly apply multiple
 * .variable classes to <body> (e.g., geistSans.variable + geistMono.variable).
 * If we also set font-family here, the last class wins due to CSS cascade,
 * causing all text to use that font (e.g., everything becomes monospace).
 */
function injectVariableClassRule(
  variableClassName: string,
  cssVarName: string,
  fontFamily: string,
): void {
  const css = formatVariableClassRule(variableClassName, cssVarName, fontFamily);

  // On server, store the CSS for SSR injection under the calling module
  if (typeof document === "undefined") {
    addOwnedFontEntry(ssrFontStyles, `variable:${variableClassName}`, css);
    return;
  }

  if (injectedVariableRules.has(variableClassName)) return;
  injectedVariableRules.add(variableClassName);

  // On client, inject a <style> tag
  const style = document.createElement("style");
  style.textContent = css;
  style.setAttribute("data-vinext-font-variable", variableClassName);
  document.head.appendChild(style);
}

// SSR: collect font class CSS for injection in <head>. Each entry remembers
// the modules that registered it, so a render carries only its own fonts.
const ssrFontStyles = (_g[_SSR_FONT_STYLES_KEY] ??= new Map());

/**
 * Get collected SSR font styles (used by the renderer): those registered by
 * the modules in `owners`, or every one without `owners`.
 * Note: We don't clear the collections because fonts are loaded at module
 * import time and need to persist across all requests in the Workers
 * environment.
 */
export function getSSRFontStyles(owners?: FontOwners): string[] {
  return listOwnedFontEntries(ssrFontStyles, owners);
}

// SSR: collect font URLs to inject in <head>
const ssrFontUrls = (_g[_SSR_FONT_URLS_KEY] ??= new Map());

/**
 * Get collected SSR font stylesheet URLs (used by the renderer), scoped to
 * `owners` like {@link getSSRFontStyles}.
 */
export function getSSRFontLinks(owners?: FontOwners): string[] {
  return listOwnedFontEntries(ssrFontUrls, owners);
}

// SSR: collect font file URLs for <link rel="preload"> injection (self-hosted Google fonts)
const ssrFontPreloads = (_g[_SSR_FONT_PRELOADS_KEY] ??= new Map());

/**
 * Get collected SSR font preload data (used by the renderer), scoped to
 * `owners` like {@link getSSRFontStyles}.
 * Returns an array of { href, type } objects for emitting
 * <link rel="preload" as="font" ...> tags.
 */
export function getSSRFontPreloads(owners?: FontOwners): FontPreload[] {
  return listOwnedFontEntries(ssrFontPreloads, owners);
}

/**
 * Collect build-selected font file URLs for preload link generation.
 * Only collects on the server (SSR). Deduplicates by href.
 */
function collectFontPreloads(urls: string[], sizeAdjusted: boolean): void {
  if (typeof document !== "undefined") return; // client-side, skip

  for (const href of urls) {
    // Root-relative, or absolute when Vite names an emitted font file on an
    // absolute `assetPrefix` (a CSS module call's preloads, see loadFont).
    if (isPreloadableFontUrl(href)) addOwnedFontPreload(ssrFontPreloads, href, sizeAdjusted);
  }
}

/** Track injected self-hosted @font-face blocks (deduplicate) */
const injectedSelfHosted = (_g[_INJECTED_SELF_HOSTED_KEY] ??= new Set<string>());

/**
 * Inject self-hosted @font-face CSS (from the build plugin).
 * This replaces the CDN <link> tag with inline CSS.
 */
function injectSelfHostedCSS(css: string): void {

  if (typeof document === "undefined") {
    // SSR: add to collected styles
    addOwnedFontEntry(ssrFontStyles, `face:${css}`, css);
    return;
  }

  if (injectedSelfHosted.has(css)) return;
  injectedSelfHosted.add(css);

  // Client: inject <style> tag
  const style = document.createElement("style");
  style.textContent = css;
  style.setAttribute("data-vinext-font-selfhosted", "true");
  document.head.appendChild(style);
}

/**
 * Reference the external self-hosted @font-face stylesheet written by the
 * build plugin. On the server the URL is collected for SSR head injection
 * (`<link rel="stylesheet">`); on the client a `<link>` tag is appended only
 * when the SSR-rendered document doesn't already contain one.
 */
function injectSelfHostedStylesheet(url: string): void {
  if (typeof document === "undefined") {
    // SSR: collect for head injection under the calling module. Every module
    // that loads the font registers, so each route's render links it.
    addOwnedFontEntry(ssrFontUrls, url, url);
    return;
  }

  if (injectedFonts.has(url)) return;
  injectedFonts.add(url);

  // Client: SSR already emitted the <link> in the initial HTML, so only
  // append one for client-only loads (e.g. a font added during HMR).
  if (document.querySelector(`link[rel="stylesheet"][href="${url}"]`)) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = url;
  document.head.appendChild(link);
}

type NextFont = Omit<FontResult, "variable"> & { variable?: undefined };
type NextFontWithVariable = Omit<NextFont, "variable"> & { variable: string };

export type FontLoader = <T extends CssVariable | undefined = undefined>(
  options?: FontLoaderOptions<T>,
) => T extends undefined ? NextFont : NextFontWithVariable;

/** What a loader call of `family` with `options` resolves to. */
function describeGoogleFont(family: string, options: FontLoaderOptions) {
  const internal = options._vinext?.font;
  const fallback = options.fallback ?? [];
  // The adjusted fallback family name must match the font-family emitted by
  // buildFallbackFontFace() in build/google-fonts/fallback-metrics.ts ('{family} Fallback').
  // Keep these two sites in sync to prevent silent fallback mismatches.
  const adjustedFallbackCSS =
    options.adjustFontFallback === false ? undefined : internal?.adjustedFallbackCSS;
  const adjustedFallback = adjustedFallbackCSS ? [`'${escapeCSSString(family)} Fallback'`] : [];
  // Sanitize each fallback name to prevent CSS injection via crafted values
  const fontFamily = [
    `'${escapeCSSString(family)}'`,
    ...adjustedFallback,
    ...fallback.map(sanitizeFallback),
  ].join(", ");
  // Validate CSS variable name — reject anything that could inject CSS.
  // Fall back to auto-generated name if invalid.
  const defaultVarName = toVarName(family);
  const cssVarName = options.variable
    ? (sanitizeCSSVarName(options.variable) ?? defaultVarName)
    : defaultVarName;
  const id = createFontIdentity(family, options, cssVarName, fallback);
  const classSegment = fontClassSegment(family);
  return {
    internal,
    adjustedFallbackCSS,
    fontFamily,
    cssVarName,
    className: `__font_${classSegment}_${id}`,
    // In Next.js, `variable` returns a CLASS NAME that sets the CSS variable.
    // Users apply this class to set the CSS variable on that element.
    variableClassName: `__variable_${classSegment}_${id}`,
    style: resolveSingleFaceStyle({
      fontFamily,
      weight: options.weight,
      style: options.style,
      internalWeight: internal?.fontWeight,
      internalStyle: internal?.fontStyle,
      google: true,
    }),
  };
}

/**
 * The CSS a self-hosted loader call registers: the `@font-face` rules
 * `fontFaceCSS` holds, its adjusted fallback face, and its class and variable
 * rules. The App Router RSC transform of `vinext:google-fonts` serves it as a
 * CSS module of the calling server module, as Next.js' font loader does.
 *
 * `options` carry the same `_vinext.font` payload the transform injects into
 * the call, so the class names here are the ones the call returns at runtime.
 * The faces come apart from it: the payload names the external stylesheet
 * (`selfHostedCSSUrl`) instead of carrying them.
 */
export function getGoogleFontCss(
  family: string,
  options: FontLoaderOptions,
  fontFaceCSS: string,
): string {
  const font = describeGoogleFont(family, options);
  return [
    fontFaceCSS,
    font.adjustedFallbackCSS,
    formatFontClassRule(font.className, font.style),
    options.variable
      ? formatVariableClassRule(font.variableClassName, font.cssVarName, font.fontFamily)
      : undefined,
  ]
    .filter((css): css is string => Boolean(css))
    .join("\n");
}

export function createFontLoader(family: string): FontLoader {
  return function fontLoader<T extends CssVariable | undefined = undefined>(
    options: FontLoaderOptions<T> = {},
  ): T extends undefined ? NextFont : NextFontWithVariable {
    return runWithFontOwner(options._vinextOwner, () => loadFont(options));
  };

  function loadFont<T extends CssVariable | undefined = undefined>(
    options: FontLoaderOptions<T>,
  ): T extends undefined ? NextFont : NextFontWithVariable {
    const {
      internal,
      adjustedFallbackCSS,
      fontFamily,
      cssVarName,
      className,
      variableClassName,
      style,
    } = describeGoogleFont(family, options);
    const result = {
      className,
      style,
      ...(options.variable ? { variable: variableClassName } : {}),
    } as T extends undefined ? NextFont : NextFontWithVariable;

    if (typeof document === "undefined" && internal?.cssModule) {
      // The calling server module imports this call's CSS as a CSS module
      // (see getGoogleFontCss), which a render links: only the preloads are
      // left to collect, still marked size-adjusted when a fallback face is.
      collectFontPreloads(internal.preloadUrls ?? [], Boolean(adjustedFallbackCSS));
      return result;
    }

    if (internal?.selfHostedCSSUrl) {
      // Self-hosted mode: reference the external @font-face stylesheet and
      // preload only the subset-filtered files the build plugin selected.
      // Preload collection runs outside the stylesheet dedupe so a second
      // loader call sharing the same stylesheet (same family/axes) but
      // requesting different subsets still contributes its preloads.
      injectSelfHostedStylesheet(internal.selfHostedCSSUrl);
      collectFontPreloads(internal.preloadUrls ?? [], Boolean(adjustedFallbackCSS));
    } else if (internal?.selfHostedCSS) {
      // Inline fallback when the build could not write the stylesheet
      collectFontPreloads(internal.preloadUrls ?? [], Boolean(adjustedFallbackCSS));
      injectSelfHostedCSS(internal.selfHostedCSS);
    } else {
      // CDN mode: inject <link> to Google Fonts
      const url = buildGoogleFontsUrl(family, options);
      injectFontStylesheet(url);

      // On SSR, collect the URL for head injection
      if (typeof document === "undefined") {
        addOwnedFontEntry(ssrFontUrls, url, url);
      }
    }

    if (adjustedFallbackCSS) {
      injectSelfHostedCSS(adjustedFallbackCSS);
    }

    // Inject a CSS rule that maps className to font-family.
    // This is what makes `<div className={inter.className}>` work.
    injectClassNameRule(className, style);

    if (options.variable) {
      // Inject a CSS rule for the variable class name.
      // This is what makes `<html className={inter.variable}>` set the CSS variable.
      injectVariableClassRule(variableClassName, cssVarName, fontFamily);
    }

    return result;
  }
}

// Export a Proxy that creates font loaders for any Google Font family.
// Usage: import { Inter } from 'next/font/google'
// The proxy intercepts property access and returns a loader for that font.
const googleFontLoaders: Record<string, FontLoader> = {};

const googleFonts = new Proxy(googleFontLoaders, {
  get(_target, prop: string | symbol) {
    if (typeof prop !== "string") return undefined;
    if (prop === "__esModule") return true;
    if (prop === "default") return googleFonts;
    // Convert export-style names to proper font family names:
    // - Underscores to spaces: "Roboto_Mono" -> "Roboto Mono"
    // - PascalCase to spaces:  "RobotoMono"  -> "Roboto Mono"
    const family = prop.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
    return createFontLoader(family);
  },
});

export default googleFonts;
