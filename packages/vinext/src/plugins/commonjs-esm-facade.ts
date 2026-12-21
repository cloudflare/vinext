import MagicString from "magic-string";
import type { ESTree, Plugin, Rollup } from "vite";
import {
  forEachAstChild,
  parseProgram,
  scriptParserLanguage,
  staticStringValue,
  walkAst,
} from "./ast-utils.js";
import {
  commonJsPrependedBlocksEnd,
  EXPORT_FACADE_END,
  EXPORT_FACADE_START,
  HELPERS_BLOCK_END,
  HELPERS_BLOCK_START,
} from "./commonjs-markers.js";

// The word `export`, but not the plugin's `export-runtime-S/E` marker comments.
const EXPORT_KEYWORD_RE = /\bexport\b(?!-)/;

/** Whether `code` has a top-level ESM export statement. */
function hasEsmExports(code: string): boolean {
  if (!EXPORT_KEYWORD_RE.test(code)) return false;
  let ast: ESTree.Program;
  try {
    ast = parseProgram(code);
  } catch {
    return false;
  }
  return ast.body.some(
    (statement) =>
      statement.type === "ExportNamedDeclaration" ||
      statement.type === "ExportDefaultDeclaration" ||
      statement.type === "ExportAllDeclaration",
  );
}

/**
 * Removes the export facade vite-plugin-commonjs appended to `output` when the
 * module it transformed is ESM. Returns `undefined` when there is nothing to
 * remove.
 *
 * Next.js treats a module with ESM syntax as ESM: `require()` still works, but
 * `module` / `exports` never become its exports. The plugin's analyzer is not
 * scope-aware, so for bundled ESM that inlines CommonJS wrappers
 * (`__commonJS((exports, module) => …)`) it exports the wrappers' assignments
 * too, which duplicates the module's own exports. Its `require()` rewrite and
 * its local `module` / `exports` polyfill stay, so free CommonJS assignments
 * still run without becoming exports.
 *
 * Besides the facade, the plugin only prepends imports and its polyfill and
 * rewrites `require()` calls, so the module's own top-level exports are still
 * in `output`. Classifying the output rather than rereading the source keeps
 * the decision tied to the exact code the plugin transformed.
 *
 * The facade is appended after the module's code (only dynamic-require
 * runtimes, which have no source mappings, may follow it), so removing it
 * leaves the plugin's source map valid.
 */
export function stripEsmCommonJsExportFacade(output: string): string | undefined {
  const facade = findEsmCommonJsExportFacade(output);
  return facade && output.slice(0, facade[0]) + output.slice(facade[1]);
}

/** The `[start, end)` range of the facade {@link stripEsmCommonJsExportFacade} removes. */
function findEsmCommonJsExportFacade(output: string): [number, number] | undefined {
  const start = output.lastIndexOf(EXPORT_FACADE_START);
  if (start === -1) return undefined;
  const end = output.indexOf(EXPORT_FACADE_END, start);
  if (end === -1) return undefined;
  const facadeEnd = end + EXPORT_FACADE_END.length;
  // The blocks the plugin prepends hold only imports and its polyfill, never
  // an export. Leaving them out keeps a hashbang behind them from making the
  // module unparsable before `commonJsProloguePlugin` moves them after it.
  return hasEsmExports(
    output.slice(commonJsPrependedBlocksEnd(output), start) + output.slice(facadeEnd),
  )
    ? [start, facadeEnd]
    : undefined;
}

// An export name the facade can declare a `const` for and export by name.
const IDENTIFIER_NAME_RE = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*$/u;
// A named export the plugin already put in its facade.
const FACADE_MEMBER_RE = /^\s*__CJS__export_\S+ as (\S+?),?$/gm;
const OBJECT_KEY_BINDING = "__vinext_cjs_export_";

/** Whether `node` is the member expression `module.exports`. */
function isModuleExports(node: ESTree.Node): boolean {
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "Identifier" &&
    node.object.name === "module" &&
    node.property.type === "Identifier" &&
    node.property.name === "exports"
  );
}

/**
 * The object literal `expression` assigns to `module.exports`, directly or
 * through a chain such as `exports = module.exports = { … }`, with the
 * assignments to `module.exports` in it, or `undefined`.
 */
function moduleExportsObjectLiteral(
  expression: ESTree.Expression | null | undefined,
): { literal: ESTree.ObjectExpression; assignments: ESTree.AssignmentExpression[] } | undefined {
  const assignments: ESTree.AssignmentExpression[] = [];
  let value = expression;
  while (value?.type === "AssignmentExpression" && value.operator === "=") {
    if (isModuleExports(value.left)) assignments.push(value);
    value = value.right;
  }
  return assignments.length > 0 && value?.type === "ObjectExpression"
    ? { literal: value, assignments }
    : undefined;
}

/**
 * Whether `node` is the member expression `<object>.<property>`, also spelled
 * with a statically known computed name (`<object>["<property>"]`).
 */
function isStaticMember(node: ESTree.Node, object: string, property: string): boolean {
  if (
    node.type !== "MemberExpression" ||
    node.object.type !== "Identifier" ||
    node.object.name !== object
  ) {
    return false;
  }
  const name = node.computed
    ? staticStringValue(node.property)
    : node.property.type === "Identifier"
      ? node.property.name
      : null;
  return name === property;
}

/**
 * Whether `node` is `module.exports` (however its member is spelled), or
 * `exports`, which may alias it.
 */
function isExportsObject(node: ESTree.Node | undefined): boolean {
  return (
    node !== undefined &&
    (isStaticMember(node, "module", "exports") ||
      (node.type === "Identifier" && node.name === "exports"))
  );
}

/**
 * The keys `program` redefines on `module.exports` (or `exports`) with
 * `Object.defineProperty`, `Reflect.defineProperty` or
 * `Object.defineProperties`, anywhere in the module (members may be spelled
 * with static computed names, such as `Object["defineProperty"]`), or
 * `undefined` when one of those calls names a key that can't be read
 * statically. Such a key may be
 * an accessor by the time the facade reads it.
 */
function redefinedExportKeys(program: ESTree.Program): Set<string> | undefined {
  const keys = new Set<string>();
  let unknownKey = false;
  walkAst(program, (node) => {
    if (unknownKey) return false;
    if (node.type !== "CallExpression") return;
    const [target, key] = node.arguments;
    if (!isExportsObject(target)) return;
    if (
      isStaticMember(node.callee, "Object", "defineProperty") ||
      isStaticMember(node.callee, "Reflect", "defineProperty")
    ) {
      const name = key?.type === "SpreadElement" ? null : staticStringValue(key);
      if (name === null) unknownKey = true;
      else keys.add(name);
    } else if (isStaticMember(node.callee, "Object", "defineProperties")) {
      if (key?.type !== "ObjectExpression") {
        unknownKey = true;
        return;
      }
      for (const property of key.properties) {
        const name =
          property.type !== "Property"
            ? null
            : !property.computed && property.key.type === "Identifier"
              ? property.key.name
              : staticStringValue(property.key);
        if (name === null) unknownKey = true;
        else keys.add(name);
      }
    }
  });
  return unknownKey ? undefined : keys;
}

// Where a `module.exports` (or a bare `module`) can be given a new value, or
// handed out so it can be: as an assignment, destructuring or loop target, or
// the operand of `++` / `--` or `delete`.
function isWriteTarget(node: ESTree.Node, parents: ReadonlyMap<ESTree.Node, ESTree.Node>): boolean {
  const parent = parents.get(node);
  if (parent === undefined) return false;
  // Only a few node types matter here.
  // oxlint-disable-next-line typescript/switch-exhaustiveness-check
  switch (parent.type) {
    case "AssignmentExpression":
    case "AssignmentPattern":
    case "ForInStatement":
    case "ForOfStatement":
      return parent.left === node;
    case "UpdateExpression":
    case "RestElement":
    case "ArrayPattern":
      return true;
    case "UnaryExpression":
      return parent.operator === "delete";
    case "Property":
      return parent.value === node && parents.get(parent)?.type === "ObjectPattern";
    default:
      return false;
  }
}

/**
 * Whether `module.exports` can only hold one of the object literals of
 * `allowed`, the top-level assignments the facade reads keys from (or the
 * plugin's initial `{}`), once the module has run: `module` is only ever used
 * as `module.exports` (however its member is spelled), and `module.exports` is
 * never given a value anywhere else. The facade then reads an ordinary object,
 * never a `Proxy` whose traps would run code the module never runs itself.
 * A call of `eval` could assign it out of sight, so it counts as such a use.
 */
function moduleExportsIsOnlyLiterals(
  program: ESTree.Program,
  allowed: ReadonlySet<ESTree.Node>,
): boolean {
  const parents = new Map<ESTree.Node, ESTree.Node>();
  let safe = true;
  walkAst(program, (node) => {
    if (!safe) return false;
    forEachAstChild(node, (child) => parents.set(child, node));
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "eval"
    ) {
      safe = false;
      return;
    }
    if (node.type !== "Identifier" || node.name !== "module") return;
    const parent = parents.get(node);
    // A property name or a label, not a reference, or a `typeof module` check.
    if (
      (parent?.type === "UnaryExpression" && parent.operator === "typeof") ||
      (parent?.type === "MemberExpression" && parent.property === node && !parent.computed) ||
      ((parent?.type === "Property" ||
        parent?.type === "MethodDefinition" ||
        parent?.type === "PropertyDefinition") &&
        parent.key === node &&
        !parent.computed) ||
      ((parent?.type === "LabeledStatement" ||
        parent?.type === "BreakStatement" ||
        parent?.type === "ContinueStatement") &&
        parent.label === node)
    ) {
      return;
    }
    if (parent === undefined || !isStaticMember(parent, "module", "exports")) {
      safe = false;
      return;
    }
    if (isWriteTarget(parent, parents) && !allowed.has(parents.get(parent)!)) safe = false;
  });
  return safe;
}

/**
 * Whether `property` is a `__proto__: value` (or `"__proto__": value`)
 * prototype setter.
 */
function isPrototypeSetter(property: ESTree.ObjectProperty | ESTree.ObjectMethodProperty): boolean {
  if (property.kind !== "init" || property.computed || property.shorthand || property.method) {
    return false;
  }
  const key =
    property.key.type === "Identifier" ? property.key.name : staticStringValue(property.key);
  return key === "__proto__";
}

/**
 * The keys of the object literals a module assigns to `module.exports` in a
 * top-level statement (`module.exports = { foo, bar: 1 }`, also through a
 * chain such as `exports = module.exports = { … }` or in a declaration such as
 * `const api = module.exports = { … }`).
 *
 * Accessors are left out, along with any data property of the same key in
 * any of the literals, and so are keys the module redefines with
 * `Object.defineProperty` and its kin ({@link redefinedExportKeys}): the
 * facade reads each key once the module has run, and calling a getter there
 * would run code the module never runs itself.
 */
function moduleExportsObjectKeys(program: ESTree.Program): Set<string> {
  const keys = new Set<string>();
  const literals: ESTree.ObjectExpression[] = [];
  const assignments = new Set<ESTree.Node>();
  for (const statement of program.body) {
    const candidates =
      statement.type === "ExpressionStatement"
        ? [statement.expression]
        : statement.type === "VariableDeclaration"
          ? statement.declarations.map((declarator) => declarator.init)
          : [];
    for (const candidate of candidates) {
      const found = moduleExportsObjectLiteral(candidate);
      if (!found) continue;
      literals.push(found.literal);
      for (const assignment of found.assignments) assignments.add(assignment);
    }
  }
  const accessorKeys = new Set<string>();
  for (const literal of literals) {
    for (const property of literal.properties) {
      if (property.type !== "Property") continue;
      // `__proto__: value` sets the object's prototype; it defines no key.
      if (isPrototypeSetter(property)) continue;
      const key = property.computed
        ? staticStringValue(property.key)
        : property.key.type === "Identifier"
          ? property.key.name
          : staticStringValue(property.key);
      if (key !== null) (property.kind === "init" ? keys : accessorKeys).add(key);
    }
  }
  // A key that any of the literals defines as an accessor may end up one, and
  // so may a key the module redefines.
  for (const key of accessorKeys) keys.delete(key);
  if (keys.size === 0) return keys;
  if (!moduleExportsIsOnlyLiterals(program, assignments)) return new Set();
  const redefined = redefinedExportKeys(program);
  if (redefined === undefined) return new Set();
  for (const key of redefined) keys.delete(key);
  return keys;
}

// A `\uXXXX` or `\u{X…}` escape, which can spell an identifier.
const UNICODE_ESCAPE_RE = /\\u(?:\{([\da-f]+)\}|([\da-f]{4}))/gi;

/** `source` with its unicode escapes decoded, for a textual identifier search. */
function decodeUnicodeEscapes(source: string): string {
  return source.replace(UNICODE_ESCAPE_RE, (escape, braced?: string, fixed?: string) => {
    const codePoint = Number.parseInt(braced ?? fixed ?? "", 16);
    return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : escape;
  });
}

/**
 * Adds a named export for each key of an object literal that a CommonJS module
 * assigns to `module.exports`, to the export facade vite-plugin-commonjs
 * appended to `output` (the plugin's transform of `source`). Returns
 * `undefined` when there is nothing to add.
 *
 * The plugin exports only the names of `exports.x = …` and
 * `module.exports.x = …` assignments, so `import { foo } from "./cjs"` of a
 * module written `module.exports = { foo }` finds no `foo`: the build fails
 * with MISSING_EXPORT and dev gives `undefined`. Next.js's bundlers (webpack
 * and Turbopack) read any named import of a CommonJS module from its
 * `module.exports`. Every key of the literal becomes an export that reads
 * `module.exports` once the module has run, as the plugin's own exports do,
 * but only an own data property of it, so no getter runs there.
 * A key that isn't an identifier name, an accessor, a `__proto__` setter, a
 * spread, or a value
 * assigned any other way is left as before, and so is `then`: the module
 * runner resolves every namespace through a promise, so a `then` export would
 * make the import resolve to whatever `then` gives (as in
 * `commonjs-module-runner.ts`).
 *
 * The exports go at the end of the facade, after the module's code. The
 * descriptor helper they read through is captured on a new first line, before
 * the module's code runs, so the module can't replace it; `map` (the plugin's
 * source map) is shifted down by that line. The line is marked as a prepended
 * block, so `commonJsProloguePlugin` moves it after a hashbang or directives
 * with the plugin's blocks.
 */
export function addModuleExportsObjectKeys(
  source: string,
  transformed: { code: string; map?: Rollup.SourceMapInput },
  id: string,
): { code: string; map?: Rollup.SourceMapInput } | undefined {
  const output = transformed.code;
  const start = output.lastIndexOf(EXPORT_FACADE_START);
  if (start === -1) return undefined;
  const end = output.indexOf(EXPORT_FACADE_END, start);
  if (end === -1) return undefined;

  let program: ESTree.Program;
  try {
    program = parseProgram(source, { lang: scriptParserLanguage(id) ?? "js" });
  } catch {
    // The plugin parsed this module, so it parses; a module this parser
    // rejects keeps the plugin's facade as it is.
    return undefined;
  }
  const exported = new Set(
    Array.from(output.slice(start, end).matchAll(FACADE_MEMBER_RE), (match) => match[1]),
  );
  const names = [...moduleExportsObjectKeys(program)].filter(
    (name) => name !== "then" && !exported.has(name) && IDENTIFIER_NAME_RE.test(name),
  );
  if (names.length === 0) return undefined;

  // Extended until no identifier in the source, however it is spelled, can
  // shadow it.
  const decodedSource = decodeUnicodeEscapes(source);
  let prefix = OBJECT_KEY_BINDING;
  while (decodedSource.includes(prefix)) prefix += "$";
  // Reads only an own data property, so no getter (inherited, or one the
  // static checks above can't see, such as one defined through an alias of
  // `module.exports`) runs while the module initializes. The first line
  // captures `Object.getOwnPropertyDescriptor` before the module's code runs,
  // so the module can't replace it, and reaches it through an object literal,
  // which a binding named `Object` in the module can't shadow. Every key
  // binding ends in `__`, so none can be named like these helpers.
  const descriptorOf = `${prefix}descriptor`;
  const read = `${prefix}read`;
  // `commonJsProloguePlugin` moves this line after a hashbang or directives
  // together with the plugin's own blocks.
  const capture = `${HELPERS_BLOCK_START} const ${descriptorOf} = ({}).constructor.getOwnPropertyDescriptor; ${HELPERS_BLOCK_END}`;
  const declarations = [
    `function ${read}(key) { const exports = module.exports; const descriptor = exports == null ? undefined : ${descriptorOf}(exports, key); return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined; }`,
    ...names.map((name) => `const ${prefix}${name}__ = ${read}(${JSON.stringify(name)});`),
  ];
  const exports = names.map((name) => `${prefix}${name}__ as ${name}`);
  return {
    code: `${capture}${output.slice(0, end)}${declarations.join("\n")}\nexport { ${exports.join(", ")} };\n${output.slice(end)}`,
    map: shiftSourceMapOneLine(transformed.map),
  };
}

/**
 * `map` for code that gained one line at its start: an empty first line of
 * mappings. A map without mappings is returned as it is.
 */
function shiftSourceMapOneLine(
  map: Rollup.SourceMapInput | undefined,
): Rollup.SourceMapInput | undefined {
  const parsed = typeof map === "string" ? (JSON.parse(map) as unknown) : map;
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    !("mappings" in parsed) ||
    typeof parsed.mappings !== "string" ||
    parsed.mappings === ""
  ) {
    return map;
  }
  return { ...(parsed as Rollup.ExistingRawSourceMap), mappings: `;${parsed.mappings}` };
}

/**
 * Applies {@link stripEsmCommonJsExportFacade} in the client dependency
 * optimizer's Rolldown builds (scan and pre-bundle). vite-plugin-commonjs's
 * pre-bundle plugin loads and converts files there without vinext's transform
 * wrapper, so its output reaches this hook as the loaded code. That code is
 * the optimizer's source, so the removal needs its own map for anything the
 * plugin appended after the facade.
 */
export const commonJsEsmFacadeOptimizeDepsPlugin: Plugin = {
  name: "vinext:commonjs-esm-facade:optimize-deps",
  transform: {
    filter: { code: { include: EXPORT_FACADE_START } },
    handler(code, id) {
      const facade = findEsmCommonJsExportFacade(code);
      if (!facade) return null;
      const output = new MagicString(code).remove(facade[0], facade[1]);
      return {
        code: output.toString(),
        map: output.generateMap({ source: id, hires: "boundary" }),
      };
    },
  },
};
