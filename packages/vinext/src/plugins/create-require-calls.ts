// Bundles the static `require("x")` calls an ES module makes through a
// `require` it built with `createRequire(import.meta.url)`, as webpack's Node
// parser does for `next build`.
//
// webpack parses `import { createRequire } from "module"` and evaluates the
// `require` it returns for `import.meta.url` as the module's own CommonJS
// `require` (CommonJsImportsParserPlugin, `javascript.createRequire`, which
// webpack's defaults turn on for Node targets: applyJavascriptParserOptionsDefaults,
// `D(parserOptions, "createRequire", isNode)`). Its static calls then go through
// resolution and Next's externals handling (build/handle-externals.ts) like
// any `require()`: a server external installed at the root stays external,
// and a copy only the importing package resolves (a nested node_modules) is
// bundled, the transitive-externals rule.
//
// Rolldown leaves such calls as runtime code. Once the module is bundled into
// a chunk, `import.meta.url` is the chunk's, so the runtime `require` resolves
// from the output directory and can't reach the importing package's nested
// dependencies. So each static call that resolves to a bundled module is
// replaced by a call into a virtual module whose only content is a
// `require()` of that specifier, resolved as the original call would have
// been. The require stays lazy: it runs where and when the original call ran,
// so a `try { load("optional") } catch {}` keeps catching at runtime.
//
// Calls whose specifier resolves to an external, or doesn't resolve, or isn't
// a static string are left alone: the runtime `require` loads them exactly as
// before (and nitro-required-externals marks the externals Nitro traces).
import fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import MagicString from "magic-string";
import path from "pathslash";
import type { ESTree, Plugin } from "vite";
import { packageNameFromSpecifier } from "../utils/package-name.js";
import { installedPackageDir } from "../utils/installed-package.js";
import { canonicalizeFilePath, stripViteModuleQuery } from "../utils/path.js";
import { VIRTUAL_PREFIX } from "../utils/virtual-module.js";
import {
  declarationCounts,
  findDirectivePrologueEnd,
  getAstName,
  isImportMetaUrlNode,
  parseModuleLazily,
  SCRIPT_MODULE_ID_RE,
  scriptParserLanguage,
  staticStringValue,
  unwrapExpression,
  walkAst,
} from "./ast-utils.js";
import { magicStringTransformResult } from "./transform-result.js";

const CREATE_REQUIRE_CODE_RE = /\bcreateRequire\b/;
const VIRTUAL_CREATE_REQUIRE = "virtual:vinext-create-require/";
const RESOLVED_CREATE_REQUIRE = VIRTUAL_PREFIX + VIRTUAL_CREATE_REQUIRE;

const isNodeModuleSource = (value: unknown) => value === "module" || value === "node:module";

// What a bundled require() can load: script modules and JSON, which webpack
// bundles too. A native addon (`.node`) or WASM file is never bundled by
// `next build` (Next externalizes the packages that ship them, e.g. sharp in
// its default server-external-packages list, and Node loads the binary at
// runtime), so a call that lands on one keeps its runtime require.
const BUNDLEABLE_FILE_RE = /\.(?:[cm]?[jt]s|[jt]sx|json)$/i;

const NATIVE_FILE_RE = /\.(?:node|wasm)$/i;
// Native addon packages are small; a package tree this large is something
// else, and is not searched further.
const MAX_SCANNED_ENTRIES = 2000;

/** Whether `resolvedId` is a file a bundled require() can load. */
export function isBundleableRequireTarget(resolvedId: string): boolean {
  return BUNDLEABLE_FILE_RE.test(stripViteModuleQuery(resolvedId));
}

/**
 * Whether an installed package ships a native addon or WASM binary anywhere
 * in its own files (its nested node_modules aside). Its JavaScript entry then
 * loads that binary (`@img/sharp-linux-x64/index.cjs` is
 * `module.exports = require("./lib/sharp-linux-x64.node")`), which a bundle
 * can't hold: Next leaves such packages to Node at runtime.
 */
export function packageShipsNativeBinary(packageDir: string): boolean {
  let seen = 0;
  const visit = (dir: string): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (++seen > MAX_SCANNED_ENTRIES) return false;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && visit(path.join(dir, entry.name))) return true;
      } else if (NATIVE_FILE_RE.test(entry.name)) {
        return true;
      }
    }
    return false;
  };
  return visit(packageDir);
}

/** The `name` in an installed package directory's package.json. */
function installedPackageName(packageDir: string): string | null {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8")) as {
      name?: unknown;
    };
    return typeof manifest.name === "string" ? manifest.name : null;
  } catch {
    return null;
  }
}

/**
 * Whether `file` belongs to an installed package the environment lists as
 * external. Next never compiles a file of an external package: Node loads the
 * package, and its own requires, at runtime. A file of one can still reach
 * the graph (another plugin or an absolute import may pull it in), and its
 * `createRequire` calls must then stay runtime requires too.
 */
export function isFileOfExternalPackage(file: string, external: true | readonly string[]): boolean {
  const packageDir = installedPackageDir(canonicalizeFilePath(file));
  if (!packageDir) return false;
  if (external === true) return true;
  const name = installedPackageName(packageDir);
  return name !== null && external.includes(name);
}

/**
 * Whether a bare `specifier` the environment lists as external
 * (`resolve.external`: `serverExternalPackages`, Next's default list and the
 * app's `ssr.external`) stays external when `importer` requires it. As in
 * Next's handle-externals (and vinext's transitive-externals plugin), it does
 * unless the importer resolves a different copy than the project root, or the
 * root resolves none: that copy wouldn't exist beside the relocated output,
 * so it is bundled. Vite applies `resolve.external` outside `resolveId`, so
 * `this.resolve()` alone doesn't report it.
 */
export function staysExternal(options: {
  specifier: string;
  resolvedId: string;
  external: true | readonly string[];
  root: string;
}): boolean {
  const { specifier, resolvedId, external, root } = options;
  const packageName = packageNameFromSpecifier(specifier);
  if (!packageName) return false;
  if (external !== true && !external.includes(packageName) && !external.includes(specifier)) {
    return false;
  }
  let rootResolution: string;
  try {
    rootResolution = createRequire(path.join(root, "package.json")).resolve(specifier);
  } catch {
    return false;
  }
  return (
    canonicalizeFilePath(rootResolution) === canonicalizeFilePath(stripViteModuleQuery(resolvedId))
  );
}

export type CreateRequireCall = {
  /** Source range of the whole call, `load("x")`. */
  start: number;
  end: number;
  specifier: string;
};

/**
 * The calls an ES module makes, with a static string, to a `require` built by
 * `createRequire(import.meta.url)`: inline (`createRequire(import.meta.url)("x")`)
 * or through a binding declared once (`const load = createRequire(import.meta.url)`).
 * `createRequire` is the `node:module` / `module` import, under any local name,
 * or a member of its default or namespace import (`module.createRequire`).
 * A binding some other declaration in the module shadows is skipped, as is
 * `load.resolve(...)` (a path, not a module load) and any argument webpack
 * wouldn't evaluate to a string. `insertAt` is where an import can go: after
 * any directive prologue and hashbang. Null when the code isn't an ES module
 * that imports `createRequire` this way, or never reads `import.meta`.
 */
export function findCreateRequireCalls(
  code: string,
  id: string,
): { calls: CreateRequireCall[]; insertAt: number } | null {
  const lang = scriptParserLanguage(id);
  if (!lang) return null;
  // Every call this finds has an `import.meta.url` argument and goes through
  // an import from `module` / `node:module`, and the parser's module record
  // lists each `import.meta` and each static import (type-only and bare ones
  // too, so it never says no where the AST would say yes). Reading the record
  // first skips building the JS AST, most of a parse's cost, for the modules
  // that name createRequire without both; the program comes from the same
  // parse when they have them.
  const parsed = parseModuleLazily(code, { lang });
  if (
    !parsed ||
    parsed.module.importMetas.length === 0 ||
    !parsed.module.staticImports.some((entry) => isNodeModuleSource(entry.moduleRequest.value))
  ) {
    return null;
  }
  const program = parsed.program;

  const createRequireNames = new Set<string>();
  const moduleNames = new Set<string>();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration" || !isNodeModuleSource(statement.source.value)) {
      continue;
    }
    for (const specifier of statement.specifiers) {
      if (specifier.type !== "ImportSpecifier") moduleNames.add(specifier.local.name);
      else if (getAstName(specifier.imported) === "createRequire") {
        createRequireNames.add(specifier.local.name);
      }
    }
  }
  if (createRequireNames.size === 0 && moduleNames.size === 0) return null;

  const counts = declarationCounts(program);
  const declaredOnce = (name: string) => counts.get(name) === 1;
  const isCreateRequireCall = (node: ESTree.Node | null | undefined): boolean => {
    const call = unwrapExpression(node);
    if (call?.type !== "CallExpression" || call.arguments.length !== 1) return false;
    const argument = unwrapExpression(call.arguments[0] as ESTree.Node);
    // webpack resolves the returned require relative to the module itself.
    if (!argument || !isImportMetaUrlNode(argument)) return false;
    const callee = unwrapExpression(call.callee);
    if (callee?.type === "Identifier") {
      return createRequireNames.has(callee.name) && declaredOnce(callee.name);
    }
    if (callee?.type !== "MemberExpression" || callee.computed) return false;
    const object = unwrapExpression(callee.object);
    return (
      object?.type === "Identifier" &&
      moduleNames.has(object.name) &&
      declaredOnce(object.name) &&
      getAstName(callee.property) === "createRequire"
    );
  };

  // One walk: the require bindings and the calls that may use them. A call
  // through a binding is only known to be one once every binding is, so the
  // candidates are kept in source order and checked after the walk.
  const requireNames = new Set<string>();
  const candidates: ESTree.CallExpression[] = [];
  walkAst(program, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      declaredOnce(node.id.name) &&
      isCreateRequireCall(node.init)
    ) {
      requireNames.add(node.id.name);
    } else if (node.type === "CallExpression" && !node.optional && node.arguments.length === 1) {
      candidates.push(node);
    }
  });

  const calls: CreateRequireCall[] = [];
  for (const node of candidates) {
    const callee = unwrapExpression(node.callee);
    const isRequire =
      isCreateRequireCall(callee) ||
      (callee?.type === "Identifier" && requireNames.has(callee.name));
    if (!isRequire) continue;
    const specifier = staticStringValue(node.arguments[0] as ESTree.Node);
    if (specifier === null) continue;
    calls.push({ start: node.start, end: node.end, specifier });
  }
  return { calls, insertAt: findDirectivePrologueEnd(program) };
}

/**
 * The virtual module that requires `resolvedId` when its default export runs.
 * It names the file the original call resolved to, so the bundler loads the
 * importing package's copy, not whatever the virtual module would resolve.
 */
export function createRequireModuleSource(resolvedId: string): string {
  return `export default function __vinext_create_require() {\n  return require(${JSON.stringify(resolvedId)});\n}\n`;
}

/**
 * @param isNodeServerEnvironment Whether an environment's build runs on Node
 *   (`vinext start`, standalone, Nitro on Node). workerd and the browser have
 *   no `createRequire` to follow.
 */
export function createCreateRequireCallsPlugin(options: {
  isNodeServerEnvironment: (environment: { name: string }) => boolean;
  /** The project root, where an external package resolves at runtime. */
  getRoot: () => string;
}): Plugin {
  // Virtual module id -> the file its call resolved to from the original
  // module. Keyed per environment: each resolves with its own conditions.
  const targets = new Map<string, string>();
  // Package directory -> whether it ships a native binary, for this process.
  const nativePackages = new Map<string, boolean>();
  const shipsNativeBinary = (packageDir: string): boolean => {
    let ships = nativePackages.get(packageDir);
    if (ships === undefined) {
      ships = packageShipsNativeBinary(packageDir);
      nativePackages.set(packageDir, ships);
    }
    return ships;
  };
  // findCreateRequireCalls by module id, for the text it was read from. Each
  // server environment transforms the same module, and the one that reaches
  // the AST in practice is large (@vercel/og's 3 MB Node bundle, four times a
  // build). The result depends only on the text and the id's language, so an
  // unchanged module is parsed once; an edited one is parsed again.
  const foundCalls = new Map<
    string,
    { code: string; found: ReturnType<typeof findCreateRequireCalls> }
  >();
  const cachedCreateRequireCalls = (code: string, id: string) => {
    const cached = foundCalls.get(id);
    if (cached?.code === code) return cached.found;
    const found = findCreateRequireCalls(code, id);
    foundCalls.set(id, { code, found });
    return found;
  };

  return {
    name: "vinext:create-require-calls",
    apply: "build",
    // Before vinext:import-meta-url rewrites the `import.meta.url` argument.
    enforce: "pre",
    applyToEnvironment: (environment) => options.isNodeServerEnvironment(environment),
    buildStart() {
      // The plugin instance is shared by the server environments; drop only
      // this environment's entries from a previous build.
      const prefix = `${RESOLVED_CREATE_REQUIRE}${this.environment.name}/`;
      for (const key of targets.keys()) if (key.startsWith(prefix)) targets.delete(key);
    },
    resolveId: {
      filter: { id: /^(?:virtual:vinext-create-require\/|\0virtual:vinext-create-require\/)/ },
      handler(source) {
        if (source.startsWith(VIRTUAL_CREATE_REQUIRE)) return VIRTUAL_PREFIX + source;
        return null;
      },
    },
    load: {
      filter: { id: /^\0virtual:vinext-create-require\// },
      handler(id) {
        const target = targets.get(id);
        if (!target) return null;
        return createRequireModuleSource(target);
      },
    },
    transform: {
      filter: { id: SCRIPT_MODULE_ID_RE, code: CREATE_REQUIRE_CODE_RE },
      async handler(code, id) {
        const file = stripViteModuleQuery(id);
        if (file.startsWith(VIRTUAL_PREFIX)) return null;
        const external = this.environment.config.resolve.external;
        if (isFileOfExternalPackage(file, external)) return null;
        const found = cachedCreateRequireCalls(code, id);
        if (!found?.calls.length) return null;
        const output = new MagicString(code);
        const imports: string[] = [];
        for (const call of found.calls) {
          if (isBuiltin(call.specifier) || NATIVE_FILE_RE.test(call.specifier)) continue;
          const resolved = await this.resolve(call.specifier, file, { kind: "require-call" });
          // Externals load at runtime as before; an unresolved specifier keeps
          // its runtime failure, which the code may catch.
          if (!resolved || resolved.external) continue;
          // Another plugin's virtual module has no path a require() can name.
          if (resolved.id.startsWith(VIRTUAL_PREFIX)) continue;
          if (!isBundleableRequireTarget(resolved.id)) continue;
          // A package carrying a native binary loads it from its JavaScript.
          const targetPackageDir = installedPackageDir(canonicalizeFilePath(resolved.id));
          if (targetPackageDir && shipsNativeBinary(targetPackageDir)) continue;
          if (
            staysExternal({
              specifier: call.specifier,
              resolvedId: resolved.id,
              external,
              root: options.getRoot(),
            })
          ) {
            continue;
          }
          const virtualId = `${RESOLVED_CREATE_REQUIRE}${this.environment.name}/${targets.size}`;
          targets.set(virtualId, resolved.id);
          const local = `__vinext_create_require_${imports.length}`;
          imports.push(
            `import ${local} from ${JSON.stringify(virtualId.slice(VIRTUAL_PREFIX.length))};\n`,
          );
          output.overwrite(call.start, call.end, `${local}()`);
        }
        if (imports.length === 0) return null;
        // Imports go after the directive prologue, which must stay first.
        output.appendLeft(found.insertAt, imports.join(""));
        return magicStringTransformResult(output);
      },
    },
  };
}
