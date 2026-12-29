// Used by Playwright: pages-router/dev-back-navigation-cache.spec.ts edits the
// value after navigating away, then checks that a back navigation shows it.
const VALUE = "Value A";

export default function DevBackNavigationCachePage() {
  return (
    <main>
      <p data-testid="dev-back-navigation-value">{VALUE}</p>
      {/* A plain anchor makes a document navigation. */}
      <a href="/about" data-testid="dev-back-navigation-away">
        About
      </a>
    </main>
  );
}
