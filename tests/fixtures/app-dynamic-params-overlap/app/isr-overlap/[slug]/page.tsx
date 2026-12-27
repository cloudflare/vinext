// Closed: lists only `known`. Its cache entry for a path is its own, so a
// path it rejects never reads the catch-all's entry below.
export const dynamicParams = false;
export const revalidate = 1;

export function generateStaticParams() {
  return [{ slug: "known" }];
}

export default function Page() {
  return <p id="specific">Specific route</p>;
}
