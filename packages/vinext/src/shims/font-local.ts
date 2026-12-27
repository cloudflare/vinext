/**
 * next/font/local shim
 *
 * Provides a runtime-compatible shim for Next.js local fonts.
 * Generates @font-face CSS declarations and returns an object
 * with className, style, and variable properties.
 *
 * Supports both client-side injection and SSR collection,
 * matching the patterns used by the Google font shim.
 *
 * Usage:
 *   import localFont from 'next/font/local';
 *   const myFont = localFont({ src: './my-font.woff2' });
 *   // myFont.className -> unique CSS class
 *   // myFont.style -> { fontFamily: "'__local_font_0', sans-serif" }
 *   // myFont.variable -> generated class name when requested
 */
import { fnv1a64 } from "../utils/hash.js";
import {
  addOwnedFontEntry,
  escapeCSSString,
  formatFontClassRule,
  getFontMimeType,
  cssModuleFontPreloadUrl,
  isPreloadableFontUrl,
  listOwnedFontEntries,
  resolveSingleFaceStyle,
  runWithFontOwner,
  sanitizeCSSVarName,
  sanitizeFallback,
  sanitizeFontDescriptorValue,
  type FontOwners,
  type FontStyle,
  type OwnedFontCollection,
} from "./font-utils.js";

/**
 * Validate a CSS property name for use in declarations.
 *
 * Only allows standard CSS property names (lowercase letters and hyphens)
 * and custom properties (--prefixed). Rejects anything that could inject
 * CSS rules via crafted property names.
 */
function sanitizeCSSProperty(prop: string): string | undefined {
  if (/^(--)?[a-zA-Z][a-zA-Z0-9-]*$/.test(prop)) return prop;
  return undefined;
}

/** The class identity `vinext:local-fonts` computed for a statically analysed call. */
function sanitizeInternalFontId(id: unknown): string | undefined {
  if (typeof id === "string" && /^[a-z0-9]+$/.test(id)) return id;
  return undefined;
}

function sanitizeInternalFontFamily(name: unknown): string | undefined {
  if (typeof name !== "string" || name.length === 0) return undefined;
  if (/^[$_a-zA-Z][$_a-zA-Z0-9]*$/.test(name)) return name;
  return undefined;
}

// Module-level state shared across all module instances via globalThis.
// Vite's multi-environment dev mode can load this shim more than once
// (e.g., once per environment, or via different resolved IDs), giving each
// module copy its own freshly-initialized closure variables. The localFont
// call site and the SSR getSSRFontStyles() reader can land on different
// copies, so the reader sees an empty array even though the loader pushed.
// Backing every piece of mutable state with a `Symbol.for` slot on
// globalThis collapses the copies onto a single shared store.
const _INJECTED_FONTS_KEY = Symbol.for("vinext.fontLocal.injectedFonts");
const _INJECTED_CLASS_RULES_KEY = Symbol.for("vinext.fontLocal.injectedClassRules");
const _INJECTED_VARIABLE_RULES_KEY = Symbol.for("vinext.fontLocal.injectedVariableRules");
const _INJECTED_ROOT_VARIABLES_KEY = Symbol.for("vinext.fontLocal.injectedRootVariables");
const _SSR_FONT_STYLES_KEY = Symbol.for("vinext.fontLocal.ssrFontStyles");
const _SSR_FONT_PRELOADS_KEY = Symbol.for("vinext.fontLocal.ssrFontPreloads");

type _FontLocalGlobal = typeof globalThis & {
  [_INJECTED_FONTS_KEY]?: Set<string>;
  [_INJECTED_CLASS_RULES_KEY]?: Set<string>;
  [_INJECTED_VARIABLE_RULES_KEY]?: Set<string>;
  [_INJECTED_ROOT_VARIABLES_KEY]?: Set<string>;
  [_SSR_FONT_STYLES_KEY]?: OwnedFontCollection<string>;
  [_SSR_FONT_PRELOADS_KEY]?: OwnedFontCollection<{ href: string; type: string }>;
};
const _g = globalThis as _FontLocalGlobal;

const injectedFonts = (_g[_INJECTED_FONTS_KEY] ??= new Set<string>());

type LocalFontSrc = {
  path: string;
  weight?: string;
  style?: string;
};

type CssVariable = `--${string}`;

export type LocalFontOptions<T extends CssVariable | undefined = CssVariable | undefined> = {
  src: string | LocalFontSrc | LocalFontSrc[];
  display?: string;
  weight?: string;
  style?: string;
  fallback?: string[];
  preload?: boolean;
  variable?: T;
  adjustFontFallback?: boolean | string;
  declarations?: Array<{ prop: string; value: string }>;
  _vinext?: {
    font?: {
      family?: unknown;
      /**
       * The class identity the App Router RSC transform gives a call whose
       * CSS is a CSS module, so the module names the same classes.
       */
      id?: unknown;
      /**
       * Set by the App Router RSC transform when the calling server module
       * imports this call's CSS as a CSS module.
       */
      cssModule?: unknown;
    };
  };
  /** The calling server module's owner key, injected by `vinext:font-owner`. */
  _vinextOwner?: string;
};

type FontResult = {
  className: string;
  style: FontStyle;
  variable?: string;
};

type NextFont = Omit<FontResult, "variable"> & { variable?: undefined };
type NextFontWithVariable = Omit<NextFont, "variable"> & { variable: string };

function generateFontFaceCSS(
  family: string,
  options: LocalFontOptions,
  sources: LocalFontSrc[],
): string {
  const display = options.display ?? "swap";
  const rules: string[] = [];

  for (const src of sources) {
    // Do not invent a default weight when neither level specifies one. The
    // @font-face descriptor defaults to `auto`; emitting `400` instead clamps
    // a variable font's `wght` axis. Next.js likewise omits it in this case.
    const configuredWeight = src.weight ?? options.weight;
    const weight =
      configuredWeight === undefined
        ? undefined
        : (sanitizeFontDescriptorValue(configuredWeight) ?? "400");
    const style = sanitizeFontDescriptorValue(src.style ?? options.style ?? "normal") ?? "normal";
    const format = src.path.endsWith(".woff2")
      ? "woff2"
      : src.path.endsWith(".woff")
        ? "woff"
        : src.path.endsWith(".ttf")
          ? "truetype"
          : src.path.endsWith(".otf")
            ? "opentype"
            : "woff2";

    rules.push(`@font-face {
  font-family: '${escapeCSSString(family)}';
  src: url('${escapeCSSString(src.path)}') format('${format}');
${weight === undefined ? "" : `  font-weight: ${weight};\n`}  font-style: ${style};
  font-display: ${display};
}`);
  }

  // Add extra declarations if provided — sanitize prop/value to prevent injection
  if (options.declarations) {
    for (const decl of options.declarations) {
      const safeProp = sanitizeCSSProperty(decl.prop);
      const safeValue = sanitizeFontDescriptorValue(decl.value);
      if (safeProp && safeValue) {
        rules.push(
          `@font-face { font-family: '${escapeCSSString(family)}'; ${safeProp}: ${safeValue}; }`,
        );
      }
    }
  }

  return rules.join("\n");
}

// SSR: collect font styles for injection in <head>. Each entry remembers the
// modules that registered it, so a render carries only its own fonts.
const ssrFontStyles = (_g[_SSR_FONT_STYLES_KEY] ??= new Map());

// SSR: collect font file URLs for <link rel="preload"> injection
const ssrFontPreloads = (_g[_SSR_FONT_PRELOADS_KEY] ??= new Map());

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

/**
 * Get collected SSR font preload data (used by the renderer), scoped to
 * `owners` like {@link getSSRFontStyles}.
 * Returns an array of { href, type } objects for emitting
 * <link rel="preload" as="font" ...> tags.
 */
export function getSSRFontPreloads(owners?: FontOwners): Array<{ href: string; type: string }> {
  return listOwnedFontEntries(ssrFontPreloads, owners);
}

function injectFontFaceCSS(css: string, id: string): void {
  // On server, store the CSS for SSR injection under the calling module
  if (typeof document === "undefined") {
    addOwnedFontEntry(ssrFontStyles, `face:${id}`, css);
    return;
  }

  if (injectedFonts.has(id)) return;
  injectedFonts.add(id);

  const style = document.createElement("style");
  style.textContent = css;
  style.setAttribute("data-vinext-font", id);
  document.head.appendChild(style);
}

/** Track which className CSS rules have been injected. */
const injectedClassRules = (_g[_INJECTED_CLASS_RULES_KEY] ??= new Set<string>());

/**
 * Inject a CSS rule that maps a className to the exported font style.
 *
 * This is what makes `<div className={font.className}>` apply the font.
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
  const style = document.createElement("style");
  style.textContent = css;
  style.setAttribute("data-vinext-font-class", className);
  document.head.appendChild(style);
}

/** The rule of a `variable` class, which only sets the CSS variable. */
function formatVariableClassRule(
  variableClassName: string,
  cssVarName: string,
  fontFamily: string,
): string {
  return `.${variableClassName} { ${cssVarName}: ${fontFamily}; }\n`;
}

/** The `:root` rule that sets a font's CSS variable throughout the page. */
function formatRootVariableRule(cssVarName: string, fontFamily: string): string {
  return `:root { ${cssVarName}: ${fontFamily}; }\n`;
}

/**
 * Store a `:root` variable rule for SSR injection under the calling module.
 * It is an entry of its own, emitted once per render, so a render gets the
 * first of its own fonts that claims the variable. A call whose other rules
 * are a CSS module registers it here too: in linked sheets the cascade would
 * make the last claimant win instead.
 */
function registerRootVariableRule(
  variableClassName: string,
  cssVarName: string,
  rootCss: string,
): void {
  addOwnedFontEntry(ssrFontStyles, `root:${variableClassName}`, rootCss, `root:${cssVarName}`);
}

/** Track which variable class CSS rules have been injected. */
const injectedVariableRules = (_g[_INJECTED_VARIABLE_RULES_KEY] ??= new Set<string>());

/** Track which :root CSS variable rules have been injected. */
const injectedRootVariables = (_g[_INJECTED_ROOT_VARIABLES_KEY] ??= new Set<string>());

/**
 * Inject a CSS rule that sets a CSS variable on an element.
 * This is what makes `<html className={font.variable}>` set the CSS variable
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
  // Only set the CSS variable — do NOT set font-family.
  // This matches Next.js behavior where .variable classes only define CSS variables.
  const variableCss = formatVariableClassRule(variableClassName, cssVarName, fontFamily);
  // Also inject at :root so CSS variable inheritance works throughout the page.
  // This ensures Tailwind utilities like `font-sans` that reference these
  // variables via var(--font-geist-sans) work correctly. The first font to
  // claim a variable name sets it.
  const rootCss = formatRootVariableRule(cssVarName, fontFamily);

  // On server, store the CSS for SSR injection under the calling module.
  if (typeof document === "undefined") {
    addOwnedFontEntry(ssrFontStyles, `variable:${variableClassName}`, variableCss);
    registerRootVariableRule(variableClassName, cssVarName, rootCss);
    return;
  }

  if (injectedVariableRules.has(variableClassName)) return;
  injectedVariableRules.add(variableClassName);

  let css = variableCss;
  if (!injectedRootVariables.has(cssVarName)) {
    injectedRootVariables.add(cssVarName);
    css += rootCss;
  }

  // On client, inject a <style> tag
  const style = document.createElement("style");
  style.textContent = css;
  style.setAttribute("data-vinext-font-variable", variableClassName);
  document.head.appendChild(style);
}

/**
 * Normalize the `src` option into a flat array of `{ path, weight?, style? }`.
 * Handles string, single object, and array forms.
 */
function normalizeSources(options: LocalFontOptions): LocalFontSrc[] {
  if (Array.isArray(options.src)) return options.src;
  if (typeof options.src === "string") return [{ path: options.src }];
  return [options.src];
}

/**
 * Derive a stable class identity from the inputs that affect the generated
 * font CSS. Next.js hashes the generated font CSS for the same reason: class
 * names must match across the RSC, SSR, and browser module graphs regardless
 * of which graph evaluates a font call first.
 */
function createLocalFontIdentity(
  options: LocalFontOptions,
  sources: LocalFontSrc[],
  internalFamily: string | undefined,
): string {
  return fnv1a64(
    JSON.stringify([
      internalFamily ?? "",
      sources.map((source) => [source.path, source.weight ?? "", source.style ?? ""]),
      options.display ?? "swap",
      options.weight ?? "",
      options.style ?? "",
      options.fallback ?? ["sans-serif"],
      options.variable ?? "",
      options.declarations?.map((declaration) => [declaration.prop, declaration.value]) ?? [],
    ]),
  );
}

/**
 * Collect font source URLs for preload link generation.
 * Only collects on the server (SSR). Deduplicates by href.
 */
function collectFontPreloads(sources: LocalFontSrc[], cssModule: boolean): void {
  if (typeof document !== "undefined") return; // client-side, skip

  for (const src of sources) {
    // Only collect root-relative or absolute URLs — relative paths would
    // resolve incorrectly from different page URLs. The vinext:local-fonts
    // Vite transform should have already resolved them to asset URLs.
    if (src.path && isPreloadableFontUrl(src.path)) {
      // Under the URL the call's CSS names.
      const href = cssModule ? cssModuleFontPreloadUrl(src.path) : src.path;
      addOwnedFontEntry(ssrFontPreloads, href, { href, type: getFontMimeType(href) });
    }
  }
}

function localFont<T extends CssVariable | undefined = undefined>(
  options: LocalFontOptions<T>,
): T extends undefined ? NextFont : NextFontWithVariable;
function localFont(options: LocalFontOptions): FontResult {
  return runWithFontOwner(options._vinextOwner, () => loadLocalFont(options));
}

/** What a `localFont` call with `options` resolves to. */
function describeLocalFont(options: LocalFontOptions) {
  const sources = normalizeSources(options);
  const internalFamily = sanitizeInternalFontFamily(options._vinext?.font?.family);
  const id =
    sanitizeInternalFontId(options._vinext?.font?.id) ??
    createLocalFontIdentity(options, sources, internalFamily);
  const singleSource = sources.length === 1 ? sources[0] : undefined;
  const family = internalFamily ?? `__local_font_${id}`;
  const fallback = options.fallback ?? ["sans-serif"];
  // Sanitize each fallback name to prevent CSS injection via crafted values
  const fontFamily = `'${family}', ${fallback.map(sanitizeFallback).join(", ")}`;
  const style = singleSource
    ? resolveSingleFaceStyle({
        fontFamily,
        weight: singleSource.weight ?? options.weight,
        style: singleSource.style ?? options.style,
      })
    : { fontFamily };
  return {
    sources,
    family,
    fontFamily,
    className: `__font_local_${id}`,
    // Validate CSS variable name — reject anything that could inject CSS
    cssVarName: options.variable ? sanitizeCSSVarName(options.variable) : undefined,
    // In Next.js, `variable` returns a CLASS NAME that sets the CSS variable.
    // Users apply this class to set the CSS variable on that element.
    variableClassName: `__variable_local_${id}`,
    style,
  };
}

/**
 * The CSS a `localFont` call registers: its `@font-face` rules, and its class
 * and variable class rules. The App Router RSC transform of
 * `vinext:local-fonts` serves it as a CSS module of the calling server module,
 * with the `src` paths as written, as Next.js' font loader does. The `:root`
 * variable rule is left out: the call registers it at runtime (see
 * registerRootVariableRule).
 */
export function getLocalFontCss(options: LocalFontOptions): string {
  const font = describeLocalFont(options);
  const css = [
    generateFontFaceCSS(font.family, options, font.sources),
    formatFontClassRule(font.className, font.style),
  ];
  if (font.cssVarName) {
    css.push(formatVariableClassRule(font.variableClassName, font.cssVarName, font.fontFamily));
  }
  return css.join("\n");
}

function loadLocalFont(options: LocalFontOptions): FontResult {
  const { sources, family, fontFamily, className, cssVarName, variableClassName, style } =
    describeLocalFont(options);

  // Collect font URLs for preload <link> tags (SSR only). Like Next.js's
  // local font loader, `preload` defaults to true and a falsy value leaves
  // the files out of the preloads.
  const { preload = true } = options;
  const cssModule = typeof document === "undefined" && Boolean(options._vinext?.font?.cssModule);
  if (preload) collectFontPreloads(sources, cssModule);

  // The calling server module's CSS module holds this call's CSS (see
  // getLocalFontCss), so a render links it instead. The `:root` variable rule
  // stays a runtime entry, so the first claimant of a variable still wins.
  if (cssModule) {
    if (cssVarName) {
      registerRootVariableRule(
        variableClassName,
        cssVarName,
        formatRootVariableRule(cssVarName, fontFamily),
      );
    }
    return { className, style, ...(cssVarName ? { variable: variableClassName } : {}) };
  }

  // Inject @font-face declarations
  const css = generateFontFaceCSS(family, options, sources);
  // The exposed family can repeat across modules; the generated class stays
  // unique for each localFont call and is the correct injection identity.
  injectFontFaceCSS(css, className);

  // Inject the className -> font-family CSS rule
  injectClassNameRule(className, style);

  // Inject a CSS rule for the variable class name if variable is specified.
  // This is what makes `<html className={font.variable}>` set the CSS variable.
  if (cssVarName) {
    injectVariableClassRule(variableClassName, cssVarName, fontFamily);
  }

  return {
    className,
    style,
    ...(cssVarName ? { variable: variableClassName } : {}),
  };
}

export default localFont;
