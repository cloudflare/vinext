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
 * and `getLocalFontCss` in the shims) and append to the calling module a
 * registration of `<module>.__vinext_font.js` (see {@link fontCssRegistration}).
 * That module imports `<module>.__vinext_font.css`, which holds the rules, and
 * exports `import.meta.viteRsc.loadCss()`, the links @vitejs/plugin-rsc
 * renders for it. The owner imports it dynamically, so in a build the rules
 * get a CSS file of their own: a link to them can't move the owner chunk's
 * other CSS in the cascade. A render then links the CSS of the owners it
 * shows (`getFontCss` in `shims/font-utils.ts`).
 *
 * The CSS module sits beside its owner, so the `url()`s in it resolve against
 * the owner's directory like those of a stylesheet it imports.
 */

const FONT_CSS_SUFFIX = ".__vinext_font.css";
const FONT_CSS_LINKS_SUFFIX = ".__vinext_font.js";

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
  return environmentName === "rsc" && !startsWithUseClient(code);
}

// Whether `code` opens with a `"use client"` directive after whitespace and
// comments. A scan rather than a regex: a lazy comment alternative inside a
// repeated group backtracks exponentially on inputs like `/*` + `*//*`….
function startsWithUseClient(code: string): boolean {
  let index = 0;
  while (index < code.length) {
    if (/\s/.test(code[index] ?? "")) {
      index++;
    } else if (code.startsWith("//", index)) {
      const end = code.indexOf("\n", index + 2);
      if (end === -1) return false;
      index = end + 1;
    } else if (code.startsWith("/*", index)) {
      const end = code.indexOf("*/", index + 2);
      if (end === -1) return false;
      index = end + 2;
    } else {
      break;
    }
  }
  return code.startsWith('"use client"', index) || code.startsWith("'use client'", index);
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

/**
 * The code to append to an owner module: the registration of its font CSS
 * links under its owner key. Each loader's plugin appends its own, under its
 * own local name, unused in the owner's `code`, and registering twice keeps
 * one entry.
 */
export function fontCssRegistration(options: {
  code: string;
  ownerFile: string;
  ownerKey: string;
  fontUtilsPath: string;
  kind: FontCssLoaderKind;
}): string {
  const local = unusedBindingName(options.code, `__vinext_registerFontCss_${options.kind}`);
  return [
    "",
    `import { registerFontCss as ${local} } from ${toJavaScriptString(options.fontUtilsPath)};`,
    `${local}(${toJavaScriptString(options.ownerKey)}, () => import(${toJavaScriptString(options.ownerFile + FONT_CSS_LINKS_SUFFIX)}));`,
    "",
  ].join("\n");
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
    resolveId: {
      filter: { id: /\.__vinext_font\.(?:css|js)(?:[?#]|$)/ },
      handler(source) {
        const config = this.environment.config;
        const [file, query] = splitQuery(toSlash(source));
        const suffix = file.endsWith(FONT_CSS_SUFFIX) ? FONT_CSS_SUFFIX : FONT_CSS_LINKS_SUFFIX;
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
        const linksOwner = ownerOf(file, FONT_CSS_LINKS_SUFFIX);
        if (linksOwner) {
          if (!isOwner(linksOwner, config)) return null;
          return [
            `import ${toJavaScriptString(linksOwner + FONT_CSS_SUFFIX)};`,
            "export default import.meta.viteRsc.loadCss();",
            "",
          ].join("\n");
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
