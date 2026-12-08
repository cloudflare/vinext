export const dynamicParams = false;

export function generateStaticParams() {
  return [{ slug: "allowed" }];
}

// The page never reads slug, so only the route's closed params tell the client
// that another value may not exist.
export default function Page() {
  return <h1 id="page-heading">closed product</h1>;
}
