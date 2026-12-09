// The canonical route of the `(.)book/[id]` intercept: strict route matching
// (Next.js 16.4.6) rejects an interception route without one
// (MissingCanonicalInterceptionRoutesError in build/entries.ts).
export default function BookPage() {
  return <p>book</p>;
}
