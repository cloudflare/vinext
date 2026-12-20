// Invalid on disk; the fixture's Babel plugin makes it "auto".
export const prefetch = "not-a-prefetch-value";

export default function Page() {
  return <p>Segment config read from source</p>;
}
