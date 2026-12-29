// A closed route with no other route under it: a slug it doesn't list goes on
// to the `fallback` rewrite in next.config.ts.
export const dynamicParams = false;

export function generateStaticParams() {
  return [{ slug: "known" }];
}

export default async function FallbackClosedPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return <p data-testid="overlap-route">{`fallback-closed:${slug}`}</p>;
}
