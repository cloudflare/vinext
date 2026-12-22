// Closed: lists only `known`, so it rejects the path the test's rewrite sends
// `/rewrite-overlap/aliased` to, and the catch-all next to it answers.
export const dynamicParams = false;

export function generateStaticParams() {
  return [{ slug: "known" }];
}

export default function Page() {
  return <p>Specific route</p>;
}
