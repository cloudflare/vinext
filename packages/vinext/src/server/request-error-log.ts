import { rewriteUnresolvedCssImportError } from "../utils/css-import-not-found.js";

/**
 * Logs an error vinext also passes to instrumentation's `onRequestError`, as
 * `next start` logs it. `VINEXT_QUIET=1` turns these logs off, like Next.js'
 * `quiet` server option, so an `onRequestError` that redacts errors before
 * recording them is the only place they reach.
 */
export function logRequestError(...args: unknown[]): void {
  // In dev, a page whose stylesheet has an unresolvable `@import` fails while
  // its modules load: log it with Next's module-not-found message.
  for (const arg of args) rewriteUnresolvedCssImportError(arg);
  if (process.env.VINEXT_QUIET === "1") return;
  console.error(...args);
}
