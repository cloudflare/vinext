/**
 * Default imports of CommonJS modules that say `__esModule`
 * (cloudflare/vinext#1221).
 *
 * TypeScript and Babel compile a package's `export default X` to CommonJS as
 * `exports.__esModule = true; exports.default = X`. Next.js's bundler takes
 * that flag at its word. Turbopack's `esmImport` hands an ESM importer the
 * CommonJS exports through `interopEsm(raw, ns, raw.__esModule)`, so
 * `import X from "pkg"` is `exports.default`. `use-media` and `react-player`
 * (whose entry is `module.exports = { __esModule: true, default: Player }`)
 * rely on it.
 *
 * vinext gave the importer `module.exports` itself instead:
 * - In production builds, when the importer's package.json says
 *   `"type": "module"`. Rolldown then uses Node's interop
 *   (`__toESM(mod, 1)`), which ignores `__esModule`.
 * - In the browser in dev, for the same importers. Vite 8 aligned its interop
 *   for optimized dependencies with Rolldown's (`legacy.inconsistentCjsInterop`
 *   restores the old one).
 * - In the dev SSR and RSC module runners, for any importer. @vitejs/plugin-rsc
 *   rewrites a non-optimized CommonJS dependency to
 *   `export default module.exports`.
 *
 * So `useMedia(...)` threw "is not a function", and `<ReactPlayer>` was
 * "Element type is invalid ... got: object".
 *
 * This plugin rewrites the app's own modules; dependencies keep their
 * bundler's interop. A default import, a `default` re-export, or a dynamic
 * `import()` whose target is a CommonJS module that sets `__esModule` (for
 * an optimized dependency, the file it was built from) reads the default
 * through {@link CJS_DEFAULT_HELPER}. The helper takes `exports.default` when
 * the module says `__esModule` and owns a `default`, and otherwise the value
 * the importer already had, so it changes nothing where the importer already
 * got `exports.default`.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "pathslash";
import MagicString from "magic-string";
import type { ESTree, Plugin } from "vite";
import {
  JAVASCRIPT_TRIVIA_PATTERN,
  mayContainDynamicImport,
  parseModuleLazily,
  parseProgram,
  quotedStringAt,
  stringLiteralValue,
  walkAst,
  type ModuleRecord,
} from "./ast-utils.js";
import { APP_ROUTE_SCRIPT_MODULE_ID_RE } from "./app-route-runtime.js";

// `import X ...`: a default binding is the first token after `import`, an
// identifier (or one spelled with a unicode escape). Named, namespace and
// bare imports start with `{`, `*` or a quote instead.
const DEFAULT_IMPORT_PRESCAN = new RegExp(
  String.raw`\bimport(?=[\s/])${JAVASCRIPT_TRIVIA_PATTERN}[\p{ID_Start}$_\\]`,
  "u",
);
// `export { default, ... } from` / `export { a, default as b } from`: a
// re-exported `default` follows the opening brace or a comma.
const DEFAULT_REEXPORT_PRESCAN = new RegExp(String.raw`[{,]${JAVASCRIPT_TRIVIA_PATTERN}default\b`);

/**
 * Whether `code` might hold an import {@link collectCandidates} rewrites: a
 * default import, a `default` re-export or a dynamic `import()`. A cheap,
 * over-inclusive gate before parsing: a false positive costs one parse, and
 * a module it rules out has nothing to rewrite.
 */
export function mayImportCommonJsDefault(code: string): boolean {
  return (
    DEFAULT_IMPORT_PRESCAN.test(code) ||
    DEFAULT_REEXPORT_PRESCAN.test(code) ||
    mayContainDynamicImport(code)
  );
}

/**
 * The sources of every import in the record {@link collectCandidates} could
 * pick (a superset, as {@link moduleRecordHasCandidates}), or `null` when a
 * dynamic import's source isn't a plain literal the record text spells out,
 * so only the AST can tell.
 */
function moduleRecordCandidateSources(code: string, record: ModuleRecord): string[] | null {
  const sources = new Set<string>();
  for (const statement of record.staticImports) {
    if (statement.entries.some((entry) => entry.importName.kind === "Default")) {
      sources.add(statement.moduleRequest.value);
    }
  }
  for (const statement of record.staticExports) {
    for (const entry of statement.entries) {
      if (entry.moduleRequest !== null && entry.importName.name === "default") {
        sources.add(entry.moduleRequest.value);
      }
    }
  }
  for (const dynamicImport of record.dynamicImports) {
    const source = quotedStringAt(code, dynamicImport.moduleRequest);
    if (source !== null) {
      sources.add(source);
    } else if (!isNonLiteralSource(code, dynamicImport.moduleRequest)) {
      return null;
    }
  }
  return [...sources];
}

/**
 * Whether the source expression plainly isn't a string literal (an
 * identifier, call, template with expressions...), which `collectCandidates`
 * skips too. Anything starting with a quote, or a parenthesis that might wrap
 * one, is left to the AST.
 */
function isNonLiteralSource(code: string, span: { start: number; end: number }): boolean {
  return !/^["'(]/.test(code.slice(span.start, span.end));
}

/**
 * Whether a module record holds anything {@link collectCandidates} could
 * pick: a default import, a re-export of `default`, or a dynamic import. A
 * superset of the candidates (it ignores type-only imports, attributes and
 * non-literal sources, which `collectCandidates` then drops).
 */
function moduleRecordHasCandidates(record: ModuleRecord): boolean {
  return (
    record.dynamicImports.length > 0 ||
    record.staticImports.some((statement) =>
      statement.entries.some((entry) => entry.importName.kind === "Default"),
    ) ||
    record.staticExports.some((statement) =>
      statement.entries.some(
        (entry) => entry.moduleRequest !== null && entry.importName.name === "default",
      ),
    )
  );
}

const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/;
const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/;
const NODE_MODULES_RE = /[\\/]node_modules[\\/]/;
const HELPER_NAME = "__vinext_cjs_default__";
const NAMESPACE_HELPER_NAME = "__vinext_cjs_namespace__";

/**
 * The default an ESM importer of `ns` sees under Turbopack's interop.
 * `ns.default` is either `module.exports` (Node's interop) or already the
 * default Vite or Rolldown picked.
 */
export const CJS_DEFAULT_HELPER =
  `function ${HELPER_NAME}(ns) {` +
  "var d = ns.default;" +
  'return d !== null && (typeof d === "object" || typeof d === "function") && d.__esModule && Object.prototype.hasOwnProperty.call(d, "default") ? d.default : d;' +
  "}";

/** A dynamic import's namespace, with its default read the same way. */
export const CJS_NAMESPACE_HELPER =
  `function ${NAMESPACE_HELPER_NAME}(ns) {` +
  `var d = ${HELPER_NAME}(ns);` +
  'return d === ns.default ? ns : Object.freeze(Object.assign(Object.create(null), ns, { default: d, [Symbol.toStringTag]: "Module" }));' +
  "}";

const MAX_FORWARD_DEPTH = 3;
// `module.exports = require("./x")`, a CommonJS entry that forwards to the
// real module (React's `index.js` picks its build this way).
const FORWARD_RE = /module\.exports\s*=\s*require\(\s*(["'])([^"']+)\1\s*\)/g;

const interopCache = new Map<string, { mtimeMs: number; needsInterop: boolean }>();

function hasModuleSyntax(program: ESTree.Program): boolean {
  if (
    program.body.some(
      (statement) =>
        statement.type === "ImportDeclaration" ||
        statement.type === "ExportNamedDeclaration" ||
        statement.type === "ExportDefaultDeclaration" ||
        statement.type === "ExportAllDeclaration",
    )
  ) {
    return true;
  }
  let usesImportMeta = false;
  walkAst(program, (node) => {
    if (usesImportMeta) return false;
    if (node.type === "MetaProperty" && node.meta.name === "import") usesImportMeta = true;
  });
  return usesImportMeta;
}

function closestPackageType(file: string): string | undefined {
  let dir = path.dirname(file);
  for (;;) {
    const manifest = path.join(dir, "package.json");
    if (fs.existsSync(manifest)) {
      try {
        const { type } = JSON.parse(fs.readFileSync(manifest, "utf8")) as { type?: unknown };
        return typeof type === "string" ? type : undefined;
      } catch {
        return undefined;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function isCommonJs(file: string, source: string): boolean {
  if (file.endsWith(".cjs")) return true;
  if (!file.endsWith(".js") || closestPackageType(file) === "module") return false;
  try {
    return !hasModuleSyntax(parseProgram(source, { sourceType: "unambiguous" }));
  } catch {
    return false;
  }
}

function mentionsEsModuleFlag(file: string, source: string, depth: number): boolean {
  if (source.includes("__esModule")) return true;
  if (depth >= MAX_FORWARD_DEPTH) return false;
  for (const match of source.matchAll(FORWARD_RE)) {
    const specifier = match[2]!;
    if (!specifier.startsWith(".")) continue;
    let target: string;
    try {
      target = createRequire(file).resolve(specifier);
    } catch {
      continue;
    }
    let targetSource: string;
    try {
      targetSource = fs.readFileSync(target, "utf8");
    } catch {
      continue;
    }
    if (mentionsEsModuleFlag(target, targetSource, depth + 1)) return true;
  }
  return false;
}

/**
 * Whether an ESM default import of `file` needs {@link CJS_DEFAULT_HELPER}:
 * the file is CommonJS (`.cjs`, or a `.js` file outside a `"type": "module"`
 * package with no ESM syntax), and it, or the module it forwards to with
 * `module.exports = require(...)`, sets `__esModule`. Without the flag Node's
 * interop and Turbopack's agree, so the import is left alone.
 */
export function needsCommonJsDefaultInterop(file: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return false;
  }
  const cached = interopCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.needsInterop;
  let needsInterop = false;
  try {
    const source = fs.readFileSync(file, "utf8");
    needsInterop = isCommonJs(file, source) && mentionsEsModuleFlag(file, source, 0);
  } catch {
    needsInterop = false;
  }
  interopCache.set(file, { mtimeMs: stat.mtimeMs, needsInterop });
  return needsInterop;
}

export type Rewrite =
  | {
      kind: "import";
      node: ESTree.ImportDeclaration;
      source: string;
      local: string;
    }
  | {
      kind: "reexport";
      node: ESTree.ExportNamedDeclaration;
      source: string;
    }
  | {
      kind: "dynamic";
      node: ESTree.ImportExpression;
      source: string;
    };

export function collectCandidates(program: ESTree.Program): Rewrite[] {
  const candidates: Rewrite[] = [];
  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      if (statement.importKind === "type" || statement.attributes?.length) continue;
      const specifier = statement.specifiers.find((item) => item.type === "ImportDefaultSpecifier");
      if (!specifier) continue;
      candidates.push({
        kind: "import",
        node: statement,
        source: statement.source.value,
        local: specifier.local.name,
      });
    } else if (
      statement.type === "ExportNamedDeclaration" &&
      statement.source &&
      statement.exportKind !== "type" &&
      !statement.attributes?.length &&
      statement.specifiers.some(
        (item) => item.local.type === "Identifier" && item.local.name === "default",
      )
    ) {
      candidates.push({ kind: "reexport", node: statement, source: statement.source.value });
    }
  }
  walkAst(program, (node) => {
    if (node.type !== "ImportExpression" || node.options != null) return;
    const source = stringLiteralValue(node.source);
    if (source !== null) candidates.push({ kind: "dynamic", node, source });
  });
  return candidates;
}

function exportName(node: ESTree.ModuleExportName): string {
  return node.type === "Identifier" ? node.name : String(node.value);
}

/**
 * Rewrite the given CommonJS-targeting imports of a module. Exported for
 * tests; the plugin decides which imports target CommonJS.
 */
export function rewriteCommonJsDefaultImports(
  code: string,
  program: ESTree.Program,
  rewrites: readonly Rewrite[],
): MagicString | null {
  if (rewrites.length === 0) return null;
  const output = new MagicString(code);
  let index = 0;
  let needsDefaultHelper = false;
  let needsNamespaceHelper = false;
  const deferred: string[] = [];

  for (const rewrite of rewrites) {
    const quoted = JSON.stringify(rewrite.source);
    if (rewrite.kind === "dynamic") {
      output.appendRight(rewrite.node.end, `.then(${NAMESPACE_HELPER_NAME})`);
      needsNamespaceHelper = true;
      needsDefaultHelper = true;
      continue;
    }

    const namespace = `__vinext_cjs_ns_${index++}`;
    needsDefaultHelper = true;
    if (rewrite.kind === "import") {
      const others = rewrite.node.specifiers.filter(
        (item) => item.type !== "ImportDefaultSpecifier",
      );
      const existingNamespace = others.find((item) => item.type === "ImportNamespaceSpecifier");
      const named = others.filter((item) => item.type === "ImportSpecifier");
      const lines: string[] = [];
      const namespaceName = existingNamespace ? existingNamespace.local.name : namespace;
      lines.push(`import * as ${namespaceName} from ${quoted};`);
      if (named.length > 0) {
        lines.push(
          `import { ${named.map((item) => code.slice(item.start, item.end)).join(", ")} } from ${quoted};`,
        );
      }
      output.overwrite(rewrite.node.start, rewrite.node.end, lines.join(" "));
      deferred.push(`const ${rewrite.local} = ${HELPER_NAME}(${namespaceName});`);
      continue;
    }

    // export { default, default as X, a } from "s"
    const local = `__vinext_cjs_default_${index - 1}`;
    const kept: string[] = [];
    const defaults: string[] = [];
    for (const item of rewrite.node.specifiers) {
      if (item.local.type === "Identifier" && item.local.name === "default") {
        defaults.push(exportName(item.exported));
      } else {
        kept.push(code.slice(item.start, item.end));
      }
    }
    const lines = [`import * as ${namespace} from ${quoted};`];
    if (kept.length > 0) lines.push(`export { ${kept.join(", ")} } from ${quoted};`);
    output.overwrite(rewrite.node.start, rewrite.node.end, lines.join(" "));
    deferred.push(`const ${local} = ${HELPER_NAME}(${namespace});`);
    deferred.push(
      `export { ${defaults
        .map((name) =>
          name === "default" || IDENTIFIER_RE.test(name)
            ? `${local} as ${name}`
            : `${local} as ${JSON.stringify(name)}`,
        )
        .join(", ")} };`,
    );
  }

  const helpers: string[] = [];
  if (needsDefaultHelper) helpers.push(CJS_DEFAULT_HELPER);
  if (needsNamespaceHelper) helpers.push(CJS_NAMESPACE_HELPER);
  // Imports are hoisted: every namespace is bound before the module's own
  // code runs, wherever the import statement sits. So the bindings go at the
  // top, after the directive prologue ("use client" must stay first), where
  // no module code can read them before they exist.
  let prologueEnd = 0;
  for (const statement of program.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") break;
    prologueEnd = statement.end;
  }
  const insertion = [...helpers, ...deferred].join("\n");
  if (prologueEnd > 0) output.appendLeft(prologueEnd, `\n${insertion}\n`);
  else output.prepend(`${insertion}\n`);
  return output;
}

export type DepsOptimizerLike = {
  metadata: {
    optimized: Record<string, { file: string; src?: string }>;
    discovered: Record<string, { file: string; src?: string }>;
  };
};

/** The entry file a dependency Vite optimized was built from. */
export function optimizedDependencySource(
  optimizer: DepsOptimizerLike,
  file: string,
): string | null {
  const { optimized, discovered } = optimizer.metadata;
  for (const info of [...Object.values(optimized), ...Object.values(discovered)]) {
    if (info.file === file) return info.src ?? null;
  }
  return null;
}

export function createCjsDefaultImportInteropPlugin(): Plugin {
  return {
    name: "vinext:cjs-default-import-interop",
    transform: {
      // An Edge route's own module copy (`?__vinext_app_runtime=edge`,
      // cloudflare/vinext#2935) reads CommonJS defaults the same way.
      filter: {
        id: { include: [SOURCE_FILE_RE, APP_ROUTE_SCRIPT_MODULE_ID_RE], exclude: NODE_MODULES_RE },
      },
      async handler(code, id) {
        if (id.startsWith("\0") || !path.isAbsolute(id.split("?")[0]!)) return;
        if (!mayImportCommonJsDefault(code)) return;
        // Most modules that pass the text gate still import no default; their
        // module record says so without deserializing the JS AST.
        const parsed = parseModuleLazily(code);
        if (!parsed || !moduleRecordHasCandidates(parsed.module)) return;

        const depsOptimizer = (this.environment as { depsOptimizer?: DepsOptimizerLike })
          .depsOptimizer;
        const resolvesToInteropModule = async (source: string): Promise<boolean> => {
          // This runs before define folding, so it also sees imports in
          // branches that `process.browser` or `typeof window` later prune,
          // such as a browser-only package in server code. Like Turbopack,
          // which drops dead branches before resolving, an import that can't
          // resolve here is left alone: if it survives the fold, the bundler
          // reports it as usual.
          let resolved: Awaited<ReturnType<typeof this.resolve>>;
          try {
            resolved = await this.resolve(source, id);
          } catch {
            return false;
          }
          if (!resolved || resolved.id.startsWith("\0")) return false;
          let file = resolved.id.split("?")[0]!;
          // A bare external (a Pages Router dependency loaded from
          // node_modules, or a server external package) is a CommonJS
          // external in Turbopack, read through the same `interopEsm`, while
          // Node's `import` hands over `module.exports`. Check the file Node
          // loads for it.
          if (resolved.external && !path.isAbsolute(file)) {
            try {
              file = createRequire(id.split("?")[0]!).resolve(file);
            } catch {
              return false;
            }
          }
          // An optimized dependency is ESM now; what matters is its source.
          // Vite 8's own interop for it follows the same Node rule as
          // Rolldown, so it needs the rewrite too.
          if (depsOptimizer) file = optimizedDependencySource(depsOptimizer, file) ?? file;
          return path.isAbsolute(file) && needsCommonJsDefaultInterop(file);
        };
        // Whether an import of `source` here targets a CommonJS module that
        // needs the helper, once per source.
        const interopBySource = new Map<string, boolean>();
        const sourceNeedsInterop = async (source: string): Promise<boolean> => {
          let needsInterop = interopBySource.get(source);
          if (needsInterop === undefined) {
            needsInterop = await resolvesToInteropModule(source);
            interopBySource.set(source, needsInterop);
          }
          return needsInterop;
        };

        // Nearly every default import targets an ESM module or a CommonJS one
        // without `__esModule`. The record's sources settle that before the JS
        // AST, which the rewrite needs, is deserialized.
        const recordSources = moduleRecordCandidateSources(code, parsed.module);
        if (recordSources !== null) {
          let anyNeedsInterop = false;
          for (const source of recordSources) {
            if (await sourceNeedsInterop(source)) {
              anyNeedsInterop = true;
              break;
            }
          }
          if (!anyNeedsInterop) return;
        }

        const program = parsed.program;
        const rewrites: Rewrite[] = [];
        for (const candidate of collectCandidates(program)) {
          if (await sourceNeedsInterop(candidate.source)) rewrites.push(candidate);
        }
        const output = rewriteCommonJsDefaultImports(code, program, rewrites);
        if (!output) return;
        return { code: output.toString(), map: output.generateMap({ hires: "boundary" }) };
      },
    },
  };
}
