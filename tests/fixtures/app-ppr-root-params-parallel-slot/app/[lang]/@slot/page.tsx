// The root param's only value comes from the parallel slot, which Next.js
// composes with the main tree (collectAppPageSegments).
export async function generateStaticParams() {
  return [{ lang: "en" }];
}

export default function Slot() {
  return <p>slot</p>;
}
