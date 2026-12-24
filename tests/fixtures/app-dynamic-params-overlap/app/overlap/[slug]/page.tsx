// Closed: lists only `known`, so it rejects any other slug and routing goes on
// to the less specific `overlap/[...rest]`.
export const dynamicParams = false;

export function generateStaticParams() {
  return [{ slug: "known" }];
}

export default function Page() {
  return <p id="specific">Specific route</p>;
}
