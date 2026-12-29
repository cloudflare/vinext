"use client";

// Throws while server rendering for a slug starting with "broken", as a
// browser-only API read during SSR would.
export function ClientNote({ slug }: { slug: string }) {
  if (typeof window === "undefined" && slug.startsWith("broken")) {
    throw new Error(`client note failed for ${slug}`);
  }
  return <p data-testid="note">note {slug}</p>;
}
