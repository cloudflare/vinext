/**
 * Client boundaries in CommonJS dependencies (cloudflare/vinext#237).
 *
 * Packages compiled to CommonJS (tsc, Babel) keep a module's `"use client"`
 * directive at the top of the CommonJS output, as `next-runtime-env` does for
 * its `EnvProvider`. Next.js's Flight loader handles such a module by
 * replacing `module.exports` with a client reference proxy, so a Server
 * Component that `require()`s it renders a client reference.
 *
 * `@vitejs/plugin-rsc` only reads ESM exports when it turns a `"use client"`
 * module into client references. A CommonJS module has none, so the RSC
 * environment got an empty module, and the Server Component rendered
 * `undefined` (or the module namespace, through `__importDefault`) as an
 * element type: "Element type is invalid" in SSR, or "Only plain objects ...
 * can be passed to Client Components" with a `Module` in the path.
 *
 * Two plugins close the gap:
 *
 * - In the RSC environment, a `"use client"` CommonJS module in node_modules
 *   becomes an ESM module that declares the same export names. plugin-rsc then
 *   turns each into a client reference, as it does for an ESM client module.
 * - In development, plugin-rsc's browser/SSR proxy for such a module
 *   (`export * from "<file>"`) imports the raw CommonJS file, which the
 *   browser cannot run and which the SSR module runner loads apart from the
 *   optimized package (a second instance of its React contexts). The proxy
 *   instead imports the same names through the package's own specifier, so
 *   they come from the optimized package. Builds import the file itself, and
 *   Rolldown's CommonJS interop gives it the named exports.
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import path, { toSlash } from "pathslash";
import type { ESTree, Plugin } from "vite";
import { getAstName, parseProgram, stringLiteralValue, unwrapExpression } from "./ast-utils.js";

const CLIENT_IN_SERVER_PACKAGE_PROXY = "\0virtual:vite-rsc/client-in-server-package-proxy/";
const NODE_MODULES_RE = /[\\/]node_modules[\\/]/;
const MAX_REEXPORT_DEPTH = 8;

type CommonJsExports = {
  /** Export names assigned on `exports` / `module.exports`. */
  names: Set<string>;
  /** Specifiers whose exports this module re-exports (`__exportStar(require(x), exports)`). */
  reexports: string[];
};

function isExportsObject(node: ESTree.Node | null | undefined): boolean {
  const target = unwrapExpression(node);
  if (target?.type === "Identifier") return target.name === "exports";
  return (
    target?.type === "MemberExpression" &&
    !target.computed &&
    getAstName(target.object) === "module" &&
    getAstName(target.property) === "exports"
  );
}

function isModuleExports(node: ESTree.Node | null | undefined): boolean {
  const target = unwrapExpression(node);
  return (
    target?.type === "MemberExpression" &&
    !target.computed &&
    getAstName(target.object) === "module" &&
    getAstName(target.property) === "exports"
  );
}

function memberName(node: ESTree.MemberExpression): string | null {
  return node.computed ? stringLiteralValue(node.property) : getAstName(node.property);
}

/** `require("x")` → `"x"`. */
function requireSpecifier(node: ESTree.Node | null | undefined): string | null {
  const call = unwrapExpression(node);
  if (call?.type !== "CallExpression" || getAstName(call.callee) !== "require") return null;
  return call.arguments.length === 1 ? stringLiteralValue(call.arguments[0]) : null;
}

/** The name of a called helper, through `tslib.__exportStar` and `(0, x.__exportStar)`. */
function calleeName(node: ESTree.Node): string | null {
  let callee = unwrapExpression(node);
  if (callee?.type === "SequenceExpression") callee = unwrapExpression(callee.expressions.at(-1));
  if (callee?.type === "MemberExpression") return getAstName(callee.property);
  return getAstName(callee);
}

/**
 * The export names of a CommonJS module, read the way Node's cjs-module-lexer
 * reads them: assignments to `exports.x` / `module.exports.x`,
 * `Object.defineProperty(exports, "x", …)`, an object literal assigned to
 * `module.exports`, esbuild's `__export(target, { x: … })`, and re-exports
 * through `__exportStar` / `__reExport` / Babel's `Object.keys(_x).forEach`.
 */
export function collectCommonJsExports(program: ESTree.Program): CommonJsExports {
  const names = new Set<string>();
  const reexports: string[] = [];
  const requiredBindings = new Map<string, string>();

  const visitAssignment = (node: ESTree.Node | null | undefined): void => {
    const expression = unwrapExpression(node);
    if (expression?.type !== "AssignmentExpression") return;
    const left = unwrapExpression(expression.left);
    if (left?.type === "MemberExpression" && isExportsObject(left.object)) {
      const name = memberName(left);
      if (name !== null && name !== "__esModule") names.add(name);
    } else if (isModuleExports(left)) {
      const right = unwrapExpression(expression.right);
      const reexport = requireSpecifier(right);
      if (reexport !== null) {
        reexports.push(reexport);
      } else if (right?.type === "ObjectExpression") {
        for (const property of right.properties) {
          if (property.type === "Property") {
            const name = getAstName(property.key);
            if (name !== null) names.add(name);
          } else {
            const spread = requireSpecifier(property.argument);
            if (spread !== null) reexports.push(spread);
          }
        }
      } else if (right?.type !== "CallExpression") {
        // A function or class assigned to module.exports is the module's
        // value: ESM interop sees it as the default export.
        names.add("default");
      }
    }
    // `exports.a = exports.b = void 0`
    visitAssignment(expression.right);
  };

  const visitCall = (node: ESTree.Node | null | undefined): void => {
    const call = unwrapExpression(node);
    if (call?.type !== "CallExpression") return;
    const callee = unwrapExpression(call.callee);
    const helper = calleeName(call.callee);

    if (
      callee?.type === "MemberExpression" &&
      getAstName(callee.object) === "Object" &&
      getAstName(callee.property) === "defineProperty" &&
      isExportsObject(call.arguments[0])
    ) {
      const name = stringLiteralValue(call.arguments[1]);
      if (name !== null && name !== "__esModule") names.add(name);
      return;
    }

    if (helper === "__export" && call.arguments[1]?.type === "ObjectExpression") {
      for (const property of call.arguments[1].properties) {
        if (property.type !== "Property") continue;
        const name = getAstName(property.key);
        if (name !== null) names.add(name);
      }
      return;
    }

    if (helper === "__exportStar" || helper === "__reExport" || helper === "_export_star") {
      for (const argument of call.arguments) {
        const specifier =
          requireSpecifier(argument) ??
          (argument.type === "Identifier" ? (requiredBindings.get(argument.name) ?? null) : null);
        if (specifier !== null) reexports.push(specifier);
      }
      return;
    }

    // Babel: Object.keys(_x).forEach(function (key) { … exports[key] … })
    if (
      callee?.type === "MemberExpression" &&
      getAstName(callee.property) === "forEach" &&
      unwrapExpression(callee.object)?.type === "CallExpression"
    ) {
      const keysCall = unwrapExpression(callee.object) as ESTree.CallExpression;
      const keysCallee = unwrapExpression(keysCall.callee);
      const source = keysCall.arguments[0];
      if (
        keysCallee?.type === "MemberExpression" &&
        getAstName(keysCallee.object) === "Object" &&
        getAstName(keysCallee.property) === "keys" &&
        source?.type === "Identifier"
      ) {
        const specifier = requiredBindings.get(source.name);
        if (specifier !== undefined) reexports.push(specifier);
      }
    }
  };

  for (const statement of program.body) {
    if (statement.type === "VariableDeclaration") {
      for (const declaration of statement.declarations) {
        if (declaration.id.type !== "Identifier") continue;
        let init = unwrapExpression(declaration.init);
        // tsc/Babel interop wrappers: __importStar(require("x")), _interopRequireWildcard(require("x"))
        if (init?.type === "CallExpression" && requireSpecifier(init) === null) {
          init = unwrapExpression(init.arguments[0]);
        }
        const specifier = requireSpecifier(init);
        if (specifier !== null) requiredBindings.set(declaration.id.name, specifier);
      }
      continue;
    }
    if (statement.type !== "ExpressionStatement") continue;
    const expression = unwrapExpression(statement.expression);
    const expressions =
      expression?.type === "SequenceExpression" ? expression.expressions : [expression];
    for (const item of expressions) {
      visitAssignment(item);
      visitCall(item);
    }
  }

  return { names, reexports };
}

/** Whether the program's directive prologue holds `"use client"`. */
function hasUseClientDirective(program: ESTree.Program): boolean {
  for (const statement of program.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") {
      return false;
    }
    if (statement.directive === "use client") return true;
  }
  return false;
}

function hasModuleSyntax(program: ESTree.Program): boolean {
  return program.body.some(
    (statement) =>
      statement.type === "ImportDeclaration" ||
      statement.type === "ExportNamedDeclaration" ||
      statement.type === "ExportDefaultDeclaration" ||
      statement.type === "ExportAllDeclaration",
  );
}

function parseCommonJs(code: string): ESTree.Program | null {
  try {
    const program = parseProgram(code, { sourceType: "script" });
    return hasModuleSyntax(program) ? null : program;
  } catch {
    return null;
  }
}

/**
 * The export names of a `"use client"` CommonJS module, following its
 * relative re-exports. Returns null when the file is not such a module or no
 * names could be read.
 */
export function readCommonJsClientExportNames(file: string, code: string): string[] | null {
  const program = parseCommonJs(code);
  if (!program || !hasUseClientDirective(program)) return null;
  const names = new Set<string>();
  const seen = new Set<string>([file]);

  const collect = (moduleFile: string, moduleProgram: ESTree.Program, depth: number): void => {
    const found = collectCommonJsExports(moduleProgram);
    for (const name of found.names) names.add(name);
    if (depth >= MAX_REEXPORT_DEPTH) return;
    const require = createRequire(moduleFile);
    for (const specifier of found.reexports) {
      let target: string;
      try {
        target = require.resolve(specifier);
      } catch {
        continue;
      }
      if (seen.has(target) || !/\.c?js$/.test(target)) continue;
      seen.add(target);
      let source: string;
      try {
        source = fs.readFileSync(target, "utf8");
      } catch {
        continue;
      }
      const targetProgram = parseCommonJs(source);
      if (!targetProgram) continue;
      // `export *` never re-exports a default.
      const before = names.has("default");
      collect(target, targetProgram, depth + 1);
      if (!before) names.delete("default");
    }
  };

  collect(file, program, 0);
  return names.size > 0 ? [...names] : null;
}

const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/;

/**
 * The ESM stand-in for a `"use client"` CommonJS module in the RSC
 * environment. Its values are never used: plugin-rsc replaces each export
 * with a client reference.
 */
export function createCommonJsClientStub(names: readonly string[]): string {
  const lines = ['"use client";'];
  for (const name of names) {
    if (name === "default") lines.push("export default undefined;");
    else if (IDENTIFIER_RE.test(name)) lines.push(`export const ${name} = undefined;`);
  }
  return `${lines.join("\n")}\n`;
}

/** The package name and the file's path inside it, for a file in node_modules. */
function packageEntryFor(file: string): { name: string; root: string; subpath: string } | null {
  let dir = path.dirname(file);
  while (NODE_MODULES_RE.test(`${dir}/`)) {
    const manifest = path.join(dir, "package.json");
    if (fs.existsSync(manifest)) {
      try {
        const { name } = JSON.parse(fs.readFileSync(manifest, "utf8")) as { name?: unknown };
        if (typeof name === "string" && name.length > 0) {
          return { name, root: dir, subpath: path.relative(dir, file) };
        }
      } catch {
        return null;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * The bare specifier that reaches `file` from its own package: the file's
 * deep path when the package allows it, else the package entry. Null when
 * neither resolves.
 */
export function packageSpecifierFor(file: string): string | null {
  const entry = packageEntryFor(file);
  if (!entry) return null;
  const require = createRequire(path.join(entry.root, "package.json"));
  const deep = `${entry.name}/${entry.subpath}`;
  try {
    // Node returns native separators; Vite ids use forward slashes.
    if (toSlash(require.resolve(deep)) === toSlash(file)) return deep;
  } catch {
    // An `exports` map that doesn't list the file.
  }
  try {
    require.resolve(entry.name);
    return entry.name;
  } catch {
    return null;
  }
}

function proxyThroughPackage(specifier: string, names: readonly string[]): string {
  const named = names.filter((name) => name !== "default" && IDENTIFIER_RE.test(name));
  const lines: string[] = [];
  if (named.length > 0) {
    lines.push(`import { ${named.join(", ")} } from ${JSON.stringify(specifier)};`);
    lines.push(`export { ${named.join(", ")} };`);
  }
  if (names.includes("default")) {
    lines.push(`import __vinext_default__ from ${JSON.stringify(specifier)};`);
    lines.push("export default __vinext_default__;");
  }
  return `${lines.join("\n")}\n`;
}

export function createCommonJsUseClientPlugins(): Plugin[] {
  return [
    {
      name: "vinext:cjs-use-client",
      enforce: "pre",
      applyToEnvironment: (environment) => environment.name === "rsc",
      transform: {
        filter: { id: NODE_MODULES_RE, code: /use client/ },
        handler(code, id) {
          const file = id.split("?")[0]!;
          if (!/\.c?js$/.test(file)) return null;
          const names = readCommonJsClientExportNames(file, code);
          if (!names) return null;
          return { code: createCommonJsClientStub(names), map: null };
        },
      },
    },
    {
      name: "vinext:cjs-use-client-dev-proxy",
      enforce: "pre",
      apply: "serve",
      applyToEnvironment: (environment) => environment.name !== "rsc",
      load: {
        filter: { id: /^\0virtual:vite-rsc\/client-in-server-package-proxy\// },
        handler(id) {
          const file = decodeURIComponent(id.slice(CLIENT_IN_SERVER_PACKAGE_PROXY.length));
          let code: string;
          try {
            code = fs.readFileSync(file, "utf8");
          } catch {
            return null;
          }
          const names = readCommonJsClientExportNames(file, code);
          if (!names) return null;
          const specifier = packageSpecifierFor(file);
          return specifier ? proxyThroughPackage(specifier, names) : null;
        },
      },
    },
  ];
}
