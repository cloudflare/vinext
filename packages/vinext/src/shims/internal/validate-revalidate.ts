/**
 * Rejects a `revalidate` option that is neither a number above -1 nor
 * `false`, as `fetch(..., { next: { revalidate } })` and `unstable_cache()`
 * do in Next.js. `Infinity` is valid. An invalid value thrown while a page
 * prerenders fails the build, so `revalidate: "1"` can't silently cache
 * forever.
 *
 * Ported from Next.js: packages/next/src/server/lib/patch-fetch.ts
 * (validateRevalidate, v16.4.6 lines 95-125).
 */
export function assertValidRevalidate(revalidate: unknown, route: string): void {
  if (revalidate === undefined || revalidate === false || revalidate === Infinity) return;
  if (typeof revalidate === "number" && !Number.isNaN(revalidate) && revalidate > -1) return;
  throw new Error(
    `Invalid revalidate value "${describeValue(revalidate)}" on "${route}", must be a non-negative number or false`,
  );
}

/** The value as Next.js's template prints it, `[object Object]` for an object. */
function describeValue(value: unknown): string {
  switch (typeof value) {
    case "string":
      return value;
    case "number":
    case "boolean":
    case "bigint":
    case "symbol":
    case "undefined":
      return String(value);
    case "object":
    case "function":
      return value === null ? "null" : Object.prototype.toString.call(value);
  }
}
