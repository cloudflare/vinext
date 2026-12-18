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
 * For each such expression in a project module, this plugin:
 *   - resolves the file like Vite's client transform does: relative to the
 *     module, or as a package path (`"my-pkg/file.json"`);
 *   - inlines its bytes in a virtual module, so they ship in every server
 *     bundle, Workers included;
 *   - rewrites the expression to the file's URL, the same `file:` URL the
 *     source module gets in development, and registers the bytes under it
 *     (`registerServerAssetUrl` in shims/fetch-cache.ts), so the patched
 *     `fetch` returns them.
 *
 * vinext runs edge and Node.js routes in one bundle, so this applies to every
 * server module. A Node.js route reading the URL with `fs` still gets the
 * source file's URL, as it did in development.
 *
 * Dependency modules are left alone: libraries that use the pattern (such as
 * `@vercel/og`) are handled by their own plugins, which rely on the expression
 * staying relative to the emitted chunk.
 */
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import type { ESTree, Plugin } from "vite";
import MagicString from "magic-string";
import path from "pathslash";
import { isPathInsideOrEqual, stripViteModuleQuery } from "../utils/path.js";
import {
  forEachAstChild,
  isIdentifierNamed,
  parseProgram,
  scriptParserLanguage,
  staticStringValue,
} from "./ast-utils.js";
import { magicStringTransformResult, omitUnusedBuildSourcemap } from "./transform-result.js";

const SERVER_ASSET_QUERY = "?vinext-server-asset";
const SERVER_ASSET_PREFIX = "\0vinext-server-asset:";
// oxlint-disable-next-line no-control-regex -- null byte prefix is intentional (Vite virtual module convention)
const SERVER_ASSET_ID_RE = /^\u0000vinext-server-asset:/;
const NEW_URL_IMPORT_META_URL_RE = /\bnew\s+URL\s*\([^)]*import\.meta\.url/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/;

type AssetReference = {
  start: number;
  end: number;
  url: string;
};

export function createServerAssetUrlsPlugin(options: { fetchCacheModule: string }): Plugin {
  let root = "";

  return {
    name: "vinext:server-asset-urls",

    applyToEnvironment(environment) {
      return environment.config.consumer === "server";
    },

    configResolved(config) {
      root = config.root;
    },

    resolveId: {
      // Before Vite's resolver and asset plugin, which would claim the file.
      order: "pre",
      filter: { id: /\?vinext-server-asset$/ },
      handler(source) {
        return SERVER_ASSET_PREFIX + source.slice(0, -SERVER_ASSET_QUERY.length);
      },
    },

    load: {
      order: "pre",
      filter: { id: SERVER_ASSET_ID_RE },
      handler(id) {
        const filePath = id.slice(SERVER_ASSET_PREFIX.length);
        // Editing the asset in dev reloads the modules that reference it.
        this.addWatchFile(filePath);
        let bytes: Buffer;
        try {
          bytes = fs.readFileSync(filePath);
        } catch {
          return this.error(`[vinext] Could not read asset: ${filePath}`);
        }
        // The id keeps the asset's extension, which Rolldown would otherwise
        // read as the module type (`.txt` is a text module, `.json` JSON).
        return {
          code: `export default ${JSON.stringify(bytes.toString("base64"))};`,
          moduleType: "js",
        };
      },
    },

    transform: {
      filter: {
        id: {
          include: /\.(?:[cm]?[jt]s|[jt]sx)(?:\?.*)?$/,
          exclude: [/\/node_modules\//, /^\0/],
        },
        code: NEW_URL_IMPORT_META_URL_RE,
      },
      async handler(code, id) {
        const modulePath = stripViteModuleQuery(id);
        if (!path.isAbsolute(modulePath) || !isPathInsideOrEqual(root, modulePath)) return null;

        let ast: ESTree.Program;
        try {
          ast = parseProgram(code, { lang: scriptParserLanguage(modulePath) ?? "jsx" });
        } catch {
          return null;
        }

        const references = collectAssetReferences(ast);
        if (references.length === 0) return null;

        const output = new MagicString(code);
        const declarations: string[] = [];
        const moduleUrl = pathToFileURL(modulePath);
        for (const reference of references) {
          const asset = await resolveAsset(reference.url, modulePath, moduleUrl, (source) =>
            this.resolve(source, id, { skipSelf: true }),
          );
          if (!asset) continue;
          const index = declarations.length;
          declarations.push(
            `import __vinext_server_asset_${index} from ${JSON.stringify(asset.filePath + SERVER_ASSET_QUERY)};`,
            `const __vinext_server_asset_url_${index} = __vinext_registerServerAssetUrl(${JSON.stringify(asset.href)}, __vinext_server_asset_${index});`,
          );
          output.overwrite(
            reference.start,
            reference.end,
            `new URL(__vinext_server_asset_url_${index})`,
          );
        }
        if (declarations.length === 0) return null;

        output.prepend(
          [
            `import { registerServerAssetUrl as __vinext_registerServerAssetUrl } from ${JSON.stringify(options.fetchCacheModule)};`,
            ...declarations,
            "",
          ].join("\n"),
        );
        return omitUnusedBuildSourcemap(this.environment, magicStringTransformResult(output));
      },
    },
  };
}

/**
 * Find every `new URL("<static string>", import.meta.url)` expression. Only the
 * direct form is matched, as in Vite's client transform.
 */
function collectAssetReferences(ast: ESTree.Program): AssetReference[] {
  const references: AssetReference[] = [];
  function visit(node: ESTree.Node): void {
    if (
      node.type === "NewExpression" &&
      isIdentifierNamed(node.callee, "URL") &&
      node.arguments.length === 2 &&
      isImportMetaUrl(node.arguments[1])
    ) {
      const url = staticStringValue(node.arguments[0]);
      if (url !== null) {
        references.push({ start: node.start, end: node.end, url });
        return;
      }
    }
    forEachAstChild(node, visit);
  }
  visit(ast);
  return references;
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

/**
 * Resolve the file a `new URL(url, import.meta.url)` expression names, as
 * Vite's client transform does (`preferRelative`): relative to the module
 * first, then as a package path. A URL with a scheme, an absolute path, a
 * query or a hash, a directory, a script module (a worker entry, say) and a
 * missing file are left to the runtime.
 */
async function resolveAsset(
  url: string,
  modulePath: string,
  moduleUrl: URL,
  resolve: (source: string) => Promise<{ id: string; external?: boolean | string } | null>,
): Promise<{ filePath: string; href: string } | null> {
  if (url === "" || URL_SCHEME_RE.test(url) || url.startsWith("/") || /[?#]/.test(url)) {
    return null;
  }

  const relativePath = path.resolve(path.dirname(modulePath), url);
  if (isAssetFile(relativePath)) {
    // The URL the expression evaluates to in the source module.
    return { filePath: relativePath, href: new URL(url, moduleUrl).href };
  }
  if (url.startsWith(".")) return null;

  const resolved = await resolve(url);
  if (!resolved) return null;
  const filePath = stripViteModuleQuery(resolved.id);
  if (!path.isAbsolute(filePath) || !isAssetFile(filePath)) return null;
  return { filePath, href: pathToFileURL(filePath).href };
}

function isAssetFile(filePath: string): boolean {
  if (scriptParserLanguage(filePath) !== null) return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
