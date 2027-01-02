/**
 * Next.js's `validateRevalidate` (packages/next/src/server/lib/patch-fetch.ts),
 * shared by `fetch()`'s `next.revalidate` and `unstable_cache`'s `revalidate`.
 *
 * It accepts `undefined`, `false`, or a number that isn't NaN and is greater
 * than -1 (`Infinity` among them), and throws
 * `Invalid revalidate value "<value>" on "<route>", must be a non-negative number or false`
 * for anything else. Next.js builds that message inside a `try`/`catch` that
 * only rethrows its own error, so a value the message can't be built from (a
 * Symbol, an object whose coercion throws) is treated as unset instead.
 *
 * Returns the value when it is accepted, `undefined` when it is treated as
 * unset, and throws otherwise. Unlike Next.js, an accepted value is returned
 * as it was passed, not normalized.
 */
export function validateRevalidate(revalidate: unknown, route: string): unknown {
  if (isValidRevalidateValue(revalidate)) return revalidate;
  let error: Error;
  try {
    error = new Error(
      // A template literal, as in Next.js: it throws for a Symbol, where
      // `String()` wouldn't.
      `Invalid revalidate value "${revalidate as string}" on "${route}", must be a non-negative number or false`,
    );
  } catch (err) {
    if (err instanceof Error && err.message.includes("Invalid revalidate")) throw err;
    return undefined;
  }
  throw error;
}

/** Whether `validateRevalidate` accepts the value as it is. */
export function isValidRevalidateValue(revalidate: unknown): boolean {
  return (
    revalidate === undefined ||
    revalidate === false ||
    (typeof revalidate === "number" && !Number.isNaN(revalidate) && revalidate > -1)
  );
}
