import type { ESTree } from "vite";
import MagicString from "magic-string";
import { findAstBindingScope, walkAstScopes } from "./ast-scope.js";
import { getAstName, parseProgram } from "./ast-utils.js";
import { magicStringTransformResult } from "./transform-result.js";

type ParsedAst = ESTree.Program;
type ASTNode = ParsedAst["body"][number]["parent"];
// Vite's AST type is a large discriminated union whose node-specific fields
// are not exposed after generic traversal. Runtime checks below narrow each
// use; the index signature keeps those ESTree fields addressable.
// oxlint-disable-next-line typescript/no-explicit-any
type PositionedNode = ASTNode & { start: number; end: number; [key: string]: any };

const SERVER_EXPORTS = new Set([
  "getServerSideProps",
  "getStaticProps",
  "getStaticPaths",
  // Next.js's Babel transform still strips these legacy names so importing an
  // old page does not pull its server implementation into the browser graph.
  "unstable_getServerProps",
  "unstable_getServerSideProps",
  "unstable_getStaticProps",
  "unstable_getStaticPaths",
]);

// Loop target for a head that only wrote dead helpers. An own data property of
// a fresh object, initialized with a literal, reads no binding and invokes no
// inherited setter, so nothing in the loop (including direct `eval`) can
// observe it.
const UNUSED_LOOP_TARGET = "({ x: 0 }).x";

// Stands in for a catch-bound target in `declaredNames`; it is never dead.
const CATCH_BOUND_NAME = "\0catch-bound";

const SERVER_PROPS_SSG_CONFLICT =
  "You can not use getStaticProps or getStaticPaths with getServerSideProps. To use SSG, please remove getServerSideProps";
const EXPORT_ALL_IN_PAGE_ERROR =
  "Using `export * from '...'` in a page is disallowed. Please use `export { default } from '...'` instead.\nRead more: https://nextjs.org/docs/messages/export-all-in-page";

export function hasServerExportCandidate(code: string): boolean {
  for (const name of SERVER_EXPORTS) {
    if (code.includes(name)) return true;
  }
  return false;
}

/** Transform prefilter; must admit every module `hasExportAllCandidate` accepts */
export const EXPORT_ALL_CANDIDATE_FILTER = /\bexport\s*[*/]/;

export function hasExportAllCandidate(code: string): boolean {
  let searchFrom = 0;
  while (searchFrom < code.length) {
    const exportStart = code.indexOf("export", searchFrom);
    if (exportStart === -1) return false;
    searchFrom = exportStart + "export".length;
    const previous = code.charCodeAt(exportStart - 1);
    const next = code.charCodeAt(searchFrom);
    if (
      (previous >= 48 && previous <= 57) ||
      (previous >= 65 && previous <= 90) ||
      previous === 95 ||
      (previous >= 97 && previous <= 122) ||
      (next >= 48 && next <= 57) ||
      (next >= 65 && next <= 90) ||
      next === 95 ||
      (next >= 97 && next <= 122)
    ) {
      continue;
    }

    let position = searchFrom;
    while (position < code.length) {
      const char = code[position];
      if (/\s/.test(char)) {
        position++;
        continue;
      }
      if (char === "/" && code[position + 1] === "*") {
        const commentEnd = code.indexOf("*/", position + 2);
        if (commentEnd === -1) break;
        position = commentEnd + 2;
        continue;
      }
      if (char === "/" && code[position + 1] === "/") {
        const lineEnd = code.indexOf("\n", position + 2);
        position = lineEnd === -1 ? code.length : lineEnd + 1;
        continue;
      }
      if (char === "*") return true;
      break;
    }
  }
  return false;
}

type Binding = {
  name: string;
  node: PositionedNode;
  parent: PositionedNode;
  kind: "function" | "class" | "variable" | "import";
  implementation: PositionedNode;
  declaredNames: string[];
};

// Replacements that copy kept source are rendered lazily, once every nested
// edit inside the copied range is known.
type Edit = { start: number; end: number; replacement: string | (() => string) };

function isInsideRanges(position: number, ranges: Array<{ start: number; end: number }>): boolean {
  return ranges.some((range) => position >= range.start && position < range.end);
}

function bindingNames(pattern: PositionedNode | null | undefined): string[] {
  if (!pattern) return [];
  if (pattern.type === "Identifier") return [pattern.name];
  if (pattern.type === "RestElement") return bindingNames(pattern.argument as PositionedNode);
  if (pattern.type === "AssignmentPattern") return bindingNames(pattern.left as PositionedNode);
  if (pattern.type === "ArrayPattern") {
    return pattern.elements.flatMap((element: PositionedNode | null) => bindingNames(element));
  }
  if (pattern.type === "ObjectPattern") {
    return pattern.properties.flatMap((property: PositionedNode) => {
      if (property.type === "RestElement") return bindingNames(property.argument as PositionedNode);
      return bindingNames(property.value as PositionedNode);
    });
  }
  return [];
}

function bindingIdentifiers(pattern: PositionedNode | null | undefined): PositionedNode[] {
  if (!pattern) return [];
  if (pattern.type === "Identifier") return [pattern];
  if (pattern.type === "RestElement") return bindingIdentifiers(pattern.argument as PositionedNode);
  if (pattern.type === "AssignmentPattern") {
    return bindingIdentifiers(pattern.left as PositionedNode);
  }
  if (pattern.type === "ArrayPattern") {
    return pattern.elements.flatMap((element: PositionedNode | null) =>
      bindingIdentifiers(element),
    );
  }
  if (pattern.type === "ObjectPattern") {
    return pattern.properties.flatMap((property: PositionedNode) => {
      if (property.type === "RestElement") {
        return bindingIdentifiers(property.argument as PositionedNode);
      }
      return bindingIdentifiers(property.value as PositionedNode);
    });
  }
  return [];
}

function isReferenceIdentifier(node: PositionedNode, parent?: PositionedNode): boolean {
  if (node.type !== "Identifier" || !parent) return false;
  if (
    (parent.type === "FunctionDeclaration" ||
      parent.type === "FunctionExpression" ||
      parent.type === "ClassDeclaration" ||
      parent.type === "ClassExpression") &&
    parent.id === node
  ) {
    return false;
  }
  if (parent.type === "VariableDeclarator" && parent.id === node) return false;
  if (
    parent.type === "ImportSpecifier" ||
    parent.type === "ImportDefaultSpecifier" ||
    parent.type === "ImportNamespaceSpecifier"
  ) {
    return false;
  }
  if (parent.type === "ExportSpecifier") return false;
  if (parent.type === "MemberExpression" && parent.property === node && !parent.computed) {
    return false;
  }
  if (
    (parent.type === "Property" ||
      parent.type === "MethodDefinition" ||
      parent.type === "PropertyDefinition" ||
      parent.type === "AccessorProperty" ||
      parent.type === "ImportAttribute") &&
    parent.key === node &&
    !parent.computed &&
    !(parent.type === "Property" && parent.shorthand)
  ) {
    return false;
  }
  // `import.meta` and `new.target` are syntax, not reads of `meta` or `target`.
  if (parent.type === "MetaProperty") return false;
  if (
    (parent.type === "LabeledStatement" ||
      parent.type === "BreakStatement" ||
      parent.type === "ContinueStatement") &&
    parent.label === node
  ) {
    return false;
  }
  const parameters = "params" in parent ? (parent.params as unknown) : undefined;
  if (Array.isArray(parameters) && parameters.includes(node)) return false;
  if (parent.type === "CatchClause" && parent.param === node) return false;
  return true;
}

function walkAstWithAncestors(
  node: unknown,
  visit: (node: PositionedNode, parent?: PositionedNode, ancestors?: PositionedNode[]) => void,
  parent?: PositionedNode,
  ancestors: PositionedNode[] = [],
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walkAstWithAncestors(child, visit, parent, ancestors);
    return;
  }

  const current = node as PositionedNode;
  if (typeof current.type !== "string") return;
  visit(current, parent, ancestors);
  const childAncestors = [...ancestors, current];
  for (const [key, value] of Object.entries(current)) {
    if (key === "parent" || key === "loc" || key === "start" || key === "end") continue;
    if (Array.isArray(value)) {
      for (const child of value) walkAstWithAncestors(child, visit, current, childAncestors);
    } else if (value && typeof value === "object") {
      walkAstWithAncestors(value, visit, current, childAncestors);
    }
  }
}

function renderImportDeclaration(
  slice: (start: number, end: number) => string,
  statement: PositionedNode,
  removed: Set<PositionedNode>,
): string {
  const kept = (statement.specifiers as PositionedNode[]).filter(
    (specifier) => !removed.has(specifier),
  );
  if (kept.length === 0) return "";

  const defaultSpecifier = kept.find((specifier) => specifier.type === "ImportDefaultSpecifier");
  const namespaceSpecifier = kept.find(
    (specifier) => specifier.type === "ImportNamespaceSpecifier",
  );
  const namedSpecifiers = kept.filter((specifier) => specifier.type === "ImportSpecifier");
  const clauses: string[] = [];
  if (defaultSpecifier) clauses.push(slice(defaultSpecifier.start, defaultSpecifier.end));
  if (namespaceSpecifier) {
    clauses.push(slice(namespaceSpecifier.start, namespaceSpecifier.end));
  }
  if (namedSpecifiers.length > 0) {
    clauses.push(
      `{ ${namedSpecifiers.map((specifier) => slice(specifier.start, specifier.end)).join(", ")} }`,
    );
  }

  return `import ${clauses.join(", ")} from ${slice(statement.source.start, statement.end)}`;
}

function renderExportDeclaration(
  slice: (start: number, end: number) => string,
  statement: PositionedNode,
  removed: Set<PositionedNode>,
): string {
  const kept = (statement.specifiers as PositionedNode[]).filter(
    (specifier) => !removed.has(specifier),
  );
  if (kept.length === 0) return "";
  return `export { ${kept.map((specifier) => slice(specifier.start, specifier.end)).join(", ")} }${
    statement.source ? ` from ${slice(statement.source.start, statement.end)}` : ";"
  }`;
}

/**
 * Render a binding or assignment pattern without the removed names. `slice`
 * copies kept subexpressions (defaults, computed keys) so callers can apply
 * edits nested inside them.
 */
function renderBindingPattern(
  slice: (start: number, end: number) => string,
  pattern: PositionedNode,
  removedNames: ReadonlySet<string>,
): string | null {
  if (pattern.type === "Identifier") {
    return removedNames.has(pattern.name) ? null : slice(pattern.start, pattern.end);
  }
  if (pattern.type === "MemberExpression") {
    const root = assignmentTargetIdentifiers(pattern)[0];
    return root && removedNames.has(root.name) ? null : slice(pattern.start, pattern.end);
  }
  if (pattern.type === "RestElement") {
    const argument = renderBindingPattern(slice, pattern.argument as PositionedNode, removedNames);
    return argument ? `...${argument}` : null;
  }
  if (pattern.type === "AssignmentPattern") {
    const left = renderBindingPattern(slice, pattern.left as PositionedNode, removedNames);
    return left ? `${left} = ${slice(pattern.right.start, pattern.right.end)}` : null;
  }
  if (pattern.type === "ObjectPattern") {
    const properties = (pattern.properties as PositionedNode[]).flatMap((property) => {
      if (property.type === "RestElement") {
        const rendered = renderBindingPattern(slice, property, removedNames);
        return rendered ? [rendered] : [];
      }
      const value = renderBindingPattern(slice, property.value as PositionedNode, removedNames);
      if (!value) return [];
      if (property.shorthand && property.value.type === "Identifier") return [value];
      const key = slice(property.key.start, property.key.end);
      return [`${property.computed ? `[${key}]` : key}: ${value}`];
    });
    return properties.length > 0 ? `{ ${properties.join(", ")} }` : null;
  }
  if (pattern.type === "ArrayPattern") {
    const elements = (pattern.elements as Array<PositionedNode | null>).map((element) =>
      element ? renderBindingPattern(slice, element, removedNames) : null,
    );
    while (elements.length > 0 && elements.at(-1) === null) elements.pop();
    return elements.length > 0 ? `[${elements.map((element) => element ?? "").join(", ")}]` : null;
  }
  return slice(pattern.start, pattern.end);
}

/** Edits pointing a loop head's removed targets at `UNUSED_LOOP_TARGET`. */
function throwawayTargetEdits(pattern: PositionedNode, removedNames: ReadonlySet<string>): Edit[] {
  if (pattern.type === "Identifier" || pattern.type === "MemberExpression") {
    const root = assignmentTargetIdentifiers(pattern)[0];
    return root && removedNames.has(root.name)
      ? [{ start: pattern.start, end: pattern.end, replacement: UNUSED_LOOP_TARGET }]
      : [];
  }
  if (pattern.type === "RestElement") {
    return throwawayTargetEdits(pattern.argument as PositionedNode, removedNames);
  }
  if (pattern.type === "AssignmentPattern") {
    return throwawayTargetEdits(pattern.left as PositionedNode, removedNames);
  }
  if (pattern.type === "ArrayPattern") {
    return (pattern.elements as Array<PositionedNode | null>).flatMap((element) =>
      element ? throwawayTargetEdits(element, removedNames) : [],
    );
  }
  if (pattern.type === "ObjectPattern") {
    return (pattern.properties as PositionedNode[]).flatMap((property) => {
      if (property.type === "RestElement") return throwawayTargetEdits(property, removedNames);
      const edits = throwawayTargetEdits(property.value as PositionedNode, removedNames);
      // A shorthand target keeps its key: `{ helper }` becomes `{ helper: target }`.
      if (!property.shorthand) return edits;
      return edits.map((edit) => ({
        ...edit,
        replacement: `${property.key.name}: ${UNUSED_LOOP_TARGET}`,
      }));
    });
  }
  return [];
}

/** Pattern parts `renderBindingPattern` drops, including their defaults and keys. */
function prunedPatternParts(
  pattern: PositionedNode,
  removedNames: ReadonlySet<string>,
): PositionedNode[] {
  const isPruned = (part: PositionedNode) =>
    renderBindingPattern((start, end) => "".padEnd(end - start), part, removedNames) === null;
  if (isPruned(pattern)) return [pattern];
  if (pattern.type === "AssignmentPattern") {
    return prunedPatternParts(pattern.left as PositionedNode, removedNames);
  }
  if (pattern.type === "RestElement") {
    return prunedPatternParts(pattern.argument as PositionedNode, removedNames);
  }
  if (pattern.type === "ArrayPattern") {
    return (pattern.elements as Array<PositionedNode | null>).flatMap((element) =>
      element ? prunedPatternParts(element, removedNames) : [],
    );
  }
  if (pattern.type === "ObjectPattern") {
    return (pattern.properties as PositionedNode[]).flatMap((property) => {
      if (property.type === "RestElement") return prunedPatternParts(property, removedNames);
      return isPruned(property.value as PositionedNode)
        ? [property]
        : prunedPatternParts(property.value as PositionedNode, removedNames);
    });
  }
  return [];
}

/** Identifiers an assignment target writes: pattern bindings and member roots. */
function assignmentTargetIdentifiers(node: PositionedNode | null | undefined): PositionedNode[] {
  if (!node) return [];
  if (node.type === "Identifier") return [node];
  if (node.type === "MemberExpression") {
    return assignmentTargetIdentifiers(node.object as PositionedNode);
  }
  if (node.type === "RestElement")
    return assignmentTargetIdentifiers(node.argument as PositionedNode);
  if (node.type === "AssignmentPattern")
    return assignmentTargetIdentifiers(node.left as PositionedNode);
  if (node.type === "ArrayPattern") {
    return node.elements.flatMap((element: PositionedNode | null) =>
      assignmentTargetIdentifiers(element),
    );
  }
  if (node.type === "ObjectPattern") {
    return node.properties.flatMap((property: PositionedNode) =>
      assignmentTargetIdentifiers(
        (property.type === "RestElement" ? property.argument : property.value) as PositionedNode,
      ),
    );
  }
  return [];
}

function isAssignmentTargetIdentifier(node: PositionedNode, left: PositionedNode): boolean {
  return assignmentTargetIdentifiers(left).some((identifier) => identifier.start === node.start);
}

export function validatePageExports(code: string): void {
  if (!hasExportAllCandidate(code)) return;
  let ast: ParsedAst;
  try {
    ast = parseProgram(code);
  } catch {
    // Code that doesn't parse can't be checked here; the bundler reports its syntax error.
    return;
  }
  if (
    (ast.body as PositionedNode[]).some((statement) => statement.type === "ExportAllDeclaration")
  ) {
    throw new Error(EXPORT_ALL_IN_PAGE_ERROR);
  }
}

type StripServerExportsResult = {
  code: string;
  map: ReturnType<MagicString["generateMap"]>;
};

/**
 * Strip server-only Pages Router data-fetching exports and their unique
 * dependency graph from browser bundles.
 *
 * Ported from Next.js:
 * - test/unit/babel-plugin-next-ssg-transform.test.ts
 * - crates/next-custom-transforms/src/transforms/strip_page_exports.rs
 */
export function stripServerExports(code: string): StripServerExportsResult | null {
  const edits = serverExportEdits(code);
  if (!edits) return null;
  const string = new MagicString(code);
  for (const edit of edits) string.overwrite(edit.start, edit.end, edit.replacement);
  // The MagicString already tracks every overwrite, so emit its sourcemap
  // instead of dropping it — removing whole statements shifts line numbers for
  // the rest of the module, which would otherwise break client-build debugging.
  return magicStringTransformResult(string);
}

/**
 * The ranges of `code` that `stripServerExports` removes. The source a rewrite
 * copies into its replacement is left out, and so is text around each copy
 * that matches the replacement's own (e.g. `import {` and `} from`).
 */
export function serverExportRewrittenRanges(
  code: string,
): Array<{ start: number; end: number }> | null {
  const edits = serverExportEdits(code);
  if (!edits) return null;
  return edits.flatMap((edit) => {
    // Pair each gap between copies with the replacement text between them;
    // copies the replacement reorders leave their gaps unpaired. Copies are
    // recorded in render order (an object pattern renders a property's value
    // before its key), so walk them in source order.
    const copies = [...edit.copies].sort((left, right) => left.start - right.start);
    const gaps: Array<{ start: number; end: number; replacement: string }> = [];
    let cursor = edit.start;
    let replacementCursor: number | null = 0;
    for (const copy of copies) {
      const position: number =
        replacementCursor === null || copy.start < cursor
          ? -1
          : edit.replacement.indexOf(code.slice(copy.start, copy.end), replacementCursor);
      gaps.push({
        start: cursor,
        end: copy.start,
        replacement:
          position === -1 || replacementCursor === null
            ? ""
            : edit.replacement.slice(replacementCursor, position),
      });
      replacementCursor = position === -1 ? null : position + copy.end - copy.start;
      cursor = Math.max(cursor, copy.end);
    }
    gaps.push({
      start: cursor,
      end: edit.end,
      replacement: replacementCursor === null ? "" : edit.replacement.slice(replacementCursor),
    });

    return gaps.flatMap(({ start, end, replacement }) => {
      let prefix = 0;
      const shortest = Math.min(end - start, replacement.length);
      while (prefix < shortest && code[start + prefix] === replacement[prefix]) prefix++;
      let suffix = 0;
      while (
        suffix < shortest - prefix &&
        code[end - 1 - suffix] === replacement[replacement.length - 1 - suffix]
      ) {
        suffix++;
      }
      return start + prefix < end - suffix ? [{ start: start + prefix, end: end - suffix }] : [];
    });
  });
}

type RenderedEdit = {
  start: number;
  end: number;
  replacement: string;
  /** Ranges of the source copied verbatim into `replacement`. */
  copies: Array<{ start: number; end: number }>;
};

// The outermost edits, in source order, with their replacements rendered.
function serverExportEdits(code: string): RenderedEdit[] | null {
  if (!hasServerExportCandidate(code) && !hasExportAllCandidate(code)) {
    return null;
  }

  let ast: ParsedAst;
  try {
    ast = parseProgram(code);
  } catch {
    return null;
  }

  const statements = ast.body as PositionedNode[];
  validatePageExports(code);

  const edits: Edit[] = [];
  const deadRanges: Array<{ start: number; end: number }> = [];
  const deadRangeKeys = new Set<string>();
  const addDeadRange = (range: PositionedNode): boolean => {
    const key = `${range.start}:${range.end}`;
    if (deadRangeKeys.has(key)) return false;
    deadRangeKeys.add(key);
    deadRanges.push(range);
    return true;
  };

  const forcedBindings = new Set<string>();
  const candidateBindings = new Set<string>();
  const bindings = new Map<string, Binding>();
  const redeclarations: Binding[] = [];
  const loopHeadDeclarations = new Set<PositionedNode>();
  const catchBoundNames = new Map<PositionedNode, ReadonlySet<string>>();
  const iterationHeadDeclarators = new Set<PositionedNode>();
  // Names a declarator's pattern drops: its dead module targets only. A
  // for-in/of head drops only data exports, so its reads all still run.
  const removedNamesFor = (declarator: PositionedNode): ReadonlySet<string> => {
    const catchBound = catchBoundNames.get(declarator);
    const iterationHead = iterationHeadDeclarators.has(declarator);
    if (!catchBound && !iterationHead) return deadBindings;
    return new Set(
      [...deadBindings].filter(
        (name) =>
          !catchBound?.has(name) &&
          (!iterationHead || forcedBindings.has(name) || candidateBindings.has(name)),
      ),
    );
  };
  const iterationHeadDeclarations = new Set<PositionedNode>();
  const declarationsOf = (name: string): Binding[] => {
    const binding = bindings.get(name);
    return [
      ...(binding ? [binding] : []),
      ...redeclarations.filter((redeclaration) => redeclaration.name === name),
    ];
  };
  // Copies of kept source in the edit being rendered.
  let copies: Array<{ start: number; end: number }> = [];
  const copy = (start: number, end: number): string => {
    if (start < end) copies.push({ start, end });
    return code.slice(start, end);
  };
  const renderEdit = (edit: Edit): string =>
    typeof edit.replacement === "function" ? edit.replacement() : edit.replacement;
  // Copies kept source with the outermost edits inside it applied. Callers
  // only pass ranges strictly inside their own edit, so this cannot recurse
  // into the edit being rendered.
  const renderRange = (start: number, end: number): string => {
    const nested = [
      ...new Map(
        edits
          .filter((edit) => edit.start >= start && edit.end <= end)
          .map((edit) => [`${edit.start}:${edit.end}`, edit]),
      ).values(),
    ].sort((left, right) => left.start - right.start || right.end - left.end);
    let rendered = "";
    let cursor = start;
    for (const edit of nested) {
      if (edit.start < cursor) continue;
      rendered += copy(cursor, edit.start) + renderEdit(edit);
      cursor = edit.end;
    }
    return rendered + copy(cursor, end);
  };
  const bindingPositions = new Set<number>();
  const references = new Map<string, number[]>();
  const memberTargetReads = new Map<string, number[]>();
  const exportSpecifierRemovals = new Map<PositionedNode, Set<PositionedNode>>();
  const variableRemovals = new Map<PositionedNode, Set<PositionedNode>>();
  const importRemovals = new Map<PositionedNode, Set<PositionedNode>>();
  const assignments: Array<{
    expression: PositionedNode;
    statement: PositionedNode | undefined;
    topLevel: boolean;
    bindingNames: string[];
    /** A `for…in/of` loop whose head writes the bindings. */
    loop?: boolean;
  }> = [];
  // How many target names each assignment was last rewritten for: a pattern
  // is rewritten again as more of its targets die in later passes.
  const rewrittenAssignments = new Map<PositionedNode, number>();

  for (const statement of statements) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type === "FunctionDeclaration" && declaration.id) {
      bindingPositions.add(declaration.id.start);
      bindings.set(declaration.id.name, {
        name: declaration.id.name,
        node: declaration,
        parent: statement,
        kind: "function",
        implementation: declaration,
        declaredNames: [declaration.id.name],
      });
    } else if (declaration?.type === "ClassDeclaration" && declaration.id) {
      bindingPositions.add(declaration.id.start);
      bindings.set(declaration.id.name, {
        name: declaration.id.name,
        node: declaration,
        parent: statement,
        kind: "class",
        implementation: declaration,
        declaredNames: [declaration.id.name],
      });
    } else if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations as PositionedNode[]) {
        const declaredNames = bindingNames(declarator.id as PositionedNode);
        for (const identifier of bindingIdentifiers(declarator.id as PositionedNode)) {
          bindingPositions.add(identifier.start);
        }
        for (const name of declaredNames) {
          bindings.set(name, {
            name,
            node: declarator,
            parent: declaration,
            kind: "variable",
            implementation: (declarator.init as PositionedNode | null) ?? declarator,
            declaredNames,
          });
        }
      }
    } else if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers as PositionedNode[]) {
        const name = getAstName(specifier.local);
        if (!name) continue;
        bindingPositions.add(specifier.local.start);
        bindings.set(name, {
          name,
          node: specifier,
          parent: statement,
          kind: "import",
          implementation: specifier,
          declaredNames: [name],
        });
      }
    }
  }

  // Identifiers that resolve to a binding below module scope: a parameter,
  // a catch binding, or a block, loop, switch or function local.
  const localIdentifiers = new Set<number>();
  walkAstScopes(ast as ESTree.Program, (node, scope) => {
    if (node.type !== "Identifier") return;
    if (findAstBindingScope(scope, node.name)?.parent) localIdentifiers.add(node.start);
  });
  const isLocal = (identifier: PositionedNode): boolean => localIdentifiers.has(identifier.start);

  walkAstWithAncestors(ast.body, (node, parent, ancestors = []) => {
    if (node.type === "VariableDeclarator" && parent?.type === "VariableDeclaration") {
      const varScope =
        parent.kind === "var"
          ? [...ancestors]
              .reverse()
              .find((ancestor) =>
                [
                  "FunctionDeclaration",
                  "FunctionExpression",
                  "ArrowFunctionExpression",
                  "StaticBlock",
                ].includes(ancestor.type),
              )
          : undefined;
      // A `var` nested in a block outside any function is hoisted to module
      // scope, so `export { getServerSideProps }` can name it.
      const owner = ancestors.at(-2);
      if (parent.kind === "var" && !varScope && owner && owner.type !== "ExportNamedDeclaration") {
        if (owner.init === parent || owner.left === parent) loopHeadDeclarations.add(parent);
        if (owner.left === parent) {
          iterationHeadDeclarations.add(parent);
          iterationHeadDeclarators.add(node);
        }
        const identifiers = bindingIdentifiers(node.id as PositionedNode);
        for (const identifier of identifiers) bindingPositions.add(identifier.start);
        // A `var` redeclaring a catch parameter writes the catch binding: that
        // target is kept, and it keeps the shared initializer live.
        const catchBound = new Set(
          identifiers
            .filter((identifier) => isLocal(identifier))
            .map((identifier) => identifier.name),
        );
        if (catchBound.size > 0) catchBoundNames.set(node, catchBound);
        const declaredNames = identifiers.map((identifier) =>
          catchBound.has(identifier.name) ? CATCH_BOUND_NAME : identifier.name,
        );
        for (const identifier of identifiers) {
          const name = identifier.name;
          if (catchBound.has(name)) continue;
          const binding: Binding = {
            name,
            node,
            parent,
            kind: "variable",
            // A kept for-in/of head keeps its defaults, which stay live.
            implementation: iterationHeadDeclarators.has(node)
              ? identifier
              : ((node.init as PositionedNode | null) ?? node),
            declaredNames,
          };
          // `var` may redeclare a name, e.g. once per branch of an if/else;
          // every declarator goes with the binding.
          if (bindings.has(name)) redeclarations.push(binding);
          else bindings.set(name, binding);
        }
      }
    }
  });

  walkAstWithAncestors(ast.body, (node, parent, ancestors = []) => {
    if (node.type === "AssignmentExpression") {
      // Assignments are collected at any depth: one inside a conditional
      // branch must go with the binding it targets, or the assignment and
      // the server-only code on its right-hand side stay in the browser graph.
      const names = assignmentTargetIdentifiers(node.left as PositionedNode)
        .filter((identifier) => !isLocal(identifier))
        .map((identifier) => identifier.name);
      if (names.length > 0) {
        const statement =
          parent?.type === "ExpressionStatement" && parent.expression === node ? parent : undefined;
        assignments.push({
          expression: node,
          statement,
          topLevel: statement !== undefined && ancestors.length === 1,
          bindingNames: names,
        });
      }
      return;
    }
    if (node.type === "ForInStatement" || node.type === "ForOfStatement") {
      // The head is written from the iterable, which is the right-hand side
      // here, so a loop writing a removed binding is removed as a whole.
      const left = node.left as PositionedNode;
      const names = (
        left.type === "VariableDeclaration"
          ? bindingIdentifiers(left.declarations[0]?.id as PositionedNode)
          : assignmentTargetIdentifiers(left)
      )
        .filter((identifier) => !isLocal(identifier))
        .map((identifier) => identifier.name);
      if (names.length > 0) {
        assignments.push({
          expression: node,
          statement: node,
          topLevel: ancestors.length === 0,
          bindingNames: names,
          loop: true,
        });
      }
      return;
    }
    if (!isReferenceIdentifier(node, parent)) return;
    if (bindingPositions.has(node.start)) return;
    if (isLocal(node)) return;
    const writer = [...ancestors]
      .reverse()
      .find(
        (ancestor) =>
          ancestor.type === "AssignmentExpression" ||
          ((ancestor.type === "ForInStatement" || ancestor.type === "ForOfStatement") &&
            node.start >= ancestor.left.start &&
            node.end <= ancestor.left.end),
      );
    if (writer && isAssignmentTargetIdentifier(node, writer.left as PositionedNode)) {
      const left = writer.left as PositionedNode;
      const isMemberRoot =
        node !== left && !bindingIdentifiers(left).some((target) => target.start === node.start);
      // A member target inside a pattern or loop head can run a setter, so it
      // reads its root unless that root is a data export being removed.
      if (
        isMemberRoot &&
        !(writer.type === "AssignmentExpression" && left.type === "MemberExpression")
      ) {
        const positions = memberTargetReads.get(node.name) ?? [];
        positions.push(node.start);
        memberTargetReads.set(node.name, positions);
      }
      return;
    }
    const positions = references.get(node.name) ?? [];
    positions.push(node.start);
    references.set(node.name, positions);
  });

  let hasServerProps = false;
  let hasStaticProps = false;
  const noteDataExport = (name: string): void => {
    if (name === "getServerSideProps") hasServerProps = true;
    else hasStaticProps = true;
    if (hasServerProps && hasStaticProps) throw new Error(SERVER_PROPS_SSG_CONFLICT);
  };

  for (const statement of statements) {
    if (statement.type !== "ExportNamedDeclaration") continue;

    if (statement.declaration?.type === "FunctionDeclaration" && statement.declaration.id) {
      const name = statement.declaration.id.name;
      if (SERVER_EXPORTS.has(name)) {
        noteDataExport(name);
        forcedBindings.add(name);
        addDeadRange(statement.declaration);
        edits.push({ start: statement.start, end: statement.end, replacement: "" });
      }
      continue;
    }

    if (statement.declaration?.type === "VariableDeclaration") {
      for (const declarator of statement.declaration.declarations as PositionedNode[]) {
        for (const name of bindingNames(declarator.id as PositionedNode)) {
          if (!SERVER_EXPORTS.has(name)) continue;
          noteDataExport(name);
          forcedBindings.add(name);
          if (declarator.init) addDeadRange(declarator.init as PositionedNode);
          const removals = variableRemovals.get(statement.declaration) ?? new Set<PositionedNode>();
          removals.add(declarator);
          variableRemovals.set(statement.declaration, removals);
        }
      }
      continue;
    }

    const removed = new Set<PositionedNode>();
    for (const specifier of statement.specifiers as PositionedNode[]) {
      const exportedName = getAstName(specifier.exported);
      if (exportedName && SERVER_EXPORTS.has(exportedName)) {
        noteDataExport(exportedName);
        removed.add(specifier);
        if (!statement.source) {
          const localName = getAstName(specifier.local);
          if (localName) candidateBindings.add(localName);
        }
      } else if (!statement.source) {
        const localName = getAstName(specifier.local);
        if (localName) {
          const positions = references.get(localName) ?? [];
          positions.push(specifier.local.start);
          references.set(localName, positions);
        }
      }
    }
    if (removed.size > 0) exportSpecifierRemovals.set(statement, removed);
  }

  const deadBindings = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;

    for (const { expression, statement, topLevel, bindingNames: names, loop } of assignments) {
      const removableNames = new Set(
        names.filter((name) => forcedBindings.has(name) || deadBindings.has(name)),
      );
      if (removableNames.size === 0) continue;
      if ((rewrittenAssignments.get(expression) ?? 0) >= removableNames.size) continue;
      rewrittenAssignments.set(expression, removableNames.size);
      if (loop) {
        const head = expression.left as PositionedNode;
        const pattern =
          head.type === "VariableDeclaration" ? (head.declarations[0].id as PositionedNode) : head;
        if (
          ![...removableNames].some(
            (name) => forcedBindings.has(name) || candidateBindings.has(name),
          )
        ) {
          // Only dead helpers are written, so the loop still runs for its
          // iterable and body. The head keeps its pattern, and with it every
          // property read and default; only the dead targets are redirected.
          // A `var` head keeps its declaration, which reads nothing.
          if (head.type !== "VariableDeclaration") {
            edits.push(...throwawayTargetEdits(head, removableNames));
          }
          continue;
        }
        // A `var` head keeps its dead helpers, as `removedNamesFor` does.
        const prunedNames =
          head.type === "VariableDeclaration"
            ? new Set(
                [...removableNames].filter(
                  (name) => forcedBindings.has(name) || candidateBindings.has(name),
                ),
              )
            : removableNames;
        if (renderBindingPattern((start, end) => code.slice(start, end), pattern, prunedNames)) {
          // Other head targets stay live, so only the removed ones are pruned;
          // a `var` head is re-rendered with its declaration.
          for (const part of prunedPatternParts(pattern, prunedNames)) {
            if (addDeadRange(part)) changed = true;
          }
          if (head.type !== "VariableDeclaration") {
            edits.push({
              start: head.start,
              end: head.end,
              replacement: () => renderBindingPattern(renderRange, head, removableNames)!,
            });
          }
          continue;
        }
        // The iterable is the data export's value, the server-only code being
        // removed, so the loop goes like an assignment statement would.
        edits.push({
          start: expression.start,
          end: expression.end,
          replacement: topLevel ? "" : ";",
        });
        if (addDeadRange(expression)) changed = true;
        continue;
      }
      const left = expression.left as PositionedNode;
      const renderedLeft =
        left.type === "ArrayPattern" || left.type === "ObjectPattern"
          ? renderBindingPattern((start, end) => code.slice(start, end), left, removableNames)
          : null;
      const right = expression.right as PositionedNode;
      const renderRight = () => renderRange(right.start, right.end);
      const target = statement ?? expression;
      if (renderedLeft) {
        for (const part of prunedPatternParts(left, removableNames)) {
          if (addDeadRange(part)) changed = true;
        }
        edits.push({
          start: target.start,
          end: target.end,
          replacement: () => {
            const pattern = renderBindingPattern(renderRange, left, removableNames);
            const assignment = `${pattern} ${expression.operator} ${renderRight()}`;
            if (!statement) return `(${assignment})`;
            return left.type === "ObjectPattern" ? `(${assignment});` : `${assignment};`;
          },
        });
        continue;
      }
      // In expression position a dead helper's assignment still yields its
      // right-hand side, as in Turbopack. A data export's right-hand side is
      // the server-only code being removed, so that assignment becomes `void 0`.
      if (
        !statement &&
        ![...removableNames].some((name) => forcedBindings.has(name) || candidateBindings.has(name))
      ) {
        edits.push({
          start: target.start,
          end: target.end,
          replacement: () => `(${renderRight()})`,
        });
        continue;
      }
      // A nested statement may be the only body of an `if` or loop, so it
      // becomes an empty statement rather than disappearing.
      edits.push({
        start: target.start,
        end: target.end,
        replacement: statement ? (topLevel ? "" : ";") : "void 0",
      });
      if (addDeadRange(target)) changed = true;
    }

    const removableBindings = new Set<string>();
    for (const [name] of bindings) {
      if (
        forcedBindings.has(name) ||
        candidateBindings.has(name) ||
        (references.get(name) ?? []).some((position) => isInsideRanges(position, deadRanges))
      ) {
        removableBindings.add(name);
      }
    }
    // A destructuring initializer is shared by every target it declares. The
    // closure follows it from any removable target to find co-target
    // dependencies, but it only counts as removed code once every target is.
    const removableImplementations = (
      names: ReadonlySet<string>,
      { shared }: { shared: boolean },
    ): PositionedNode[] =>
      [...names].flatMap((name) =>
        declarationsOf(name)
          .filter(
            (binding) => shared || binding.declaredNames.every((declared) => names.has(declared)),
          )
          .map((binding) => binding.implementation),
      );
    let closureChanged = true;
    while (closureChanged) {
      closureChanged = false;
      const implementations = removableImplementations(removableBindings, { shared: true });
      for (const [name] of bindings) {
        if (removableBindings.has(name)) continue;
        if (
          (references.get(name) ?? []).some((position) => isInsideRanges(position, implementations))
        ) {
          removableBindings.add(name);
          closureChanged = true;
        }
      }
    }
    let pruneChanged = true;
    while (pruneChanged) {
      pruneChanged = false;
      const implementations = removableImplementations(removableBindings, { shared: false });
      for (const name of removableBindings) {
        if (forcedBindings.has(name)) continue;
        const isLive = (position: number) =>
          !isInsideRanges(position, deadRanges) && !isInsideRanges(position, implementations);
        const hasLiveReference =
          (references.get(name) ?? []).some(isLive) ||
          (!candidateBindings.has(name) && (memberTargetReads.get(name) ?? []).some(isLive));
        if (hasLiveReference) {
          removableBindings.delete(name);
          pruneChanged = true;
        }
      }
    }
    for (const name of removableBindings) {
      if (deadBindings.has(name)) continue;
      const binding = bindings.get(name);
      if (!binding) continue;
      deadBindings.add(name);
      changed = true;
      if (binding.kind === "function" || binding.kind === "class") {
        addDeadRange(binding.implementation);
      }
    }

    for (const binding of new Set([...bindings.values(), ...redeclarations])) {
      if (binding.kind !== "variable") continue;
      const removedNames = removedNamesFor(binding.node);
      if (!binding.declaredNames.every((name) => removedNames.has(name))) {
        // Defaults and computed keys of pruned pattern parts go with them.
        for (const part of prunedPatternParts(binding.node.id as PositionedNode, removedNames)) {
          if (addDeadRange(part)) changed = true;
        }
        continue;
      }
      if (addDeadRange(binding.implementation)) changed = true;
    }
  }

  for (const binding of [...deadBindings].flatMap(declarationsOf)) {
    const name = binding.name;
    if (forcedBindings.has(name)) {
      if (
        (binding.kind === "function" || binding.kind === "class") &&
        binding.parent.type !== "ExportNamedDeclaration"
      ) {
        edits.push({
          start: binding.node.start,
          end: binding.node.end,
          replacement: binding.kind === "function" ? `function ${name}() {}` : `class ${name} {}`,
        });
      } else if (binding.kind === "variable" && binding.parent.type !== "ExportNamedDeclaration") {
        const removals = variableRemovals.get(binding.parent) ?? new Set<PositionedNode>();
        removals.add(binding.node);
        variableRemovals.set(binding.parent, removals);
      } else if (binding.kind === "import") {
        const removals = importRemovals.get(binding.parent) ?? new Set<PositionedNode>();
        removals.add(binding.node);
        importRemovals.set(binding.parent, removals);
      }
      continue;
    }

    if (binding.kind === "import") {
      const removals = importRemovals.get(binding.parent) ?? new Set<PositionedNode>();
      removals.add(binding.node);
      importRemovals.set(binding.parent, removals);
    } else if (binding.kind === "variable") {
      const removals = variableRemovals.get(binding.parent) ?? new Set<PositionedNode>();
      removals.add(binding.node);
      variableRemovals.set(binding.parent, removals);
    } else {
      edits.push({ start: binding.parent.start, end: binding.parent.end, replacement: "" });
    }
  }

  for (const [statement, removed] of exportSpecifierRemovals) {
    edits.push({
      start: statement.start,
      end: statement.end,
      replacement: () => renderExportDeclaration(copy, statement, removed),
    });
  }
  for (const [declaration, removed] of variableRemovals) {
    const exportStatement = statements.find(
      (statement) =>
        statement.type === "ExportNamedDeclaration" && statement.declaration === declaration,
    );
    edits.push({
      start: exportStatement?.start ?? declaration.start,
      end: declaration.end,
      replacement: () => {
        const rendered = (declaration.declarations as PositionedNode[]).flatMap((declarator) => {
          if (!removed.has(declarator)) return [renderRange(declarator.start, declarator.end)];
          const pattern = renderBindingPattern(
            renderRange,
            declarator.id as PositionedNode,
            removedNamesFor(declarator),
          );
          if (!pattern) return [];
          return [
            `${pattern}${declarator.init ? ` = ${renderRange(declarator.init.start, declarator.init.end)}` : ""}`,
          ];
        });
        if (rendered.length > 0) {
          const terminator = loopHeadDeclarations.has(declaration) ? "" : ";";
          return `${exportStatement ? "export " : ""}${declaration.kind} ${rendered.join(", ")}${terminator}`;
        }
        if (iterationHeadDeclarations.has(declaration)) return UNUSED_LOOP_TARGET;
        return exportStatement ||
          statements.includes(declaration) ||
          loopHeadDeclarations.has(declaration)
          ? ""
          : ";";
      },
    });
  }
  for (const [statement, removed] of importRemovals) {
    edits.push({
      start: statement.start,
      end: statement.end,
      replacement: () => renderImportDeclaration(copy, statement, removed),
    });
  }

  if (edits.length === 0) return null;

  const uniqueEdits = [
    ...new Map(edits.map((edit) => [`${edit.start}:${edit.end}`, edit])).values(),
  ].sort((left, right) => left.start - right.start || right.end - left.end);
  // Nested assignments can sit inside a range that is already being removed or
  // re-rendered; the outermost edit wins and renders any nested edits itself.
  const outermost: RenderedEdit[] = [];
  let lastEnd = Number.NEGATIVE_INFINITY;
  for (const edit of uniqueEdits) {
    if (edit.start < lastEnd) continue;
    copies = [];
    const replacement = renderEdit(edit);
    outermost.push({ start: edit.start, end: edit.end, replacement, copies });
    lastEnd = edit.end;
  }
  return outermost;
}
