// Shared across bundles and module copies, as the error crosses from the app's
// generateStaticParams scope to the prerender endpoint.
const PRERENDER_VALIDATION_ERROR = Symbol.for("vinext.prerenderValidationError");

/**
 * An error vinext raises itself while running generateStaticParams, such as
 * malformed output or a misused `next/root-params` getter. Next.js fails the
 * build on these in every mode, so path discovery never treats one as a
 * failure of the app's own code that may only need the Workers runtime.
 */
export function createPrerenderValidationError(message: string): Error {
  const error = new Error(message);
  Object.defineProperty(error, PRERENDER_VALIDATION_ERROR, { value: true });
  return error;
}

export function isPrerenderValidationError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  try {
    // A Proxy's `get` trap can throw.
    return Reflect.get(error, PRERENDER_VALIDATION_ERROR) === true;
  } catch {
    return false;
  }
}
