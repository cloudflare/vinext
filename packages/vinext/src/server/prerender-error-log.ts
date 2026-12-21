/**
 * Build-time prerender failure lines, worded as `next build` prints them.
 * Users and Next.js's own tests search build logs for these exact lines.
 */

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
export function formatLoggedExportPath(path: string): string {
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
 * Ported from Next.js: packages/next/src/export/worker.ts (exportPage)
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/export/worker.ts
 */
export function logPrerenderPageError(path: string, error: unknown): void {
  console.error(
    `Error occurred prerendering page "${formatLoggedExportPath(path)}". Read more: https://nextjs.org/docs/messages/prerender-error`,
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
