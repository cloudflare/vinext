/**
 * The clock framework bookkeeping reads (entry timestamps, revalidation
 * times): `Date.now()` as it was before sync IO tracking extended it
 * (sync-io.ts), so the read isn't reported as the page's sync IO. Kept free
 * of imports so any cache module can use it.
 */
const UNTRACKED_CLOCK_KEY = Symbol.for("vinext.syncIO.untrackedDateNow");

export function untrackedDateNow(): number {
  const untracked = (globalThis as unknown as Record<symbol, (() => number) | undefined>)[
    UNTRACKED_CLOCK_KEY
  ];
  return (untracked ?? Date.now)();
}
