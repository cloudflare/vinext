// Linked in as app/page.tsx. Valid on disk; the fixture's Babel plugin makes
// it invalid.
export const prefetch = "partial";

export default function Page() {
  return <p>Segment config read from the compiled module of a linked route</p>;
}
