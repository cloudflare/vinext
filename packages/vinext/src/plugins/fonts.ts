/**
 * vinext font plugins
 *
 * Exports two Vite plugins:
 *
 * `createGoogleFontsPlugin` — vinext:google-fonts
 *   1. Rewrites named `next/font/google` imports/exports to tiny virtual modules
 *      that export only the requested fonts plus any utility exports. This lets us
 *      delete the generated ~1,900-line runtime catalog while keeping ESM import
 *      semantics intact.
 *   2. During production builds, fetches Google Fonts CSS + font files, caches
 *      them locally under `.vinext/fonts/`, and injects `_vinext.font` into
 *      statically analyzable font loader calls so fonts are served from the
 *      deployed origin rather than fonts.googleapis.com. Static calls also
 *      receive adjusted fallback CSS when Next.js-compatible fallback metrics
 *      exist for the selected Google Font.
 *
 * `createLocalFontsPlugin` — vinext:local-fonts
 *   When a source file calls localFont({ src: "./font.woff2" }) or
 *   localFont({ src: [{ path: "./font.woff2" }] }), the relative paths
 *   won't resolve in the browser because the CSS is injected at runtime.
 *   This plugin rewrites those path strings into Vite asset import references
 *   so that both dev (/@fs/...) and prod (/assets/font-xxx.woff2) URLs are
 *   correct.
 */

import type { ESTree, Plugin } from "vite";
import { parseProgram, SCRIPT_MODULE_ID_RE, scriptParserLanguage } from "./ast-utils.js";
import { findAstBindingScope, walkAstScopes } from "./ast-scope.js";
import path, { toSlash } from "pathslash";
import fs from "node:fs";
import { escapeRegExp } from "../utils/regex.js";
import { lastSignificantChar } from "../utils/has-trailing-comma.js";
import MagicString from "magic-string";
import { magicStringTransformResult } from "./transform-result.js";
import {
  buildFallbackFontFace,
  getFallbackFontOverrideMetrics,
} from "../build/google-fonts/fallback-metrics.js";
import { validateGoogleFontOptions } from "../build/google-fonts/validate.js";
import { getFontAxes } from "../build/google-fonts/get-axes.js";
import { buildGoogleFontsUrl } from "../build/google-fonts/build-url.js";
import { findFontFilesInCss } from "../build/google-fonts/find-font-files-in-css.js";
import { CONTENT_TYPES } from "../server/static-file-cache.js";
import { ASSET_PREFIX_URL_DIR } from "../utils/asset-prefix.js";
import { fontOwnerKey } from "../build/font-owner-manifest.js";
import { getGoogleFontCss } from "vinext/shims/font-google-base";
import { getLocalFontCss } from "vinext/shims/font-local";
import { fnv1a64 } from "../utils/hash.js";
import {
  canUseFontCssModule,
  fontCssOwnerFile,
  fontCssRegistration,
  unusedBindingName,
  relativeFontCssUrl,
  setFontCss,
  type FontCssStore,
} from "./font-css.js";

/**
 * Where the App Router RSC transforms record the CSS modules of server font
 * calls (see `plugins/font-css.ts`), and the shim module that registers them.
 */
export type FontCssOptions = { store: FontCssStore; fontUtilsPath: string };

/**
 * Thrown when Google Fonts returns a non-2xx response. Distinct from a raw
 * `fetch` rejection (network error, DNS failure, AbortError) so the call
 * site can decide whether to surface as a build error or fall through to
 * the runtime CDN path.
 */
class GoogleFontsHttpError extends Error {
  constructor(
    public readonly url: string,
    public readonly status: number,
    public readonly responseBody: string,
  ) {
    super(`Google Fonts returned HTTP ${status} for ${url}`);
    this.name = "GoogleFontsHttpError";
  }
}

// ── Virtual module IDs ────────────────────────────────────────────────────────

export const VIRTUAL_GOOGLE_FONTS = "virtual:vinext-google-fonts";
export const RESOLVED_VIRTUAL_GOOGLE_FONTS = "\0" + VIRTUAL_GOOGLE_FONTS;

// ── Constants ─────────────────────────────────────────────────────────────────

// IMPORTANT: keep this set in sync with the non-default exports from
// packages/vinext/src/shims/font-google.ts (and its re-export barrel).
const GOOGLE_FONT_UTILITY_EXPORTS = new Set([
  "buildGoogleFontsUrl",
  "getSSRFontLinks",
  "getSSRFontStyles",
  "getSSRFontPreloads",
  "createFontLoader",
]);

/**
 * Served URL prefix for self-hosted Google Font files.
 *
 * `fetchAndCacheFont()` downloads font files into `<root>/.vinext/fonts/`
 * and writes an `@font-face` CSS snippet whose `src: url(...)` references
 * name each file relative to that cache directory, behind
 * `CACHED_FONT_DIR_TOKEN`. Before the CSS is embedded in the bundle as
 * `_vinext.font.selfHostedCSS`, `_rewriteCachedFontCssToServedUrls()`
 * replaces the token with this URL prefix, and the matching `writeBundle`
 * hook in `createGoogleFontsPlugin` copies the font files into
 * `<clientOutDir>/<assetsDir>/_vinext_fonts/` so the URL actually resolves
 * against the origin at request time.
 *
 * The leading `_` keeps the namespace distinct from Vite's content-hashed
 * asset names (which are emitted flat into `<assetsDir>/`) and from any
 * user-provided public files.
 */
const VINEXT_FONT_URL_NAMESPACE = "_vinext_fonts";
const MAX_GOOGLE_FONTS_ERROR_BODY_LENGTH = 500;

/**
 * Stands in for the font cache directory in every `url()` of a cached
 * stylesheet, so the file on disk holds no absolute path and reads the same
 * wherever the checkout's `.vinext/` ends up: a moved or copied project, a
 * CI cache restored into another workspace, or a Docker build that copies
 * in a host's `.vinext/`. Next.js has no such cache (its Google font loader
 * keeps fetched CSS in memory and emits `/_next/static/media` URLs), so the
 * parity target is output that does not depend on where the cache was
 * written.
 */
const CACHED_FONT_DIR_TOKEN = "__VINEXT_FONT_CACHE_DIR__";

/**
 * Cached stylesheet whose `url()` references use `CACHED_FONT_DIR_TOKEN`.
 * The suffix ties the cache to that format: a `style.css` written by an
 * earlier vinext holds the writing checkout's absolute paths, which would
 * 404 once embedded, and a `style-q7f3kd.css` names extensionless Google
 * font URLs `.ttf` whatever their format, so neither is read and the font
 * is fetched again. Change the suffix whenever the cached CSS format
 * changes.
 */
const CACHED_FONT_CSS_FILE = "style-h8r2vn.css";

function formatGoogleFontsErrorBody(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "(empty response body)";
  if (trimmed.length <= MAX_GOOGLE_FONTS_ERROR_BODY_LENGTH) return trimmed;
  const omitted = trimmed.length - MAX_GOOGLE_FONTS_ERROR_BODY_LENGTH;
  return `${trimmed.slice(0, MAX_GOOGLE_FONTS_ERROR_BODY_LENGTH)}\n... (truncated ${omitted} characters)`;
}

/**
 * Point the `@font-face { src: url(...) }` references of cached Google Fonts
 * CSS at the served URL the plugin's `writeBundle` hook copies the font
 * files to (and the dev middleware serves them from), by replacing
 * `CACHED_FONT_DIR_TOKEN` with `/<assetsDir>/_vinext_fonts`.
 *
 * This is called once per transform, before the CSS string is embedded in
 * the bundle as `_vinext.font.selfHostedCSS`. Every downstream consumer reads
 * from the same rewritten CSS: the injected `<style data-vinext-fonts>` block, the
 * HTML body's `<link rel="preload">` tags (via `collectFontPreloadsFromCSS`
 * in `shims/font-google-base.ts`), and the HTTP `Link:` response header
 * (via `buildAppPageFontLinkHeader` in `server/app-page-execution.ts`).
 *
 * The token is substituted with plain split/join: it is a fixed string
 * vinext wrote itself, so nothing about the checkout's path (spaces, quotes,
 * parentheses, regex metacharacters, Windows separators) is parsed here.
 *
 * `assetsDir` must match whatever Vite has resolved for
 * `build.assetsDir` on the client environment — otherwise the embedded
 * CSS URLs and the files emitted by the `writeBundle` hook would diverge
 * and a user who customizes `build.assetsDir` (e.g. to `"static"`) would
 * see 404s on every preload. The call site in `injectSelfHostedCss`
 * passes the resolved value through from plugin state. The default is
 * kept only so the exported helper can be driven directly from unit
 * tests without synthesizing a full plugin context.
 */
export function _rewriteCachedFontCssToServedUrls(
  css: string,
  assetsDir: string = DEFAULT_ASSETS_DIR,
): string {
  return css
    .split(CACHED_FONT_DIR_TOKEN)
    .join(`/${assetsDir || DEFAULT_ASSETS_DIR}/${VINEXT_FONT_URL_NAMESPACE}`);
}

/**
 * Default `build.assetsDir` — matches vinext's resolved default in
 * `resolveAssetsDir("")` (Next.js's canonical convention). Used as the
 * fallback for the `assetsDir` parameter of
 * `_rewriteCachedFontCssToServedUrls` so the exported helper can be unit
 * tested without synthesizing plugin state. Production call sites thread
 * the real `envConfig.build.assetsDir` resolved by Vite through so that
 * the embedded CSS URLs always match the directory the `writeBundle`
 * hook copies the font files into.
 */
const DEFAULT_ASSETS_DIR = ASSET_PREFIX_URL_DIR;

// ── Types ─────────────────────────────────────────────────────────────────────

type GoogleFontNamedSpecifier = {
  imported: string;
  local: string;
  isType: boolean;
  raw: string;
};

// ── Helpers shared with index.ts ──────────────────────────────────────────────

/**
 * Safely parse a static JS object literal string into a plain object.
 * Uses Vite's bundled oxc parser so no code is ever evaluated.
 * Returns null if the expression contains anything dynamic (function calls,
 * template literals, identifiers, computed properties, etc.).
 *
 * Supports: string literals, numeric literals, boolean literals,
 * arrays of the above, and nested object literals.
 */
export function parseStaticObjectLiteral(objectStr: string): Record<string, unknown> | null {
  let ast: ESTree.Program;
  try {
    // Wrap in parens so the parser treats `{…}` as an expression, not a block
    ast = parseProgram(`(${objectStr})`);
  } catch {
    return null;
  }

  // The AST should be: Program > ExpressionStatement > ObjectExpression
  const body = ast.body;
  if (body.length !== 1 || body[0].type !== "ExpressionStatement") return null;

  const expr = body[0].expression;
  if (expr.type !== "ObjectExpression") return null;

  const result = extractStaticValue(expr);
  return result === undefined ? null : (result as Record<string, unknown>);
}

/**
 * Recursively extract a static value from an ESTree AST node.
 * Returns undefined (not null) if the node contains any dynamic expression.
 *
 * Uses `any` for the node parameter because Rollup's internal ESTree types
 * (estree.Expression, estree.ObjectExpression, etc.) aren't re-exported by Vite,
 * and the recursive traversal touches many different node shapes.
 */
// oxlint-disable-next-line @typescript-eslint/no-explicit-any
function extractStaticValue(node: any): unknown {
  switch (node.type) {
    case "Literal":
      // String, number, boolean, null
      return node.value;

    case "UnaryExpression":
      // Handle negative numbers: -1, -3.14
      if (
        node.operator === "-" &&
        node.argument?.type === "Literal" &&
        typeof node.argument.value === "number"
      ) {
        return -node.argument.value;
      }
      return undefined;

    case "ArrayExpression": {
      const arr: unknown[] = [];
      for (const elem of node.elements) {
        if (!elem) return undefined; // sparse array
        const val = extractStaticValue(elem);
        if (val === undefined) return undefined;
        arr.push(val);
      }
      return arr;
    }

    case "ObjectExpression": {
      const obj: Record<string, unknown> = {};
      for (const prop of node.properties) {
        if (prop.type !== "Property") return undefined; // SpreadElement etc.
        if (prop.computed) return undefined; // [expr]: val

        // Key can be Identifier (unquoted) or Literal (quoted)
        let key: string;
        if (prop.key.type === "Identifier") {
          key = prop.key.name;
        } else if (prop.key.type === "Literal" && typeof prop.key.value === "string") {
          key = prop.key.value;
        } else {
          return undefined;
        }

        const val = extractStaticValue(prop.value);
        if (val === undefined) return undefined;
        obj[key] = val;
      }
      return obj;
    }

    default:
      // TemplateLiteral, CallExpression, Identifier, etc. — reject
      return undefined;
  }
}

// ── Virtual module encoding/decoding ─────────────────────────────────────────

function encodeGoogleFontsVirtualId(payload: {
  hasDefault: boolean;
  fonts: string[];
  utilities: string[];
}): string {
  const params = new URLSearchParams();
  if (payload.hasDefault) params.set("default", "1");
  if (payload.fonts.length > 0) params.set("fonts", payload.fonts.join(","));
  if (payload.utilities.length > 0) params.set("utilities", payload.utilities.join(","));
  return `${VIRTUAL_GOOGLE_FONTS}?${params.toString()}`;
}

function parseGoogleFontsVirtualId(id: string): {
  hasDefault: boolean;
  fonts: string[];
  utilities: string[];
} | null {
  const cleanId = id.startsWith("\0") ? id.slice(1) : id;
  if (!cleanId.startsWith(VIRTUAL_GOOGLE_FONTS)) return null;
  const queryIndex = cleanId.indexOf("?");
  const params = new URLSearchParams(queryIndex === -1 ? "" : cleanId.slice(queryIndex + 1));
  return {
    hasDefault: params.get("default") === "1",
    fonts:
      params
        .get("fonts")
        ?.split(",")
        .map((value) => value.trim())
        .filter(Boolean) ?? [],
    utilities:
      params
        .get("utilities")
        ?.split(",")
        .map((value) => value.trim())
        .filter(Boolean) ?? [],
  };
}

export function generateGoogleFontsVirtualModule(
  id: string,
  fontGoogleShimPath: string,
): string | null {
  const payload = parseGoogleFontsVirtualId(id);
  if (!payload) return null;

  const utilities = Array.from(new Set(payload.utilities));
  const fonts = Array.from(new Set(payload.fonts));
  const lines: string[] = [];

  lines.push(`import { createFontLoader } from ${JSON.stringify(fontGoogleShimPath)};`);

  const reExports: string[] = [];
  if (payload.hasDefault) reExports.push("default");
  reExports.push(...utilities);
  if (reExports.length > 0) {
    lines.push(`export { ${reExports.join(", ")} } from ${JSON.stringify(fontGoogleShimPath)};`);
  }

  for (const fontName of fonts) {
    const family = fontName.replace(/_/g, " ");
    lines.push(
      `export const ${fontName} = /*#__PURE__*/ createFontLoader(${JSON.stringify(family)});`,
    );
  }

  lines.push("");
  return lines.join("\n");
}

// ── Import clause parsers ─────────────────────────────────────────────────────

function parseGoogleFontNamedSpecifiers(
  specifiersStr: string,
  forceType = false,
): GoogleFontNamedSpecifier[] {
  return specifiersStr
    .split(",")
    .map((spec) => spec.trim())
    .filter(Boolean)
    .map((raw) => {
      const isType = forceType || raw.startsWith("type ");
      const valueSpec = isType ? raw.replace(/^type\s+/, "") : raw;
      const asParts = valueSpec.split(/\s+as\s+/);
      const imported = asParts[0]?.trim() ?? "";
      const local = (asParts[1] || asParts[0] || "").trim();
      return { imported, local, isType, raw };
    })
    .filter((spec) => spec.imported.length > 0 && spec.local.length > 0);
}

function parseGoogleFontImportClause(clause: string): {
  defaultLocal: string | null;
  namespaceLocal: string | null;
  named: GoogleFontNamedSpecifier[];
} {
  const trimmed = clause.trim();

  if (trimmed.startsWith("type ")) {
    const braceStart = trimmed.indexOf("{");
    const braceEnd = trimmed.lastIndexOf("}");
    if (braceStart === -1 || braceEnd === -1) {
      return { defaultLocal: null, namespaceLocal: null, named: [] };
    }
    return {
      defaultLocal: null,
      namespaceLocal: null,
      named: parseGoogleFontNamedSpecifiers(trimmed.slice(braceStart + 1, braceEnd), true),
    };
  }

  const braceStart = trimmed.indexOf("{");
  const braceEnd = trimmed.lastIndexOf("}");
  if (braceStart !== -1 && braceEnd !== -1) {
    const beforeNamed = trimmed.slice(0, braceStart).trim().replace(/,\s*$/, "").trim();
    return {
      defaultLocal: beforeNamed || null,
      namespaceLocal: null,
      named: parseGoogleFontNamedSpecifiers(trimmed.slice(braceStart + 1, braceEnd)),
    };
  }

  const commaIndex = trimmed.indexOf(",");
  if (commaIndex !== -1) {
    const defaultLocal = trimmed.slice(0, commaIndex).trim() || null;
    const rest = trimmed.slice(commaIndex + 1).trim();
    if (rest.startsWith("* as ")) {
      return {
        defaultLocal,
        namespaceLocal: rest.slice("* as ".length).trim() || null,
        named: [],
      };
    }
  }

  if (trimmed.startsWith("* as ")) {
    return {
      defaultLocal: null,
      namespaceLocal: trimmed.slice("* as ".length).trim() || null,
      named: [],
    };
  }

  return {
    defaultLocal: trimmed || null,
    namespaceLocal: null,
    named: [],
  };
}

function propertyNameToGoogleFontFamily(prop: string): string {
  return prop.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
}

// ── Font fetching and caching ─────────────────────────────────────────────────

/**
 * Fetch Google Fonts CSS, download .woff2 files, cache locally, and return
 * @font-face CSS whose `url()` references use `CACHED_FONT_DIR_TOKEN`.
 *
 * Cache dir structure: .vinext/fonts/<family-hash>/
 *   - style-<suffix>.css (the rewritten @font-face CSS, see `CACHED_FONT_CSS_FILE`)
 *   - *.woff2 (downloaded font files)
 */
async function fetchAndCacheFont(
  cssUrl: string,
  family: string,
  cacheDir: string,
): Promise<string> {
  // Use a hash of the URL for the cache key
  const { createHash } = await import("node:crypto");
  const urlHash = createHash("md5").update(cssUrl).digest("hex").slice(0, 12);
  const fontDirName = `${family.toLowerCase().replace(/\s+/g, "-")}-${urlHash}`;
  const fontDir = path.join(cacheDir, fontDirName);

  // Check if already cached
  const cachedCSSPath = path.join(fontDir, CACHED_FONT_CSS_FILE);
  if (fs.existsSync(cachedCSSPath)) {
    return fs.readFileSync(cachedCSSPath, "utf-8");
  }

  const css = await downloadGoogleFont(cssUrl, family, fontDir, fontDirName);

  // Cache the rewritten CSS. Failing to (a read-only or full disk) loses
  // only the cache: the CSS and every file it names are already on disk, so
  // this build still self-hosts and the next one tries to cache it again.
  try {
    writeFileAtomically(cachedCSSPath, css);
  } catch {}
  return css;
}

/**
 * Write-then-rename, so a write that fails midway never leaves a partial
 * file for a later build to trust: both font files and the stylesheet are
 * reused as soon as they exist.
 */
function writeFileAtomically(filePath: string, data: string | Buffer): void {
  const tempPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tempPath, data);
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    fs.rmSync(tempPath, { force: true });
    throw err;
  }
}

async function downloadGoogleFont(
  cssUrl: string,
  family: string,
  fontDir: string,
  fontDirName: string,
): Promise<string> {
  const { createHash } = await import("node:crypto");
  // Fetch CSS from Google Fonts (woff2 user-agent gives woff2 URLs)
  const cssResponse = await fetch(cssUrl, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    },
  });
  if (!cssResponse.ok) {
    // Include the response body when Google rejected the request so the
    // caller can see why (the body usually contains a one-line CSS comment
    // identifying the bad axis or family).
    const body = await cssResponse.text().catch(() => "");
    throw new GoogleFontsHttpError(cssUrl, cssResponse.status, body);
  }
  let css = await cssResponse.text();
  // `ok` is also true for a bodyless 204. Caching an empty stylesheet would
  // be trusted by every later build, so treat it like a failed fetch: the caller falls back and the next
  // build retries.
  if (!css.trim()) {
    throw new Error(`Google Fonts returned an empty stylesheet: ${cssUrl}`);
  }

  // Extract all font file URLs. The extension comes from the shared Next.js
  // port, which also resolves extensionless `/l/font?kit=...` URLs.
  const urls = new Map<string, string>(); // original URL -> local filename
  for (const { googleFontFileUrl: fontUrl, ext } of findFontFilesInCss(css)) {
    if (!fontUrl.startsWith("https://fonts.gstatic.com/")) continue;
    const fileHash = createHash("md5").update(fontUrl).digest("hex").slice(0, 8);
    urls.set(fontUrl, `${family.toLowerCase().replace(/\s+/g, "-")}-${fileHash}.${ext}`);
  }

  // Download font files
  fs.mkdirSync(fontDir, { recursive: true });
  for (const [fontUrl, filename] of urls) {
    const filePath = path.join(fontDir, filename);
    if (!fs.existsSync(filePath)) {
      const fontResponse = await fetch(fontUrl);
      // The stylesheet is cached only once every file it names is on disk,
      // and a cached stylesheet is trusted from then on. Skipping a failed
      // or empty download (`ok` is also true for a bodyless 204) would cache
      // a reference to a file that 404s or fails to decode on every later
      // build, so fail this attempt instead: the caller falls back to the
      // runtime CDN path, and the next build retries.
      if (!fontResponse.ok) {
        throw new Error(`Font file download failed with HTTP ${fontResponse.status}: ${fontUrl}`);
      }
      const buffer = Buffer.from(await fontResponse.arrayBuffer());
      if (buffer.byteLength === 0) {
        throw new Error(`Font file download returned an empty body: ${fontUrl}`);
      }
      writeFileAtomically(filePath, buffer);
    }
    // Rewrite every remote Google Fonts CDN URL in the cached CSS to the
    // locally-downloaded file, named relative to the cache directory behind
    // `CACHED_FONT_DIR_TOKEN`. `_rewriteCachedFontCssToServedUrls()` swaps
    // the token for the served URL namespace under
    // `/<assetsDir>/_vinext_fonts/` at embed time. Writing the token rather
    // than an absolute filesystem path keeps the checkout's location out of
    // the cache, so a `.vinext/` that is moved, copied, or restored into
    // another workspace still embeds URLs that `writeBundle` serves. No
    // filesystem path may reach the bundle, the injected `<style
    // data-vinext-fonts>` block, the HTML `<link rel="preload">` tags, or
    // the HTTP `Link:` response header. An earlier version of this code
    // claimed "Vite will resolve /@fs/ for dev, or asset for build", which
    // was never true: the CSS is embedded as a JavaScript string literal and
    // Vite's asset pipeline does not scan string literals. Do not resurrect
    // that assumption.
    css = css.split(fontUrl).join(`${CACHED_FONT_DIR_TOKEN}/${fontDirName}/${filename}`);
  }

  return css;
}

// ── Plugin factories ──────────────────────────────────────────────────────────

/**
 * Create the `vinext:google-fonts` Vite plugin.
 *
 * @param fontGoogleShimPath - Absolute path to the font-google shim module
 *   (either `.ts` in source or `.js` in built packages). Resolved by the caller
 *   so the plugin file has no dependency on `__dirname`.
 * @param shimsDir - Absolute path to the shims directory. Used to skip shim
 *   files from transform (they contain `next/font/google` references that must
 *   not be rewritten).
 */

/**
 * Scan `code` forward from `searchStart` for a `{...}` object literal that
 * may contain arbitrarily nested braces.  Returns `[objStart, objEnd]` where
 * `code[objStart] === '{'` and `code[objEnd - 1] === '}'`, or `null` if no
 * balanced object is found.
 *
 * String literals (single-quoted, double-quoted, and backtick template
 * literals including `${...}` interpolations) and comments (`//` and
 * `/* *\/`) are fully skipped so that brace or quote characters inside them do
 * not affect the depth count.
 */
export function _findBalancedObject(code: string, searchStart: number): [number, number] | null {
  // If a comment starts at `at`, return the index just past it; otherwise `at`.
  const skipComment = (at: number): number => {
    if (code[at] !== "/") return at;
    if (code[at + 1] === "/") {
      // A line comment ends at any ECMAScript line terminator.
      let end = at + 2;
      while (end < code.length && !/[\n\r\u2028\u2029]/.test(code[end])) end++;
      return end;
    }
    if (code[at + 1] === "*") {
      const end = code.indexOf("*/", at + 2);
      return end === -1 ? code.length : end + 2;
    }
    return at;
  };
  let i = searchStart;
  // Skip leading whitespace before the opening brace
  while (
    i < code.length &&
    (code[i] === " " || code[i] === "\t" || code[i] === "\n" || code[i] === "\r")
  ) {
    i++;
  }
  if (i >= code.length || code[i] !== "{") return null;
  const objStart = i;
  let depth = 0;
  while (i < code.length) {
    const ch = code[i];
    const afterComment = skipComment(i);
    if (afterComment !== i) {
      i = afterComment;
    } else if (ch === '"' || ch === "'") {
      // Skip a single- or double-quoted string literal, respecting backslash escapes.
      const quote = ch;
      i++;
      while (i < code.length) {
        const sc = code[i];
        if (sc === "\\") {
          i += 2; // skip escaped character
        } else if (sc === quote) {
          i++;
          break;
        } else {
          i++;
        }
      }
    } else if (ch === "`") {
      // Skip a template literal, including ${...} interpolation blocks.
      // We need to track brace depth inside interpolations so that a `}`
      // that closes an interpolation isn't mistaken for closing the object.
      i++; // consume the opening backtick
      while (i < code.length) {
        const tc = code[i];
        if (tc === "\\") {
          i += 2; // skip escape sequence
        } else if (tc === "`") {
          i++; // end of template literal
          break;
        } else if (tc === "$" && code[i + 1] === "{") {
          // Enter a ${...} interpolation: scan forward tracking nested braces.
          i += 2; // consume '${'
          let exprDepth = 1;
          while (i < code.length && exprDepth > 0) {
            const ec = code[i];
            const afterExprComment = skipComment(i);
            if (afterExprComment !== i) {
              i = afterExprComment;
            } else if (ec === "{") {
              exprDepth++;
              i++;
            } else if (ec === "}") {
              exprDepth--;
              i++;
            } else if (ec === '"' || ec === "'") {
              // Quoted string inside interpolation — skip it
              const q = ec;
              i++;
              while (i < code.length) {
                if (code[i] === "\\") {
                  i += 2;
                } else if (code[i] === q) {
                  i++;
                  break;
                } else {
                  i++;
                }
              }
            } else if (ec === "`") {
              // Nested template literal inside interpolation — skip it
              // (simple depth-1 skip; deeply nested templates are rare in font options)
              i++;
              while (i < code.length) {
                if (code[i] === "\\") {
                  i += 2;
                } else if (code[i] === "`") {
                  i++;
                  break;
                } else {
                  i++;
                }
              }
            } else {
              i++;
            }
          }
        } else {
          i++;
        }
      }
    } else if (ch === "{") {
      depth++;
      i++;
    } else if (ch === "}") {
      depth--;
      i++;
      if (depth === 0) return [objStart, i];
    } else {
      i++;
    }
  }
  return null; // unbalanced
}

/**
 * Given the index just past the closing `}` of an options object, skip
 * optional whitespace and return the index after the closing `)`.
 * Returns `null` if the next non-whitespace character is not `)`.
 */
export function _findCallEnd(code: string, objEnd: number): number | null {
  let i = objEnd;
  while (
    i < code.length &&
    (code[i] === " " || code[i] === "\t" || code[i] === "\n" || code[i] === "\r")
  ) {
    i++;
  }
  if (i >= code.length || code[i] !== ")") return null;
  return i + 1;
}

export function createGoogleFontsPlugin(
  fontGoogleShimPath: string,
  shimsDir: string,
  fontCss?: FontCssOptions,
): Plugin {
  // Vite does not bind `this` to the plugin object when calling hooks, so
  // plugin state must be held in closure variables rather than as properties.
  const fontCache = new Map<string, string>(); // url -> local @font-face CSS
  let cacheDir = "";

  return {
    name: "vinext:google-fonts",
    enforce: "pre",

    configResolved(config) {
      cacheDir = path.join(toSlash(config.root), ".vinext", "fonts");
    },

    // Dev-mode equivalent of the production `writeBundle` copy step. In dev
    // there is no client output directory to copy files into, so the cached
    // .vinext/fonts/ tree is served directly under the same URL prefix that
    // `_rewriteCachedFontCssToServedUrls()` embeds into the @font-face CSS
    // (`/<assetsDir>/_vinext_fonts/...`). Without this hook the rewritten
    // URLs 404 — and once `_vinext.font.selfHostedCSS` is injected, the shim no longer
    // emits the fonts.googleapis.com `<link>`, so a 404 here means no
    // glyphs render at all (no CDN fallback path).
    configureServer(server) {
      if (!cacheDir) return;
      const assetsDir =
        server.environments?.client?.config?.build?.assetsDir ??
        server.config?.build?.assetsDir ??
        DEFAULT_ASSETS_DIR;
      const urlPrefix = `/${assetsDir}/${VINEXT_FONT_URL_NAMESPACE}/`;
      server.middlewares.use((req, res, next) => {
        const url = req.url;
        if (!url || !url.startsWith(urlPrefix)) return next();
        const rawPath = url.slice(urlPrefix.length).split("?")[0];
        let decoded: string;
        try {
          decoded = decodeURIComponent(rawPath);
        } catch {
          return next();
        }
        const filePath = path.resolve(cacheDir, decoded);
        // Path traversal guard — `decoded` came from the URL, so refuse
        // anything that escapes the cache root (e.g. `..%2F..%2Fetc/passwd`).
        if (filePath !== cacheDir && !filePath.startsWith(cacheDir + path.sep)) {
          return next();
        }
        fs.stat(filePath, (err, stat) => {
          if (err || !stat.isFile()) return next();
          const ext = path.extname(filePath).toLowerCase();
          // CONTENT_TYPES is the same map prod-server uses, so fonts get
          // identical MIME types in dev and prod. fetchAndCacheFont only
          // ever writes .woff2/.woff/.ttf/.otf/.eot, all of which are covered.
          res.setHeader("Content-Type", CONTENT_TYPES[ext] ?? "application/octet-stream");
          res.setHeader("Cache-Control", "no-cache");
          res.setHeader("Access-Control-Allow-Origin", "*");
          fs.createReadStream(filePath).pipe(res);
        });
      });
    },

    transform: {
      // Hook filter: only invoke JS when code contains 'next/font/google'.
      // This still eliminates nearly all Rust-to-JS calls since very few files
      // import from next/font/google.
      filter: {
        id: {
          include: /\.(tsx?|jsx?|mjs)$/,
        },
        code: "next/font/google",
      },
      async handler(code, id) {
        // Defensive guard — duplicates filter logic
        if (id.startsWith("\0")) return null;
        if (!id.match(/\.(tsx?|jsx?|mjs)$/)) return null;
        if (!code.includes("next/font/google")) return null;
        if (id.startsWith(shimsDir)) return null;

        // Read the resolved `build.assetsDir` from the current Vite
        // environment so it can be closed over by the inner
        // `injectSelfHostedCss` helper (a plain function declaration
        // where `this` is untyped). Captured at the top of the hook so
        // a single handler invocation always threads one consistent
        // value through every font-loader call site it rewrites.
        const transformAssetsDir = this.environment?.config?.build?.assetsDir ?? DEFAULT_ASSETS_DIR;

        const s = new MagicString(code);
        let hasChanges = false;
        let proxyImportCounter = 0;
        const overwrittenRanges: Array<[number, number]> = [];
        // An App Router server module's self-hosted calls become a CSS module
        // of the module (see `plugins/font-css.ts`): their CSS, and the
        // module's owner key once one call is owned.
        const ownerFile = fontCssOwnerFile(id);
        const cssModuleCalls =
          fontCss !== undefined && canUseFontCssModule(this.environment?.name, code);
        // Each call's CSS by the call's position: named and member calls are
        // matched in separate passes, but the CSS keeps their source order.
        const moduleCss: Array<[callStart: number, css: string]> = [];
        let cssModuleOwnerKey: string | null = null;
        const preloadImports: string[] = [];
        const fontLocals = new Map<string, string>();
        const proxyObjectLocals = new Set<string>();

        // The clause is a sequence of either a brace block (`\{[^}]*?\}` —
        // newlines allowed inside, but `[^}]` keeps it from spanning past
        // the matching close brace) or a single non-`;` non-`\n` char.
        // Effect: multi-line bracket imports (Prettier wraps past
        // `printWidth`) match, but a preceding semicolon-less line
        // (e.g. `import type { Metadata } from 'next'`) can't be swallowed
        // into the clause via newline crossings. Both shapes used to fail
        // silently — the rewrite was skipped because the resulting clause
        // wasn't a valid single import.
        const importRe =
          /^[ \t]*import\s+((?:\{[^}]*?\}|[^;\n])+?)\s+from\s*(["'])next\/font\/google\2\s*;?/gm;
        let importMatch;
        while ((importMatch = importRe.exec(code)) !== null) {
          const [fullMatch, clause] = importMatch;
          const matchStart = importMatch.index;
          const matchEnd = matchStart + fullMatch.length;
          const parsed = parseGoogleFontImportClause(clause);
          const utilityImports = parsed.named.filter(
            (spec) => !spec.isType && GOOGLE_FONT_UTILITY_EXPORTS.has(spec.imported),
          );
          const fontImports = parsed.named.filter(
            (spec) => !spec.isType && !GOOGLE_FONT_UTILITY_EXPORTS.has(spec.imported),
          );

          if (parsed.defaultLocal) {
            proxyObjectLocals.add(parsed.defaultLocal);
          }
          for (const fontImport of fontImports) {
            fontLocals.set(fontImport.local, fontImport.imported);
          }

          if (fontImports.length > 0) {
            const virtualId = encodeGoogleFontsVirtualId({
              hasDefault: Boolean(parsed.defaultLocal),
              fonts: Array.from(new Set(fontImports.map((spec) => spec.imported))),
              utilities: Array.from(new Set(utilityImports.map((spec) => spec.imported))),
            });
            s.overwrite(
              matchStart,
              matchEnd,
              `import ${clause} from ${JSON.stringify(virtualId)};`,
            );
            overwrittenRanges.push([matchStart, matchEnd]);
            hasChanges = true;
            continue;
          }

          if (parsed.namespaceLocal) {
            const proxyImportName = `__vinext_google_fonts_proxy_${proxyImportCounter++}`;
            const replacementLines = [
              `import ${proxyImportName} from ${JSON.stringify(fontGoogleShimPath)};`,
            ];
            if (parsed.defaultLocal) {
              replacementLines.push(`var ${parsed.defaultLocal} = ${proxyImportName};`);
            }
            replacementLines.push(`var ${parsed.namespaceLocal} = ${proxyImportName};`);
            s.overwrite(matchStart, matchEnd, replacementLines.join("\n"));
            overwrittenRanges.push([matchStart, matchEnd]);
            proxyObjectLocals.add(parsed.namespaceLocal);
            hasChanges = true;
          }
        }

        const exportRe = /^[ \t]*export\s*\{([^}]+)\}\s*from\s*(["'])next\/font\/google\2\s*;?/gm;
        let exportMatch;
        while ((exportMatch = exportRe.exec(code)) !== null) {
          const [fullMatch, specifiers] = exportMatch;
          const matchStart = exportMatch.index;
          const matchEnd = matchStart + fullMatch.length;
          const namedExports = parseGoogleFontNamedSpecifiers(specifiers);
          const utilityExports = namedExports.filter(
            (spec) => !spec.isType && GOOGLE_FONT_UTILITY_EXPORTS.has(spec.imported),
          );
          const fontExports = namedExports.filter(
            (spec) => !spec.isType && !GOOGLE_FONT_UTILITY_EXPORTS.has(spec.imported),
          );
          if (fontExports.length === 0) continue;

          const virtualId = encodeGoogleFontsVirtualId({
            hasDefault: false,
            fonts: Array.from(new Set(fontExports.map((spec) => spec.imported))),
            utilities: Array.from(new Set(utilityExports.map((spec) => spec.imported))),
          });
          s.overwrite(
            matchStart,
            matchEnd,
            `export { ${specifiers.trim()} } from ${JSON.stringify(virtualId)};`,
          );
          overwrittenRanges.push([matchStart, matchEnd]);
          hasChanges = true;
        }

        async function injectSelfHostedCss(
          callStart: number,
          callEnd: number,
          optionsStr: string,
          family: string,
          calleeSource: string,
        ) {
          // Parse options safely via AST — no eval/new Function
          // oxlint-disable-next-line @typescript-eslint/no-explicit-any
          let options: Record<string, any> = {};
          try {
            const parsed = parseStaticObjectLiteral(optionsStr);
            if (!parsed) return; // Contains dynamic expressions, skip
            options = parsed as Record<string, unknown>;
          } catch {
            return; // Can't parse options statically, skip
          }

          // Validate the call against the bundled Google Fonts metadata
          // and resolve the actual axis values. This replaces an earlier
          // inline URL builder that hardcoded `:wght@100..900` regardless
          // of the font's real `wght` axis range, which produced HTTP 400
          // for fonts whose axis is narrower (Sen 400..800, Anton 400).
          // See issue #885.
          let validated;
          try {
            validated = validateGoogleFontOptions(family, options);
          } catch (err) {
            // Validation errors are programmer errors (unknown family,
            // missing required weight on a static font, etc.). Re-throw
            // with the file path attached so Vite reports the offending
            // call site instead of a generic plugin error.
            const message = err instanceof Error ? err.message : String(err);
            throw new Error(`[vinext:google-fonts] ${id}: ${message}`);
          }
          const axes = getFontAxes(
            family,
            validated.weights,
            validated.styles,
            validated.selectedVariableAxes,
          );
          const cssUrl = buildGoogleFontsUrl(family, axes, validated.display);

          // Check cache
          let localCSS = fontCache.get(cssUrl);
          if (!localCSS) {
            try {
              localCSS = await fetchAndCacheFont(cssUrl, family, cacheDir);
              fontCache.set(cssUrl, localCSS);
            } catch (err) {
              if (err instanceof GoogleFontsHttpError) {
                // HTTP 4xx/5xx from Google means the URL is malformed or
                // the family/axis combination is invalid. Surface as a
                // build error so the user sees the failing URL plus
                // Google's response body, rather than silently falling
                // through to a CDN URL that ships the same bad request
                // to the browser.
                throw new Error(
                  `[vinext:google-fonts] ${id}: Google Fonts returned HTTP ${err.status} for ${err.url}.\n${formatGoogleFontsErrorBody(err.responseBody)}`,
                );
              }
              // Network errors (offline, DNS, AbortError) and failed font
              // file downloads are recoverable; skip self-hosting and let the
              // runtime CDN path handle it.
              return;
            }
          }

          // Point the cached CSS's cache-relative font references at served
          // URLs under `/<assetsDir>/_vinext_fonts/` so the
          // embedded `_vinext.font.selfHostedCSS` string has origin-relative URLs that
          // the browser can actually resolve. The plugin's writeBundle hook
          // copies the referenced font files to the matching location under
          // the client output directory so the URLs serve 200s, not 404s.
          //
          // `transformAssetsDir` is captured at the top of the outer
          // transform handler (where `this.environment` is bound by
          // Rollup to the plugin context) and closed over here. This
          // keeps the embedded URL prefix in lockstep with the directory
          // the writeBundle hook copies files into, so a user who
          // customizes `build.assetsDir` (e.g. to `"static"`) sees both
          // the CSS and the copy target move together — otherwise the
          // rewritten URLs would 404 in production.
          const servedCSS = _rewriteCachedFontCssToServedUrls(localCSS, transformAssetsDir);
          const preloadUrls = findFontFilesInCss(
            servedCSS,
            validated.preload ? validated.subsets : undefined,
          )
            .filter((file) => file.preloadFontFile)
            .map((file) => file.googleFontFileUrl);
          const fallbackMetrics =
            validated.adjustFontFallback === false
              ? undefined
              : getFallbackFontOverrideMetrics(family);
          const adjustedFallbackCSS = fallbackMetrics
            ? buildFallbackFontFace(family, fallbackMetrics)
            : undefined;
          const validatedFontWeight =
            validated.weights.length === 1 && validated.weights[0] !== "variable"
              ? Number(validated.weights[0])
              : undefined;
          const validatedFontStyle =
            validated.styles.length === 1 ? validated.styles[0] : undefined;

          // A call of a server module with an owner key ships its CSS as a
          // CSS module, linked like any stylesheet of the route. In it the
          // font files are named relative to the cache, so Vite emits them
          // as assets, and the preloads import the same files, so they name
          // the URLs the CSS loads.
          const ownerKey = typeof options._vinextOwner === "string" ? options._vinextOwner : null;
          const cssModule = cssModuleCalls && ownerKey !== null;
          const servedRoot = _rewriteCachedFontCssToServedUrls(
            CACHED_FONT_DIR_TOKEN,
            transformAssetsDir,
          );
          let preloadUrlsSource = JSON.stringify(preloadUrls);
          if (cssModule) {
            const preloadLocals = preloadUrls.map((url) => {
              if (!url.startsWith(`${servedRoot}/`)) return JSON.stringify(url);
              const local = unusedBindingName(
                code,
                `__vinext_google_font_preload_${preloadImports.length}`,
              );
              const file = path.join(cacheDir, url.slice(servedRoot.length + 1));
              preloadImports.push(`import ${local} from ${JSON.stringify(file)};`);
              return local;
            });
            preloadUrlsSource = `[${preloadLocals.join(", ")}]`;
            const css = getGoogleFontCss(family, {
              ...options,
              _vinext: {
                font: {
                  selfHostedCSS: servedCSS,
                  adjustedFallbackCSS,
                  ...(Number.isFinite(validatedFontWeight)
                    ? { fontWeight: validatedFontWeight }
                    : {}),
                  ...(validatedFontStyle
                    ? { fontStyle: validatedFontStyle as "normal" | "italic" }
                    : {}),
                },
              },
            });
            moduleCss.push([
              callStart,
              css.split(servedRoot).join(relativeFontCssUrl(ownerFile, cacheDir)),
            ]);
            cssModuleOwnerKey = ownerKey;
          }

          // Inject the internal transform-to-runtime payload into the options object.
          const internalFontProperties = [
            `selfHostedCSS: ${JSON.stringify(servedCSS)}`,
            `preloadUrls: ${preloadUrlsSource}`,
          ];
          if (cssModule) internalFontProperties.push("cssModule: true");
          if (adjustedFallbackCSS) {
            internalFontProperties.push(
              `adjustedFallbackCSS: ${JSON.stringify(adjustedFallbackCSS)}`,
            );
          }
          if (Number.isFinite(validatedFontWeight)) {
            internalFontProperties.push(`fontWeight: ${validatedFontWeight}`);
          }
          if (validatedFontStyle) {
            internalFontProperties.push(`fontStyle: ${JSON.stringify(validatedFontStyle)}`);
          }
          const injectedProperties = [
            `_vinext: { font: { ${internalFontProperties.join(", ")} } }`,
          ];
          const closingBrace = optionsStr.lastIndexOf("}");
          // Decide the separator from the last significant character before the
          // closing brace. `lastSignificantChar` skips whitespace AND comments
          // without being fooled by `//`/`/*` inside string literals (e.g. a URL
          // or a path with a double slash), so a trailing comma hidden behind a
          // comment is honoured and a `//` inside a value can never eat the real
          // comma. Determine the separator to insert before the new property:
          //   - Empty string if the object is empty ({ is the last significant char)
          //   - Empty string if there's already a trailing comma (avoid double comma)
          //   - ", " otherwise (before the new property)
          const lastChar = lastSignificantChar(optionsStr.slice(0, closingBrace));
          const separator = lastChar === "{" || lastChar === "," ? "" : ", ";
          const optionsWithCSS =
            optionsStr.slice(0, closingBrace) +
            separator +
            injectedProperties.join(", ") +
            optionsStr.slice(closingBrace);

          const replacement = `${calleeSource}(${optionsWithCSS})`;
          s.overwrite(callStart, callEnd, replacement);
          overwrittenRanges.push([callStart, callEnd]);
          hasChanges = true;
        }

        // Self-host injection runs in both dev and build. In dev, the
        // companion `configureServer` hook serves the cached files
        // directly from `.vinext/fonts/` so the rewritten URLs resolve
        // against the dev origin; in build, the `writeBundle` hook copies
        // them into the client output directory.

        // Match: Identifier( — where the argument starts with {
        // The regex intentionally does NOT capture the options object; we use
        // _findBalancedObject() to handle nested braces correctly.
        const namedCallRe = /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(\s*(?=\{)/g;
        let namedCallMatch;
        while ((namedCallMatch = namedCallRe.exec(code)) !== null) {
          const [fullMatch, localName] = namedCallMatch;
          const importedName = fontLocals.get(localName);
          if (!importedName) continue;

          const callStart = namedCallMatch.index;
          // The regex consumed up to (but not including) the '{' due to the
          // lookahead — find the balanced object starting at the lookahead pos.
          const openParenEnd = callStart + fullMatch.length;
          const objRange = _findBalancedObject(code, openParenEnd);
          if (!objRange) continue;
          const optionsStr = code.slice(objRange[0], objRange[1]);
          const callEnd = _findCallEnd(code, objRange[1]);
          if (callEnd === null) continue;

          if (overwrittenRanges.some(([start, end]) => callStart < end && callEnd > start)) {
            continue;
          }

          await injectSelfHostedCss(
            callStart,
            callEnd,
            optionsStr,
            importedName.replace(/_/g, " "),
            localName,
          );
        }

        // Match: Identifier.Identifier( — where the argument starts with {
        const memberCallRe =
          /\b([A-Za-z_$][A-Za-z0-9_$]*)\.([A-Za-z_$][A-Za-z0-9_$]*)\s*\(\s*(?=\{)/g;
        let memberCallMatch;
        while ((memberCallMatch = memberCallRe.exec(code)) !== null) {
          const [fullMatch, objectName, propName] = memberCallMatch;
          if (!proxyObjectLocals.has(objectName)) continue;

          const callStart = memberCallMatch.index;
          const openParenEnd = callStart + fullMatch.length;
          const objRange = _findBalancedObject(code, openParenEnd);
          if (!objRange) continue;
          const optionsStr = code.slice(objRange[0], objRange[1]);
          const callEnd = _findCallEnd(code, objRange[1]);
          if (callEnd === null) continue;

          if (overwrittenRanges.some(([start, end]) => callStart < end && callEnd > start)) {
            continue;
          }

          await injectSelfHostedCss(
            callStart,
            callEnd,
            optionsStr,
            propertyNameToGoogleFontFamily(propName),
            `${objectName}.${propName}`,
          );
        }

        if (fontCss && cssModuleCalls) {
          setFontCss(
            fontCss.store,
            ownerFile,
            "google",
            moduleCss.sort(([a], [b]) => a - b).map(([, css]) => css),
          );
          if (cssModuleOwnerKey !== null) {
            s.append(
              [
                "",
                ...preloadImports,
                fontCssRegistration({
                  code,
                  ownerFile,
                  ownerKey: cssModuleOwnerKey,
                  fontUtilsPath: fontCss.fontUtilsPath,
                  kind: "google",
                }),
              ].join("\n"),
            );
            hasChanges = true;
          }
        }

        if (!hasChanges) return null;
        return magicStringTransformResult(s);
      },
    },

    // Copy cached Google Font files into the client output so the served
    // URLs produced by `_rewriteCachedFontCssToServedUrls` resolve against
    // the origin. Runs once, at the end of the client environment's build.
    //
    // `fetchAndCacheFont` downloads files into `<root>/.vinext/fonts/` and
    // leaves them there — nothing else copies them. Without this hook, the
    // rewritten `/assets/_vinext_fonts/...` URLs would 404 in production.
    writeBundle: {
      sequential: true,
      order: "post" as const,
      handler(outputOptions: { dir?: string }) {
        // Only copy on the client build — the server/SSR environments
        // don't serve static assets.
        //
        // Optional chaining on `this.environment` matches the convention
        // used by the other build-time plugins in `src/index.ts` (the
        // `vinext:precompress` and `vinext:cloudflare-build` plugins both
        // guard on `this.environment?.name !== "client"`). Vite 6+ always
        // populates `this.environment` inside writeBundle, but keeping
        // the guard makes the hook safely no-op if the code is ever
        // executed in a context where Rollup invokes it without a bound
        // environment (e.g. a thin unit test harness that invokes the
        // hook directly). Concretely: under normal Vite builds this
        // always resolves, the early-return is never taken.
        if (this.environment?.name !== "client") return;
        if (!cacheDir || !fs.existsSync(cacheDir)) return;
        const outDir = outputOptions.dir;
        if (!outDir) return;

        // Read the resolved `build.assetsDir` from the same environment
        // that the transform-time rewrite read it from, so the embedded
        // URL prefix and the physical copy location cannot diverge even
        // if a user customizes `build.assetsDir`.
        const assetsDir = this.environment.config?.build?.assetsDir ?? DEFAULT_ASSETS_DIR;
        const targetRoot = path.join(outDir, assetsDir, VINEXT_FONT_URL_NAMESPACE);

        // Recursive copy of every cached font file. Skip the companion
        // stylesheet artifact — that is only read by the build plugin
        // itself, never served at runtime.
        const stack: string[] = [cacheDir];
        while (stack.length > 0) {
          const dir = stack.pop();
          if (!dir) continue;
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const src = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              stack.push(src);
              continue;
            }
            if (!/\.(woff2?|ttf|otf|eot)$/i.test(entry.name)) continue;
            const relative = path.relative(cacheDir, src);
            const dest = path.join(targetRoot, relative);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(src, dest);
          }
        }
      },
    },
  } satisfies Plugin;
}

/**
 * Create the `vinext:local-fonts` Vite plugin.
 *
 * Rewrites relative font file paths in `next/font/local` calls into Vite
 * asset import references so that both dev (/@fs/...) and prod
 * (/assets/font-xxx.woff2) URLs resolve correctly.
 *
 * @param shimsDir - Absolute path to the shims directory (with trailing
 *   separator). Used to skip vinext's own shim files from transform — they
 *   contain example `next/font/local` paths in comments that must not be
 *   rewritten. A precise prefix check is required (rather than a loose
 *   substring match) because, now that `node_modules` is no longer excluded,
 *   the guard runs against arbitrary third-party package paths — some of
 *   which may legitimately contain the substring `font-local` (e.g. a
 *   package named `font-local-loader`) and must still be transformed. This
 *   mirrors `createGoogleFontsPlugin`, which takes `shimsDir` for the same
 *   reason.
 */
export function createLocalFontsPlugin(shimsDir: string, fontCss?: FontCssOptions): Plugin {
  return {
    name: "vinext:local-fonts",
    enforce: "pre",

    transform: {
      // NOTE: node_modules is intentionally NOT excluded here. npm packages
      // commonly wrap `next/font/local` and ship the font files alongside the
      // module (e.g. `geist/dist/mono.js` calls
      // `localFont({ src: "./fonts/geist-mono/GeistMono-Variable.woff2" })`).
      // Those relative `src` paths are resolved against the package's own
      // directory and must be promoted to Vite asset imports just like a user's
      // source files, otherwise the runtime `@font-face` references the raw
      // relative path and the font 404s. Next.js's font loader runs on these
      // package files too, so vinext must as well. The `code` filter plus the
      // default-import check below keep this from touching unrelated modules.
      filter: {
        id: {
          include: /\.(tsx?|jsx?|mjs)$/,
        },
        code: "next/font/local",
      },
      handler(code, id) {
        // Defensive guards — duplicate filter logic
        if (id.startsWith("\0")) return null;
        if (!id.match(/\.(tsx?|jsx?|mjs)$/)) return null;
        if (!code.includes("next/font/local")) return null;
        // Skip vinext's own shim files — the font-local shim contains example
        // paths in comments that would be incorrectly rewritten. A precise
        // prefix check against `shimsDir` (not a loose `id.includes("font-local")`
        // substring) is required now that node_modules is no longer excluded,
        // so legitimate third-party packages whose path happens to contain
        // `font-local` are still transformed. Mirrors `createGoogleFontsPlugin`.
        if (id.startsWith(shimsDir)) return null;

        // Collect every binding of the default import from next/font/local
        // (`localFont`, `{ default as x }`, `ns.default`), as `vinext:font-owner`
        // does, so family payloads only attach to real localFont calls, and
        // every owned call takes the same path: a call left on the runtime
        // path beside CSS module ones would apply out of source order.
        const localFontCallees: string[] = [];
        const importRe =
          /\bimport\s+((?:\{[^}]*\}|[^;\n{])+?)\s+from\s*(['"])next\/font\/local(?:\.js)?\2/g;
        let importMatch;
        while ((importMatch = importRe.exec(code)) !== null) {
          const parsed = parseGoogleFontImportClause(importMatch[1]);
          if (parsed.defaultLocal) localFontCallees.push(escapeRegExp(parsed.defaultLocal));
          if (parsed.namespaceLocal) {
            localFontCallees.push(`${escapeRegExp(parsed.namespaceLocal)}\\s*\\.\\s*default`);
          }
          for (const spec of parsed.named) {
            if (!spec.isType && spec.imported === "default") {
              localFontCallees.push(escapeRegExp(spec.local));
            }
          }
        }
        if (localFontCallees.length === 0) return null;

        const s = new MagicString(code);
        let hasChanges = false;
        let fontImportCounter = 0;
        const imports: string[] = [];

        // Match font file paths in `path: "..."` or `src: "..."` properties.
        // Captures: (1) property+colon prefix, (2) quote char, (3) the path.
        const fontPathRe = /((?:path|src)\s*:\s*)(['"])([^'"]+\.(?:woff2?|ttf|otf|eot))\2/g;

        let match;
        while ((match = fontPathRe.exec(code)) !== null) {
          const [fullMatch, prefix, _quote, fontPath] = match;
          const varName = `__vinext_local_font_${fontImportCounter++}`;

          // Add an import for this font file — Vite resolves it as a static
          // asset and returns the correct URL for both dev and prod.
          imports.push(`import ${varName} from ${JSON.stringify(fontPath)};`);

          // Replace: path: "./font.woff2" -> path: __vinext_local_font_0
          const matchStart = match.index;
          const matchEnd = matchStart + fullMatch.length;
          s.overwrite(matchStart, matchEnd, `${prefix}${varName}`);
          hasChanges = true;
        }

        const ownerFile = fontCssOwnerFile(id);
        const cssModuleCalls =
          fontCss !== undefined && canUseFontCssModule(this.environment?.name, code);
        const moduleCss: string[] = [];
        let cssModuleOwnerKey: string | null = null;
        const moduleKey = toSlash(path.relative(this.environment?.config?.root ?? "", ownerFile));

        // One pass over every callee, so the CSS module keeps the calls'
        // source order, as the runtime registered them.
        const localFontCallRe = new RegExp(
          String.raw`(?:^|[;{}\n])\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:${localFontCallees.join("|")})\s*\(\s*(?=\{)`,
          "g",
        );
        const familyPayloadInsertions = new Set<number>();
        let localFontCallMatch;
        while ((localFontCallMatch = localFontCallRe.exec(code)) !== null) {
          const bindingName = localFontCallMatch[1];
          const objRange = _findBalancedObject(code, localFontCallRe.lastIndex);
          if (!objRange) continue;
          if (_findCallEnd(code, objRange[1]) === null) continue;

          const insertAt = objRange[1] - 1;
          if (familyPayloadInsertions.has(insertAt)) continue;
          const optionsStr = code.slice(objRange[0], objRange[1]);
          if (/(?:^|[,{])\s*_vinext\s*:/.test(optionsStr)) continue;

          // Decide the separator from the last significant character before the
          // closing brace (see injectSelfHostedCss): comment- and
          // string-literal-aware, so a trailing comma hidden behind a comment is
          // honoured and a `//` inside a value (e.g. a path) is not mistaken for
          // a comment that would swallow the real comma → double comma.
          const lastChar = lastSignificantChar(optionsStr.slice(0, -1));
          const separator = lastChar === "{" || lastChar === "," ? "" : ", ";
          const internalFontProperties = [`family: ${JSON.stringify(bindingName)}`];
          // A statically read call gets a class identity from its source, in
          // every environment, so a module that both server and client
          // components import exports the same classes in each graph. The
          // runtime's identity hashes the files' URLs, which a CSS module
          // names as written. A server module's call with an owner key ships
          // its CSS as that CSS module, with the font files named relative to
          // the module, for Vite to resolve.
          const staticOptions = parseStaticObjectLiteral(optionsStr);
          if (staticOptions) {
            const { _vinextOwner: ownerKey, ...fontOptions } = staticOptions;
            const fontId = fnv1a64(JSON.stringify([moduleKey, bindingName, fontOptions]));
            internalFontProperties.push(`id: ${JSON.stringify(fontId)}`);
            if (cssModuleCalls && typeof ownerKey === "string") {
              moduleCss.push(
                getLocalFontCss({
                  ...(fontOptions as Parameters<typeof getLocalFontCss>[0]),
                  _vinext: { font: { family: bindingName, id: fontId } },
                }),
              );
              cssModuleOwnerKey = ownerKey;
              internalFontProperties.push("cssModule: true");
            }
          }
          s.appendLeft(
            insertAt,
            `${separator}_vinext: { font: { ${internalFontProperties.join(", ")} } }`,
          );
          familyPayloadInsertions.add(insertAt);
          hasChanges = true;
        }

        if (fontCss && cssModuleCalls) {
          setFontCss(fontCss.store, ownerFile, "local", moduleCss);
          if (cssModuleOwnerKey !== null) {
            s.append(
              fontCssRegistration({
                code,
                ownerFile,
                ownerKey: cssModuleOwnerKey,
                fontUtilsPath: fontCss.fontUtilsPath,
                kind: "local",
              }),
            );
          }
        }

        if (!hasChanges) return null;

        // Prepend the asset imports at the top of the file
        if (imports.length > 0) {
          s.prepend(imports.join("\n") + "\n");
        }

        return magicStringTransformResult(s);
      },
    },
  } satisfies Plugin;
}

const FONT_LOADER_SOURCES = new Set(["next/font/google", "next/font/local"]);

/**
 * vinext:font-owner — mark each server module that imports `next/font/google`
 * or `next/font/local` as the owner of the fonts its loader calls load.
 *
 * Each call of an imported loader (resolved by scope, so a shadowing local is
 * left alone, and not the shims' utility exports) whose options are an object
 * literal gets the module's key as `_vinextOwner`; a Google loader called
 * without options gets an object holding only the key. The loader sets the `vinext.font.owner` slot (see
 * `runWithFontOwner` in `shims/font-utils.ts`) for its own synchronous run, so
 * the shims record each font under the module that called it, even when other
 * modules evaluate in between (top-level `await`, concurrent requests). The
 * route font manifest (`plugins/font-owner-manifest.ts`) then lists the owners
 * each route reaches, and a render carries only their fonts, as Next.js'
 * `next-font-manifest` scopes fonts per entry.
 *
 * The key goes inside the options, not in a second argument or a wrapper, so
 * the font plugins that follow still match the call (`_findCallEnd` expects
 * `)` after the options, and `vinext:local-fonts` matches
 * `const x = localFont(`). A call without literal options (which Next.js
 * rejects) or through a re-exported loader stays unowned and carries to every
 * render.
 */
export function createFontOwnerPlugin(options: {
  shimsDir: string;
  onOwner: (key: string) => void;
}): Plugin {
  let root = "";
  return {
    name: "vinext:font-owner",
    enforce: "pre",
    applyToEnvironment(environment) {
      // Browser renders inject their own font styles and need no owner.
      return environment.config.consumer === "server";
    },
    configResolved(config) {
      root = config.root;
    },
    transform: {
      filter: {
        id: { include: SCRIPT_MODULE_ID_RE },
        code: /next\/font\/(?:google|local)/,
      },
      handler(code, id) {
        if (id.startsWith("\0") || id.startsWith(options.shimsDir)) return null;
        const lang = scriptParserLanguage(id);
        if (!lang) return null;
        let program: ESTree.Program;
        try {
          program = parseProgram(code, { lang });
        } catch {
          return null;
        }

        // Locals called as loaders, and locals whose members are loaders;
        // `true` for a Google loader, which may be called without options.
        // The shims' utility exports (`getSSRFontStyles`, …) are not loaders.
        const loaderLocals = new Map<string, boolean>();
        const loaderObjectLocals = new Set<string>();
        for (const node of program.body) {
          if (node.type !== "ImportDeclaration") continue;
          // vinext aliases every `next/*` shim with its `.js` form too.
          const source = String(node.source.value).replace(/\.js$/, "");
          if (!FONT_LOADER_SOURCES.has(source)) continue;
          const google = source === "next/font/google";
          for (const specifier of node.specifiers) {
            const local = specifier.local.name;
            if (specifier.type === "ImportSpecifier") {
              const imported =
                specifier.imported.type === "Identifier"
                  ? specifier.imported.name
                  : String(specifier.imported.value);
              // `import { default as x }` is the default import spelled out.
              if (imported === "default") {
                if (google) loaderObjectLocals.add(local);
                else loaderLocals.set(local, false);
              } else if (google && !GOOGLE_FONT_UTILITY_EXPORTS.has(imported)) {
                loaderLocals.set(local, true);
              }
            } else if (specifier.type === "ImportNamespaceSpecifier") {
              if (google) loaderObjectLocals.add(local);
              else loaderLocals.set(`${local}.default`, false);
            } else if (google) loaderObjectLocals.add(local);
            else loaderLocals.set(local, false);
          }
        }
        if (loaderLocals.size === 0 && loaderObjectLocals.size === 0) return null;

        const key = fontOwnerKey(root, id);
        const quotedKey = JSON.stringify(key);
        const s = new MagicString(code);
        walkAstScopes(program, (node, scope) => {
          if (node.type !== "CallExpression") return;
          const callee = node.callee;
          let local: string | null = null;
          let google: boolean | undefined;
          if (callee.type === "Identifier") {
            local = callee.name;
            google = loaderLocals.get(local);
          } else if (
            callee.type === "MemberExpression" &&
            !callee.computed &&
            callee.object.type === "Identifier" &&
            callee.property.type === "Identifier"
          ) {
            local = callee.object.name;
            google = loaderObjectLocals.has(local)
              ? GOOGLE_FONT_UTILITY_EXPORTS.has(callee.property.name)
                ? undefined
                : true
              : loaderLocals.get(`${local}.${callee.property.name}`);
          }
          // Only a name that resolves to the module scope is the import: a
          // parameter or local of the same name shadows it.
          if (google === undefined || findAstBindingScope(scope, local!)?.parent !== null) return;
          const firstArgument = node.arguments[0];
          if (firstArgument?.type === "ObjectExpression") {
            s.appendLeft(firstArgument.start + 1, `_vinextOwner: ${quotedKey}, `);
          } else if (google && node.arguments.length === 0) {
            // Parenthesized, so `vinext:google-fonts` (which matches only a
            // first argument starting with `{`) leaves the call to the runtime
            // as it did without options. The call ends at its `)`.
            s.appendLeft(node.end - 1, `({ _vinextOwner: ${quotedKey} })`);
          }
        });
        if (!s.hasChanged()) return null;
        options.onOwner(key);
        return magicStringTransformResult(s);
      },
    },
  } satisfies Plugin;
}
