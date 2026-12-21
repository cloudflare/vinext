/**
 * Build-time prerender failure lines, worded as `next build` prints them.
 * Users and Next.js's own tests search build logs for these exact lines.
 */

import { removeTrailingSlash } from "../utils/base-path.js";

// Export diagnostics can include both a page template and a concrete path.
// Leave room for nested routes while bounding the escaped text in each label.
const MAX_LOGGED_EXPORT_PATH_LENGTH = 1024;

/**
 * Escape control characters in a path and bound its length before it is
 * logged.
 *
 * Ported from Next.js: packages/next/src/export/utils.ts (formatLoggedExportPath)
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/export/utils.ts
 */
function formatLoggedExportPath(path: string): string {
  // Bound the input before escaping control characters and limit the output
  // too, since an escape sequence can take up several characters.
  const prefix = path.slice(0, MAX_LOGGED_EXPORT_PATH_LENGTH + 1);
  // oxlint-disable-next-line no-control-regex -- control characters are what it escapes
  const escaped = prefix.replace(/[\u0000-\u001f\u007f-\u009f]/g, (char) => {
    switch (char) {
      case "\n":
        return "\\n";
      case "\r":
        return "\\r";
      case "\t":
        return "\\t";
      default:
        return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
    }
  });
  return escaped.length > MAX_LOGGED_EXPORT_PATH_LENGTH
    ? escaped.slice(0, MAX_LOGGED_EXPORT_PATH_LENGTH - 1) + "…"
    : escaped;
}

/**
 * Log a page whose prerender failed: Next.js's prerender-error line for the
 * concrete path, then the error itself.
 *
 * `requestPath` is the pathname the prerender requested. With `trailingSlash`
 * that ends in a slash, which Next.js adds only to the request URL: it logs
 * the export path (`/page`, not `/page/`).
 *
 * Ported from Next.js: packages/next/src/export/worker.ts (exportPage)
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/export/worker.ts
 */
export function logPrerenderPageError(requestPath: string, error: unknown): void {
  console.error(
    `Error occurred prerendering page "${formatLoggedExportPath(removeTrailingSlash(requestPath))}". Read more: https://nextjs.org/docs/messages/prerender-error`,
  );
  console.error(error);
}

/**
 * Log a page whose generateStaticParams / getStaticPaths failed: the error,
 * then Next.js's page-data line for the page (`/blog/[slug]`).
 *
 * Ported from Next.js: packages/next/src/build/utils.ts (isPageStatic)
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/build/utils.ts
 */
export function logCollectPageDataError(page: string, error: unknown): void {
  console.error(error);
  console.error(`Failed to collect page data for ${page}`);
}

/**
 * The 500 body a prerender discovery endpoint sends when a user's
 * generateStaticParams / getStaticPaths throws: the error as text, its stack,
 * which the build prints as `next build` does, and, when the endpoint knows
 * it, the page whose data failed (`/blog/[slug]`).
 */
export type PrerenderEndpointErrorBody = {
  error: string;
  stack?: string;
  page?: string;
};

export function prerenderEndpointErrorBody(
  error: unknown,
  page?: string,
): PrerenderEndpointErrorBody {
  return {
    error: String(error),
    ...readStack(error),
    ...(page ? { page } : {}),
  };
}

/**
 * The thrown value's stack, when it has one. A user's `stack` getter can
 * throw; the endpoint still answers with the error's text then.
 */
function readStack(error: unknown): { stack?: string } {
  if (typeof error !== "object" || error === null) return {};
  let stack: unknown;
  try {
    stack = Reflect.get(error, "stack");
  } catch {
    return {};
  }
  return typeof stack === "string" && stack.length > 0 ? { stack } : {};
}

/**
 * A route's generator threw while the prerender listed metadata routes.
 * `page` is the page Next.js names in `Failed to collect page data for
 * <page>` (`/icon/[slug]`); `error` is what the generator threw. It keeps that
 * error's message, so callers that read only the message see the same failure.
 */
export class PrerenderPageDataError extends Error {
  readonly page: string;
  readonly error: unknown;

  constructor(page: string, error: unknown) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
    this.name = "PrerenderPageDataError";
    this.page = page;
    this.error = error;
  }
}
