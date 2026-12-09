/**
 * CommonJS views of the `next/*` entrypoints, for `require("next/xyz")` in
 * modules vite-plugin-commonjs converts.
 *
 * vite-plugin-commonjs turns `require(x)` into a namespace import and reads
 * `ns.default || ns`. The `next/*` shims are ESM, and several export a
 * default object or component, so `require("next/cache")` returned that
 * default object (missing every other export of the module) and
 * `require("next/link")` returned the bare component, without its named
 * exports or `.default` (test/e2e/app-dir/app-esm-js, "should preserve ...
 * API exports for ESM and CommonJS imports").
 *
 * Next.js's CommonJS entries are the compiled module's `exports`
 * (packages/next/{link,dynamic,head,...}.js: `module.exports =
 * require('./dist/...')`). Its compiled modules end with the interop that
 * makes a default function or object the module itself:
 *
 *     if ((typeof exports.default === 'function' || (typeof exports.default
 *         === 'object' && exports.default !== null)) && typeof
 *         exports.default.__esModule === 'undefined') {
 *       Object.defineProperty(exports.default, '__esModule', { value: true });
 *       Object.assign(exports.default, exports);
 *       module.exports = exports.default;
 *     }
 *
 * so `require("next/dynamic")` is callable and is its own `.default`. Three
 * entries are written by hand instead, as plain objects without that interop
 * or a default: next/cache.js, next/server.js and next/headers.js. And
 * next/image (dist/shared/lib/image-external) and next/document
 * (dist/pages/_document) don't run the interop, so their `require()` is the
 * exports object, with `default` as one of its keys. The compiled entries
 * without a default (next/navigation, next/constants, next/og, ...) skip the
 * interop too: their `require()` is the exports object, without `default`.
 *
 * A required entry is rewritten here to a virtual module whose default export
 * is that view, built from the namespace of `next/xyz` itself, the public
 * facade (shims/next/navigation.ts), so vite-plugin-commonjs's
 * `ns.default || ns` reads it. Its keys are the facade's: the names
 * `import * as ns from "next/xyz"` gets in that environment, which is what
 * Next.js's two forms agree on. ESM imports are untouched. A facade's
 * default for an entry without one (Turbopack's `module.exports` for an ESM
 * import) stays out of the view, like the exports object Next.js returns.
 *
 * The view's keys are getters over the namespace, like the compiled module's
 * exports (`Object.defineProperty(exports, name, { enumerable: true, get })`),
 * so a binding assigned later stays live: next/client's `router`, which
 * Next.js assigns during hydration (packages/next/src/client/index.tsx:953).
 * The interop copies them onto the default, as Next.js's `Object.assign` does.
 *
 * In the react-server layer, next/form, next/image, next/legacy/image and
 * next/script are "use client" modules in Next.js, and a react-server
 * `require()` of them gets the client module proxy, an object; vinext's view
 * there is the plain namespace object, not the callable interop.
 */
import MagicString from "magic-string";
import type { Plugin } from "vite";
import { stripViteModuleQuery } from "../utils/path.js";
import { SCRIPT_MODULE_ID_RE } from "./ast-utils.js";
import { isReactServerEnvironment } from "./environment.js";
import { collectLiteralRequires } from "./require-condition-resolution.js";

const VIEW_PREFIX = "virtual:next-cjs-view:";
const RESOLVED_VIEW_PREFIX = `\0${VIEW_PREFIX}`;
const LITERAL_REQUIRE_RE = /\brequire\s*\(\s*["'`]next\//;

/**
 * How Next.js shapes `require()` of an entry: `interop` (a default function
 * or object becomes the module, carrying every export), `exports` (the
 * compiled exports object, `default` included, with `__esModule`), `named`
 * (the compiled exports object of a module without a default) or `plain` (a
 * hand-written object).
 */
export type NextCjsViewShape = "interop" | "exports" | "named" | "plain";

/** The public `next/*` entrypoints that have a CommonJS file in the next package. */
const NEXT_CJS_VIEW_SHAPES: Readonly<Record<string, NextCjsViewShape>> = {
  app: "interop",
  cache: "plain",
  client: "named",
  "compat/router": "named",
  constants: "named",
  document: "exports",
  dynamic: "interop",
  error: "interop",
  form: "interop",
  head: "interop",
  headers: "plain",
  image: "exports",
  "legacy/image": "interop",
  link: "interop",
  navigation: "named",
  offline: "named",
  og: "named",
  router: "interop",
  script: "interop",
  server: "plain",
  "web-vitals": "named",
};

/** "use client" entries in Next.js, whose react-server `require()` is an object. */
const CLIENT_REFERENCE_ENTRIES = new Set(["form", "image", "legacy/image", "script"]);

/** `next/link.js` → `link`, or null for a specifier that isn't a CommonJS entry. */
export function nextCjsEntryName(specifier: string): string | null {
  if (!specifier.startsWith("next/")) return null;
  const entry = specifier.slice("next/".length).replace(/\.js$/, "");
  return Object.hasOwn(NEXT_CJS_VIEW_SHAPES, entry) ? entry : null;
}

/**
 * `reactServer`: the module requiring the entry is compiled in the
 * react-server layer (plugins/environment.ts), not merely in an environment
 * named "rsc".
 */
export function nextCjsViewShape(entry: string, reactServer: boolean): NextCjsViewShape {
  if (reactServer && CLIENT_REFERENCE_ENTRIES.has(entry)) return "exports";
  return NEXT_CJS_VIEW_SHAPES[entry] ?? "named";
}

/** The virtual module that exports `entry`'s CommonJS view as its default. */
export function nextCjsViewModule(entry: string, shape: NextCjsViewShape): string {
  return `import * as ns from ${JSON.stringify(`next/${entry}`)};
const shape = ${JSON.stringify(shape)};
const named = {};
for (const key of Object.keys(ns)) {
  if (key === "default") continue;
  Object.defineProperty(named, key, { enumerable: true, get: () => ns[key] });
}
const hasDefault = Object.prototype.hasOwnProperty.call(ns, "default");
const defaultExport = hasDefault ? Reflect.get(ns, "default") : undefined;
let view;
if (
  shape === "interop" &&
  (typeof defaultExport === "function" || (typeof defaultExport === "object" && defaultExport !== null)) &&
  typeof defaultExport.__esModule === "undefined"
) {
  Object.defineProperty(defaultExport, "__esModule", { value: true });
  Object.assign(defaultExport, named);
  defaultExport.default = defaultExport;
  view = defaultExport;
} else {
  view = named;
  if (shape !== "plain") {
    Object.defineProperty(view, "__esModule", { value: true });
    if (shape !== "named" && hasDefault) view.default = defaultExport;
  }
}
export default view;
`;
}

export function createNextCjsViewsPlugin(
  commonjsTransformFilter?: (id: string) => boolean | undefined,
): Plugin {
  return {
    name: "vinext:next-cjs-views",
    enforce: "pre",
    resolveId: {
      // A hook without a filter runs in JS for every resolution of the build.
      filter: { id: /^virtual:next-cjs-view:/ },
      handler(source) {
        if (source.startsWith(VIEW_PREFIX)) return `\0${source}`;
      },
    },
    load: {
      // RESOLVED_VIEW_PREFIX. Without a native filter every module load of the
      // build calls into JS.
      filter: { id: /^\0virtual:next-cjs-view:/ },
      handler(id) {
        if (!id.startsWith(RESOLVED_VIEW_PREFIX)) return;
        const entry = id.slice(RESOLVED_VIEW_PREFIX.length);
        if (!Object.hasOwn(NEXT_CJS_VIEW_SHAPES, entry)) return;
        return nextCjsViewModule(
          entry,
          nextCjsViewShape(entry, isReactServerEnvironment(this.environment)),
        );
      },
    },
    transform: {
      filter: { id: SCRIPT_MODULE_ID_RE, code: LITERAL_REQUIRE_RE },
      handler(code, id) {
        const cleanId = stripViteModuleQuery(id);
        // Only modules the CommonJS transform converts read `ns.default || ns`
        // (see `vinext:require-condition-resolution`).
        const disposition = commonjsTransformFilter?.(cleanId);
        if (disposition === false || (disposition !== true && cleanId.includes("node_modules"))) {
          return null;
        }
        const output = new MagicString(code);
        let changed = false;
        for (const { argument, specifier } of collectLiteralRequires(code, id)) {
          const entry = nextCjsEntryName(specifier);
          if (!entry) continue;
          output.overwrite(argument.start, argument.end, JSON.stringify(`${VIEW_PREFIX}${entry}`));
          changed = true;
        }
        if (!changed) return null;
        return { code: output.toString(), map: output.generateMap({ hires: "boundary" }) };
      },
    },
  };
}
