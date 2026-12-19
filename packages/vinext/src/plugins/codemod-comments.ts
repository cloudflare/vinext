/**
 * Fail on unresolved `@next/codemod` comments, like Next.js.
 *
 * `@next/codemod` leaves a `@next-codemod-error` comment where it couldn't
 * finish a migration. Next's SWC `lint_codemod_comments` transform reports
 * such a comment as an error in first-party code (and `transpilePackages`),
 * in both webpack and Turbopack, so `next build` fails and `next dev` shows
 * the error until the comment is removed or replaced with
 * `@next-codemod-ignore`.
 */
import { parseSync, type ESTree } from "vite";
import { stripViteModuleQuery } from "../utils/path.js";
import { SCRIPT_MODULE_ID_RE, scriptParserLanguage, walkAst } from "./ast-utils.js";

const COMMENT_ERROR_PREFIX = "@next-codemod-error";
const COMMENT_BYPASS_PREFIX = "@next-codemod-ignore";

/** Native `code` filter: only modules that mention the marker are parsed. */
export const CODEMOD_ERROR_COMMENT_RE = /@next-codemod-error/;
/**
 * Native `id` filters: JavaScript and TypeScript modules that aren't virtual.
 * The handler skips `node_modules` packages not listed in `transpilePackages`.
 */
export const CODEMOD_COMMENT_MODULE_ID_RE = SCRIPT_MODULE_ID_RE;
export const CODEMOD_COMMENT_EXCLUDED_ID_RE = /^\0/;

export type CodemodCommentError = { message: string; start: number };

/** Next's message for one comment (lint_codemod_comments.rs). */
function codemodCommentMessage(text: string): string {
  const action = text.trim().replaceAll(COMMENT_ERROR_PREFIX, "").trim();
  return (
    `You have an unresolved @next/codemod comment "${action}" that needs review.\n` +
    `After review, either remove the comment if you made the necessary changes or replace "${COMMENT_ERROR_PREFIX}" with "${COMMENT_BYPASS_PREFIX}" to bypass the build error if no action at this line can be taken.\n`
  );
}

type ParsedComment = { type: "Line" | "Block"; value: string; start: number; end: number };

const LINE_BREAK_RE = /[\n\r\u2028\u2029]/;
const WHITESPACE_RE = /\s/;
const WORD_CHAR_RE = /[\w$\u0080-\uffff]/;
// SWC keyword tokens that can't carry a trailing block comment. `this`,
// `null`, `true` and `false` end an expression, so they can.
const NO_TRAILING_BLOCK_COMMENT_WORDS = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "export",
  "extends",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "let",
  "new",
  "return",
  "super",
  "switch",
  "throw",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

/**
 * Whether SWC's lexer keeps a same-line comment after the token ending at
 * `end` as that token's trailing comment, rather than as a leading comment
 * of the next token. A block comment trails `;`, `{`, strings, numbers and
 * identifiers, and a closing token that ends an expression. A line comment
 * trails anything but a binary operator or a JSX tag's `>`. (Checked against
 * next@16's SWC binding.) `endsNode` says whether an AST node ends at `end`.
 */
function canHaveTrailingComment(
  code: string,
  end: number,
  isBlock: boolean,
  endsNode: boolean,
): boolean {
  const last = code[end - 1];
  if (!isBlock) return !endsWithBinaryOperator(code, end, endsNode);
  if (";{\"'".includes(last)) return true;
  if (WORD_CHAR_RE.test(last)) {
    let start = end - 1;
    while (start > 0 && WORD_CHAR_RE.test(code[start - 1])) start--;
    const word = code.slice(start, end);
    return /^\d/.test(word) || !NO_TRAILING_BLOCK_COMMENT_WORDS.has(word);
  }
  return endsNode;
}

function endsWithBinaryOperator(code: string, end: number, endsNode: boolean): boolean {
  const last = code[end - 1];
  const before = code[end - 2];
  switch (last) {
    case "=":
      // `==`, `!=`, `===`, `!==`, `<=` and `>=`, but not assignments.
      if (before === "=" || before === "!") return true;
      return (before === "<" || before === ">") && code[end - 3] !== before;
    case "+":
    case "-":
      return before !== last;
    case "?":
      return before === "?";
    case "/":
      // A regular expression's closing `/` ends a node; division doesn't.
      return !endsNode;
    case ">":
      // Every `>` but `=>` (comparisons, shifts and JSX tag ends).
      return before !== "=";
    case "*":
    case "%":
    case "|":
    case "&":
    case "^":
    case "<":
      return true;
    default:
      return false;
  }
}

/** The end of the token before `position`, skipping whitespace and comments. */
function previousTokenEnd(code: string, comments: ParsedComment[], index: number): number | null {
  let position = comments[index].start;
  let commentIndex = index - 1;
  for (;;) {
    while (position > 0 && WHITESPACE_RE.test(code[position - 1])) position--;
    if (commentIndex >= 0 && comments[commentIndex].end === position) {
      position = comments[commentIndex].start;
      commentIndex--;
      continue;
    }
    return position > 0 ? position : null;
  }
}

/** The start of the token after the comment, skipping whitespace and comments. */
function nextTokenStart(code: string, comments: ParsedComment[], index: number): number | null {
  let position = comments[index].end;
  let commentIndex = index + 1;
  for (;;) {
    while (position < code.length && WHITESPACE_RE.test(code[position])) position++;
    if (commentIndex < comments.length && comments[commentIndex].start === position) {
      position = comments[commentIndex].end;
      commentIndex++;
      continue;
    }
    return position < code.length ? position : null;
  }
}

// Next lints after TypeScript is stripped, so type syntax holds no comments.
// These wrap a runtime expression, which is still walked.
const TS_EXPRESSION_WRAPPERS = new Set([
  "TSAsExpression",
  "TSInstantiationExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
]);

/**
 * TypeScript statements that compile to runtime code. SWC lints their own
 * span but rebuilds what's inside, so their contents aren't walked.
 */
function isRuntimeTypeScriptStatement(node: ESTree.Node): boolean {
  if (node.type === "TSEnumDeclaration") return !node.declare && !node.const;
  if (node.type === "TSModuleDeclaration") return !node.declare && isInstantiatedNamespace(node);
  if (node.type === "TSImportEqualsDeclaration") return node.importKind !== "type";
  return node.type === "TSExportAssignment";
}

/** Whether a namespace holds values, so TypeScript emits it (not just types). */
function isInstantiatedNamespace(
  node: ESTree.TSModuleDeclaration | ESTree.TSGlobalDeclaration,
): boolean {
  return (node.body?.body ?? []).some((statement) => !isTypeOnlyStatement(statement));
}

function isTypeOnlyStatement(node: ESTree.Node): boolean {
  if ("declare" in node && node.declare) return true;
  if (node.type === "TSModuleDeclaration") return !isInstantiatedNamespace(node);
  if (node.type === "ExportNamedDeclaration") {
    return (
      node.exportKind === "type" ||
      (node.declaration !== null && isTypeOnlyStatement(node.declaration))
    );
  }
  return (
    node.type === "TSInterfaceDeclaration" ||
    node.type === "TSTypeAliasDeclaration" ||
    node.type === "TSDeclareFunction"
  );
}

/**
 * Statements SWC strips or rebuilds without their span: type-only exports
 * and imports, `declare` forms, and an exported namespace.
 */
function isErasedStatement(node: ESTree.Node): boolean {
  if (node.type === "ImportDeclaration") return node.importKind === "type";
  if (node.type === "ExportNamedDeclaration" && node.declaration?.type === "TSModuleDeclaration") {
    return true;
  }
  return isTypeOnlyStatement(node);
}

/**
 * Next's lint visits every AST node's span and checks the comments SWC
 * attached to its start (leading) and end (trailing), so a comment attached
 * to a token where no node starts or ends, like one alone in a JSX
 * expression container or an empty block, isn't reported.
 */
function isAttachedToNode(
  code: string,
  comments: ParsedComment[],
  index: number,
  starts: ReadonlySet<number>,
  ends: ReadonlySet<number>,
): boolean {
  const comment = comments[index];
  const previousEnd = previousTokenEnd(code, comments, index);
  const nextStart = nextTokenStart(code, comments, index);
  // A module with no tokens: SWC attaches its comments to the module's span.
  if (previousEnd === null && nextStart === null) return true;
  const isTrailing =
    previousEnd !== null &&
    (nextStart === null ||
      (!LINE_BREAK_RE.test(code.slice(previousEnd, comment.start)) &&
        canHaveTrailingComment(
          code,
          previousEnd,
          comment.type === "Block",
          ends.has(previousEnd),
        )));
  if (isTrailing) return ends.has(previousEnd);
  return nextStart !== null && starts.has(nextStart);
}

// OXC's span for a typed binding (`a: string`, `{ a }: Props`) covers the
// type annotation. SWC's binding span ends before the stripped type; a
// function parameter's span still covers it, but a declared or caught
// binding's doesn't.
const TYPED_BINDING_TYPES = new Set(["ArrayPattern", "Identifier", "ObjectPattern", "RestElement"]);

function untypedBindingEnd(code: string, node: ESTree.Node): number | null {
  if (!TYPED_BINDING_TYPES.has(node.type) || !("typeAnnotation" in node)) return null;
  const annotation = node.typeAnnotation as ESTree.Node | null | undefined;
  if (!annotation) return null;
  if (node.type === "Identifier" && code.startsWith(node.name, node.start)) {
    return node.start + node.name.length;
  }
  let end = annotation.start;
  while (end > node.start && (WHITESPACE_RE.test(code[end - 1]) || code[end - 1] === "?")) end--;
  return end;
}

/**
 * The first `@next-codemod-error` comment in a module that Next's lint
 * reports, or null. Text in strings or JSX doesn't count, and a module that
 * doesn't parse is left for the rest of the pipeline to report.
 */
export function findCodemodCommentError(code: string, id: string): CodemodCommentError | null {
  const filePath = stripViteModuleQuery(id);
  // Like Next's SWC, `.js` files may contain JSX.
  const lang = scriptParserLanguage(filePath) ?? "jsx";
  const parsed = parseSync(filePath, code, { lang, preserveParens: true });
  if (parsed.errors.length > 0) return null;
  const comments = parsed.comments as ParsedComment[];
  if (!comments.some((comment) => comment.value.includes(COMMENT_ERROR_PREFIX))) return null;

  const starts = new Set<number>();
  const ends = new Set<number>();
  const declaredIds = new Set<ESTree.Node>();
  // SWC's module span runs from the first token to the last, even when the
  // statement there is stripped type syntax.
  const body = parsed.program.body;
  if (body.length > 0) {
    starts.add(body[0].start);
    ends.add(body[body.length - 1].end);
  }
  walkAst(parsed.program as ESTree.Node, (node) => {
    if (node.type === "Program") return;
    if (isRuntimeTypeScriptStatement(node)) {
      starts.add(node.start);
      ends.add(node.end);
      return false;
    }
    if (isErasedStatement(node)) return false;
    if (node.type.startsWith("TS")) return TS_EXPRESSION_WRAPPERS.has(node.type);
    if (node.type === "VariableDeclarator") declaredIds.add(node.id);
    if (node.type === "CatchClause" && node.param) declaredIds.add(node.param);
    // SWC gives an empty JSX expression an empty span at its closing brace.
    starts.add(node.type === "JSXEmptyExpression" ? node.end : node.start);
    const untypedEnd = untypedBindingEnd(code, node);
    if (untypedEnd !== null) ends.add(untypedEnd);
    if (untypedEnd === null || !declaredIds.has(node)) ends.add(node.end);
  });

  for (const [index, comment] of comments.entries()) {
    if (!comment.value.includes(COMMENT_ERROR_PREFIX)) continue;
    if (isAttachedToNode(code, comments, index, starts, ends)) {
      return { message: codemodCommentMessage(comment.value), start: comment.start };
    }
  }
  return null;
}
