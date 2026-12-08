import { INLINE_FONT_HREFS_ATTRIBUTE } from "../client/browser-globals.js";

export type FontStyle = {
  fontFamily: string;
  fontWeight?: number;
  fontStyle?: string;
};

/** A font file the server renders a `<link rel="preload" as="font">` for. */
export type FontPreload = {
  href: string;
  type: string;
  /**
   * Whether a declaration loading this file uses a metric-adjusted fallback.
   * The Pages Router renders it as `data-next-font="size-adjust"` (or `""`),
   * like Next.js's _document, which reads the `-s` marker its font loaders
   * put in the file names of size-adjusted fonts (pages/_document.tsx).
   */
  sizeAdjusted?: boolean;
};

export type FontFaceStyleInput = {
  fontFamily: string;
  weight?: string | string[];
  style?: string | string[];
  internalWeight?: number;
  internalStyle?: string;
  google?: boolean;
};

/**
 * Whether a font URL can be preloaded from any page: root-relative, or an
 * absolute HTTP(S) URL, as Vite names assets on an absolute `assetPrefix`.
 * A relative path would resolve against each page's URL.
 */
export function isPreloadableFontUrl(href: string): boolean {
  return href.startsWith("/") || /^https?:\/\//i.test(href);
}

/**
 * Escape a string for safe interpolation inside a CSS single-quoted string.
 *
 * Prevents CSS injection by escaping characters that could break out of
 * a `'...'` CSS string context: backslashes, single quotes, and newlines.
 *
 * Used by font-google-base.ts, font-local.ts, and fallback-metrics.ts.
 */
export function escapeCSSString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\n/g, "\\a ")
    .replace(/\r/g, "\\d ");
}

/**
 * Validate a CSS custom property name (e.g. `--font-inter`).
 *
 * Custom properties must start with `--` and only contain alphanumeric
 * characters, hyphens, and underscores. Anything else could be used to
 * break out of the CSS declaration and inject arbitrary rules.
 *
 * Returns the name if valid, undefined otherwise.
 */
export function sanitizeCSSVarName(name: string): string | undefined {
  if (/^--[a-zA-Z0-9_-]+$/.test(name)) return name;
  return undefined;
}

/**
 * Sanitize a CSS font-family fallback name.
 *
 * Generic family names (sans-serif, serif, monospace, etc.) are used as-is.
 * Named families are wrapped in escaped quotes. This prevents injection via
 * crafted fallback values like `); } body { color: red; } .x {`.
 */
export function sanitizeFallback(name: string): string {
  // CSS generic font families — safe to use unquoted
  const generics = new Set([
    "serif",
    "sans-serif",
    "monospace",
    "cursive",
    "fantasy",
    "system-ui",
    "ui-serif",
    "ui-sans-serif",
    "ui-monospace",
    "ui-rounded",
    "emoji",
    "math",
    "fangsong",
  ]);
  const trimmed = name.trim();
  if (generics.has(trimmed)) return trimmed;
  // Wrap in single quotes with escaping to prevent CSS injection
  return `'${escapeCSSString(trimmed)}'`;
}

export function singleFontOptionValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    const values = new Set(value);
    return values.size === 1 ? value[0] : undefined;
  }
  return value;
}

export function sanitizeFontDescriptorValue(value: string): string | undefined {
  if (/[{};]|\/\*|\*\/|<\//i.test(value)) return undefined;
  return value;
}

export function resolveFontWeight(weight: string | string[] | undefined): number | undefined {
  const value = singleFontOptionValue(weight);
  if (!value || value.includes(" ")) return undefined;
  const numericWeight = Number(value);
  return Number.isFinite(numericWeight) ? numericWeight : undefined;
}

export function resolveFontStyle(style: string | string[] | undefined): string | undefined {
  const value = singleFontOptionValue(style);
  if (!value || value.includes(" ")) return undefined;
  return sanitizeFontDescriptorValue(value);
}

export function resolveGoogleFontStyle(style: string | string[] | undefined): string | undefined {
  if (style === undefined) return "normal";
  const value = singleFontOptionValue(style);
  if (!value) return undefined;
  if (value === "normal" || value === "italic") return value;
  return undefined;
}

export function resolveSingleFaceStyle(input: FontFaceStyleInput): FontStyle {
  const fontWeight = input.internalWeight ?? resolveFontWeight(input.weight);
  const internalStyle = input.internalStyle
    ? sanitizeFontDescriptorValue(input.internalStyle)
    : undefined;
  const fontStyle =
    internalStyle ??
    (input.google ? resolveGoogleFontStyle(input.style) : resolveFontStyle(input.style));

  return {
    fontFamily: input.fontFamily,
    ...(fontWeight !== undefined ? { fontWeight } : {}),
    ...(fontStyle ? { fontStyle } : {}),
  };
}

export function formatFontClassRule(className: string, style: FontStyle): string {
  const fontStyle = style.fontStyle ? sanitizeFontDescriptorValue(style.fontStyle) : undefined;
  const declarations = [
    `font-family: ${style.fontFamily}`,
    ...(style.fontWeight !== undefined ? [`font-weight: ${style.fontWeight}`] : []),
    ...(fontStyle ? [`font-style: ${fontStyle}`] : []),
  ];
  return `.${className} { ${declarations.join("; ")}; }\n`;
}

/**
 * Determine the preload `type` for a font file based on its extension.
 * Uses endsWith() only to avoid false positives from substring matches
 * (e.g. ".woff" matching ".woff2"). Matches Next.js, which emits
 * `font/${ext}` for every font preload (including `font/eot`).
 */
export function getFontMimeType(pathOrUrl: string): string {
  if (pathOrUrl.endsWith(".woff2")) return "font/woff2";
  if (pathOrUrl.endsWith(".woff")) return "font/woff";
  if (pathOrUrl.endsWith(".ttf")) return "font/ttf";
  if (pathOrUrl.endsWith(".otf")) return "font/otf";
  if (pathOrUrl.endsWith(".eot")) return "font/eot";
  return "font/woff2";
}

// The font stylesheet URLs collected during SSR, rendered as
// `<link rel="stylesheet">` by every router through `getSSRFontLinks()` in
// the Google font shim, scoped to the route's font owners. Both shims write to
// it, so it lives on a `Symbol.for` slot like the rest of the shims' shared
// state.
const _SSR_FONT_URLS_KEY = Symbol.for("vinext.font.ssrFontUrls");
type _FontUrlsGlobal = typeof globalThis & {
  [_SSR_FONT_URLS_KEY]?: OwnedFontCollection<string>;
};

/**
 * Load a font stylesheet: collected for the server-rendered head under the
 * calling module, or linked from the document on the client unless the server
 * already rendered it.
 */
export function addFontStylesheet(url: string): void {
  if (typeof document === "undefined") {
    addOwnedFontEntry(
      ((globalThis as _FontUrlsGlobal)[_SSR_FONT_URLS_KEY] ??= new Map()),
      url,
      url,
    );
    return;
  }
  for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
    if (link.getAttribute("href")?.split("?")[0] === url.split("?")[0]) return;
  }
  // experimental.inlineCss holds the stylesheet in an inline style instead.
  for (const style of document.querySelectorAll(`style[${INLINE_FONT_HREFS_ATTRIBUTE}]`)) {
    if (style.getAttribute(INLINE_FONT_HREFS_ATTRIBUTE)?.split(" ").includes(url)) return;
  }
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = url;
  document.head.appendChild(link);
}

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

export type LocalFontSrc = {
  path: string;
  weight?: string;
  style?: string;
};

type LocalFontFaceOptions = {
  display?: string;
  weight?: string;
  style?: string;
  declarations?: Array<{ prop: string; value: string }>;
};

/**
 * The `@font-face` rules for a `next/font/local` call. Shared by the
 * `vinext:local-fonts` transform, which extracts them into a stylesheet at
 * build time, and the runtime shim, which injects them for calls the
 * transform could not analyze, so both produce the same CSS.
 */
export function generateLocalFontFaceCSS(
  family: string,
  options: LocalFontFaceOptions,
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

/**
 * The global slot holding the owner key of the font loader call that is
 * running. The `vinext:font-owner` transform (see `plugins/fonts.ts`) passes
 * each server module's key to its loader calls as `_vinextOwner`, and the
 * loaders set this slot only for their own synchronous run (see
 * {@link runWithFontOwner}), so no other module's evaluation can interleave.
 */
export const FONT_OWNER_KEY = Symbol.for("vinext.font.owner");

/**
 * The owner keys of the modules a render may show, or `null`/`undefined` for
 * every collected font. Built from the route font manifest (see
 * `plugins/font-owner-manifest.ts`).
 */
export type FontOwners = readonly string[] | null | undefined;

type OwnedFontEntry<T> = {
  value: T;
  /** The modules that registered it, or `null` when one had no owner key. */
  owners: Set<string> | null;
  /** Entries with the same key are emitted once per render, first one wins. */
  onceKey?: string;
};

/** An insertion-ordered SSR font collection, deduplicated by entry key. */
export type OwnedFontCollection<T> = Map<string, OwnedFontEntry<T>>;

/** Run a font loader call with `owner` as the owner of what it registers. */
export function runWithFontOwner<T>(owner: unknown, fn: () => T): T {
  const g = globalThis as typeof globalThis & { [FONT_OWNER_KEY]?: unknown };
  const previous = g[FONT_OWNER_KEY];
  g[FONT_OWNER_KEY] = typeof owner === "string" ? owner : undefined;
  try {
    return fn();
  } finally {
    g[FONT_OWNER_KEY] = previous;
  }
}

function currentFontOwner(): string | null {
  const owner = (globalThis as typeof globalThis & { [FONT_OWNER_KEY]?: unknown })[FONT_OWNER_KEY];
  return typeof owner === "string" ? owner : null;
}

/**
 * Record `value` under `key`, owned by the module now evaluating. A font
 * registered outside any owned module (a loader call the transform could not
 * attribute) belongs to every render, as all fonts did before fonts were scoped.
 */
export function addOwnedFontEntry<T>(
  collection: OwnedFontCollection<T>,
  key: string,
  value: T,
  onceKey?: string,
): void {
  const owner = currentFontOwner();
  const entry = collection.get(key);
  if (!entry) {
    collection.set(key, { value, owners: owner === null ? null : new Set([owner]), onceKey });
    return;
  }
  if (entry.owners === null) return;
  if (owner === null) entry.owners = null;
  else entry.owners.add(owner);
}

/** The values a render owned by `owners` carries, in registration order. */
/**
 * Collect a font file for preloading under the calling module. A file can be
 * shared by declarations with and without an adjusted fallback; like Next.js,
 * which names the file once, it is marked adjusted if any of them uses one.
 */
export function addOwnedFontPreload(
  collection: OwnedFontCollection<FontPreload>,
  href: string,
  sizeAdjusted: boolean,
): void {
  addOwnedFontEntry(collection, href, { href, type: getFontMimeType(href), sizeAdjusted });
  const entry = collection.get(href);
  if (sizeAdjusted && entry && !entry.value.sizeAdjusted) {
    entry.value = { ...entry.value, sizeAdjusted: true };
  }
}

export function listOwnedFontEntries<T>(
  collection: OwnedFontCollection<T>,
  owners?: FontOwners,
): T[] {
  const wanted = owners ? new Set(owners) : null;
  const emittedOnceKeys = new Set<string>();
  const values: T[] = [];
  for (const entry of collection.values()) {
    if (wanted && entry.owners && !hasAny(entry.owners, wanted)) continue;
    if (entry.onceKey !== undefined) {
      if (emittedOnceKeys.has(entry.onceKey)) continue;
      emittedOnceKeys.add(entry.onceKey);
    }
    values.push(entry.value);
  }
  return values;
}

function hasAny(owners: ReadonlySet<string>, wanted: ReadonlySet<string>): boolean {
  for (const owner of owners) if (wanted.has(owner)) return true;
  return false;
}

/** A loader of a font owner's stylesheet module, whose default export renders its links. */
export type FontCssLoader = () => Promise<{ default: unknown }>;

const FONT_CSS_KEY = Symbol.for("vinext.font.css");

/**
 * The stylesheet loaders of the server modules whose font CSS is a CSS
 * module of its own, by owner key. The App Router RSC transform of
 * `vinext:google-fonts` and `vinext:local-fonts` registers one for each such
 * module, so a render links the stylesheet instead of carrying its rules.
 */
function fontCssLoaders(): Map<string, FontCssLoader> {
  const g = globalThis as typeof globalThis & { [FONT_CSS_KEY]?: Map<string, FontCssLoader> };
  return (g[FONT_CSS_KEY] ??= new Map());
}

/** Register the stylesheet module of the font owner `owner`. */
export function registerFontCss(owner: string, load: FontCssLoader): void {
  fontCssLoaders().set(owner, load);
}

/**
 * The stylesheet links (React nodes) of the modules in `owners`, or of every
 * registered module without `owners`, in registration order, as the rules of
 * `getSSRFontStyles` are.
 */
export async function getFontCss(owners?: FontOwners): Promise<unknown[]> {
  const wanted = owners ? new Set(owners) : null;
  const selected: FontCssLoader[] = [];
  for (const [owner, load] of fontCssLoaders()) {
    if (!wanted || wanted.has(owner)) selected.push(load);
  }
  const modules = await Promise.all(selected.map((load) => load()));
  return modules.map((mod) => mod.default);
}
