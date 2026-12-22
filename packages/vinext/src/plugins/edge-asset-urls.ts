/**
 * vinext:edge-asset-urls
 *
 * Next.js's edge compiler turns `new URL("<file>", import.meta.url)` into an
 * asset of the edge function: webpack's `next-middleware-asset-loader` emits
 * the file under a content-hashed name and makes the URL `blob:<name>`, and the
 * edge sandbox's fetch serves that URL from the file
 * (server/web/sandbox/fetch-inline-assets.ts). So an edge route can
 * `fetch(new URL("./data.txt", import.meta.url))` and get the file's bytes.
 * Only edge compilations do this: Node.js routes keep the `file:` URL.
 *
 * Vite's own asset URL transform only runs for the client, so in a server
 * build the expression kept naming the source file. This plugin applies
 * Next.js's rule to each server module that route discovery names as an edge
 * middleware, API route, route handler or metadata route (see
 * routing/edge-route-modules.ts; pages are left alone): it rewrites the
 * expression to `new URL("blob:<name>")`, where `<name>` is the file's
 * basename with a content hash (`text-file.0123456789abcdef.txt`, webpack's
 * `[name].[hash].[ext]`), and imports a generated module that inlines the
 * file's bytes and registers them with the fetch patch's origin fetch
 * (`registerEdgeAsset` in shims/fetch-cache.ts). The bytes ship in the server
 * bundle, so the URL resolves the same way in dev, on Node.js and on Workers,
 * and no build path reaches the output.
 *
 * Only the static form is handled: the global `URL` constructor with a string
 * literal and `import.meta.url`. A URL with a scheme, an absolute path, or a
 * path that names no file is left as written.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import MagicString from "magic-string";
import path from "pathslash";
import type { ESTree, Plugin } from "vite";
import { stripViteModuleQuery } from "../utils/path.js";
import { findInNodeModules } from "../utils/project.js";
import { VIRTUAL_MODULE_ID_RE, VIRTUAL_PREFIX } from "../utils/virtual-module.js";
import { findAstBindingScope, walkAstScopes } from "./ast-scope.js";
import {
  findDirectivePrologueEnd,
  isIdentifierNamed,
  parseProgram,
  staticStringValue,
} from "./ast-utils.js";
import { magicStringTransformResult, omitUnusedBuildSourcemap } from "./transform-result.js";

const EDGE_ASSET_MODULE_PREFIX = "virtual:vinext-edge-asset:";
const RESOLVED_EDGE_ASSET_MODULE_PREFIX = `${VIRTUAL_PREFIX}${EDGE_ASSET_MODULE_PREFIX}`;
const URL_SCHEME_RE = /^[a-z][a-z\d+.-]*:/i;

type AssetUrlExpression = { start: number; end: number; specifier: string };

function isImportMetaUrl(node: ESTree.Node | undefined): boolean {
  return (
    node?.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "MetaProperty" &&
    isIdentifierNamed(node.object.meta, "import") &&
    isIdentifierNamed(node.object.property, "meta") &&
    isIdentifierNamed(node.property, "url")
  );
}

// A comment, or the argument list's opening parenthesis.
const LEADING_COMMENT_RE = /\/\*([\s\S]*?)\*\/|\/\/([^\n\r]*)|(\()/g;

/**
 * Whether the comments in `code` before the first argument opt the
 * `new URL(...)` out of bundling, as Turbopack reads them (`parse_directives`
 * in turbopack-ecmascript's analyzer/imports.rs): each of the first argument's
 * leading comments, block or line, in order, whose text is
 * `<directive>: <value>` with the directive `webpackIgnore` or
 * `turbopackIgnore` and the value `true` or `false`. The last one wins.
 */
function isOptedOutByLeadingComments(code: string): boolean {
  let inArguments = false;
  let ignore = false;
  for (const match of code.matchAll(LEADING_COMMENT_RE)) {
    if (match[3] !== undefined) {
      // A second parenthesis opens a parenthesized argument: comments after it
      // lead what is inside, not the argument.
      if (inArguments) break;
      inArguments = true;
      continue;
    }
    if (!inArguments) continue;
    const text = (match[1] ?? match[2]).trim();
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

/**
 * Every `new URL("<string>", import.meta.url)` that calls the global `URL`,
 * except one a magic comment before its first argument opts out of bundling.
 * This is Turbopack's rule (`visit_new_expr` and `parse_directives` in
 * turbopack-ecmascript's analyzer/imports.rs): only the first argument's
 * leading comments count, each `webpackIgnore: <bool>` or
 * `turbopackIgnore: <bool>` on its own, the last one winning. webpack's URLParserPlugin
 * reads the options of every comment in the whole expression, so it also
 * leaves `new URL("./a", /* webpackIgnore: true *\/ import.meta.url)` or a
 * comment with several options as written; where the two bundlers disagree,
 * vinext follows Turbopack, which bundles those forms.
 */
function findAssetUrlExpressions(program: ESTree.Program, code: string): AssetUrlExpression[] {
  const expressions: AssetUrlExpression[] = [];
  walkAstScopes(program, (node, scope) => {
    if (node.type !== "NewExpression" || !isIdentifierNamed(node.callee, "URL")) return;
    if (node.arguments.length !== 2 || !isImportMetaUrl(node.arguments[1])) return;
    const specifier = staticStringValue(node.arguments[0]);
    if (specifier === null || findAstBindingScope(scope, "URL") !== null) return;
    if (isOptedOutByLeadingComments(code.slice(node.callee.end, node.arguments[0].start))) return;
    expressions.push({ start: node.start, end: node.end, specifier });
  });
  return expressions;
}

function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Whether `error`, or an error it wraps (`cause`), is the resolver rejecting
 * the package subpath that `request` names because the package's `exports`
 * map leaves it out. Vite 8 resolves with oxc-resolver, which reports that as
 * `"<subpath>" is not exported under the conditions [...] from package <dir>`
 * (its `PackagePathNotExported` error) with no error code of its own: in dev
 * the error is the resolver plugin's, in a build Rolldown wraps it in a
 * `cause`. So the message is matched, for this request's subpath only.
 */
function isUnexportedSubpathError(error: unknown, request: string): boolean {
  const segments = request.split("/");
  const nameLength = request.startsWith("@") ? 2 : 1;
  const subpath = segments.length > nameLength ? `./${segments.slice(nameLength).join("/")}` : ".";
  const needle = `"${subpath}" is not exported under the conditions `;
  const seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current);) {
    if (current.message.includes(needle)) return true;
    seen.add(current);
    current = current.cause;
  }
  return false;
}

// Vite's resolver, as an error names the plugin that failed: `vite:resolve`,
// or the native one, `builtin:vite-resolve` in dev and `rolldown:vite-resolve`
// in a build. A dev error carries it as its `plugin`; a build's names it in its
// message ("Got plugin `rolldown:vite-resolve` threw an error"), as the
// plugins that call `this.resolve` in turn wrap the error under their own.
const VITE_RESOLVER_RE = /^(?:vite:resolve|(?:builtin|rolldown):vite-resolve)$/;
const VITE_RESOLVER_MESSAGE_RE =
  /plugin `(?:vite:resolve|(?:builtin|rolldown):vite-resolve)` threw/;

/**
 * Whether `error`, thrown resolving a bare request, is Vite's resolver failing
 * on the package installed at `packageDir` (a malformed `package.json` or
 * `exports` map): an error, or one of its causes, that Vite's resolver threw
 * and that names the package's `package.json`. A resolver plugin's error is
 * not, nor is any other error of Vite's resolver.
 */
function isPackageResolutionError(error: unknown, packageDir: string): boolean {
  const manifests = [path.join(packageDir, "package.json")];
  try {
    // The resolver may name the package by its real path (a linked package).
    manifests.push(path.join(fs.realpathSync(packageDir), "package.json"));
  } catch {
    // A package directory that can't be resolved is named as found.
  }
  const seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current);) {
    const { message } = current;
    const plugin = (current as { plugin?: unknown }).plugin;
    const byViteResolver =
      (typeof plugin === "string" && VITE_RESOLVER_RE.test(plugin)) ||
      VITE_RESOLVER_MESSAGE_RE.test(message);
    if (byViteResolver && manifests.some((manifest) => message.includes(manifest))) return true;
    seen.add(current);
    current = current.cause;
  }
  return false;
}

/**
 * The directory of the package the bare `request` names (its first segment,
 * or two for a scoped name), in the nearest `node_modules` above `importerDir`.
 */
function findPackageDir(request: string, importerDir: string): string | null {
  const name = request
    .split("/")
    .slice(0, request.startsWith("@") ? 2 : 1)
    .join("/");
  return findInNodeModules(importerDir, name);
}

/**
 * Whether `file`, the resolver's answer to a bare request, is a file inside
 * `packageDir`, the package the request names: an answer of package
 * resolution, not of an alias or resolver plugin that maps the request
 * elsewhere.
 */
function isPackageFile(file: string, packageDir: string): boolean {
  try {
    const inPackage = path.relative(fs.realpathSync(packageDir), fs.realpathSync(file));
    // A file whose name starts with `..` (`..schema.json`) is still inside.
    return (
      inPackage !== "" &&
      inPackage !== ".." &&
      !inPackage.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(inPackage)
    );
  } catch {
    return false;
  }
}

// The id of the external module the Cloudflare plugin resolves a `.txt`,
// `.html`, `.sql`, `.bin` or `.wasm` file to (`createModuleReference` in
// @cloudflare/vite-plugin): `__CLOUDFLARE_MODULE__<type>__<path>__CLOUDFLARE_MODULE__`.
const CLOUDFLARE_MODULE_RE =
  /^__CLOUDFLARE_MODULE__(?:CompiledWasm|Data|Text)__(.+)__CLOUDFLARE_MODULE__$/s;

/** The file a Cloudflare plugin module reference names, or null for any other id. */
function cloudflareModuleFile(id: string): string | null {
  return CLOUDFLARE_MODULE_RE.exec(id)?.[1] ?? null;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/**
 * Create the `vinext:edge-asset-urls` plugin.
 *
 * @param isEdgeRouteModule - Whether the file at a module's path (no query)
 *   is an edge middleware, API route, route handler or metadata route.
 */
export function createEdgeAssetUrlsPlugin(options: {
  isEdgeRouteModule: (filePath: string) => boolean | Promise<boolean>;
}): Plugin {
  // Asset module key → the file's id, asset name and base64 bytes, for the
  // files the transform referenced. The asset modules serve only these.
  const assets = new Map<string, { fileId: string | undefined; name: string; base64: string }>();
  // Each referenced file's current asset module key. An edited file gets a new
  // key (its name has the content hash), and every module that referenced it
  // watches it and is transformed again, so the old entry is dropped.
  const keyByFile = new Map<string, string>();

  return {
    name: "vinext:edge-asset-urls",

    applyToEnvironment(environment) {
      return environment.config.consumer === "server";
    },

    resolveId: {
      filter: { id: new RegExp(`^${EDGE_ASSET_MODULE_PREFIX}`) },
      handler(id) {
        return `${VIRTUAL_PREFIX}${id}`;
      },
    },

    load: {
      filter: { id: new RegExp(`^${RESOLVED_EDGE_ASSET_MODULE_PREFIX}`) },
      handler(id) {
        const key = id.slice(RESOLVED_EDGE_ASSET_MODULE_PREFIX.length);
        const asset = assets.get(key);
        if (asset === undefined) throw new Error(`[vinext] Unknown edge asset module: ${key}`);
        return [
          `import { registerEdgeAsset } from "vinext/shims/fetch-cache";`,
          `export default registerEdgeAsset(${[asset.name, asset.base64, ...(asset.fileId === undefined ? [] : [asset.fileId])].map((value) => JSON.stringify(value)).join(", ")});`,
        ].join("\n");
      },
    },

    transform: {
      filter: { id: { exclude: VIRTUAL_MODULE_ID_RE }, code: "import.meta.url" },
      async handler(code, id) {
        if (!code.includes("URL")) return null;
        const modulePath = stripViteModuleQuery(id);
        if (!(await options.isEdgeRouteModule(modulePath))) return null;

        let program: ESTree.Program;
        try {
          program = parseProgram(code, { lang: "jsx" });
        } catch {
          return null;
        }
        const expressions = findAssetUrlExpressions(program, code);
        if (expressions.length === 0) return null;

        const resolveAssetFile = async (specifier: string): Promise<string | null> => {
          if (URL_SCHEME_RE.test(specifier) || specifier.startsWith("/")) return null;
          // The query and hash name the same file, as with webpack's `url`
          // dependency.
          const request = specifier.replace(/[?#].*$/s, "");
          // A directory request (`.`, `..`, or one ending in `/`) names no
          // file, so it is never resolved as a module.
          if (!request || request === "." || request === ".." || request.endsWith("/")) {
            return null;
          }
          // Resolved as webpack resolves a `url` dependency, with
          // `preferRelative` (as Vite's client transform resolves a bare
          // one): the project's aliases and resolver plugins (tsconfig
          // `paths`) first, which apply to the request as written, then the
          // file at the importer-relative path, then a package path
          // (`my-pkg/data.json`). So the resolver's answer wins, except that
          // a bare request's importer-relative file wins over package
          // resolution; that file is also taken, as the URL resolves, when
          // the resolver finds nothing.
          const isRelative = request.startsWith(".");
          const relative = path.resolve(path.dirname(modulePath), request);
          const prefersRelative = !isRelative && isFile(relative);
          // The package a bare request with an importer-relative file names,
          // if one is installed: the package resolution that file wins over.
          const packageDir = prefersRelative
            ? findPackageDir(request, path.dirname(modulePath))
            : null;
          let resolved: Awaited<ReturnType<typeof this.resolve>>;
          try {
            resolved = await this.resolve(request, id, { skipSelf: true });
          } catch (error) {
            // A bare request's importer-relative file wins over package
            // resolution, which webpack's `preferRelative` then never
            // reaches: Vite's resolver failing on that package (a malformed
            // `package.json` or `exports` map) doesn't fail the transform.
            // Any other error, such as a resolver plugin's, is not package
            // resolution, so it isn't bypassed: the checks below apply.
            if (packageDir !== null && isPackageResolutionError(error, packageDir)) {
              return relative;
            }
            // A subpath a package's `exports` map leaves out names no file the
            // package exposes: the URL stays as written (unless a bare
            // request's importer-relative file answers it) rather than
            // failing the build, and the package-file lookup below doesn't
            // bypass the map. Any other resolver error fails the transform.
            if (!isRelative && isUnexportedSubpathError(error, request)) {
              return prefersRelative ? relative : null;
            }
            throw error;
          }
          if (resolved) {
            // The resolver's module is the asset: an external one, or one that
            // is no file on disk (a virtual module), names no file to bundle,
            // so the URL stays as written rather than reading another file at
            // the request's path. One exception: the Cloudflare plugin's
            // external module for a `.txt`, `.html`, `.sql`, `.bin` or `.wasm`
            // file names the file it resolved.
            const resolvedPath = resolved.external
              ? cloudflareModuleFile(resolved.id)
              : stripViteModuleQuery(resolved.id);
            if (resolvedPath === null || !path.isAbsolute(resolvedPath) || !isFile(resolvedPath)) {
              return null;
            }
            return packageDir !== null && isPackageFile(resolvedPath, packageDir)
              ? relative
              : resolvedPath;
          }
          if (isFile(relative)) return relative;
          if (isRelative) return null;
          // A file of a package without a manifest, which the resolver
          // doesn't find, as Node.js resolves it.
          const packageFile = findInNodeModules(path.dirname(modulePath), request);
          return packageFile !== null && isFile(packageFile) ? packageFile : null;
        };

        const output = new MagicString(code);
        // Asset module key → its import binding.
        const bindings = new Map<string, string>();
        let bindingPrefix = "__vinext_edge_asset_";
        while (code.includes(bindingPrefix)) bindingPrefix = `_${bindingPrefix}`;

        for (const expression of expressions) {
          const filePath = await resolveAssetFile(expression.specifier);
          if (filePath === null) continue;
          const bytes = fs.readFileSync(filePath);
          const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
          const extension = path.extname(filePath);
          const name = `${path.basename(filePath, extension)}.${hash}${extension}`;
          // In dev, the file's id lets the registry drop the name an edited
          // file replaces. It is a hash of the absolute path, so two apps in
          // one process (each with a `src/data.txt`) never share one. A build's
          // files don't change, so it passes none, and no path reaches the
          // output.
          const fileId = this.environment.mode === "dev" ? shortHash(filePath) : undefined;
          // The module id is a hash too, so it has no file extension (`.txt`,
          // `.json`) for another plugin to load the module by.
          const key = shortHash(`${fileId ?? ""}:${name}`);
          const previousKey = keyByFile.get(filePath);
          if (previousKey !== undefined && previousKey !== key) assets.delete(previousKey);
          keyByFile.set(filePath, key);
          assets.set(key, { fileId, name, base64: bytes.toString("base64") });
          this.addWatchFile(filePath);
          let binding = bindings.get(key);
          if (binding === undefined) {
            binding = `${bindingPrefix}${bindings.size}`;
            bindings.set(key, binding);
          }
          output.overwrite(expression.start, expression.end, `new URL(${binding})`);
        }
        if (bindings.size === 0) return null;

        const imports = [...bindings]
          .map(([key, binding]) => `import ${binding} from "${EDGE_ASSET_MODULE_PREFIX}${key}";`)
          .join("");
        output.appendLeft(findDirectivePrologueEnd(program), `\n${imports}\n`);
        return omitUnusedBuildSourcemap(this.environment, magicStringTransformResult(output));
      },
    },
  };
}
