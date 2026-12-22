// A param it doesn't generate renders the root not-found page, /_not-found.
export const dynamicParams = false;

export function generateStaticParams() {
  return [{ slug: "known" }];
}

export default function Generated() {
  return <p>generated</p>;
}
