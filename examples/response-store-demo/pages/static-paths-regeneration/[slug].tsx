// Renders how many times getStaticPaths has run in this isolate. Next.js
// regenerates a generated path from its prerender manifest without consulting
// getStaticPaths again, so a regeneration keeps the count of the render it
// replaces. The path stays listed on every call: vinext calls getStaticPaths
// on each cold miss, and a list that dropped it would 404 every later cold
// miss in the isolate, such as a warm-up retry after a transient error.
let staticPathsCalls = 0;

export function getStaticPaths() {
  staticPathsCalls++;
  return {
    fallback: false,
    paths: [{ params: { slug: "listed" } }],
  };
}

export function getStaticProps() {
  return { props: { renderId: crypto.randomUUID(), staticPathsCalls }, revalidate: 1 };
}

export default function Page({
  renderId,
  staticPathsCalls,
}: {
  renderId: string;
  staticPathsCalls: number;
}) {
  return (
    <>
      <div data-testid="static-paths-regeneration-render-id">{renderId}</div>
      <div data-testid="static-paths-regeneration-static-paths-calls">{staticPathsCalls}</div>
    </>
  );
}
