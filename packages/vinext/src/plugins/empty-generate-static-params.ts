/**
 * Anchors the empty `generateStaticParams` error at the user's code.
 *
 * Under Cache Components an empty `generateStaticParams` result is an error
 * (Next.js build/static-paths/app.ts:795,812). The throw happens in framework
 * code, which has no user frame to point at, so Next.js's compiler appends a
 * factory to every app page, layout or default that exports
 * `generateStaticParams`, and the framework throws the factory's error
 * instead. The factory's `new Error(...)` is mapped to the most specific of:
 * the `return []` literal when it is the function's only return, the
 * declaration, or the export statement. Its stack, once source-mapped, points
 * there, and the build prints a code frame for it.
 *
 * Ported from Next.js: crates/next-custom-transforms/src/transforms/empty_gsp.rs
 * (fixtures in crates/next-custom-transforms/tests/fixture/empty-gsp) and
 * packages/next/src/build/segment-config/app/app-segments.ts:102-109.
 */
import MagicString, { SourceMap, type SourceMapSegment } from "magic-string";
import type { ESTree } from "vite";
import { parseProgram, scriptParserLanguage, walkAst } from "./ast-utils.js";
import {
  EMPTY_GENERATE_STATIC_PARAMS_ERROR_EXPORT,
  EMPTY_GENERATE_STATIC_PARAMS_MESSAGE,
} from "../shims/internal/empty-generate-static-params-error.js";

/** Cheap gate for the transform hook. */
export const GENERATE_STATIC_PARAMS_CANDIDATE_RE = /\bgenerateStaticParams\b/;

const GENERATE_STATIC_PARAMS = "generateStaticParams";

type FunctionNode =
  | ESTree.Function
  | ESTree.ArrowFunctionExpression
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression;

function isFunctionNode(node: ESTree.Node): node is FunctionNode {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  );
}

/**
 * The `[]` of a body whose only return is `return []`. A nested function's
 * returns aren't the body's own. With other returns, the empty result could
 * have come from any of them, so there is no literal anchor (empty_gsp.rs
 * `find_error_anchor_in_body`).
 */
function findAnchorInBody(body: ESTree.Node): number | null {
  let count = 0;
  let emptyArrayStart: number | null = null;
  walkAst(body, (node) => {
    if (node !== body && isFunctionNode(node)) return false;
    if (node.type === "ReturnStatement") {
      count++;
      if (node.argument?.type === "ArrayExpression" && node.argument.elements.length === 0) {
        emptyArrayStart = node.argument.start;
      }
    }
  });
  return count === 1 ? emptyArrayStart : null;
}

function findAnchorInInitializer(initializer: ESTree.Node): number | null {
  if (initializer.type === "ArrowFunctionExpression") {
    if (initializer.body.type === "BlockStatement") return findAnchorInBody(initializer.body);
    return initializer.body.type === "ArrayExpression" && initializer.body.elements.length === 0
      ? initializer.body.start
      : null;
  }
  if (initializer.type === "FunctionExpression" && initializer.body) {
    return findAnchorInBody(initializer.body);
  }
  return null;
}

/** The anchor for a declaration of `name`: the empty literal, else the declaration. */
function findAnchorInDeclaration(declaration: ESTree.Node, name: string): number | null {
  if (declaration.type === "FunctionDeclaration" && declaration.id?.name === name) {
    return (declaration.body && findAnchorInBody(declaration.body)) ?? declaration.start;
  }
  if (declaration.type === "VariableDeclaration") {
    for (const declarator of declaration.declarations) {
      if (declarator.id.type === "Identifier" && declarator.id.name === name && declarator.init) {
        return findAnchorInInitializer(declarator.init) ?? declarator.init.start;
      }
    }
  }
  return null;
}

function findAnchorForLocalName(program: ESTree.Program, name: string): number | null {
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (!declaration) continue;
    const anchor = findAnchorInDeclaration(declaration, name);
    if (anchor !== null) return anchor;
  }
  return null;
}

/**
 * The offset the empty result error is anchored at, or null when the module
 * doesn't export `generateStaticParams` by a statically visible name
 * (empty_gsp.rs `find_error_anchor`).
 */
export function findEmptyGenerateStaticParamsAnchor(program: ESTree.Program): number | null {
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    if (statement.declaration) {
      const anchor = findAnchorInDeclaration(statement.declaration, GENERATE_STATIC_PARAMS);
      if (anchor !== null) return anchor;
      continue;
    }
    for (const specifier of statement.specifiers) {
      if (
        specifier.exported.type !== "Identifier" ||
        specifier.exported.name !== GENERATE_STATIC_PARAMS ||
        specifier.local.type !== "Identifier"
      ) {
        continue;
      }
      // A re-export declares the name in another module, so the export
      // statement is the anchor.
      if (statement.source) return specifier.start;
      return findAnchorForLocalName(program, specifier.local.name) ?? specifier.start;
    }
  }
  return null;
}

function lineAndColumnAt(code: string, offset: number): { line: number; column: number } {
  let line = 0;
  let lineStart = 0;
  for (let index = code.indexOf("\n"); index !== -1 && index < offset; ) {
    line++;
    lineStart = index + 1;
    index = code.indexOf("\n", lineStart);
  }
  return { line, column: offset - lineStart };
}

const FACTORY_DECLARATION = `export const ${EMPTY_GENERATE_STATIC_PARAMS_ERROR_EXPORT} = function generateStaticParams() {`;
const FACTORY_RETURN = `  return new Error(${JSON.stringify(EMPTY_GENERATE_STATIC_PARAMS_MESSAGE)});`;

/**
 * Appends the factory to a module that exports `generateStaticParams`, with a
 * source map that maps the factory's function and its `new Error(...)` to the
 * anchor. V8 reports a construct call at its `new`, so the error's first frame
 * maps to the anchor. Returns null when the module needs no factory.
 */
export function injectEmptyGenerateStaticParamsErrorFactory(
  code: string,
  id: string,
): { code: string; map: SourceMap } | null {
  if (!GENERATE_STATIC_PARAMS_CANDIDATE_RE.test(code)) return null;
  const lang = scriptParserLanguage(id);
  if (lang === null) return null;
  let program: ESTree.Program;
  try {
    program = parseProgram(code, { lang });
  } catch {
    // Left to the compiler, which reports the syntax error itself.
    return null;
  }
  const anchorOffset = findEmptyGenerateStaticParamsAnchor(program);
  if (anchorOffset === null) return null;

  const magicString = new MagicString(code);
  magicString.append(`\n${FACTORY_DECLARATION}\n${FACTORY_RETURN}\n};\n`);
  const decoded = magicString.generateDecodedMap({ hires: true, includeContent: true, source: id });

  const anchor = lineAndColumnAt(code, anchorOffset);
  const declarationLine = (code.match(/\n/g)?.length ?? 0) + 1;
  const toAnchor = (column: number): SourceMapSegment => [column, 0, anchor.line, anchor.column];
  const mappings = decoded.mappings;
  while (mappings.length <= declarationLine + 1) mappings.push([]);
  mappings[declarationLine] = [toAnchor(FACTORY_DECLARATION.indexOf("function"))];
  mappings[declarationLine + 1] = [toAnchor(FACTORY_RETURN.indexOf("new"))];

  return { code: magicString.toString(), map: new SourceMap(decoded) };
}
