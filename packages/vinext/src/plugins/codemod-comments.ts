/**
 * Fail on unresolved `@next/codemod` comments, like Next.js.
 *
 * `@next/codemod` leaves a `@next-codemod-error` comment where it couldn't
 * finish a migration. Next's SWC `lint_codemod_comments` transform reports
 * every such comment as an error in first-party code (not `node_modules`),
 * in both webpack and Turbopack, so `next build` fails and `next dev` shows
 * the error until the comment is removed or replaced with
 * `@next-codemod-ignore`.
 */
import { parseSync } from "vite";
import path from "pathslash";
import { stripViteModuleQuery } from "../utils/path.js";

const COMMENT_ERROR_PREFIX = "@next-codemod-error";
const COMMENT_BYPASS_PREFIX = "@next-codemod-ignore";

/** Native `code` filter: only modules that mention the marker are parsed. */
export const CODEMOD_ERROR_COMMENT_RE = /@next-codemod-error/;
/** Native `id` filters: first-party JavaScript and TypeScript modules. */
export const CODEMOD_COMMENT_MODULE_ID_RE = /\.[cm]?[jt]sx?(?:$|\?)/;
export const CODEMOD_COMMENT_EXCLUDED_ID_RE = /\/node_modules\/|^\0/;

function parserLang(id: string): "js" | "jsx" | "ts" | "tsx" {
  const extension = path.extname(id);
  if (extension === ".tsx") return "tsx";
  if (extension === ".ts" || extension === ".mts" || extension === ".cts") return "ts";
  if (extension === ".jsx") return "jsx";
  return "js";
}

export type CodemodCommentError = { message: string; start: number };

/** Next's message for one comment (lint_codemod_comments.rs). */
function codemodCommentMessage(text: string): string {
  const action = text.trim().replaceAll(COMMENT_ERROR_PREFIX, "").trim();
  return (
    `You have an unresolved @next/codemod comment "${action}" that needs review.\n` +
    `After review, either remove the comment if you made the necessary changes or replace "${COMMENT_ERROR_PREFIX}" with "${COMMENT_BYPASS_PREFIX}" to bypass the build error if no action at this line can be taken.\n`
  );
}

/**
 * The first `@next-codemod-error` comment in a module, or null. Text in
 * strings or JSX doesn't count, and a module that doesn't parse is left for
 * the rest of the pipeline to report.
 */
export function findCodemodCommentError(code: string, id: string): CodemodCommentError | null {
  const filePath = stripViteModuleQuery(id);
  const parsed = parseSync(filePath, code, { lang: parserLang(filePath) });
  if (parsed.errors.length > 0) return null;
  for (const comment of parsed.comments) {
    if (comment.value.includes(COMMENT_ERROR_PREFIX)) {
      return { message: codemodCommentMessage(comment.value), start: comment.start };
    }
  }
  return null;
}
