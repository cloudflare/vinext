// The canonical route of the `(.)photo/[id]` intercept: strict route matching
// (Next.js 16.4.6) rejects an interception route without one
// (MissingCanonicalInterceptionRoutesError in build/entries.ts).
export default function FeedPhotoPage() {
  return <p>photo</p>;
}
