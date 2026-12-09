// The canonical route of the `(.)card/[id]` intercept: strict route matching
// (Next.js 16.4.6) rejects an interception route without one
// (MissingCanonicalInterceptionRoutesError in build/entries.ts).
export default function CardPage() {
  return <p>card</p>;
}
