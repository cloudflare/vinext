"use client";

const FAILING_CLIENT_SLUG = Symbol.for("vinext.test.app-isr-post-shell-error.failingClientSlug");

// Throws while server rendering for a slug starting with "broken", or for the
// slug the test names, as a browser-only API read during SSR would. React
// recovers the boundary by rendering it on the client.
export function ClientPost({ slug }: { slug: string }) {
  if (
    typeof window === "undefined" &&
    (slug.startsWith("broken") || Reflect.get(globalThis, FAILING_CLIENT_SLUG) === slug)
  ) {
    throw new Error(`client render failed for ${slug}`);
  }
  return <p data-testid="post">post {slug}</p>;
}
