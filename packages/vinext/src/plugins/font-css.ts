import fs from "node:fs";
import path, { toSlash } from "pathslash";
import { isFileLoadingAllowed, type Plugin, type ViteDevServer } from "vite";
import { stripViteModuleQuery } from "../utils/path.js";

/**
 * vinext:font-css — the CSS modules of the App Router's server-side
 * `next/font` calls.
 *
 * Next.js' font loader turns each `next/font` call into a CSS module, which
 * ships in the route's CSS files like any other stylesheet: the RSC payload
 * references it by href. A server component's fonts never run in the
 * browser, so vinext once serialized their rules into every RSC payload, the
 * document's inline flight data included.
 *
 * In the RSC environment, `vinext:google-fonts` and `vinext:local-fonts`
 * record each statically analysable call's CSS here (see `getGoogleFontCss`
 * and `getLocalFontCss` in the shims), as the CSS of
 * `<module>.__vinext_font.css`. A build emits `<module>.__vinext_font.js`,
 * which imports it, as a chunk of its own, so the rules get a CSS file of
 * their own: a link to them can't move other CSS in the cascade. The font
 * owner manifest maps each owner to that file's href (see
 * `plugins/font-owner-manifest.ts`), and in dev to the CSS module's URL, so a
 * render links the CSS of the owners it shows whichever modules this isolate
 * has run, `next/dynamic` ones included.
 *
 * The CSS module sits beside its owner, so the `url()`s in it resolve against
 * the owner's directory like those of a stylesheet it imports.
 */

const FONT_CSS_SUFFIX = ".__vinext_font.css";
const FONT_CSS_CHUNK_SUFFIX = ".__vinext_font.js";

/** The owner file of a build's font CSS chunk, by its facade module id, or null. */
export function fontCssChunkOwner(facadeModuleId: string | null | undefined): string | null {
  if (!facadeModuleId) return null;
  const file = toSlash(facadeModuleId);
  return file.endsWith(FONT_CSS_CHUNK_SUFFIX) ? file.slice(0, -FONT_CSS_CHUNK_SUFFIX.length) : null;
}

/**
 * The dev URL of the CSS module of `ownerFile`, as Vite names a module: by its
 * path under the root, or by `/@fs/` and its absolute path outside it.
 */
export function devFontCssUrl(root: string, base: string, ownerFile: string): string {
  const file = toSlash(ownerFile) + FONT_CSS_SUFFIX;
  const normalizedRoot = toSlash(root).replace(/\/$/, "");
  const url = file.startsWith(`${normalizedRoot}/`)
    ? file.slice(normalizedRoot.length)
    : `/@fs/${file.replace(/^\//, "")}`;
  return base.replace(/\/$/, "") + url;
}

/**
 * The id of a font CSS module. Its `url()`s name the files its owner's
 * preloads import, so they keep the URLs Vite gives those imports: byte-
 * identical font files share one emitted file, as in Next.js, whose font
 * loader names files by content hash. `vinext:css-url-assets-mark` leaves them
 * alone, or a reference restored to a sibling file would name a URL no
 * preload names, and that only the server output holds.
 */
export const FONT_CSS_MODULE_ID_RE = /\.__vinext_font\.css(?:[?#]|$)/;

export type FontCssLoaderKind = "google" | "local";

/** The order in which an owner's stylesheet holds each loader's rules. */
const FONT_CSS_LOADER_KINDS: readonly FontCssLoaderKind[] = ["google", "local"];

/** The CSS each owner file's calls of each loader recorded, by absolute path. */
export type FontCssStore = Map<string, Map<FontCssLoaderKind, string>>;

export function createFontCssStore(): FontCssStore {
  return new Map();
}

/**
 * Whether a module transformed in `environmentName` is an App Router server
 * module whose font calls can be CSS modules: a `"use client"` module only
 * leaves client references in the RSC graph.
 */
export function canUseFontCssModule(environmentName: string | undefined, code: string): boolean {
  return environmentName === "rsc" && !hasUseClientDirective(code);
}

// ECMAScript's line terminators, which end a line comment and, by automatic
// semicolon insertion, a directive.
const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/;
const isLineTerminator = (char: string) =>
  char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029";

// The index after the whitespace and comments at `index`, and whether they
// held a line break, or null in an unterminated comment.
function skipTrivia(code: string, index: number): { index: number; newline: boolean } | null {
  let newline = false;
  while (index < code.length) {
    const char = code[index] ?? "";
    if (/\s/.test(char)) {
      if (isLineTerminator(char)) newline = true;
      index++;
    } else if (code.startsWith("//", index)) {
      // The terminator stays, for the whitespace branch to count.
      index += 2;
      while (index < code.length && !isLineTerminator(code[index] ?? "")) index++;
    } else if (code.startsWith("/*", index)) {
      const end = code.indexOf("*/", index + 2);
      if (end === -1) return null;
      if (LINE_TERMINATOR_RE.test(code.slice(index, end))) newline = true;
      index = end + 2;
    } else {
      break;
    }
  }
  return { index, newline };
}

// Whether `code`'s directive prologue holds a `"use client"` directive, as
// @vitejs/plugin-rsc reads every directive of a module (`"use strict";
// "use client";` included). A scan rather than a regex: a lazy comment
// alternative inside a repeated group backtracks exponentially on inputs like
// `/*` + `*//*`….
function hasUseClientDirective(code: string): boolean {
  let trivia = skipTrivia(code, 0);
  while (trivia) {
    const quote = code[trivia.index];
    if (quote !== '"' && quote !== "'") return false;
    // The string literal, up to its closing quote. `\u2028` and `\u2029` may
    // stand in a string literal unescaped; `\n` and `\r` may not.
    let end = trivia.index + 1;
    while (end < code.length && code[end] !== quote && code[end] !== "\n" && code[end] !== "\r") {
      end += code[end] === "\\" ? 2 : 1;
    }
    if (code[end] !== quote) return false;
    const value = code.slice(trivia.index + 1, end);
    // A directive is a statement of the literal alone: `;`, a line break or
    // the end of the module ends it.
    const after = skipTrivia(code, end + 1);
    if (!after) return false;
    const terminated = code[after.index] === ";" || after.newline || after.index >= code.length;
    if (!terminated) return false;
    if (value === "use client") return true;
    trivia = skipTrivia(code, code[after.index] === ";" ? after.index + 1 : after.index);
  }
  return false;
}

/** The owner file a module id stands for. */
export function fontCssOwnerFile(id: string): string {
  return toSlash(stripViteModuleQuery(id));
}

/** Record the CSS of `ownerFile`'s calls of one loader, replacing what it recorded before. */
export function setFontCss(
  store: FontCssStore,
  ownerFile: string,
  kind: FontCssLoaderKind,
  css: readonly string[],
): void {
  let entry = store.get(ownerFile);
  if (!entry) {
    if (css.length === 0) return;
    entry = new Map();
    store.set(ownerFile, entry);
  }
  if (css.length === 0) entry.delete(kind);
  else entry.set(kind, css.join("\n"));
}

/**
 * A name for a binding generated into a module, from `base`: one `code` does
 * not contain anywhere, so it can't collide with a binding the module declares.
 */
export function unusedBindingName(code: string, base: string): string {
  let name = base;
  while (code.includes(name)) name += "_";
  return name;
}

const JAVASCRIPT_STRING_ESCAPES: Readonly<Record<string, string>> = {
  "<": "\\u003C",
  ">": "\\u003E",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};

// A string literal of generated code for a file path, with the characters
// that could end the code's context escaped, as in
// `plugins/extensionless-dynamic-import.ts`.
function toJavaScriptString(value: string): string {
  return JSON.stringify(value).replace(
    /[<>\u2028\u2029]/g,
    (character) => JAVASCRIPT_STRING_ESCAPES[character],
  );
}

/**
 * The `url()` prefix that points from the CSS module of `ownerFile` at the
 * directory `dir`, so Vite resolves and emits the files it names.
 */
export function relativeFontCssUrl(ownerFile: string, dir: string): string {
  const relative = path.relative(path.dirname(ownerFile), dir);
  // On Windows, a `dir` on another drive has no relative path: name it by its
  // absolute path, as the preloads import its files.
  if (path.isAbsolute(relative)) return toSlash(dir);
  const slashed = toSlash(relative);
  if (slashed === "") return ".";
  return slashed.startsWith("../") ? slashed : `./${slashed}`;
}

// The file a Vite `/@fs/` URL names, from what follows the prefix: a Windows
// path keeps its drive (`/@fs/C:/app/…`), a POSIX one its leading slash.
function fsPathOfUrl(rest: string): string {
  return /^[A-Za-z]:\//.test(rest) ? rest : `/${rest}`;
}

type EnvironmentConfig = Parameters<typeof isFileLoadingAllowed>[0];

function splitQuery(id: string): [string, string] {
  const index = id.search(/[?#]/);
  return index === -1 ? [id, ""] : [id.slice(0, index), id.slice(index)];
}

export function createFontCssPlugin(store: FontCssStore): Plugin {
  let root = "";
  let server: ViteDevServer | undefined;

  // The owner file of a font CSS module id, or null for another id.
  const ownerOf = (file: string, suffix: string) =>
    file.endsWith(suffix) ? file.slice(0, -suffix.length) : null;

  // Whether `owner` may own a font CSS module: one whose transform recorded
  // CSS, or, before that (a dev stylesheet request can come first), an
  // existing file Vite would load. Vite doesn't check `server.fs` for what a
  // plugin resolves and loads, so apply it here: a `/@fs/` URL must not make
  // the RSC environment transform, or reveal the existence of, a file outside
  // the allowed directories, under the requesting environment's `server.fs`.
  const isOwner = (owner: string, config: EnvironmentConfig) =>
    store.has(owner) || (isFileLoadingAllowed(config, owner) && fs.existsSync(owner));

  return {
    name: "vinext:font-css",
    enforce: "pre",
    configResolved(config) {
      root = toSlash(config.root);
    },
    configureServer(devServer) {
      server = devServer;
    },
    // An edited owner records its CSS again when the font plugins transform
    // it, but they skip a module whose last font import the edit removed.
    // Drop what it recorded first, so its CSS module stops serving the rules.
    watchChange(id) {
      store.delete(fontCssOwnerFile(id));
    },
    // A build emits the CSS module of each owner that recorded CSS as a chunk
    // of its own, after the font plugins have transformed the owner (they mark
    // its calls `cssModule: true`). Nothing imports it at runtime: the font
    // owner manifest names its CSS file.
    transform: {
      filter: { code: "cssModule: true" },
      handler(_code, id) {
        if (this.environment.name !== "rsc" || this.environment.mode !== "build") return;
        const owner = fontCssOwnerFile(id);
        if (!store.has(owner)) return;
        this.emitFile({ type: "chunk", id: owner + FONT_CSS_CHUNK_SUFFIX });
      },
    },
    resolveId: {
      filter: { id: /\.__vinext_font\.(?:css|js)(?:[?#]|$)/ },
      handler(source) {
        const config = this.environment.config;
        const [file, query] = splitQuery(toSlash(source));
        const suffix = file.endsWith(FONT_CSS_SUFFIX) ? FONT_CSS_SUFFIX : FONT_CSS_CHUNK_SUFFIX;
        const unprefixed = file.startsWith("/@fs/")
          ? fsPathOfUrl(file.slice("/@fs/".length))
          : file;
        // Our own imports name the absolute path; a dev stylesheet request
        // names its URL, relative to the root.
        for (const candidate of [unprefixed, path.join(root, unprefixed)]) {
          const owner = ownerOf(candidate, suffix);
          if (owner && isOwner(owner, config)) return candidate + query;
        }
        return null;
      },
    },
    load: {
      filter: { id: /\.__vinext_font\.(?:css|js)(?:[?#]|$)/ },
      async handler(id) {
        const [file] = splitQuery(toSlash(id));
        const config = this.environment.config;
        const chunkOwner = ownerOf(file, FONT_CSS_CHUNK_SUFFIX);
        if (chunkOwner) {
          if (!isOwner(chunkOwner, config)) return null;
          return `import ${toJavaScriptString(chunkOwner + FONT_CSS_SUFFIX)};\n`;
        }
        const owner = ownerOf(file, FONT_CSS_SUFFIX);
        // Vite's resolver hands on a `/@fs/` URL this plugin refused to resolve.
        if (!owner || !isOwner(owner, config)) return null;
        // Changes to the owner change its CSS.
        this.addWatchFile(owner);
        // In dev, the browser can ask for the stylesheet before the RSC
        // environment has transformed the owner in this server's lifetime.
        const rsc = server?.environments.rsc;
        if (rsc && this.environment.name !== "rsc") {
          await rsc.transformRequest(owner).catch(() => null);
        }
        // Google's rules before local ones, as the runtime path orders them
        // (whichever loader's transform recorded its CSS last).
        const css = store.get(owner);
        return FONT_CSS_LOADER_KINDS.flatMap((kind) => css?.get(kind) ?? []).join("\n");
      },
    },
  } satisfies Plugin;
}
