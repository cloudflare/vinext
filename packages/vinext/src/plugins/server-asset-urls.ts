/**
 * vinext:server-asset-urls — `fetch(new URL("./file", import.meta.url))` in
 * server code.
 *
 * Next.js's edge runtime lets server code fetch a file it references with
 * `new URL("<file>", import.meta.url)`: the compiler emits the file into the
 * edge function's assets and its sandboxed `fetch` returns the file's bytes
 * (server/web/sandbox/fetch-inline-assets.ts). Vite's asset-URL transform only
 * runs for the client, so in vinext's server environments the expression stays
 * a `file:` URL that no runtime's `fetch` can read, and that points at no file
 * once the module is bundled.
 *
 * Next.js applies this only in its edge compiler (`webpack-config.ts`, the
 * `url` dependency rule under `isEdgeServer`), so the plugin only runs in an
 * app that has edge code: a route or a middleware Next.js compiles for the edge
 * runtime (routing/edge-runtime-routes.ts). An app with none pays nothing: no
 * transform, no asset modules and no fetch wrapper. vinext compiles edge and
 * Node.js routes into one server graph, where a module shared by both is
 * transformed once, so in an app with edge code the plugin covers every server
 * module, dependencies included (as Next.js's edge rule covers every module of
 * an edge bundle). For each such expression, it:
 *   - resolves the file like Vite's client transform does: relative to the
 *     module, or as a package path (`"my-pkg/file.json"`);
 *   - imports a virtual module for the file, ahead of the module's own
 *     imports, which inlines the file's bytes, so they ship in every server
 *     bundle, Workers included, and registers them with the patched `fetch`
 *     (`registerServerAssetUrl` in shims/fetch-cache.ts);
 *   - rewrites the expression to the URL they are registered under: the
 *     file's `file:` URL with a hash of its content as the query.
 *
 * A Node.js route reading the URL with `fs` still reads the source file: `fs`
 * and `fileURLToPath` ignore the query. The content hash keeps the URL as hard
 * to guess as Next.js's hashed asset names, so a route that fetches a
 * caller-supplied URL can't be made to read a referenced file.
 *
 * A URL passed straight to `new Worker()` or `new SharedWorker()` is a worker
 * entry, not data, and is left alone, as is a `new URL()` its author opted out
 * of bundling with a `webpackIgnore: true` or `turbopackIgnore: true` comment. So are `@vercel/og`'s modules: its WASM
 * fallbacks (`new URL("./resvg.wasm", import.meta.url)`) are handled by
 * vinext's og plugins, which rely on the expression staying relative to the
 * emitted chunk.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import type { ESTree, Plugin } from "vite";
import MagicString from "magic-string";
import path from "pathslash";
import { stripViteModuleQuery } from "../utils/path.js";
import { type AstScope, findAstBindingScope, walkAstScopes } from "./ast-scope.js";
import {
  isIdentifierNamed,
  parseProgram,
  walkAst,
  scriptParserLanguage,
  staticStringValue,
} from "./ast-utils.js";
import { IMPORT_META_URL_CANDIDATE_RE } from "./import-meta-url.js";
import { magicStringTransformResult, omitUnusedBuildSourcemap } from "./transform-result.js";

const SERVER_ASSET_QUERY = "?vinext-server-asset";
const SERVER_ASSET_PREFIX = "\0vinext-server-asset:";
// oxlint-disable-next-line no-control-regex -- null byte prefix is intentional (Vite virtual module convention)
const SERVER_ASSET_ID_RE = /^\u0000vinext-server-asset:/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/;

type AssetReference = {
  start: number;
  end: number;
  url: string;
};

export function createServerAssetUrlsPlugin(options: {
  fetchCacheModule: string;
  /** Whether the app has a route or middleware Next.js compiles for the edge runtime. */
  hasEdgeRuntimeRoutes: () => boolean;
}): Plugin {
  // Decided once per resolved config, for every server environment. In dev,
  // a route that becomes the app's first edge route takes effect on restart.
  let enabled: boolean | undefined;
  // The files the transform below referenced. Only these are served as asset
  // modules: the query is public, so an import of `<any path>?vinext-server-asset`
  // written in a module must not read a file the transform never resolved.
  const assetFiles = new Set<string>();
  return {
    name: "vinext:server-asset-urls",

    configResolved() {
      enabled = undefined;
    },

    applyToEnvironment(environment) {
      if (environment.config.consumer !== "server") return false;
      enabled ??= options.hasEdgeRuntimeRoutes();
      return enabled;
    },

    resolveId: {
      // Before Vite's resolver and asset plugin, which would claim the file.
      order: "pre",
      filter: { id: /\?vinext-server-asset$/ },
      handler(source) {
        const filePath = source.slice(0, -SERVER_ASSET_QUERY.length);
        if (!assetFiles.has(filePath)) return null;
        return SERVER_ASSET_PREFIX + filePath;
      },
    },

    load: {
      order: "pre",
      filter: { id: SERVER_ASSET_ID_RE },
      handler(id) {
        const filePath = id.slice(SERVER_ASSET_PREFIX.length);
        if (!assetFiles.has(filePath)) return null;
        // Editing the asset in dev reloads the modules that reference it.
        this.addWatchFile(filePath);
        let bytes: Buffer;
        try {
          bytes = fs.readFileSync(filePath);
        } catch {
          return this.error(`[vinext] Could not read asset: ${filePath}`);
        }
        const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
        const href = `${pathToFileURL(filePath).href}?vinext-asset=${hash}`;
        // The id keeps the asset's extension, which Rolldown would otherwise
        // read as the module type (`.txt` is a text module, `.json` JSON).
        return {
          code: [
            `import { registerServerAssetUrl } from ${JSON.stringify(options.fetchCacheModule)};`,
            `export default registerServerAssetUrl(${JSON.stringify(href)}, ${JSON.stringify(bytes.toString("base64"))});`,
          ].join("\n"),
          moduleType: "js",
        };
      },
    },

    transform: {
      filter: {
        id: {
          // `.mdx` arrives here already compiled to JavaScript by `vinext:mdx`,
          // a pre-transform.
          include: /\.(?:[cm]?[jt]s|[jt]sx|mdx)(?:\?.*)?$/i,
          // `@vercel/og` is left to `vinext:og-font-patch`, `vinext:og-harfbuzz`
          // and `vinext:og-assets` (see above).
          exclude: [/\/node_modules\/@vercel\/og\//, /^\0/],
        },
        // Over-inclusive on purpose; the AST walk below does the exact match.
        code: IMPORT_META_URL_CANDIDATE_RE,
      },
      async handler(code, id) {
        const modulePath = stripViteModuleQuery(id);
        if (!path.isAbsolute(modulePath)) return null;

        let ast: ESTree.Program;
        try {
          ast = parseProgram(code, { lang: scriptParserLanguage(modulePath) ?? "jsx" });
        } catch {
          return null;
        }

        const references = collectAssetReferences(ast, code);
        if (references.length === 0) return null;

        const output = new MagicString(code);
        const bindingPrefix = uniqueBindingPrefix(ast);
        const bindings = new Map<string, string>();
        for (const reference of references) {
          const filePath = await resolveAssetFile(reference.url, modulePath, (source) =>
            this.resolve(source, id, { skipSelf: true }),
          );
          if (!filePath) continue;
          assetFiles.add(filePath);
          let binding = bindings.get(filePath);
          if (!binding) {
            binding = `${bindingPrefix}${bindings.size}`;
            bindings.set(filePath, binding);
          }
          output.overwrite(reference.start, reference.end, `new URL(${binding})`);
        }
        if (bindings.size === 0) return null;

        // The asset modules come first, so the fetch patch is installed before
        // the module's own imports evaluate, and after the hashbang and the
        // directive prologue (`"use client"`, `"use server"`), which must stay
        // at the top of the module.
        const imports = [...bindings]
          .map(
            ([filePath, binding]) =>
              `import ${binding} from ${JSON.stringify(filePath + SERVER_ASSET_QUERY)};`,
          )
          .join("\n");
        const prologueEnd = findDirectivePrologueEnd(ast);
        if (prologueEnd === 0) {
          output.prepend(`${imports}\n`);
        } else {
          output.appendLeft(prologueEnd, `\n${imports}`);
        }
        return omitUnusedBuildSourcemap(this.environment, magicStringTransformResult(output));
      },
    },
  };
}

/**
 * A prefix for the generated import bindings that no identifier in the module
 * starts with, so no binding of the module's own can share a `<prefix><n>`
 * name. Identifier names are read from the AST, where a Unicode escape in the
 * source (`ass\u0065t`) is already decoded.
 */
function uniqueBindingPrefix(ast: ESTree.Program): string {
  const names: string[] = [];
  walkAst(ast, (node) => {
    if (node.type === "Identifier" || node.type === "JSXIdentifier") names.push(node.name);
  });
  let prefix = "__vinext_server_asset_";
  while (names.some((name) => name.startsWith(prefix))) prefix = `_${prefix}`;
  return prefix;
}

/**
 * Find every `new URL("<static string>", import.meta.url)` expression. Only the
 * direct form is matched, as in Vite's client transform, and only when `URL`
 * is the global constructor: as with webpack's `new URL()` handling in
 * Next.js's edge compiler, a module's own `URL` binding is left alone. The URL
 * argument of the global `new Worker()` and `new SharedWorker()` is skipped, and
 * so is an expression with an ignore comment (`hasIgnoreComment`).
 */
function collectAssetReferences(ast: ESTree.Program, code: string): AssetReference[] {
  const references: AssetReference[] = [];
  const workerEntries = new Set<ESTree.Node>();
  const isGlobal = (callee: ESTree.Node, name: string, scope: AstScope) =>
    isIdentifierNamed(callee, name) && findAstBindingScope(scope, name) === null;
  walkAstScopes(ast, (node, scope) => {
    if (node.type !== "NewExpression") return;
    if (isGlobal(node.callee, "Worker", scope) || isGlobal(node.callee, "SharedWorker", scope)) {
      if (node.arguments[0]) workerEntries.add(node.arguments[0]);
      return;
    }
    if (
      workerEntries.has(node) ||
      node.arguments.length !== 2 ||
      !isGlobal(node.callee, "URL", scope)
    ) {
      return;
    }
    const url = staticStringValue(node.arguments[0]);
    if (
      url !== null &&
      isImportMetaUrl(node.arguments[1]) &&
      !hasIgnoreComment(code.slice(node.callee.end, node.arguments[0].start))
    ) {
      references.push({ start: node.start, end: node.end, url });
    }
  });
  return references;
}

/**
 * Whether the comments ahead of a `new URL()` expression's first argument opt
 * it out of bundling: `new URL(/* webpackIgnore: true *\/ "./file",
 * import.meta.url)`. Ported from Turbopack (`parse_directives` in
 * turbopack-ecmascript/src/analyzer/imports.rs), which reads `webpackIgnore`
 * and `turbopackIgnore` from the first argument's leading comments, the last
 * one winning. `between` is the source from the callee to that argument.
 */
function hasIgnoreComment(between: string): boolean {
  let ignore = false;
  for (const [, block, line] of between.matchAll(/\/\*([\s\S]*?)\*\/|\/\/(.*)/g)) {
    const text = (block ?? line).trim();
    const colon = text.indexOf(":");
    if (colon === -1) continue;
    const directive = text.slice(0, colon).trim();
    if (directive !== "webpackIgnore" && directive !== "turbopackIgnore") continue;
    const value = text.slice(colon + 1).trim();
    if (value === "true") ignore = true;
    else if (value === "false") ignore = false;
  }
  return ignore;
}

function isImportMetaUrl(node: ESTree.Node): boolean {
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "MetaProperty" &&
    isIdentifierNamed(node.object.meta, "import") &&
    isIdentifierNamed(node.object.property, "meta") &&
    isIdentifierNamed(node.property, "url")
  );
}

/** The end of the hashbang and the directive prologue, or 0 when there are none. */
function findDirectivePrologueEnd(ast: ESTree.Program): number {
  let end = ast.hashbang?.end ?? 0;
  for (const statement of ast.body) {
    if (
      statement.type !== "ExpressionStatement" ||
      statement.expression.type !== "Literal" ||
      typeof statement.expression.value !== "string"
    ) {
      break;
    }
    end = statement.end;
  }
  return end;
}

/**
 * Resolve the file a `new URL(url, import.meta.url)` expression names, as
 * Vite's client transform does (`preferRelative`): relative to the module
 * first, then as a package path. A query or a hash names the same file, as with
 * webpack's `url` dependency in Next.js's edge compiler, whose asset loader
 * emits the file and drops the suffix (`blob:<name>`); here the expression
 * becomes the file's registered URL, without the suffix too. A URL with a
 * scheme or an absolute path, a directory and a missing file are left to the
 * runtime.
 */
async function resolveAssetFile(
  url: string,
  modulePath: string,
  resolve: (source: string) => Promise<{ id: string; external?: boolean | string } | null>,
): Promise<string | null> {
  const pathname = url.replace(/[?#][\s\S]*$/, "");
  if (pathname === "" || URL_SCHEME_RE.test(pathname) || pathname.startsWith("/")) {
    return null;
  }

  const relativePath = path.resolve(path.dirname(modulePath), pathname);
  if (isFile(relativePath)) return relativePath;
  if (pathname.startsWith(".")) return null;

  const resolved = await resolve(pathname);
  if (!resolved) return null;
  const filePath = stripViteModuleQuery(resolved.id);
  return path.isAbsolute(filePath) && isFile(filePath) ? filePath : null;
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
