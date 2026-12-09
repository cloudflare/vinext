/**
 * Whether this process seeded the active CDN cache adapter with the build's
 * prerendered Pages documents. Kept apart from prerendered-pages-entries.ts,
 * which reads the build output from disk, so the Pages handler can import it
 * in a Worker bundle.
 */

// On a global symbol: the production server seeds through its own module
// instance, and the server entry's Pages handler reads through another.
const SEEDED_PRERENDERED_PAGES_KEY = Symbol.for("vinext.seededPrerenderedPages");

type SeededPrerenderedPagesGlobal = typeof globalThis & {
  [SEEDED_PRERENDERED_PAGES_KEY]?: boolean;
};

/**
 * Records whether the active CDN cache adapter was seeded with this build's
 * prerendered Pages documents (seed-cache.ts). An automatically static page
 * has no getStaticProps, so the Pages handler only reads the cache for it when
 * an adapter can hold its build-time document: one that packages them
 * (`hasPrerenderedPages`) or one this process seeded. Without that read, the
 * first request renders the page again, where Next.js serves the HTML its
 * build exported (test/e2e/react-current-version "should only render once in
 * SSR").
 */
export function setSeededPrerenderedPages(seeded: boolean): void {
  (globalThis as SeededPrerenderedPagesGlobal)[SEEDED_PRERENDERED_PAGES_KEY] = seeded;
}

export function hasSeededPrerenderedPages(): boolean {
  return (globalThis as SeededPrerenderedPagesGlobal)[SEEDED_PRERENDERED_PAGES_KEY] === true;
}
